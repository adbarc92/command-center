//! The endpoint end to end: its routes driven directly, and a real listener on loopback for the
//! WebSocket and TLS. Passkeys come from a software authenticator.

use super::*;
use crate::remote::net::{private_block, Block};
use crate::remote::perms;
use axum::body::Body;
use axum::http::Request as HttpRequest;
use futures_util::{SinkExt, StreamExt};
use tower::ServiceExt;
use webauthn_authenticator_rs::softpasskey::SoftPasskey;
use webauthn_authenticator_rs::{AuthenticatorBackend, WebauthnAuthenticator};
use webauthn_rs::prelude::{CreationChallengeResponse, RequestChallengeResponse};
use webauthn_rs_proto::{AllowCredentials, UserVerificationPolicy};

const NAME: &str = "desk.example.ts.net";
const PORT: u16 = 8743;
const ORIGIN: &str = "https://desk.example.ts.net:8743";
const HOST: &str = "desk.example.ts.net:8743";

#[derive(Default)]
struct FakeDesk {
    /// How the desk answers "Pair?"; `None` leaves the question open.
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

fn origin() -> Url {
    Url::parse(ORIGIN).unwrap()
}

fn setup(tag: &str) -> (Arc<Remote>, Arc<FakeDesk>) {
    let store = Store::open(perms::tmp_dir(tag).join("remote")).unwrap();
    let desk = Arc::new(FakeDesk::default());
    *desk.answer.lock().unwrap() = Some(true);
    let endpoint = Endpoint {
        name: NAME.into(),
        port: PORT,
    };
    let remote = Remote::new(endpoint, store, desk.clone(), Uuid::from_bytes([3; 16])).unwrap();
    (Arc::new(remote), desk)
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

/// Pair `authenticator` as `name`, through the routes. The device's JSON.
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

/// Sign in with `authenticator` through the routes.
async fn sign_in(remote: &Arc<Remote>, authenticator: &mut SoftPasskey) -> (StatusCode, Value) {
    let (s, begun) = post(remote, "/api/signin/begin", json!({})).await;
    if s != StatusCode::OK {
        return (s, begun);
    }
    let rcr: RequestChallengeResponse = serde_json::from_value(begun["options"].clone()).unwrap();
    let credential = authenticator.do_authentication(origin(), rcr).unwrap();
    post(
        remote,
        "/api/signin/finish",
        json!({"challenge": begun["challenge"], "credential": credential}),
    )
    .await
}

#[tokio::test]
async fn passkey_registration_and_sign_in_with_a_software_authenticator() {
    let (remote, desk) = setup("srv-pair");
    let mut phone_key = SoftPasskey::new(true);
    let device = pair(&remote, &mut phone_key, "Test phone").await;
    assert_eq!(device["name"], "Test phone");
    assert_eq!(desk.asked.lock().unwrap()[0].0, "Test phone");
    assert_eq!(desk.asked.lock().unwrap()[0].1.len(), 6);
    let devices = remote.store.devices().unwrap();
    assert_eq!(devices.len(), 1);
    assert!(!devices[0].synced, "a software key is not backup-eligible");
    // The flags are read from where this webauthn-rs version keeps them.
    let stored = serde_json::to_value(&devices[0].passkey).unwrap();
    assert!(stored["cred"]["backup_eligible"].is_boolean(), "{stored}");
    assert!(stored["cred"]["backup_state"].is_boolean(), "{stored}");
    let (s, signed) = sign_in(&remote, &mut phone_key).await;
    assert_eq!(s, StatusCode::OK, "{signed}");
    let token = signed["token"].as_str().unwrap();
    assert_eq!(token.len(), 43, "256 bits, base64url");
    assert_eq!(signed["idleSeconds"], 900);
    assert_eq!(signed["maxSeconds"], 43200);
    // The log never holds the token.
    let log = std::fs::read_to_string(remote.store.dir().join(store::LOG)).unwrap();
    assert!(!log.contains(token));
    assert!(log.contains("signed in"));
}

#[test]
fn the_relying_party_is_the_endpoint_name() {
    let (remote, _) = setup("srv-rp");
    let (ccr, _) = remote
        .webauthn
        .start_passkey_registration(Uuid::from_bytes([1; 16]), "u", "u", None)
        .unwrap();
    assert_eq!(ccr.public_key.rp.id, NAME);
    assert_eq!(ccr.public_key.rp.name, RP_NAME);
    let uv = ccr
        .public_key
        .authenticator_selection
        .unwrap()
        .user_verification;
    assert_eq!(uv, UserVerificationPolicy::Required);
}

#[tokio::test]
async fn an_unpaired_device_is_refused() {
    let (remote, _) = setup("srv-unpaired");
    // Nobody paired: no challenge at all.
    let mut stranger = SoftPasskey::new(true);
    let (s, _) = sign_in(&remote, &mut stranger).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    // One phone paired: another authenticator cannot sign in.
    let mut owner = SoftPasskey::new(true);
    pair(&remote, &mut owner, "Owner").await;
    let (s, begun) = post(&remote, "/api/signin/begin", json!({})).await;
    assert_eq!(s, StatusCode::OK);
    let rcr: RequestChallengeResponse = serde_json::from_value(begun["options"].clone()).unwrap();
    // The stranger has no credential in the allow list; it answers with its own key anyway.
    let mut stranger_ccr = remote
        .webauthn
        .start_passkey_registration(Uuid::from_bytes([9; 16]), "s", "s", None)
        .unwrap()
        .0;
    stranger_ccr.public_key.rp.id = NAME.into();
    let reg = stranger.do_registration(origin(), stranger_ccr).unwrap();
    let mut rcr2 = rcr.clone();
    rcr2.public_key.allow_credentials = vec![AllowCredentials {
        type_: "public-key".into(),
        id: reg.raw_id.clone(),
        transports: None,
    }];
    let forged = stranger.do_authentication(origin(), rcr2).unwrap();
    let (s, _) = post(
        &remote,
        "/api/signin/finish",
        json!({"challenge": begun["challenge"], "credential": forged}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    // The challenge was used up by that attempt: the owner cannot reuse it.
    let assertion = owner.do_authentication(origin(), rcr).unwrap();
    let (s, _) = post(
        &remote,
        "/api/signin/finish",
        json!({"challenge": begun["challenge"], "credential": assertion}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "a challenge is single use");
}

#[tokio::test]
async fn a_sign_in_without_user_verification_is_refused() {
    let (remote, _) = setup("srv-uv");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Phone").await;
    let (_, begun) = post(&remote, "/api/signin/begin", json!({})).await;
    let mut rcr: RequestChallengeResponse =
        serde_json::from_value(begun["options"].clone()).unwrap();
    // A page that asks the authenticator not to verify the user.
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
async fn a_revoked_device_cannot_sign_in() {
    let (remote, _) = setup("srv-revoked");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Phone").await;
    let (_, begun) = post(&remote, "/api/signin/begin", json!({})).await;
    remote.store.save_devices(&[]).unwrap();
    let rcr: RequestChallengeResponse = serde_json::from_value(begun["options"].clone()).unwrap();
    let assertion = key.do_authentication(origin(), rcr).unwrap();
    let (s, _) = post(
        &remote,
        "/api/signin/finish",
        json!({"challenge": begun["challenge"], "credential": assertion}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_wrong_host_or_origin_is_refused() {
    let (remote, _) = setup("srv-host");
    let page = |host, origin| Call {
        method: Method::GET,
        path: "/",
        body: None,
        host,
        origin,
        raw: None,
    };
    assert_eq!(
        send(&remote, phone(), page(Some(HOST), None)).await.0,
        StatusCode::OK
    );
    assert_eq!(
        send(&remote, phone(), page(Some("100.64.0.1:8743"), None))
            .await
            .0,
        StatusCode::MISDIRECTED_REQUEST
    );
    assert_eq!(
        send(&remote, phone(), page(Some("evil.example:8743"), None))
            .await
            .0,
        StatusCode::MISDIRECTED_REQUEST
    );
    assert_eq!(
        send(&remote, phone(), page(None, None)).await.0,
        StatusCode::MISDIRECTED_REQUEST
    );
    assert_eq!(
        send(
            &remote,
            phone(),
            page(Some(HOST), Some("https://evil.example"))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    // The API needs the endpoint's own Origin.
    let mut call = post_json("/api/signin/begin", json!({}));
    call.origin = None;
    assert_eq!(send(&remote, phone(), call).await.0, StatusCode::FORBIDDEN);
    let mut call = post_json("/api/signin/begin", json!({}));
    call.origin = Some("https://desk.example.ts.net");
    assert_eq!(send(&remote, phone(), call).await.0, StatusCode::FORBIDDEN);
    let mut call = post_json("/api/signin/begin", json!({}));
    call.host = Some("desk.example.ts.net.evil.example:8743");
    assert_eq!(
        send(&remote, phone(), call).await.0,
        StatusCode::MISDIRECTED_REQUEST
    );
    // The page itself carries the strict CSP and no CORS.
    let res = app(Arc::clone(&remote), phone())
        .oneshot(
            HttpRequest::builder()
                .uri("/")
                .header(header::HOST, HOST)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let csp = res.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(csp.contains("default-src 'none'"), "{csp}");
    assert!(
        csp.contains("connect-src 'self' wss://desk.example.ts.net:8743"),
        "{csp}"
    );
    assert!(!res
        .headers()
        .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
}

#[tokio::test]
async fn an_oversized_message_is_refused() {
    let (remote, _) = setup("srv-size");
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let name = "n".repeat(MAX_MESSAGE);
    let body = json!({"code": code, "name": name}).to_string().into_bytes();
    assert!(body.len() > MAX_MESSAGE);
    let mut call = post_json("/api/pair/begin", Value::Null);
    call.raw = Some(body);
    assert_eq!(
        send(&remote, phone(), call).await.0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    // Without a Content-Length the body limit still holds.
    let req = HttpRequest::builder()
        .method(Method::POST)
        .uri("/api/pair/begin")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from_stream(futures_util::stream::once(async move {
            Ok::<_, std::io::Error>(
                json!({"code": "x", "name": "n".repeat(MAX_MESSAGE)}).to_string(),
            )
        })))
        .unwrap();
    let res = app(Arc::clone(&remote), phone())
        .oneshot(req)
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn a_pairing_code_works_once() {
    let (remote, _) = setup("srv-once");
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
    // Options are given once.
    let (s, _) = post(&remote, "/api/pair/options", json!({"pairing": pairing})).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let credential = key.do_registration(origin(), ccr).unwrap();
    let (s, _) = post(
        &remote,
        "/api/pair/finish",
        json!({"pairing": pairing, "credential": credential}),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::FORBIDDEN,
        "the second options request ended the pairing"
    );
    assert!(remote.store.devices().unwrap().is_empty());
    // And the code is spent.
    let (s, _) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "B"}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    // A clean pairing, then the same code again.
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "C").await;
    let (s, _) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "D"}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(remote.store.devices().unwrap().len(), 1);
}

#[tokio::test]
async fn a_second_post_of_a_pairing_code_cancels_the_pairing_and_tells_the_desk() {
    let (remote, desk) = setup("srv-second");
    *desk.answer.lock().unwrap() = None;
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let (s, first) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "Onlooker"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "Owner"}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(desk.notes.lock().unwrap().len(), 1, "the desk is told");
    // Confirming the first now gives it nothing.
    for reply in desk.held.lock().unwrap().drain(..) {
        let _ = reply.send(true);
    }
    tokio::task::yield_now().await;
    let (s, _) = post(
        &remote,
        "/api/pair/options",
        json!({"pairing": first["pairing"]}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_pairing_refused_at_the_desk_gives_no_options() {
    let (remote, desk) = setup("srv-refused");
    *desk.answer.lock().unwrap() = Some(false);
    let code = remote.core.lock().unwrap().start_pairing(Instant::now());
    let (_, begun) = post(
        &remote,
        "/api/pair/begin",
        json!({"code": code, "name": "X"}),
    )
    .await;
    tokio::task::yield_now().await;
    let (s, _) = post(
        &remote,
        "/api/pair/options",
        json!({"pairing": begun["pairing"]}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn five_failures_block_a_source_and_fifty_turn_remote_control_off() {
    let (remote, desk) = setup("srv-limits");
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
    // Blocked now, even for a request that would be fine.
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
    assert_eq!(
        send(&remote, phone(), post_json("/api/signin/begin", json!({})))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    // 45 more from other sources: the 50th failure in the hour turns Remote Control off.
    for n in 0..45u8 {
        let source: IpAddr = format!("100.71.{}.{}", n / 4, n % 4).parse().unwrap();
        let _ = send(&remote, source, wrong(100 + usize::from(n))).await;
    }
    assert!(remote.tripped());
    assert!(
        !remote.store.settings().unwrap().unwrap().enabled,
        "the switch is off on disk"
    );
    assert_eq!(desk.stopped.lock().unwrap().len(), 1);
    assert!(!desk.notes.lock().unwrap().is_empty());
    let (s, _) = send(&remote, phone(), post_json("/api/signin/begin", json!({}))).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn a_device_unused_for_thirty_days_is_revoked_by_itself() {
    let (remote, _) = setup("srv-unused");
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

// ── a real listener ────────────────────────────────────────────────────────────

fn loopback_policy() -> SourcePolicy {
    // Only tests accept loopback; the app's policy refuses it (`net::SourcePolicy::check`).
    SourcePolicy {
        block: Block {
            base: "127.0.0.0".parse().unwrap(),
            prefix: 8,
        },
        own: vec![],
    }
}

async fn listen(
    remote: &Arc<Remote>,
    policy: SourcePolicy,
    tls: Option<TlsAcceptor>,
) -> (u16, watch::Sender<bool>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopped) = watch::channel(false);
    let options = ServeOptions {
        tls,
        policy,
        address: None,
        not_after: None,
    };
    tokio::spawn(serve(listener, Arc::clone(remote), options, stopped));
    (port, stop)
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn open_ws(port: u16) -> Ws {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://127.0.0.1:{port}/api/ws")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert(header::HOST, HeaderValue::from_static(HOST));
    req.headers_mut()
        .insert(header::ORIGIN, HeaderValue::from_static(ORIGIN));
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

async fn next_text(ws: &mut Ws) -> Result<Value, Option<String>> {
    use tokio_tungstenite::tungstenite::Message as M;
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(M::Text(t)))) => return Ok(serde_json::from_str(&t).unwrap()),
            Ok(Some(Ok(M::Close(frame)))) => return Err(frame.map(|f| f.reason.to_string())),
            Ok(Some(Ok(_))) => continue,
            _ => return Err(None),
        }
    }
}

async fn say(ws: &mut Ws, v: Value) {
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        v.to_string().into(),
    ))
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_websocket_signs_in_with_its_first_message_and_one_connection_per_token() {
    let (remote, _) = setup("srv-ws");
    let mut key = SoftPasskey::new(true);
    pair(&remote, &mut key, "Phone").await;
    let (_, signed) = sign_in(&remote, &mut key).await;
    let token = signed["token"].as_str().unwrap().to_owned();
    let (port, stop) = listen(&remote, loopback_policy(), None).await;

    // A missing token.
    let mut ws = open_ws(port).await;
    say(&mut ws, json!({"type": "whoami"})).await;
    assert_eq!(
        next_text(&mut ws).await.err().flatten().as_deref(),
        Some("sign in first")
    );
    // A wrong token.
    let mut ws = open_ws(port).await;
    say(&mut ws, json!({"type": "signIn", "token": "AAAA"})).await;
    assert_eq!(
        next_text(&mut ws).await.err().flatten().as_deref(),
        Some("sign in first")
    );

    // The right one: "who am I".
    let mut first = open_ws(port).await;
    say(&mut first, json!({"type": "signIn", "token": token})).await;
    assert_eq!(next_text(&mut first).await.unwrap()["type"], "signedIn");
    say(&mut first, json!({"type": "whoami"})).await;
    let me = next_text(&mut first).await.unwrap();
    assert_eq!(me["device"]["name"], "Phone");
    assert!(me["endsInSeconds"].as_u64().unwrap() > 43000);
    // Anything else is not offered in R1.
    say(&mut first, json!({"type": "chatSend", "text": "hi"})).await;
    assert_eq!(next_text(&mut first).await.unwrap()["error"], "not offered");

    // A second connection with the token ends the first.
    let mut second = open_ws(port).await;
    say(&mut second, json!({"type": "signIn", "token": token})).await;
    assert_eq!(next_text(&mut second).await.unwrap()["type"], "signedIn");
    assert_eq!(
        next_text(&mut first).await.err().flatten().as_deref(),
        Some("signed in on another connection")
    );

    // An oversized message ends the connection.
    say(
        &mut second,
        json!({"type": "whoami", "pad": "x".repeat(MAX_MESSAGE)}),
    )
    .await;
    assert!(next_text(&mut second).await.is_err());

    // Signing out ends the token.
    let mut third = open_ws(port).await;
    say(&mut third, json!({"type": "signIn", "token": token})).await;
    assert_eq!(next_text(&mut third).await.unwrap()["type"], "signedIn");
    say(&mut third, json!({"type": "signOut"})).await;
    assert!(next_text(&mut third).await.is_err());
    let mut fourth = open_ws(port).await;
    say(&mut fourth, json!({"type": "signIn", "token": token})).await;
    assert!(next_text(&mut fourth).await.is_err());
    let _ = stop.send(true);
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_from_outside_the_range_or_from_the_desk_get_nothing() {
    let (remote, _) = setup("srv-source");
    // A tailnet's block: loopback is outside it.
    let tailnet = SourcePolicy::new(
        private_block("100.64.0.1".parse().unwrap()).unwrap(),
        vec![],
    );
    let (port, stop) = listen(&remote, tailnet, None).await;
    assert!(raw_get(port).await.is_empty(), "closed without a byte");
    let _ = stop.send(true);
    // Loopback in range, but the desk's own address.
    let mut own = loopback_policy();
    own.own = vec!["127.0.0.1".parse().unwrap()];
    let (port, stop) = listen(&remote, own, None).await;
    assert!(raw_get(port).await.is_empty());
    let _ = stop.send(true);
    // In range and not the desk's: answered.
    let (port, stop) = listen(&remote, loopback_policy(), None).await;
    assert!(raw_get(port).await.starts_with("HTTP/1.1 200"));
    let _ = stop.send(true);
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

#[tokio::test(flavor = "multi_thread")]
async fn at_most_four_connections_at_once() {
    let (remote, _) = setup("srv-conns");
    let (port, stop) = listen(&remote, loopback_policy(), None).await;
    let mut held = Vec::new();
    for _ in 0..MAX_CONNECTIONS {
        held.push(
            tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap(),
        );
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(raw_get(port).await.is_empty(), "the fifth is closed");
    drop(held);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(raw_get(port).await.starts_with("HTTP/1.1 200"));
    let _ = stop.send(true);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_endpoint_speaks_tls_1_3_with_the_operators_certificate() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_rustls::rustls::pki_types::{CertificateDer, ServerName};
    use tokio_rustls::rustls::{ClientConfig, RootCertStore};
    let (remote, _) = setup("srv-tls");
    let (cert_path, key_path) = crate::remote::tls::tests::self_signed(NAME);
    let cert = crate::remote::tls::load(&cert_path, &key_path, NAME).unwrap();
    let (port, stop) = listen(
        &remote,
        loopback_policy(),
        Some(TlsAcceptor::from(cert.config)),
    )
    .await;
    use tokio_rustls::rustls::pki_types::pem::PemObject;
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
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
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
    // Plain HTTP to the TLS listener gets no page.
    assert!(!raw_get(port).await.contains("200 OK"));
    let _ = stop.send(true);
}
