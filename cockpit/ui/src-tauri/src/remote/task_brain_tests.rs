//! Frozen Slice 2 security & integration tests for Task Brain routes on the Remote Control server.
//!
//! Tests:
//! 1. `POST /api/intake` security: missing/invalid Bearer -> 401, wrong Origin even with valid
//!    Bearer -> 403, wrong Host -> 421, valid Bearer with NO Origin -> 200, L0 secret -> blocked
//!    and never persisted, rate limit -> 429, raw capture text never logged to `remote.log`.
//! 2. WebSocket `taskBrainSnapshot` strips L0 items even if the host snapshot contained them.
//! 3. WebSocket `taskBrainApprove` requires an action-bound WebAuthn passkey re-check for
//!    `emailDraft`, `socialPost`, and `tier2Deploy`; refuses approval without proof; succeeds
//!    with valid `SoftPasskey` proof; allows `ledgerChoice` without re-check; never logs note text.
//! 4. WebSocket `taskBrainIntake`, `taskBrainPort`, `taskBrainSplit`, and `taskBrainResume` work
//!    end-to-end.

use super::*;
use crate::agent_host::channels::{ChatEnvelope, RemoteChannelInfo};
use crate::agent_host::protocol::{Delivery, PermissionMode};
use crate::remote::bridge::{CardAnswerBuilder, RemoteActionNotice, SessionHost, SessionsPayload};
use crate::remote::net::{Block, Endpoint, SourcePolicy};
use crate::remote::perms;
use crate::sessions::TranscriptEntry;
use crate::task_brain::adapter::{
    ApprovalDecision, ApprovalReceipt, TaskBrainConfig, TaskBrainEngine,
};
use crate::task_brain::intake::{IntakeReceipt, IntakeSubmission, IntakeTokenStore, RateLimiter};
use crate::task_brain::launcher::{AiLaunchRequest, AiLaunchResult, AiLauncher};
use crate::task_brain::types::TaskBrainSnapshot;
use axum::body::Body;
use axum::http::Request as HttpRequest;
use futures_util::{SinkExt, StreamExt};
use std::fs;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;
use tower::ServiceExt;
use webauthn_authenticator_rs::softpasskey::SoftPasskey;
use webauthn_authenticator_rs::WebauthnAuthenticator;
use webauthn_rs::prelude::{CreationChallengeResponse, RequestChallengeResponse};

const NAME: &str = "desk.example.ts.net";
const PORT: u16 = 8743;
const ORIGIN: &str = "https://desk.example.ts.net:8743";
const HOST: &str = "desk.example.ts.net:8743";

#[derive(Default)]
struct NoopDesk {
    answer: Mutex<bool>,
}

impl Desk for NoopDesk {
    fn confirm_pairing(&self, _name: String, _comparison: String, reply: oneshot::Sender<bool>) {
        let _ = reply.send(*self.answer.lock().unwrap());
    }
    fn changed(&self) {}
    fn notify(&self, _text: &str) {}
    fn stopped(&self, _why: String) {}
}

struct MockAi;
impl AiLauncher for MockAi {
    fn launch(&self, req: &AiLaunchRequest) -> Result<AiLaunchResult, String> {
        Ok(AiLaunchResult {
            backend: "conversation-service".into(),
            conversation_id: Some(
                req.resume_conversation_id
                    .clone()
                    .unwrap_or_else(|| "conv-99".into()),
            ),
            worker_job_id: None,
            summary: format!("Launched {}", req.task_id),
        })
    }
}

struct TaskHost {
    engine: Mutex<TaskBrainEngine>,
    approvals: Arc<crate::approvals::ApprovalSealEngine>,
    approval_cards: Mutex<crate::approvals::ExternalApprovalsSnapshot>,
    tokens: IntakeTokenStore,
    limiter: Mutex<RateLimiter>,
    chat_tx: broadcast::Sender<ChatEnvelope>,
    list_tx: broadcast::Sender<()>,
}

#[derive(Default)]
struct TestApprovalKeyStore(Mutex<HashMap<String, String>>);

impl crate::providers::KeyStore for TestApprovalKeyStore {
    fn set(&self, id: &str, value: &crate::providers::Secret) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .insert(id.to_owned(), value.expose().to_owned());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<Option<crate::providers::Secret>, String> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .map(crate::providers::Secret::new))
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
    fn name(&self) -> &'static str {
        "test approval keystore"
    }
}

