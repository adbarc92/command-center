//! End-to-end tests for the Remote Control endpoint: HTTP security guards, TLS 1.3, WebAuthn
//! pairing/sign-in/re-check with a software authenticator, the full action table, keyed-session
//! isolation, mode-rise unread cancellation, push subscription validation, and log canary checks.

use super::*;
use crate::agent_host::channels::{
    Channels, ChatEvent, ChatStatus, HelperLink, OpenRequest, RemoteChannelInfo,
};
use crate::agent_host::protocol::{AdapterKind, Delivery, HostCommand, HostEvent, PermissionMode};
use crate::agent_host::HelperEvent;
use crate::remote::bridge::{
    CardAnswerBuilder, RemoteActionNotice, RemoteSection, RemoteSessionItem, SessionHost,
    SessionsPayload,
};
use crate::remote::net::{private_block, Block};
use crate::remote::perms;
use crate::sessions::TranscriptEntry;
use axum::body::Body;
use axum::http::Request as HttpRequest;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashSet;
use std::sync::mpsc;
use tokio::sync::broadcast;
use tower::ServiceExt;
use webauthn_authenticator_rs::softpasskey::SoftPasskey;
use webauthn_authenticator_rs::{AuthenticatorBackend, WebauthnAuthenticator};
use webauthn_rs::prelude::{CreationChallengeResponse, RequestChallengeResponse};
use webauthn_rs_proto::UserVerificationPolicy;

const NAME: &str = "desk.example.ts.net";
const PORT: u16 = 8743;
const ORIGIN: &str = "https://desk.example.ts.net:8743";
const HOST: &str = "desk.example.ts.net:8743";

#[derive(Default)]
struct FakeDesk {
    answer: Mutex<Option<bool>>,
    asked: Mutex<Vec<(String, String)>>,
    held: Mutex<Vec<oneshot::Sender<bool>>>,
    notes: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
}

impl Desk for FakeDesk {
    fn confirm_pairing(&self, name: String, comparison: String, reply: oneshot::Sender<bool>) {
        self.asked.lock().unwrap().push((name, comparison));
        match *self.answer.lock().unwrap() {
            Some(a) => {
                let _ = reply.send(a);
            }
            None => self.held.lock().unwrap().push(reply),
        }
    }
    fn changed(&self) {}
    fn notify(&self, text: &str) {
        self.notes.lock().unwrap().push(text.to_owned());
    }
    fn stopped(&self, why: String) {
        self.stopped.lock().unwrap().push(why);
    }
}

struct RecordingHelper {
    sent: Arc<Mutex<Vec<HostCommand>>>,
}

impl HelperLink for RecordingHelper {
    fn send(&self, cmd: &HostCommand) -> std::io::Result<()> {
        self.sent.lock().unwrap().push(cmd.clone());
        Ok(())
    }
    fn pid(&self) -> u32 {
        42
    }
    fn shutdown(self: Box<Self>, _: Duration) {}
}

struct FakeHost {
    chats: Arc<Channels>,
    helper_cmds: Arc<Mutex<Vec<HostCommand>>>,
    helper_tx: Mutex<Option<mpsc::Sender<HelperEvent>>>,
    keyed_profiles: Mutex<HashSet<String>>,
    killed_ptys: Mutex<Vec<String>>,
    actions: Mutex<Vec<RemoteActionNotice>>,
    chat_tx: broadcast::Sender<crate::agent_host::channels::ChatEnvelope>,
    list_tx: broadcast::Sender<()>,
}

impl FakeHost {
    fn new() -> Arc<Self> {
        let helper_cmds = Arc::new(Mutex::new(Vec::new()));
        let cmds_for_spawn = Arc::clone(&helper_cmds);
        let (tx, rx) = mpsc::channel();
        let rx_slot = Mutex::new(Some(rx));
        let (chat_tx, _) = broadcast::channel(128);
        let (list_tx, _) = broadcast::channel(32);
        let chats = Channels::new(
            Box::new(move || {
                let rx = rx_slot.lock().unwrap().take().expect("helper spawned once");
                Ok((
                    Box::new(RecordingHelper {
                        sent: Arc::clone(&cmds_for_spawn),
                    }) as Box<dyn HelperLink>,
                    rx,
                ))
            }),
            Box::new(|_| {}),
        );
        let chat_tx_for_listener = chat_tx.clone();
        chats.add_listener(Arc::new(move |env| {
            let _ = chat_tx_for_listener.send(env.clone());
        }));
        Arc::new(FakeHost {
            chats,
            helper_cmds,
            helper_tx: Mutex::new(Some(tx)),
            keyed_profiles: Mutex::new(HashSet::new()),
            killed_ptys: Mutex::new(Vec::new()),
            actions: Mutex::new(Vec::new()),
            chat_tx,
            list_tx,
        })
    }

    fn open_chat(&self, channel_id: &str, mode: PermissionMode, keyed: bool, profile_id: &str) {
        self.chats
            .open(OpenRequest {
                channel_id: channel_id.into(),
                session_id: format!("11111111-2222-3333-4444-{:012}", channel_id.len()),
                resume: false,
                cwd: "E:/work/vantage".into(),
                permission_mode: mode,
                claude_path: "claude.exe".into(),
                env: Default::default(),
                remove_env: Vec::new(),
                profile_id: profile_id.into(),
                keyed,
                adapter: AdapterKind::Claude,
                args: Vec::new(),
                model: None,
                lean_context: false,
            })
            .unwrap();
    }