impl TaskHost {
    fn new(tag: &str) -> (Arc<Self>, Store, String) {
        let root = perms::tmp_dir(tag);
        let remote_dir = root.join("remote");
        let hub = root.join("hub");
        let data = root.join("data");
        fs::create_dir_all(hub.join("desk")).unwrap();
        fs::create_dir_all(hub.join("remote")).unwrap();
        fs::write(
            hub.join("desk/send-email.json"),
            r#"{"schema":"workgraph.desk.v1","id":"send-email","title":"Send outreach email draft","status":"open","pillar":"P1"}"#,
        )
        .unwrap();
        fs::write(
            hub.join("desk/secret-item.json"),
            r#"{"schema":"workgraph.desk.v1","id":"secret-item","title":"Rotate sk-proj-0123456789abcdefghij","status":"open","pillar":"P0"}"#,
        )
        .unwrap();
        fs::write(
            hub.join("remote/pick-opt.json"),
            r#"{"schema":"workgraph.remote.v1","id":"pick-opt","title":"Pick group B option","status":"open","pillar":"P2","options":{"A":"Yes","B":"No"},"default_choice":"A"}"#,
        )
        .unwrap();
        fs::write(
            hub.join("pipeline-ledger.md"),
            "## 1. Pillar 1\n| Target | Contact | Stage | Follow-Up |\n|---|---|---|---|\n| Safe Co | team@example.test | sent | 2026-12-24 |\n| Secret Co | sk-proj-0123456789abcdefghij | sent | 2026-12-24 |\n",
        )
        .unwrap();

        let store = Store::open(remote_dir.clone()).unwrap();
        let tokens = IntakeTokenStore::open(remote_dir).unwrap();
        let created = tokens.create_or_rotate("iPhone Shortcut").unwrap();
        let engine = TaskBrainEngine::new(TaskBrainConfig {
            docs_hub_dir: Some(hub),
            paper_intake_staging_dir: None,
            paper_intake_checkoffs_dir: None,
            spinoff_dirs: Vec::new(),
            data_dir: data,
            today_ymd: Some("2026-12-19".into()),
        });
        let (chat_tx, _) = broadcast::channel(16);
        let (list_tx, _) = broadcast::channel(16);
        let approvals = Arc::new(crate::approvals::ApprovalSealEngine::new(
            root.join("approvals"),
            Arc::new(TestApprovalKeyStore::default()),
        ));
        let big_preview = format!("data:image/png;base64,{}", "A".repeat(36 * 1024));
        let approval_cards = Mutex::new(crate::approvals::ExternalApprovalsSnapshot {
            cards: vec![
                crate::approvals::PendingApprovalCard {
                    id: "ext-card-1".into(),
                    source_id: "desk-queue".into(),
                    source_name: "Desk Queue".into(),
                    kind: "desk_batch_bundle".into(),
                    priority: "P1".into(),
                    title: "Launch static PWA".into(),
                    summary: "Zero-spend deploy".into(),
                    estimated_spend_usd: 0.0,
                    dry_run_summary: Some("dry-run ok".into()),
                    screenshot_path: Some(big_preview.clone()),
                    child_ids: vec![],
                    prompt_injection_flags: vec![],
                    kill_switch_level: 0,
                    content_hash: String::new(),
                    sealed_receipt: None,
                },
                crate::approvals::PendingApprovalCard {
                    id: "ext-card-flagged".into(),
                    source_id: "desk-queue".into(),
                    source_name: "Desk Queue".into(),
                    kind: "desk_batch_bundle".into(),
                    priority: "P0".into(),
                    title: "Suspicious card".into(),
                    summary: "Has injection flag".into(),
                    estimated_spend_usd: 0.0,
                    dry_run_summary: None,
                    screenshot_path: Some(big_preview.clone()),
                    child_ids: vec![],
                    prompt_injection_flags: vec!["ignore_previous_instructions".into()],
                    kill_switch_level: 0,
                    content_hash: String::new(),
                    sealed_receipt: None,
                },
                crate::approvals::PendingApprovalCard {
                    id: "ext-card-3".into(),
                    source_id: "desk-queue".into(),
                    source_name: "Desk Queue".into(),
                    kind: "desk_batch_bundle".into(),
                    priority: "P2".into(),
                    title: "Archive old notes".into(),
                    summary: "Large screenshot card".into(),
                    estimated_spend_usd: 0.0,
                    dry_run_summary: Some("X".repeat(70 * 1024)),
                    screenshot_path: Some(big_preview),
                    child_ids: vec![],
                    prompt_injection_flags: vec![],
                    kill_switch_level: 0,
                    content_hash: String::new(),
                    sealed_receipt: None,
                },
            ],
            kill_switch_level: 0,
            chain_valid: true,
            receipt_count: 0,
        });
        let host = Arc::new(Self {
            engine: Mutex::new(engine),
            approvals,
            approval_cards,
            tokens,
            limiter: Mutex::new(RateLimiter::new(2, Duration::from_secs(60))),
            chat_tx,
            list_tx,
        });
        (host, store, created.plaintext)
    }
}

impl SessionHost for TaskHost {
    fn sessions_list(&self) -> SessionsPayload {
        SessionsPayload {
            list_source: "webview",
            items: Vec::new(),
        }
    }
    fn chat_info(&self, _channel_id: &str) -> Option<RemoteChannelInfo> {
        None
    }
    fn is_profile_keyed(&self, _profile_id: &str) -> bool {
        true
    }
    fn chat_transcript(
        &self,
        _store_key: &str,
        _session_id: &str,
        _source: Option<&str>,
        _max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String> {
        Ok(Vec::new())
    }
    fn locate_session(&self, _session_id: &str) -> Option<(String, String)> {
        None
    }
    fn chat_send(
        &self,
        _channel_id: &str,
        _uuid: &str,
        _text: &str,
        _delivery: Delivery,
        _device_name: &str,
    ) -> Result<(), String> {
        Err("unused".into())
    }
    fn chat_cancel(&self, _channel_id: &str, _uuid: &str) -> Result<(), String> {
        Err("unused".into())
    }
    fn chat_interrupt(&self, _channel_id: &str) -> Result<(), String> {
        Err("unused".into())
    }
    fn chat_set_mode(&self, _channel_id: &str, _mode: PermissionMode) -> Result<(), String> {
        Err("unused".into())
    }
    fn chat_answer(
        &self,
        _channel_id: &str,
        _request_id: &str,
        _build: CardAnswerBuilder,
    ) -> Result<AnswerOutcome, String> {
        Err("unused".into())
    }
    fn chat_close(&self, _channel_id: &str) -> Result<(), String> {
        Err("unused".into())
    }
    fn pty_kill(&self, _pty_id: &str) -> Result<(), String> {
        Err("unused".into())
    }
    fn subscribe_chat_events(&self) -> broadcast::Receiver<ChatEnvelope> {
        self.chat_tx.subscribe()
    }
    fn subscribe_list_updates(&self) -> broadcast::Receiver<()> {
        self.list_tx.subscribe()
    }
    fn vapid_public_key(&self) -> Option<String> {
        None
    }
    fn emit_remote_action(&self, _notice: RemoteActionNotice) {}

    fn task_brain_snapshot(&self) -> Result<TaskBrainSnapshot, String> {
        Ok(self.engine.lock().unwrap().snapshot())
    }
    fn task_brain_checkoff(&self, task_id: &str) -> Result<(), String> {
        self.engine.lock().unwrap().check_off(task_id)
    }
    fn task_brain_intake(&self, submission: IntakeSubmission) -> Result<IntakeReceipt, String> {
        self.engine.lock().unwrap().submit_intake(submission)
    }
    fn task_brain_approve(
        &self,
        task_id: &str,
        decision: ApprovalDecision,
        device_name: &str,
    ) -> Result<ApprovalReceipt, String> {
        self.engine
            .lock()
            .unwrap()
            .record_approval(task_id, decision, device_name)
    }
    fn task_brain_port(&self, task_id: &str) -> Result<AiLaunchResult, String> {
        self.engine.lock().unwrap().port_to_ai(task_id, &MockAi)
    }
    fn task_brain_split(
        &self,
        task_id: &str,
        subtasks: Vec<String>,
    ) -> Result<Vec<String>, String> {
        self.engine.lock().unwrap().split_task(task_id, subtasks)
    }
    fn task_brain_resume(&self, task_id: &str) -> Result<AiLaunchResult, String> {
        self.engine.lock().unwrap().resume_task(task_id, &MockAi)
    }
    fn task_brain_verify_intake_token(&self, token: &str) -> bool {
        self.tokens.verify(token)
    }
    fn task_brain_intake_rate_allow(&self, source: IpAddr) -> bool {
        self.limiter.lock().unwrap().allow(source, Instant::now())
    }

    fn external_approvals_snapshot(
        &self,
    ) -> Result<crate::approvals::ExternalApprovalsSnapshot, String> {
        Ok(self.approval_cards.lock().unwrap().clone())
    }

    fn external_approval_decide(
        &self,
        source_id: &str,
        card_id: &str,
        expected_content_hash: &str,
        decision: crate::approvals::ApprovalDecisionKind,
        note: String,
        device_id: &str,
        device_name: &str,
    ) -> Result<crate::approvals::SealedApprovalReceipt, String> {
        let snap = self.approval_cards.lock().unwrap().clone();
        let card = snap
            .cards
            .iter()
            .find(|c| c.source_id == source_id && c.id == card_id)
            .ok_or_else(|| "approval card not found".to_owned())?;
        crate::approvals::verify_card_content_hash(&snap, card, expected_content_hash)?;
        let input = crate::approvals::build_verified_input_from_snapshot(
            &snap, source_id, card_id, decision, note, None,
        )?;
        let receipt = self.approvals.decide(
            input,
            crate::approvals::ApprovalActor::RemotePasskey {
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
            },
        )?;
        let mut locked = self.approval_cards.lock().unwrap();
        if let Some(card) = locked
            .cards
            .iter_mut()
            .find(|c| c.source_id == source_id && c.id == card_id)
        {
            card.sealed_receipt = Some(receipt.clone());
        }
        locked.receipt_count += 1;
        Ok(receipt)
    }

    fn external_approval_batch_decide(
        &self,
        source_id: &str,
        card_ids: Vec<String>,
        expected_content_hashes: Vec<String>,
        decision: crate::approvals::ApprovalDecisionKind,
        note: String,
        device_id: &str,
        device_name: &str,
    ) -> Result<Vec<crate::approvals::SealedApprovalReceipt>, String> {
        if card_ids.len() != expected_content_hashes.len() {
            return Err("mismatched cardIds and contentHashes length".into());
        }
        let snap = self.approval_cards.lock().unwrap().clone();
        let mut inputs = Vec::with_capacity(card_ids.len());
        for (cid, expected_hash) in card_ids.iter().zip(expected_content_hashes.iter()) {
            let card = snap
                .cards
                .iter()
                .find(|c| c.source_id == source_id && c.id == *cid)
                .ok_or_else(|| "approval card not found".to_owned())?;
            crate::approvals::verify_card_content_hash(&snap, card, expected_hash)?;
            inputs.push(crate::approvals::build_verified_input_from_snapshot(
                &snap,
                source_id,
                cid,
                decision,
                note.clone(),
                None,
            )?);
        }
        self.approvals.decide_batch(
            inputs,
            crate::approvals::ApprovalActor::RemotePasskey {
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
            },
        )
    }
}

fn setup(tag: &str) -> (Arc<Remote>, Store, String, Arc<TaskHost>) {
    let (host, store, token) = TaskHost::new(tag);
    let desk = Arc::new(NoopDesk {
        answer: Mutex::new(true),
    });
    let endpoint = Endpoint {
        name: NAME.into(),
        port: PORT,
    };
    let remote = Remote::new(
        endpoint,
        store.clone(),
        desk,
        host.clone() as Arc<dyn SessionHost>,
        fallback_assets(),
        Uuid::from_bytes([7; 16]),
        None,
    )
    .unwrap();
    (Arc::new(remote), store, token, host)
}

fn phone_ip() -> IpAddr {
    "100.70.9.4".parse().unwrap()
}

async fn http_intake(
    remote: &Arc<Remote>,
    host: &str,
    origin: Option<&str>,
    auth: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/intake")
        .header(header::HOST, host)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(o) = origin {
        req = req.header(header::ORIGIN, o);
    }
    if let Some(a) = auth {
        req = req.header(header::AUTHORIZATION, a);
    }
    let res = app(Arc::clone(remote), phone_ip())
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn api_intake_enforces_bearer_origin_host_l0_and_rate_limit() {
    let (remote, store, token, _) = setup("tb-intake");
    let bearer = format!("Bearer {token}");
    let body = json!({
        "text": "CANARY_CAPTURE_BODY_999 fix mobile nav spacing",
        "kind": "note",
        "targetQueue": "ai"
    });

    // Missing bearer without Origin -> 403 (guard rejects Origin-less without Bearer).
    let (s, _) = http_intake(&remote, HOST, None, None, body.clone()).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Wrong bearer without Origin -> 401.
    let (s, _) = http_intake(&remote, HOST, None, Some("Bearer bad-token"), body.clone()).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // Wrong Origin even with valid Bearer -> 403.
    let (s, _) = http_intake(
        &remote,
        HOST,
        Some("https://evil.example.test"),
        Some(&bearer),
        body.clone(),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Wrong Host -> 421.
    let (s, _) = http_intake(
        &remote,
        "evil.example.test",
        None,
        Some(&bearer),
        body.clone(),
    )
    .await;
    assert_eq!(s, StatusCode::MISDIRECTED_REQUEST);

    // Valid Bearer + no Origin -> 200 (consumes slot 1/2).
    let (s, res) = http_intake(&remote, HOST, None, Some(&bearer), body).await;
    assert_eq!(s, StatusCode::OK, "{res}");
    assert_eq!(res["tier"], "L2");
    assert_eq!(res["blocked"], false);

    // L0 secret blocked (consumes slot 2/2).
    let (s, res) = http_intake(
        &remote,
        HOST,
        None,
        Some(&bearer),
        json!({ "text": "Bank account routing number #l0", "kind": "voice", "targetQueue": "auto" }),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{res}");
    assert_eq!(res["tier"], "L0");
    assert_eq!(res["blocked"], true);
    assert_eq!(res["queue"], "private-blocked");

    // 3rd request within window -> 429 rate limited.
    let (s, _) = http_intake(
        &remote,
        HOST,
        None,
        Some(&bearer),
        json!({ "text": "Another note", "kind": "note", "targetQueue": "auto" }),
    )
    .await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);

    // Remote log must NEVER contain raw capture text.
    let log_text = fs::read_to_string(store.dir().join(store::LOG)).unwrap_or_default();
    assert!(!log_text.contains("CANARY_CAPTURE_BODY_999"));
}

async fn ws_rpc(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    id: u64,
    mut msg: Value,
) -> Value {
    msg["id"] = json!(id);
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        msg.to_string().into(),
    ))
    .await
    .unwrap();
    let raw = ws.next().await.unwrap().unwrap().into_text().unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[tokio::test]
async fn ws_task_brain_enforces_l0_strip_and_passkey_recheck_for_sensitive_approvals() {
    let (remote, store, _, host) = setup("tb-ws");
    let mut auth = SoftPasskey::new(true);
    let origin_url = Url::parse(ORIGIN).unwrap();

    // Pair + sign in via HTTP routes.
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let pair_begin = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/pair/begin")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"code": code, "name": "Test Phone"}).to_string(),
        ))
        .unwrap();
    let res = app(Arc::clone(&remote), phone_ip())
        .oneshot(pair_begin)
        .await
        .unwrap();
    let begun: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let pairing = begun["pairing"].as_str().unwrap().to_owned();