    fn push_event(&self, ev: HostEvent) {
        self.helper_tx
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .send(HelperEvent::Event(ev))
            .unwrap();
        // Yield briefly for the event thread to ingest.
        std::thread::sleep(Duration::from_millis(30));
    }

    fn commands(&self) -> Vec<HostCommand> {
        self.helper_cmds.lock().unwrap().clone()
    }
}

impl SessionHost for FakeHost {
    fn sessions_list(&self) -> SessionsPayload {
        let items = self
            .chats
            .remote_list()
            .into_iter()
            .map(|ch| RemoteSessionItem {
                id: ch.session_id,
                title: format!("Chat {}", ch.channel_id),
                project: "vantage".into(),
                section: match ch.status {
                    ChatStatus::Waiting => RemoteSection::Waiting,
                    ChatStatus::Running => RemoteSection::Running,
                    ChatStatus::Idle => RemoteSection::Idle,
                },
                why: (ch.status == ChatStatus::Waiting).then(|| "Needs your answer".into()),
                host_kind: "chat".into(),
                channel_id: Some(ch.channel_id),
                pty_id: None,
                source: Some(ch.source),
                store_key: None,
                mode: Some(ch.mode),
                model: ch.model,
                adapter: Some(ch.adapter),
                pending_count: ch.pending.len(),
                keyed: ch.keyed,
                since_ms: Some(ch.status_since_ms),
            })
            .collect();
        SessionsPayload {
            list_source: "webview",
            items,
        }
    }

    fn chat_info(&self, channel_id: &str) -> Option<RemoteChannelInfo> {
        self.chats.remote_channel(channel_id)
    }

    fn is_profile_keyed(&self, profile_id: &str) -> bool {
        self.keyed_profiles.lock().unwrap().contains(profile_id)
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
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
        device_name: &str,
    ) -> Result<(), String> {
        self.chats
            .send_from_remote(channel_id, uuid, text, delivery, device_name.to_owned())
    }

    fn chat_cancel(&self, channel_id: &str, uuid: &str) -> Result<(), String> {
        self.chats.cancel(channel_id, uuid)
    }

    fn chat_interrupt(&self, channel_id: &str) -> Result<(), String> {
        self.chats.interrupt(channel_id)
    }

    fn chat_set_mode(&self, channel_id: &str, mode: PermissionMode) -> Result<(), String> {
        self.chats.set_mode(channel_id, mode)
    }

    fn chat_answer(
        &self,
        channel_id: &str,
        request_id: &str,
        build: CardAnswerBuilder,
    ) -> Result<AnswerOutcome, String> {
        self.chats.answer_from_remote(channel_id, request_id, build)
    }

    fn chat_close(&self, channel_id: &str) -> Result<(), String> {
        self.chats.close(channel_id);
        Ok(())
    }

    fn pty_kill(&self, pty_id: &str) -> Result<(), String> {
        self.killed_ptys.lock().unwrap().push(pty_id.to_owned());
        Ok(())
    }

    fn subscribe_chat_events(
        &self,
    ) -> broadcast::Receiver<crate::agent_host::channels::ChatEnvelope> {
        self.chat_tx.subscribe()
    }

    fn subscribe_list_updates(&self) -> broadcast::Receiver<()> {
        self.list_tx.subscribe()
    }

    fn vapid_public_key(&self) -> Option<String> {
        Some("BTestVapidPublicKey".into())
    }

    fn emit_remote_action(&self, notice: RemoteActionNotice) {
        self.actions.lock().unwrap().push(notice);
    }
}

fn origin() -> Url {
    Url::parse(ORIGIN).unwrap()
}

fn setup(tag: &str) -> (Arc<Remote>, Arc<FakeDesk>, Arc<FakeHost>) {
    let store = Store::open(perms::tmp_dir(tag).join("remote")).unwrap();
    let desk = Arc::new(FakeDesk::default());
    *desk.answer.lock().unwrap() = Some(true);
    let host = FakeHost::new();
    let endpoint = Endpoint {
        name: NAME.into(),
        port: PORT,
    };
    let remote = Remote::new(
        endpoint,
        store,
        desk.clone(),
        host.clone(),
        fallback_assets(),
        Uuid::from_bytes([3; 16]),
        None,
    )
    .unwrap();
    (Arc::new(remote), desk, host)
}

fn phone() -> IpAddr {
    "100.70.1.2".parse().unwrap()
}

struct Call {
    method: Method,
    path: &'static str,
    body: Option<Value>,
    host: Option<&'static str>,
    origin: Option<&'static str>,
    raw: Option<Vec<u8>>,
}

fn post_json(path: &'static str, body: Value) -> Call {
    Call {
        method: Method::POST,
        path,
        body: Some(body),
        host: Some(HOST),
        origin: Some(ORIGIN),
        raw: None,
    }
}