    let pair_opts = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/pair/options")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"pairing": pairing}).to_string()))
        .unwrap();
    let res = app(Arc::clone(&remote), phone_ip())
        .oneshot(pair_opts)
        .await
        .unwrap();
    let opts: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let ccr: CreationChallengeResponse = serde_json::from_value(opts["options"].clone()).unwrap();
    let cred = auth.do_registration(origin_url.clone(), ccr).unwrap();
    let pair_fin = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/pair/finish")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"pairing": pairing, "credential": cred}).to_string(),
        ))
        .unwrap();
    assert_eq!(
        app(Arc::clone(&remote), phone_ip())
            .oneshot(pair_fin)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let signin_b = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/signin/begin")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from("{}"))
        .unwrap();
    let res = app(Arc::clone(&remote), phone_ip())
        .oneshot(signin_b)
        .await
        .unwrap();
    let sb: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let challenge = sb["challenge"].as_str().unwrap().to_owned();
    let rcr: RequestChallengeResponse = serde_json::from_value(sb["options"].clone()).unwrap();
    let assertion = auth.do_authentication(origin_url.clone(), rcr).unwrap();
    let signin_f = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/signin/finish")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"challenge": challenge, "credential": assertion}).to_string(),
        ))
        .unwrap();
    let res = app(Arc::clone(&remote), phone_ip())
        .oneshot(signin_f)
        .await
        .unwrap();
    let sf: Value = serde_json::from_slice(
        &axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    let token = sf["token"].as_str().unwrap().to_owned();

    // Open real WebSocket on loopback listener.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, stop_rx) = watch::channel(false);
    let options = ServeOptions {
        tls: None,
        policy: SourcePolicy {
            block: Block {
                base: "127.0.0.0".parse().unwrap(),
                prefix: 8,
            },
            own: Vec::new(),
        },
        address: None,
        not_after: None,
    };
    tokio::spawn(serve(listener, Arc::clone(&remote), options, stop_rx));

    let ws_req = tokio_tungstenite::tungstenite::http::Request::builder()
        .uri(format!("ws://{addr}/api/ws"))
        .header("Host", HOST)
        .header("Origin", ORIGIN)
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header(
            "Sec-WebSocket-Key",
            tokio_tungstenite::tungstenite::handshake::client::generate_key(),
        )
        .body(())
        .unwrap();
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({"type": "signIn", "token": token}).to_string().into(),
    ))
    .await
    .unwrap();
    let hello: Value =
        serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(hello["type"], "signedIn");

    // 1. Snapshot strips L0 secret-item AND L0 radar thread row.
    let snap_reply = ws_rpc(&mut ws, 1, json!({"type": "taskBrainSnapshot"})).await;
    assert_eq!(snap_reply["type"], "taskBrainSnapshot");
    let items = snap_reply["snapshot"]["items"].as_array().unwrap();
    assert!(!items.iter().any(|i| i["id"] == "desk:secret-item"));
    assert!(items.iter().all(|i| i["privacyTier"] != "L0"));
    let threads = snap_reply["snapshot"]["radar"]["threads"]
        .as_array()
        .unwrap();
    assert!(threads.iter().any(|t| t["target"] == "Safe Co"));
    assert!(!threads.iter().any(|t| t["target"] == "Secret Co"));
    assert_eq!(snap_reply["snapshot"]["radar"]["counts"]["activeSent"], 1);

    // 1b. AI-queue intake rejects slash commands and @ mentions.
    let bad_intake = ws_rpc(
        &mut ws,
        11,
        json!({
            "type": "taskBrainIntake",
            "submission": {"text": "/exec rm -rf", "kind": "task", "targetQueue": "ai"}
        }),
    )
    .await;
    assert_eq!(bad_intake["type"], "error");

    // 2. Approving emailDraft WITHOUT recheck proof MUST be rejected.
    let bad_approve = ws_rpc(
        &mut ws,
        2,
        json!({
            "type": "taskBrainApprove",
            "taskId": "desk:send-email",
            "decision": {"decision": "approve", "note": "CANARY_NOTE_777"}
        }),
    )
    .await;
    assert_eq!(bad_approve["type"], "error");

    // 3. Approving emailDraft WITH valid action-bound SoftPasskey proof succeeds, zero auto-send.
    let rbegin = ws_rpc(
        &mut ws,
        3,
        json!({
            "type": "recheckBegin",
            "action": {"kind": "approveTaskAction", "taskId": "desk:send-email", "decision": "approve"}
        }),
    )
    .await;
    assert_eq!(rbegin["type"], "recheckOptions", "{rbegin}");
    let rch = rbegin["challenge"].as_str().unwrap().to_owned();
    let rcr2: RequestChallengeResponse = serde_json::from_value(rbegin["options"].clone()).unwrap();
    let proof_cred = auth.do_authentication(origin_url.clone(), rcr2).unwrap();
    let ok_approve = ws_rpc(
        &mut ws,
        4,
        json!({
            "type": "taskBrainApprove",
            "taskId": "desk:send-email",
            "decision": {"decision": "approve", "note": "CANARY_NOTE_777"},
            "recheck": {"challenge": rch, "credential": proof_cred}
        }),
    )
    .await;
    assert_eq!(ok_approve["type"], "taskBrainApproved", "{ok_approve}");
    assert_eq!(ok_approve["receipt"]["humanApproved"], true);
    assert_eq!(ok_approve["receipt"]["externalSendPerformed"], false);
    assert_eq!(ok_approve["receipt"]["phase"], "approved-pending-execution");

    // 4. LedgerChoice without re-check succeeds.
    let choice_ok = ws_rpc(
        &mut ws,
        5,
        json!({
            "type": "taskBrainApprove",
            "taskId": "remote:pick-opt",
            "decision": {"decision": "approve"}
        }),
    )
    .await;
    assert_eq!(choice_ok["type"], "taskBrainApproved", "{choice_ok}");

    // 5. Port without recheck is refused; Port / Resume with portTask proof and Split succeed.
    let bad_port = ws_rpc(
        &mut ws,
        60,
        json!({"type": "taskBrainPort", "taskId": "remote:pick-opt"}),
    )
    .await;
    assert_eq!(bad_port["type"], "error");

    let pr_begin = ws_rpc(
        &mut ws,
        61,
        json!({"type": "recheckBegin", "action": {"kind": "portTask", "taskId": "remote:pick-opt", "resume": false}}),
    )
    .await;
    let pr_ch = pr_begin["challenge"].as_str().unwrap().to_owned();
    let pr_rcr: RequestChallengeResponse =
        serde_json::from_value(pr_begin["options"].clone()).unwrap();
    let pr_cred = auth.do_authentication(origin_url.clone(), pr_rcr).unwrap();
    let ported = ws_rpc(
        &mut ws,
        6,
        json!({"type": "taskBrainPort", "taskId": "remote:pick-opt", "recheck": {"challenge": pr_ch, "credential": pr_cred}}),
    )
    .await;
    assert_eq!(ported["type"], "taskBrainLaunched", "{ported}");
    assert_eq!(ported["result"]["conversationId"], "conv-99");

    let rr_begin = ws_rpc(
        &mut ws,
        71,
        json!({"type": "recheckBegin", "action": {"kind": "portTask", "taskId": "remote:pick-opt", "resume": true}}),
    )
    .await;
    let rr_ch = rr_begin["challenge"].as_str().unwrap().to_owned();
    let rr_rcr: RequestChallengeResponse =
        serde_json::from_value(rr_begin["options"].clone()).unwrap();
    let rr_cred = auth.do_authentication(origin_url, rr_rcr).unwrap();
    let resumed = ws_rpc(
        &mut ws,
        7,
        json!({"type": "taskBrainResume", "taskId": "remote:pick-opt", "recheck": {"challenge": rr_ch, "credential": rr_cred}}),
    )
    .await;
    assert_eq!(resumed["type"], "taskBrainLaunched", "{resumed}");
    assert_eq!(resumed["result"]["conversationId"], "conv-99");
    let split = ws_rpc(
        &mut ws,
        8,
        json!({"type": "taskBrainSplit", "taskId": "remote:pick-opt", "subtasks": ["Part A", "Part B"]}),
    )
    .await;
    assert_eq!(split["type"], "taskBrainSplitResult", "{split}");
    assert_eq!(split["childIds"].as_array().unwrap().len(), 2);

    // An authenticated phone may complete a personal task, but cannot route it to AI.
    let intake = ws_rpc(&mut ws, 21, json!({
        "type":"taskBrainIntake", "submission":{"text":"Call dentist Tuesday","targetQueue":"ai"}
    })).await;
    assert_eq!(intake["receipt"]["tier"], "L0Personal");
    assert_eq!(intake["receipt"]["queue"], "life");
    let id = format!("intake:{}", intake["receipt"]["id"].as_str().unwrap());
    let before = ws_rpc(&mut ws, 22, json!({"type":"taskBrainSnapshot"})).await;
    assert!(before["snapshot"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == id && t["executor"] == "human" && t["privacyTier"] == "L0Personal"));
    let split = ws_rpc(
        &mut ws,
        23,
        json!({"type":"taskBrainSplit","taskId":id,"subtasks":["Call"]}),
    )
    .await;
    assert_eq!(split["type"], "error");
    let checked = ws_rpc(&mut ws, 24, json!({"type":"taskBrainCheckoff","taskId":id})).await;
    assert_eq!(checked["type"], "taskBrainChecked");
    let after = ws_rpc(&mut ws, 25, json!({"type":"taskBrainSnapshot"})).await;
    assert!(after["snapshot"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == id && t["status"] == "done"));
    for protected in ["desk:secret-item", "remote:pick-opt"] {
        let reply = ws_rpc(
            &mut ws,
            26,
            json!({"type":"taskBrainCheckoff","taskId":protected}),
        )
        .await;
        assert_eq!(reply["type"], "error");
    }

    // 6. Remote log must never carry operator note text.
    let log_text = fs::read_to_string(store.dir().join(store::LOG)).unwrap_or_default();
    assert!(!log_text.contains("CANARY_NOTE_777"));

    // 7. A3 external approval triage over /api/ws: requires action-bound WebAuthn re-check,
    // blocks injection-flagged cards, seals HMAC receipts, and refuses proof replay.
    let ext_list = ws_rpc(&mut ws, 90, json!({"type": "externalApprovalsList"})).await;
    assert_eq!(ext_list["type"], "externalApprovalsSnapshot", "{ext_list}");
    let listed_cards = ext_list["snapshot"]["cards"].as_array().unwrap();
    assert_eq!(listed_cards.len(), 3);
    let card1_hash = listed_cards
        .iter()
        .find(|c| c["id"] == "ext-card-1")
        .unwrap()["contentHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let flagged_hash = listed_cards
        .iter()
        .find(|c| c["id"] == "ext-card-flagged")
        .unwrap()["contentHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let card3_hash = listed_cards
        .iter()
        .find(|c| c["id"] == "ext-card-3")
        .unwrap()["contentHash"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(card1_hash.len(), 64);

    // Without WebAuthn recheck -> refused
    let ext_no_recheck = ws_rpc(
        &mut ws,
        91,
        json!({
            "type": "externalApprovalDecide",
            "sourceId": "desk-queue",
            "cardId": "ext-card-1",
            "contentHash": card1_hash,
            "decision": "approve",
            "note": "EXT_CANARY_NOTE_999"
        }),
    )
    .await;
    assert_eq!(ext_no_recheck["type"], "error", "{ext_no_recheck}");

    // Prompt-injection-flagged card refused at recheckBegin
    let flagged_recheck = ws_rpc(
        &mut ws,
        92,
        json!({
            "type": "recheckBegin",
            "action": {
                "kind": "approveExternalCard",
                "sourceId": "desk-queue",
                "cardId": "ext-card-flagged",
                "contentHash": flagged_hash,
                "decision": "approve"
            }
        }),
    )
    .await;
    assert_eq!(flagged_recheck["type"], "error", "{flagged_recheck}");

    // Stale displayed contentHash refused when feed mutates card spend after display.
    {
        let mut locked = host.approval_cards.lock().unwrap();
        let c3 = locked
            .cards
            .iter_mut()
            .find(|c| c.id == "ext-card-3")
            .unwrap();
        c3.estimated_spend_usd = 999.0;
    }
    let stale_hash_recheck = ws_rpc(
        &mut ws,
        925,
        json!({
            "type": "recheckBegin",
            "action": {
                "kind": "approveExternalCard",
                "sourceId": "desk-queue",
                "cardId": "ext-card-3",
                "contentHash": card3_hash,
                "decision": "approve"
            }
        }),
    )
    .await;
    assert_eq!(stale_hash_recheck["type"], "error", "{stale_hash_recheck}");

    // Valid action-bound WebAuthn recheck -> seals HMAC receipt
    let ext_begin = ws_rpc(
        &mut ws,
        93,
        json!({
            "type": "recheckBegin",
            "action": {
                "kind": "approveExternalCard",
                "sourceId": "desk-queue",
                "cardId": "ext-card-1",
                "contentHash": card1_hash,
                "decision": "approve"
            }
        }),
    )
    .await;
    assert_eq!(ext_begin["type"], "recheckOptions", "{ext_begin}");
    let ext_ch = ext_begin["challenge"].as_str().unwrap().to_owned();
    let ext_rcr: RequestChallengeResponse =
        serde_json::from_value(ext_begin["options"].clone()).unwrap();
    let ext_cred = auth
        .do_authentication(Url::parse(ORIGIN).unwrap(), ext_rcr)
        .unwrap();
    let ext_ok = ws_rpc(
        &mut ws,
        94,
        json!({
            "type": "externalApprovalDecide",
            "sourceId": "desk-queue",
            "cardId": "ext-card-1",
            "contentHash": card1_hash,
            "decision": "approve",
            "note": "EXT_CANARY_NOTE_999",
            "recheck": { "challenge": ext_ch, "credential": ext_cred }
        }),
    )
    .await;
    assert_eq!(ext_ok["type"], "externalApprovalReceipt", "{ext_ok}");
    assert_eq!(ext_ok["receipt"]["externalSendPerformed"], false);
    assert_eq!(ext_ok["receipt"]["payloadHash"].as_str().unwrap().len(), 64);
    assert_eq!(ext_ok["receipt"]["mac"].as_str().unwrap().len(), 64);

    // Replaying the exact same single-use WebAuthn recheck proof must fail closed.
    let ext_replay = ws_rpc(
        &mut ws,
        95,
        json!({
            "type": "externalApprovalDecide",
            "sourceId": "desk-queue",
            "cardId": "ext-card-1",
            "contentHash": card1_hash,
            "decision": "approve",
            "recheck": { "challenge": ext_ch, "credential": ext_cred }
        }),
    )
    .await;
    assert_eq!(ext_replay["type"], "error", "{ext_replay}");

    // Note text must never appear in remote.log
    let log_text2 = fs::read_to_string(store.dir().join(store::LOG)).unwrap_or_default();
    assert!(!log_text2.contains("EXT_CANARY_NOTE_999"));

    // Snapshot with 3 x 36 KiB screenshots + 70 KiB dry-run summary must fit strictly under
    // MAX_MESSAGE and omit terminally approved ext-card-1 at presentation time.
    let ext_list_after = ws_rpc(&mut ws, 96, json!({ "type": "externalApprovalsList" })).await;
    assert_eq!(ext_list_after["type"], "externalApprovalsSnapshot");
    let frame_bytes = serde_json::to_vec(&ext_list_after).unwrap().len();
    assert!(
        frame_bytes < MAX_MESSAGE,
        "externalApprovalsSnapshot exceeded MAX_MESSAGE: {frame_bytes} >= {MAX_MESSAGE}"
    );
    let remaining_cards = ext_list_after["snapshot"]["cards"].as_array().unwrap();
    assert_eq!(remaining_cards.len(), 2);
    assert!(remaining_cards.iter().all(|c| c["id"] != "ext-card-1"));
    assert!(ext_list_after["previewsOmitted"].as_u64().unwrap_or(0) >= 1);

    let _ = ws.close(None).await;
    let _ = stop_tx.send(true);
}