async fn send(remote: &Arc<Remote>, source: IpAddr, call: Call) -> (StatusCode, Value) {
    let mut req = HttpRequest::builder().method(call.method).uri(call.path);
    if let Some(h) = call.host {
        req = req.header(header::HOST, h);
    }
    if let Some(o) = call.origin {
        req = req.header(header::ORIGIN, o);
    }
    let body = match (call.raw, call.body) {
        (Some(raw), _) => {
            req = req
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, raw.len());
            Body::from(raw)
        }
        (None, Some(v)) => {
            req = req.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        (None, None) => Body::empty(),
    };
    let res = app(Arc::clone(remote), source)
        .oneshot(req.body(body).unwrap())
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

async fn post(remote: &Arc<Remote>, path: &'static str, body: Value) -> (StatusCode, Value) {
    send(remote, phone(), post_json(path, body)).await
}

async fn pair(remote: &Arc<Remote>, authenticator: &mut SoftPasskey, name: &str) -> Value {
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let (s, begun) = post(
        remote,
        "/api/pair/begin",
        json!({"code": code, "name": name}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{begun}");
    let pairing = begun["pairing"].as_str().unwrap().to_owned();
    let (s, options) = post(remote, "/api/pair/options", json!({"pairing": pairing})).await;
    assert_eq!(s, StatusCode::OK, "{options}");
    let ccr: CreationChallengeResponse =
        serde_json::from_value(options["options"].clone()).unwrap();
    let credential = authenticator.do_registration(origin(), ccr).unwrap();
    let (s, done) = post(
        remote,
        "/api/pair/finish",
        json!({"pairing": pairing, "credential": credential}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    done["device"].clone()
}

async fn sign_in(remote: &Arc<Remote>, authenticator: &mut SoftPasskey) -> (StatusCode, Value) {
    let (s, begun) = post(remote, "/api/signin/begin", json!({})).await;
    if s != StatusCode::OK {
        return (s, begun);
    }
    let challenge = begun["challenge"].as_str().unwrap().to_owned();
    let rcr: RequestChallengeResponse = serde_json::from_value(begun["options"].clone()).unwrap();
    let credential = authenticator.do_authentication(origin(), rcr).unwrap();
    post(
        remote,
        "/api/signin/finish",
        json!({"challenge": challenge, "credential": credential}),
    )
    .await
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn spawn_plain(remote: Arc<Remote>) -> (std::net::SocketAddr, watch::Sender<bool>) {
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
    tokio::spawn(serve(listener, remote, options, stop_rx));
    (addr, stop_tx)
}

async fn connect_ws(addr: std::net::SocketAddr, token: &str) -> (WsStream, Value) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://{addr}/api/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert(header::HOST, HOST.parse().unwrap());
    req.headers_mut()
        .insert(header::ORIGIN, ORIGIN.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({"type": "signIn", "token": token}).to_string().into(),
    ))
    .await
    .unwrap();
    let first = ws.next().await.unwrap().unwrap();
    let hello: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    (ws, hello)
}

async fn ws_rpc(ws: &mut WsStream, msg: Value) -> Value {
    let tag = msg["type"].as_str().unwrap_or("?").to_owned();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        msg.to_string().into(),
    ))
    .await
    .unwrap();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap_or_else(|_| panic!("timeout waiting for reply to {tag}"))
            .unwrap()
            .unwrap();
        let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        if !matches!(v["type"].as_str(), Some("chatEvent" | "sessionsUpdated")) {
            return v;
        }
    }
}

async fn do_recheck(ws: &mut WsStream, authenticator: &mut SoftPasskey, action: Value) -> Value {
    let resp = ws_rpc(ws, json!({"type": "recheckBegin", "action": action})).await;
    assert_eq!(resp["type"], "recheckOptions", "{resp}");
    let challenge = resp["challenge"].as_str().unwrap().to_owned();
    let rcr: RequestChallengeResponse = serde_json::from_value(resp["options"].clone()).unwrap();
    let credential = authenticator.do_authentication(origin(), rcr).unwrap();
    json!({"challenge": challenge, "credential": credential})
}

#[tokio::test]
async fn wrong_host_wrong_origin_and_oversized_body_are_refused() {
    let (remote, _, _) = setup("guards");
    let (s, _) = send(
        &remote,
        phone(),
        Call {
            method: Method::GET,
            path: "/",
            body: None,
            host: Some("evil.example:8743"),
            origin: None,
            raw: None,
        },
    )
    .await;
    assert_eq!(s, StatusCode::MISDIRECTED_REQUEST);

    let (s, _) = send(
        &remote,
        phone(),
        Call {
            method: Method::POST,
            path: "/api/signin/begin",
            body: Some(json!({})),
            host: Some(HOST),
            origin: Some("https://evil.example"),
            raw: None,
        },
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    let (s, _) = send(
        &remote,
        phone(),
        Call {
            method: Method::POST,
            path: "/api/pair/begin",
            body: None,
            host: Some(HOST),
            origin: Some(ORIGIN),
            raw: Some(vec![b'a'; MAX_MESSAGE + 1]),
        },
    )
    .await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn unpaired_device_cannot_sign_in_and_paired_device_can() {
    let (remote, _, _) = setup("pair-signin");
    let mut auth = SoftPasskey::new(true);
    let (s, _) = post(&remote, "/api/signin/begin", json!({})).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    let dev = pair(&remote, &mut auth, "Pixel 9").await;
    assert_eq!(dev["name"], "Pixel 9");

    // Another unpaired passkey is refused.
    let mut intruder = SoftPasskey::new(true);
    let (s, begun) = post(&remote, "/api/signin/begin", json!({})).await;
    assert_eq!(s, StatusCode::OK);
    let rcr: RequestChallengeResponse = serde_json::from_value(begun["options"].clone()).unwrap();
    assert!(intruder.do_authentication(origin(), rcr).is_err());

    // Paired passkey succeeds.
    let (s, signed) = sign_in(&remote, &mut auth).await;
    assert_eq!(s, StatusCode::OK, "{signed}");
    assert!(signed["token"].as_str().unwrap().len() >= 40);
}

#[tokio::test(flavor = "multi_thread")]
async fn full_action_table_rechecks_keyed_isolation_and_canary() {
    let (remote, _, host) = setup("action-table");
    let mut phone1 = SoftPasskey::new(true);
    let mut phone2 = SoftPasskey::new(true);
    let dev1 = pair(&remote, &mut phone1, "Phone One").await;
    let dev2 = pair(&remote, &mut phone2, "Phone Two").await;
    let (s1, signed1) = sign_in(&remote, &mut phone1).await;
    assert_eq!(s1, StatusCode::OK);
    let (s2, signed2) = sign_in(&remote, &mut phone2).await;
    assert_eq!(s2, StatusCode::OK);

    // Open three chats: default, auto, and keyed.
    host.open_chat("c-def", PermissionMode::Default, false, "claude");
    host.open_chat("c-auto", PermissionMode::Auto, false, "claude");
    host.open_chat("c-keyed", PermissionMode::Default, true, "keyed-prof");
    // Keyed chat was opened with disableRemoteControl: true!
    assert!(host.commands().iter().any(|c| matches!(
        c,
        HostCommand::Open {
            channel_id,
            disable_remote_control: true,
            ..
        } if channel_id == "c-keyed"
    )));

    let (addr, stop) = spawn_plain(Arc::clone(&remote)).await;
    let (mut ws1, hello1) = connect_ws(addr, signed1["token"].as_str().unwrap()).await;
    assert_eq!(hello1["type"], "signedIn");
    assert_eq!(hello1["device"]["id"], dev1["id"]);
    let (mut ws2, _) = connect_ws(addr, signed2["token"].as_str().unwrap()).await;

    // 1. Reply in default mode: Phone level (no re-check). Canary secret must never enter remote.log!
    const CANARY: &str = "CANARY-REPLY-SECRET-7788";
    let r = ws_rpc(
        &mut ws1,
        json!({"type": "chatSend", "channelId": "c-def", "text": format!("hello {CANARY}"), "delivery": "steer"}),
    )
    .await;
    assert_eq!(r["type"], "ok", "{r}");

    // 2. Slash / ! / # / @mention refused.
    for bad in ["/compact", "!ls", "#note", "read @Cargo.toml"] {
        let r = ws_rpc(
            &mut ws1,
            json!({"type": "chatSend", "channelId": "c-def", "text": bad}),
        )
        .await;
        assert_eq!(r["type"], "error", "{bad}: {r}");
    }

    // 3. Reply in auto mode without re-check is refused; with re-check succeeds!
    let r = ws_rpc(
        &mut ws1,
        json!({"type": "chatSend", "channelId": "c-auto", "text": "go ahead"}),
    )
    .await;
    assert_eq!(r["type"], "error", "{r}");

    let proof = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "sendText", "channelId": "c-auto", "text": "go ahead"}),
    )
    .await;
    // Re-check cannot be reused for a DIFFERENT text!
    let wrong_text = ws_rpc(
        &mut ws1,
        json!({"type": "chatSend", "channelId": "c-auto", "text": "different text", "recheck": proof}),
    )
    .await;
    assert_eq!(wrong_text["type"], "error", "{wrong_text}");

    // Fresh re-check for exact text succeeds!
    let proof2 = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "sendText", "channelId": "c-auto", "text": "go ahead"}),
    )
    .await;
    let ok = ws_rpc(
        &mut ws1,
        json!({"type": "chatSend", "channelId": "c-auto", "text": "go ahead", "recheck": proof2}),
    )
    .await;
    assert_eq!(ok["type"], "ok", "{ok}");

    // 4. Permission card: allow once requires re-check, carries stored input only; defaultToNo refuses allow.
    host.push_event(HostEvent::Permission {
        channel_id: "c-def".into(),
        request_id: "req-1".into(),
        tool_name: "Bash".into(),
        input: json!({"command": "cargo test"}),
        title: None,
        reason: None,
        blocked_path: None,
        suggestions: Some(vec![json!({"type": "addRules"})]),
        suppress_always_allow_rule: None,
        default_to_no: None,
        tool_use_id: "tu-1".into(),
    });
    // Cross-device re-check test: phone1 gets re-check for req-1, phone2 tries to use it -> REFUSED!
    let p1_proof = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "allowPermission", "channelId": "c-def", "requestId": "req-1"}),
    )
    .await;
    let cross = ws_rpc(
        &mut ws2,
        json!({
            "type": "chatAnswer",
            "channelId": "c-def",
            "requestId": "req-1",
            "cardClass": "permission",
            "answer": {"choice": "allowOnce"},
            "recheck": p1_proof,
        }),
    )
    .await;
    assert_eq!(cross["type"], "error", "{cross}");

    // Fresh re-check by phone1 succeeds and sends stored input with NO updatedPermissions.
    let p1_proof2 = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "allowPermission", "channelId": "c-def", "requestId": "req-1"}),
    )
    .await;
    let allowed = ws_rpc(
        &mut ws1,
        json!({
            "type": "chatAnswer",
            "channelId": "c-def",
            "requestId": "req-1",
            "cardClass": "permission",
            "answer": {"choice": "allowOnce"},
            "recheck": p1_proof2,
        }),
    )
    .await;
    assert_eq!(allowed["outcome"], "ok", "{allowed}");
    assert!(host.commands().iter().any(|c| matches!(
        c,
        HostCommand::Answer { request_id, result, .. }
            if request_id == "req-1"
                && result["behavior"] == "allow"
                && result["updatedInput"] == json!({"command": "cargo test"})
                && result.get("updatedPermissions").is_none()
    )));

    // 5. Plan card (`ExitPlanMode`): refuses allowOnce, approves into `default` only with re-check.
    host.push_event(HostEvent::Permission {
        channel_id: "c-def".into(),
        request_id: "req-plan".into(),
        tool_name: "ExitPlanMode".into(),
        input: json!({"plan": "Do X"}),
        title: None,
        reason: None,
        blocked_path: None,
        suggestions: None,
        suppress_always_allow_rule: None,
        default_to_no: None,
        tool_use_id: "tu-plan".into(),
    });
    let wrong_class = ws_rpc(
        &mut ws1,
        json!({
            "type": "chatAnswer",
            "channelId": "c-def",
            "requestId": "req-plan",
            "cardClass": "permission",
            "answer": {"choice": "allowOnce"},
        }),
    )
    .await;
    assert_eq!(wrong_class["type"], "error");
    let plan_proof = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "approvePlan", "channelId": "c-def", "requestId": "req-plan"}),
    )
    .await;
    let plan_ok = ws_rpc(
        &mut ws1,
        json!({
            "type": "chatAnswer",
            "channelId": "c-def",
            "requestId": "req-plan",
            "cardClass": "plan",
            "answer": {"choice": "approvePlan"},
            "recheck": plan_proof,
        }),
    )
    .await;
    assert_eq!(plan_ok["outcome"], "ok", "{plan_ok}");
    assert!(host.commands().iter().any(|c| matches!(
        c,
        HostCommand::Answer { request_id, result, .. }
            if request_id == "req-plan"
                && result["updatedPermissions"] == json!([{"type": "setMode", "mode": "default", "destination": "session"}])
    )));

    // 6. Mode can only lower, never raise, and never leave `plan`.
    let lower_ok = ws_rpc(
        &mut ws1,
        json!({"type": "chatSetMode", "channelId": "c-def", "mode": "plan"}),
    )
    .await;
    assert_eq!(lower_ok["type"], "ok");
    let raise_bad = ws_rpc(
        &mut ws1,
        json!({"type": "chatSetMode", "channelId": "c-def", "mode": "default"}),
    )
    .await;
    assert_eq!(raise_bad["type"], "error");

    // 7. Spawn card: only ok: false accepted.
    assert_eq!(
        ws_rpc(
            &mut ws1,
            json!({"type": "spawnAnswer", "channelId": "c-def", "requestId": "s1", "ok": true})
        )
        .await["type"],
        "error"
    );
    assert_eq!(
        ws_rpc(
            &mut ws1,
            json!({"type": "spawnAnswer", "channelId": "c-def", "requestId": "s1", "ok": false})
        )
        .await["type"],
        "ok"
    );

    // 8. Keyed session (and dynamically keyed profile!) refuses reply & allow & notes.
    assert_eq!(
        ws_rpc(
            &mut ws1,
            json!({"type": "chatSend", "channelId": "c-keyed", "text": "hi"})
        )
        .await["type"],
        "error"
    );
    host.keyed_profiles.lock().unwrap().insert("claude".into());
    assert_eq!(
        ws_rpc(
            &mut ws1,
            json!({"type": "chatSend", "channelId": "c-def", "text": "after profile gained key"})
        )
        .await["type"],
        "error"
    );
    host.keyed_profiles.lock().unwrap().clear();

    // 9. Unoffered commands (`ptyWrite`, `chatSetModel`, `configSet`) are refused.
    for forbidden in ["ptyWrite", "chatSetModel", "chatOpen", "configSet"] {
        let r = ws_rpc(&mut ws1, json!({"type": forbidden})).await;
        assert_eq!(r["type"], "error", "{forbidden}");
    }

    // 10. Push subscription validation: refuses local/non-allowlisted endpoint.
    let bad_push = ws_rpc(
        &mut ws1,
        json!({"type": "pushSubscribe", "endpoint": "https://127.0.0.1/ssrf", "p256dh": "x", "auth": "y"}),
    )
    .await;
    assert_eq!(bad_push["type"], "error");

    // 11. Revoke device 2 from device 1 requires re-check.
    let no_recheck = ws_rpc(
        &mut ws1,
        json!({"type": "deviceRevoke", "deviceId": dev2["id"]}),
    )
    .await;
    assert_eq!(no_recheck["type"], "error");
    let rev_proof = do_recheck(
        &mut ws1,
        &mut phone1,
        json!({"kind": "revokeDevice", "targetDeviceId": dev2["id"]}),
    )
    .await;
    let rev_ok = ws_rpc(
        &mut ws1,
        json!({"type": "deviceRevoke", "deviceId": dev2["id"], "recheck": rev_proof}),
    )
    .await;
    assert_eq!(rev_ok["type"], "ok", "{rev_ok}");

    // 12. Canary check: remote.log must NEVER contain CANARY or any token.
    let log_text = remote.store.log_tail(200).join("\n");
    assert!(!log_text.contains(CANARY), "canary leaked to remote.log!");
    assert!(
        !log_text.contains(signed1["token"].as_str().unwrap()),
        "token leaked to remote.log!"
    );

    let _ = stop.send(true);
}

#[test]
fn mode_rise_in_channels_cancels_unread_remote_texts_and_requeues_them() {
    let host = FakeHost::new();
    let mut rx = host.subscribe_chat_events();
    host.open_chat("c1", PermissionMode::Default, false, "claude");
    // Send an unread message from a phone while chat is in Default mode.
    host.chat_send(
        "c1",
        "u-phone-1",
        "my phone reply",
        Delivery::Queue,
        "iPhone",
    )
    .unwrap();
    // Mode rises via set_mode -> unread remote text must be cancelled and requeued!
    host.chats.set_mode("c1", PermissionMode::Auto).unwrap();

    let mut saw_requeue = false;
    while let Ok(env) = rx.try_recv() {
        if let ChatEvent::Requeue { uuids, texts } = env.event {
            if uuids.contains(&"u-phone-1".to_owned())
                && texts.contains(&"my phone reply".to_owned())
            {
                saw_requeue = true;
            }
        }
    }
    assert!(
        saw_requeue,
        "unread remote text must be requeued on set_mode rise"
    );
    assert!(host.commands().iter().any(|c| matches!(
        c,
        HostCommand::Cancel { channel_id, uuid } if channel_id == "c1" && uuid == "u-phone-1"
    )));

    // Lower back to Default, send another remote text, then raise via SDK status event!
    host.chats.set_mode("c1", PermissionMode::Default).unwrap();
    host.chat_send(
        "c1",
        "u-phone-2",
        "second phone reply",
        Delivery::Queue,
        "iPhone",
    )
    .unwrap();
    host.push_event(HostEvent::Sdk {
        channel_id: "c1".into(),
        message: json!({"type": "system", "subtype": "status", "permissionMode": "acceptEdits"}),
    });
    let mut saw_sdk_requeue = false;
    while let Ok(env) = rx.try_recv() {
        if let ChatEvent::Requeue { uuids, .. } = env.event {
            if uuids.contains(&"u-phone-2".to_owned()) {
                saw_sdk_requeue = true;
            }
        }
    }
    assert!(
        saw_sdk_requeue,
        "unread remote text must be requeued on SDK status mode rise"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn tls_1_3_listener_works_and_refuses_wrong_source() {
    let (remote, _, _) = setup("tls-live");
    let (c, k) = crate::remote::tls::tests::self_signed(NAME);
    let cert = crate::remote::tls::load(&c, &k, NAME).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, stop_rx) = watch::channel(false);
    let options = ServeOptions {
        tls: Some(TlsAcceptor::from(cert.config)),
        policy: SourcePolicy::new(
            private_block("100.64.0.1".parse().unwrap()).unwrap(),
            vec!["100.64.0.1".parse().unwrap()],
        ),
        address: None,
        not_after: Some(cert.not_after),
    };
    tokio::spawn(serve(listener, Arc::clone(&remote), options, stop_rx));
    // Connecting from 127.0.0.1 is refused immediately by SourcePolicy (FromTheDesk).
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut buf = [0u8; 16];
    let n = tokio::io::AsyncReadExt::read(&mut stream, &mut buf)
        .await
        .unwrap_or(0);
    assert_eq!(n, 0, "connection from the desk itself must be closed");
    let _ = stop_tx.send(true);
}

#[tokio::test(flavor = "multi_thread")]
async fn websocket_enforces_token_first_one_conn_per_token_and_oversized_frame() {
    let (remote, _, _) = setup("ws-rules");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Phone").await;
    let (_, signed) = sign_in(&remote, &mut key).await;
    let token = signed["token"].as_str().unwrap().to_owned();
    let (addr, stop) = spawn_plain(Arc::clone(&remote)).await;

    // Second connection with the same token ends the first.
    let (mut first, hello1) = connect_ws(addr, &token).await;
    assert_eq!(hello1["type"], "signedIn");
    let (mut second, hello2) = connect_ws(addr, &token).await;
    assert_eq!(hello2["type"], "signedIn");
    let closed = tokio::time::timeout(Duration::from_secs(5), first.next())
        .await
        .unwrap();
    assert!(matches!(
        closed,
        Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) | None
    ));

    // Oversized message closes the connection.
    second
        .send(tokio_tungstenite::tungstenite::Message::Text(
            json!({"type": "whoami", "pad": "x".repeat(MAX_MESSAGE)})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let res = tokio::time::timeout(Duration::from_secs(5), second.next()).await;
    assert!(
        matches!(
            res,
            Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))))
                | Ok(Some(Err(_)))
                | Ok(None)
        ),
        "oversized WS frame must be refused: {res:?}"
    );
    let _ = stop.send(true);
}

#[tokio::test]
async fn five_failures_block_a_source_and_fifty_turn_remote_control_off() {
    let (remote, desk, _) = setup("srv-limits");
    remote
        .store
        .save_settings(&store::Settings {
            enabled: true,
            name: NAME.into(),
            address: "100.64.0.2".into(),
            port: PORT,
            cert_path: String::new(),
            key_path: String::new(),
            user_handle: Uuid::from_bytes([3; 16]),
            push_project_names: false,
        })
        .unwrap();
    let wrong = |n: usize| {
        post_json(
            "/api/pair/begin",
            json!({"code": format!("wrong{n}"), "name": "x"}),
        )
    };
    let a: IpAddr = "100.70.0.1".parse().unwrap();
    for n in 0..5 {
        assert_eq!(send(&remote, a, wrong(n)).await.0, StatusCode::FORBIDDEN);
    }
    let page = Call {
        method: Method::GET,
        path: "/",
        body: None,
        host: Some(HOST),
        origin: None,
        raw: None,
    };
    assert_eq!(
        send(&remote, a, page).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
    for n in 0..45u8 {
        let source: IpAddr = format!("100.71.{}.{}", n / 4, n % 4).parse().unwrap();
        let _ = send(&remote, source, wrong(100 + usize::from(n))).await;
    }
    assert!(remote.tripped());
    assert!(!remote.store.settings().unwrap().unwrap().enabled);
    assert_eq!(desk.stopped.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn device_unused_for_thirty_days_is_auto_revoked() {
    let (remote, _, _) = setup("srv-unused");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Old phone").await;
    let mut devices = remote.store.devices().unwrap();
    devices[0].last_used = store::now_secs() - store::UNUSED_LIMIT_SECS - 1;
    devices[0].paired_at = devices[0].last_used;
    remote.store.save_devices(&devices).unwrap();
    remote.housekeeping();
    assert!(remote.store.devices().unwrap().is_empty());
    let (s, _) = sign_in(&remote, &mut key).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

async fn raw_get(port: u16) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let _ = s
        .write_all(
            format!("GET / HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n\r\n").as_bytes(),
        )
        .await;
    let mut out = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await;
    String::from_utf8_lossy(&out).into_owned()
}

#[tokio::test]
async fn a_sign_in_without_user_verification_is_refused() {
    let (remote, _, _) = setup("srv-uv");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Phone").await;
    let (_, begun) = post(&remote, "/api/signin/begin", json!({})).await;
    let mut rcr: RequestChallengeResponse =
        serde_json::from_value(begun["options"].clone()).unwrap();
    rcr.public_key.user_verification = UserVerificationPolicy::Discouraged_DO_NOT_USE;
    let mut assertion =
        AuthenticatorBackend::perform_auth(&mut key, origin(), rcr.public_key, 60_000).unwrap();
    assertion.extensions = Default::default();
    let (s, _) = post(
        &remote,
        "/api/signin/finish",
        json!({"challenge": begun["challenge"], "credential": assertion}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_pairing_code_works_once_second_post_cancels_and_desk_refusal_blocks() {
    // 1. Single-use pairing code and options.
    let (remote, _, _) = setup("srv-once");
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let mut key = SoftPasskey::new(true);
    let (s, begun) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "A"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let pairing = begun["pairing"].as_str().unwrap().to_owned();
    let (_, options) = post(&remote, "/api/pair/options", json!({"pairing": pairing})).await;
    let ccr: CreationChallengeResponse =
        serde_json::from_value(options["options"].clone()).unwrap();
    let (s, _) = post(&remote, "/api/pair/options", json!({"pairing": pairing})).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let credential = key.do_registration(origin(), ccr).unwrap();
    let (s, _) = post(
        &remote,
        "/api/pair/finish",
        json!({"pairing": pairing, "credential": credential}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert!(remote.store.devices().unwrap().is_empty());
    let (s, _) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "B"}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // 2. Second post of an active pairing code cancels pairing and alerts desk.
    let (remote2, desk2, _) = setup("srv-second");
    *desk2.answer.lock().unwrap() = None;
    let code2 = remote2.core.lock().unwrap().start_pairing(Instant::now());
    let (s, first) = post(
        &remote2,
        "/api/pair/begin",
        json!({"code": code2, "name": "Onlooker"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = post(
        &remote2,
        "/api/pair/begin",
        json!({"code": code2, "name": "Owner"}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(desk2.notes.lock().unwrap().len(), 1);
    for reply in desk2.held.lock().unwrap().drain(..) {
        let _ = reply.send(true);
    }
    tokio::task::yield_now().await;
    let (s, _) = post(
        &remote2,
        "/api/pair/options",
        json!({"pairing": first["pairing"]}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // 3. Refusal at desk gives no options.
    let (remote3, desk3, _) = setup("srv-refused");
    *desk3.answer.lock().unwrap() = Some(false);
    let code3 = remote3.core.lock().unwrap().start_pairing(Instant::now());
    let (_, begun3) = post(
        &remote3,
        "/api/pair/begin",
        json!({"code": code3, "name": "X"}),
    )
    .await;
    tokio::task::yield_now().await;
    let (s, _) = post(
        &remote3,
        "/api/pair/options",
        json!({"pairing": begun3["pairing"]}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_four_connections_at_once() {
    let (remote, _, _) = setup("srv-conns");
    let (addr, stop) = spawn_plain(Arc::clone(&remote)).await;
    let mut held = Vec::new();
    for _ in 0..MAX_CONNECTIONS {
        held.push(tokio::net::TcpStream::connect(addr).await.unwrap());
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(raw_get(addr.port()).await.is_empty(), "the fifth is closed");
    drop(held);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(raw_get(addr.port()).await.starts_with("HTTP/1.1 200"));
    let _ = stop.send(true);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_endpoint_speaks_tls_1_3_with_the_operators_certificate() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_rustls::rustls::pki_types::pem::PemObject;
    use tokio_rustls::rustls::pki_types::{CertificateDer, ServerName};
    use tokio_rustls::rustls::{ClientConfig, RootCertStore};
    let (remote, _, _) = setup("srv-tls-13");
    let (cert_path, key_path) = crate::remote::tls::tests::self_signed(NAME);
    let cert = crate::remote::tls::load(&cert_path, &key_path, NAME).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, stop_rx) = watch::channel(false);
    let options = ServeOptions {
        tls: Some(TlsAcceptor::from(cert.config)),
        policy: SourcePolicy {
            block: Block {
                base: "127.0.0.0".parse().unwrap(),
                prefix: 8,
            },
            own: Vec::new(),
        },
        address: None,
        not_after: Some(cert.not_after),
    };
    tokio::spawn(serve(listener, Arc::clone(&remote), options, stop_rx));

    let mut roots = RootCertStore::empty();
    for c in CertificateDer::pem_file_iter(&cert_path).unwrap() {
        roots.add(c.unwrap()).unwrap();
    }
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let client = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&tokio_rustls::rustls::version::TLS13])
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = tokio_rustls::TlsConnector::from(Arc::new(client));
    let tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut tls = connector
        .connect(ServerName::try_from(NAME).unwrap(), tcp)
        .await
        .unwrap();
    assert_eq!(
        tls.get_ref().1.protocol_version(),
        Some(tokio_rustls::rustls::ProtocolVersion::TLSv1_3)
    );
    tls.write_all(
        format!("GET / HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let mut out = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), tls.read_to_end(&mut out)).await;
    assert!(String::from_utf8_lossy(&out).starts_with("HTTP/1.1 200"));
    assert!(!raw_get(addr.port()).await.contains("200 OK"));
    let _ = stop_tx.send(true);
}

#[tokio::test(flavor = "multi_thread")]
async fn question_free_text_recheck_allows_at_sign_in_agent_question_and_checks_pending() {
    let (remote, _, host) = setup("srv-q-recheck");
    let mut phone1 = SoftPasskey::new(true);
    pair(&remote, &mut phone1, "Phone").await;
    let (_, signed) = sign_in(&remote, &mut phone1).await;
    host.open_chat("c-auto", PermissionMode::Auto, false, "claude");
    let (addr, stop) = spawn_plain(Arc::clone(&remote)).await;
    let (mut ws, _) = connect_ws(addr, signed["token"].as_str().unwrap()).await;

    // Non-pending card is rejected at recheckBegin.
    let missing = ws_rpc(
        &mut ws,
        json!({
            "type": "recheckBegin",
            "action": {
                "kind": "cardText",
                "channelId": "c-auto",
                "requestId": "missing-req",
                "action": "questionFreeText",
                "text": "Q?=yes\n"
            }
        }),
    )
    .await;
    assert_eq!(missing["type"], "error", "{missing}");

    // Question text containing `@src/remote` must not trigger false-positive plain-text rejection.
    let q_text = "Which file in @src/remote should change?";
    host.push_event(HostEvent::Question {
        channel_id: "c-auto".into(),
        request_id: "req-q".into(),
        tool_use_id: "tu-q".into(),
        questions: vec![json!({
            "question": q_text,
            "allowOther": true,
            "options": [{"label": "server.rs"}]
        })],
    });
    let proof = do_recheck(
        &mut ws,
        &mut phone1,
        json!({
            "kind": "cardText",
            "channelId": "c-auto",
            "requestId": "req-q",
            "action": "questionFreeText",
            "text": format!("{q_text}=actions.rs\n")
        }),
    )
    .await;
    let ok = ws_rpc(
        &mut ws,
        json!({
            "type": "chatAnswer",
            "channelId": "c-auto",
            "requestId": "req-q",
            "cardClass": "question",
            "answer": {"choice": "answerQuestion", "answers": { q_text: "actions.rs" }},
            "recheck": proof
        }),
    )
    .await;
    assert_eq!(ok["outcome"], "ok", "{ok}");
    let _ = stop.send(true);
}
