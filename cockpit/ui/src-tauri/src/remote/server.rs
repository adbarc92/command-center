//! The endpoint: an accept loop, the HTTP routes and the one WebSocket.
//!
//! Before anything is read from a connection: its source must be in the private block and not the
//! desk's own, not blocked for failures, and one of at most 4 connections. Then TLS 1.3. Then, on
//! every request: `Host` must name the endpoint, `Origin` must be its own page (required on the
//! API and the WebSocket), and a body or message is at most 64 KiB. No cookies and no CORS: the
//! API signs in with the WebSocket's first message.
//!
//! Routes: the pairing page (`/`, `/app.js`, `/app.css`); pairing (`/api/pair/begin`, `options`,
//! `finish`); sign-in (`/api/signin/begin`, `finish`); and `/api/ws`, which in R1 answers only
//! `whoami` and `signOut`.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch, Semaphore};
use tokio_rustls::TlsAcceptor;
use webauthn_rs::prelude::{
    PublicKeyCredential, RegisterPublicKeyCredential, Url, Uuid, Webauthn, WebauthnBuilder,
};

use super::auth::{self, Core, Outcome, PairRefusal, TokenRefusal};
use super::net::{Endpoint, SourcePolicy};
use super::store::{self, Device, Store};

/// The most a request body or a WebSocket message may hold.
pub const MAX_MESSAGE: usize = 64 * 1024;
/// Connections open at once.
pub const MAX_CONNECTIONS: usize = 4;
/// The first WebSocket message, the token, must come this soon.
const SIGN_IN_WAIT: Duration = Duration::from_secs(10);
const HANDSHAKE_WAIT: Duration = Duration::from_secs(10);
/// The relying party's name the phone shows beside the passkey.
pub const RP_NAME: &str = "Vantage";

/// What the endpoint needs from the desk. The app's is native dialogs and notifications; tests
/// have their own.
pub trait Desk: Send + Sync + 'static {
    /// Ask natively, not in the webview: "Pair *name*?", with the comparison code. Answer on
    /// `reply`; dropping it is a refusal.
    fn confirm_pairing(&self, name: String, comparison: String, reply: oneshot::Sender<bool>);
    /// What Settings shows has changed: devices, the pairing, who is signed in.
    fn changed(&self);
    /// Tell the operator, outside the window.
    fn notify(&self, text: &str);
    /// The endpoint stopped by itself (the failure limit, the address gone, the certificate
    /// expired). The switch is already off on disk where the limit stopped it.
    fn stopped(&self, why: String);
}

/// The connection's source address, put on every request by the accept loop.
#[derive(Clone, Copy, Debug)]
pub struct Peer(pub IpAddr);

pub struct Remote {
    pub endpoint: Endpoint,
    webauthn: Webauthn,
    pub core: Mutex<Core>,
    pub store: Store,
    desk: Arc<dyn Desk>,
    user_handle: Uuid,
    next_conn: AtomicU64,
}

impl Remote {
    pub fn new(
        endpoint: Endpoint,
        store: Store,
        desk: Arc<dyn Desk>,
        user_handle: Uuid,
    ) -> Result<Self, String> {
        let origin = Url::parse(&endpoint.origin()).map_err(|e| e.to_string())?;
        let webauthn = WebauthnBuilder::new(&endpoint.name, &origin)
            .and_then(|b| b.rp_name(RP_NAME).timeout(auth::CHALLENGE_LIFETIME).build())
            .map_err(|e| format!("cannot set up passkeys for {}: {e}", endpoint.name))?;
        Ok(Remote {
            endpoint,
            webauthn,
            core: Mutex::new(Core::default()),
            store,
            desk,
            user_handle,
            next_conn: AtomicU64::new(1),
        })
    }

    /// Count a failure from `source`; block it, or turn Remote Control off, when that is due.
    pub fn fail(&self, source: IpAddr, what: &str) {
        let counted = self
            .core
            .lock()
            .unwrap()
            .limits
            .fail(source, Instant::now());
        self.store.log("", &format!("refused {source}: {what}"));
        match counted {
            Outcome::Counted => {}
            Outcome::SourceBlocked => {
                self.store.log(
                    "",
                    &format!("blocked {source} for an hour: 5 failures in 10 minutes"),
                );
            }
            Outcome::Tripped => self.trip(),
        }
    }

    fn trip(&self) {
        let _ = self.store.turn_off();
        self.core
            .lock()
            .unwrap()
            .end_all("Remote Control was turned off");
        self.store.log(
            "",
            "turned off: 50 failed attempts in an hour; turn it on again at the desk",
        );
        self.desk.notify(
            "Remote Control turned itself off after 50 failed attempts in an hour. Turn it on \
             again in Settings when you want it.",
        );
        self.desk
            .stopped("Turned off after 50 failed attempts in an hour".into());
    }

    pub fn tripped(&self) -> bool {
        self.core.lock().unwrap().limits.tripped()
    }

    /// End every sign-in of a device, closing its connections.
    pub fn end_device(&self, id: &str) {
        self.core.lock().unwrap().end_device(id);
    }

    /// Forget expired tokens and challenges; revoke devices unused for 30 days.
    pub fn housekeeping(&self) {
        self.core.lock().unwrap().sweep(Instant::now());
        if let Ok(gone) = self.store.prune_unused(store::now_secs()) {
            for (id, name) in &gone {
                self.end_device(id);
                self.store.log(name, "revoked: unused for 30 days");
            }
            if !gone.is_empty() {
                self.desk.changed();
            }
        }
    }
}

// ── the accept loop ────────────────────────────────────────────────────────────

pub struct ServeOptions {
    /// Always set by the app; `None` only in tests, which speak plain HTTP on loopback.
    pub tls: Option<TlsAcceptor>,
    pub policy: SourcePolicy,
    /// The bound address, checked every minute: when it is gone the endpoint stops.
    pub address: Option<IpAddr>,
    /// When the certificate expires (seconds since 1970): then the endpoint stops.
    pub not_after: Option<u64>,
}

/// Accept connections until `stop` turns true, the address goes or the certificate expires.
pub async fn serve(
    listener: TcpListener,
    remote: Arc<Remote>,
    options: ServeOptions,
    mut stop: watch::Receiver<bool>,
) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut logged: HashMap<IpAddr, Instant> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    let mut warned = false;
    loop {
        let accepted = tokio::select! {
            _ = stop.changed() => break,
            _ = tick.tick() => {
                remote.housekeeping();
                let expiring = options.not_after.is_some_and(|t| {
                    t.saturating_sub(store::now_secs()) < super::tls::EXPIRY_WARNING.as_secs()
                });
                if expiring && !warned {
                    warned = true;
                    remote.desk.notify(
                        "Remote Control's certificate expires within 14 days. Renew it, then turn \
                         Remote Control on again in Settings.",
                    );
                }
                if let Some(why) = gone(&options) {
                    remote.store.log("", &why);
                    remote.core.lock().unwrap().end_all("Remote Control stopped");
                    remote.desk.stopped(why);
                    break;
                }
                continue;
            }
            accepted = listener.accept() => accepted,
        };
        if *stop.borrow() {
            break;
        }
        let Ok((stream, peer)) = accepted else {
            continue;
        };
        let source = super::net::canonical(peer.ip());
        if let Err(why) = options.policy.check(source) {
            // Logged once an hour per source, so a scan cannot fill the log.
            let now = Instant::now();
            if logged.len() > 1024 {
                logged.clear();
            }
            let fresh = logged.get(&source).map_or(true, |at| {
                now.duration_since(*at) > Duration::from_secs(3600)
            });
            if fresh {
                logged.insert(source, now);
                remote
                    .store
                    .log("", &format!("refused a connection from {source}: {why:?}"));
            }
            continue;
        }
        if remote.tripped()
            || remote
                .core
                .lock()
                .unwrap()
                .limits
                .is_blocked(source, Instant::now())
        {
            continue;
        }
        let Ok(slot) = Arc::clone(&slots).try_acquire_owned() else {
            continue;
        };
        let remote = Arc::clone(&remote);
        let tls = options.tls.clone();
        let mut stop = stop.clone();
        tokio::spawn(async move {
            let _slot = slot;
            tokio::select! {
                _ = stop.changed() => {}
                _ = connection(stream, source, remote, tls) => {}
            }
        });
    }
}

fn gone(options: &ServeOptions) -> Option<String> {
    if let Some(address) = options.address {
        if !super::net::own_addresses().contains(&address) {
            return Some(format!(
                "stopped: {address} is no longer one of this computer's addresses"
            ));
        }
    }
    if let Some(not_after) = options.not_after {
        if store::now_secs() >= not_after {
            return Some("stopped: the certificate has expired".into());
        }
    }
    None
}

async fn connection(
    stream: tokio::net::TcpStream,
    source: IpAddr,
    remote: Arc<Remote>,
    tls: Option<TlsAcceptor>,
) {
    let service = hyper_util::service::TowerToHyperService::new(app(remote, source));
    let mut http = hyper::server::conn::http1::Builder::new();
    http.timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(HANDSHAKE_WAIT)
        .max_buf_size(MAX_MESSAGE);
    match tls {
        Some(tls) => {
            let Ok(Ok(stream)) = tokio::time::timeout(HANDSHAKE_WAIT, tls.accept(stream)).await
            else {
                return;
            };
            let io = hyper_util::rt::TokioIo::new(stream);
            let _ = http.serve_connection(io, service).with_upgrades().await;
        }
        None => {
            let io = hyper_util::rt::TokioIo::new(stream);
            let _ = http.serve_connection(io, service).with_upgrades().await;
        }
    }
}

// ── routes ─────────────────────────────────────────────────────────────────────

/// The routes, for one connection from `source`.
pub fn app(remote: Arc<Remote>, source: IpAddr) -> Router {
    Router::new()
        .route("/", get(page_html))
        .route("/app.js", get(page_js))
        .route("/app.css", get(page_css))
        .route("/api/pair/begin", post(pair_begin))
        .route("/api/pair/options", post(pair_options))
        .route("/api/pair/finish", post(pair_finish))
        .route("/api/signin/begin", post(signin_begin))
        .route("/api/signin/finish", post(signin_finish))
        .route("/api/ws", get(ws))
        .layer(DefaultBodyLimit::max(MAX_MESSAGE))
        .layer(middleware::from_fn_with_state(Arc::clone(&remote), guard))
        .layer(Extension(Peer(source)))
        .with_state(remote)
}

fn refuse(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "error": error }))).into_response()
}

async fn guard(State(remote): State<Arc<Remote>>, req: Request, next: Next) -> Response {
    let source = req.extensions().get::<Peer>().map(|p| p.0);
    let Some(source) = source else {
        return refuse(StatusCode::FORBIDDEN, "no source");
    };
    if remote.tripped() {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "Remote Control is off");
    }
    if remote
        .core
        .lock()
        .unwrap()
        .limits
        .is_blocked(source, Instant::now())
    {
        return refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "too many failed attempts; try again later",
        );
    }
    let headers = req.headers();
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    if !host.is_some_and(|h| remote.endpoint.host_matches(h)) {
        remote
            .store
            .log("", &format!("refused {source}: wrong Host"));
        return refuse(StatusCode::MISDIRECTED_REQUEST, "wrong host");
    }
    let origin = headers.get(header::ORIGIN).and_then(|h| h.to_str().ok());
    let api = req.uri().path().starts_with("/api/") || req.method() != Method::GET;
    let origin_ok = match origin {
        Some(o) => remote.endpoint.origin_matches(o),
        None => !api,
    };
    if !origin_ok {
        remote
            .store
            .log("", &format!("refused {source}: wrong Origin"));
        return refuse(StatusCode::FORBIDDEN, "wrong origin");
    }
    let length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.parse::<usize>().ok());
    if length.is_some_and(|n| n > MAX_MESSAGE) {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    }
    let mut response = next.run(req).await;
    let csp = format!(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; \
         connect-src 'self' wss://{}; base-uri 'none'; form-action 'none'; \
         frame-ancestors 'none'",
        remote.endpoint.origin().trim_start_matches("https://")
    );
    let h = response.headers_mut();
    if let Ok(csp) = HeaderValue::from_str(&csp) {
        h.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn page_html() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        include_str!("page/index.html"),
    )
}

async fn page_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("page/app.js"),
    )
}

async fn page_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("page/app.css"),
    )
}

// ── pairing ────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct PairBegin {
    code: String,
    name: String,
}

async fn pair_begin(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    Json(body): Json<PairBegin>,
) -> Response {
    let name = match store::device_name(&body.name) {
        Ok(name) => name,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, &e),
    };
    let begun = remote
        .core
        .lock()
        .unwrap()
        .pair_begin(&body.code, &name, Instant::now());
    match begun {
        Ok(begun) => {
            remote
                .store
                .log(&name, "pairing: code posted, asking at the desk");
            let (reply, answer) = oneshot::channel();
            remote
                .desk
                .confirm_pairing(name.clone(), begun.comparison.clone(), reply);
            let waiting = Arc::clone(&remote);
            let hash = Core::pairing_hash(&begun.pairing);
            tokio::spawn(async move {
                let yes = answer.await.unwrap_or(false);
                waiting.core.lock().unwrap().pair_confirm(hash, yes);
                if !yes {
                    waiting.store.log(&name, "pairing refused at the desk");
                }
                waiting.desk.changed();
            });
            remote.desk.changed();
            Json(json!({ "pairing": begun.pairing, "comparison": begun.comparison }))
                .into_response()
        }
        Err(PairRefusal::SecondPost) => {
            remote.fail(source, "a pairing code already in use was posted again");
            remote
                .store
                .log(&name, "pairing cancelled: the code was posted twice");
            remote.desk.notify(
                "A second phone used the pairing code, so that pairing was cancelled. If it was \
                 yours, pair again.",
            );
            remote.desk.changed();
            refuse(
                StatusCode::FORBIDDEN,
                "this pairing was cancelled; pair again at the desk",
            )
        }
        Err(PairRefusal::Expired) => {
            remote.fail(source, "an expired pairing code");
            remote.desk.changed();
            refuse(StatusCode::FORBIDDEN, "this pairing code has expired")
        }
        Err(_) => {
            remote.fail(source, "a wrong pairing code");
            refuse(StatusCode::FORBIDDEN, "this pairing code is not valid")
        }
    }
}

#[derive(Deserialize)]
struct PairOptions {
    pairing: String,
}

/// Waits for the desk's answer, then gives the passkey's creation options, once.
async fn pair_options(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    Json(body): Json<PairOptions>,
) -> Response {
    let name = loop {
        let answer = remote
            .core
            .lock()
            .unwrap()
            .pair_confirmed(&body.pairing, Instant::now());
        match answer {
            Ok(name) => break name,
            Err(PairRefusal::NotConfirmed) => {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(PairRefusal::WrongPairing) => {
                remote.fail(source, "a wrong pairing id");
                return refuse(StatusCode::FORBIDDEN, "this pairing is not open");
            }
            Err(PairRefusal::Expired) => {
                remote.desk.changed();
                return refuse(StatusCode::FORBIDDEN, "this pairing code has expired");
            }
            Err(_) => return refuse(StatusCode::FORBIDDEN, "the pairing was refused at the desk"),
        }
    };
    let devices = remote.store.devices().unwrap_or_default();
    let exclude = devices
        .iter()
        .map(|d| d.passkey.cred_id().clone())
        .collect();
    let started = remote.webauthn.start_passkey_registration(
        remote.user_handle,
        "vantage",
        &name,
        Some(exclude),
    );
    let (options, registration) = match started {
        Ok(started) => started,
        Err(e) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let kept =
        remote
            .core
            .lock()
            .unwrap()
            .pair_registering(&body.pairing, registration, Instant::now());
    if kept.is_err() {
        remote.fail(source, "pairing options asked for twice");
        remote.desk.changed();
        return refuse(StatusCode::FORBIDDEN, "this pairing has ended");
    }
    Json(json!({ "options": options })).into_response()
}

#[derive(Deserialize)]
struct PairFinish {
    pairing: String,
    credential: RegisterPublicKeyCredential,
}

async fn pair_finish(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    Json(body): Json<PairFinish>,
) -> Response {
    let taken = remote
        .core
        .lock()
        .unwrap()
        .pair_finish(&body.pairing, Instant::now());
    remote.desk.changed();
    let Ok((name, registration)) = taken else {
        remote.fail(source, "a pairing that is not open");
        return refuse(StatusCode::FORBIDDEN, "this pairing has ended");
    };
    let passkey = match remote
        .webauthn
        .finish_passkey_registration(&body.credential, &registration)
    {
        Ok(passkey) => passkey,
        Err(e) => {
            remote.fail(
                source,
                &format!("a passkey registration that does not verify ({e})"),
            );
            return refuse(StatusCode::FORBIDDEN, "the passkey could not be registered");
        }
    };
    let (synced, backed_up) = backup_flags(&passkey);
    let now = store::now_secs();
    let device = Device {
        id: auth::b64(&auth::random::<16>()),
        name: name.clone(),
        paired_at: now,
        last_used: now,
        synced,
        backed_up,
        passkey,
    };
    let saved = remote.store.devices().and_then(|mut devices| {
        if devices
            .iter()
            .any(|d| d.passkey.cred_id() == device.passkey.cred_id())
        {
            return Err("this passkey is already paired".to_owned());
        }
        devices.push(device.clone());
        remote.store.save_devices(&devices)
    });
    if let Err(e) = saved {
        return refuse(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }
    remote.store.log(
        &name,
        if synced {
            "paired (synced passkey)"
        } else {
            "paired"
        },
    );
    remote.desk.changed();
    Json(json!({ "device": { "id": device.id, "name": device.name, "synced": synced } }))
        .into_response()
}

/// The passkey's backup-eligible (BE) and backup-state (BS) flags, as registered.
pub fn backup_flags(passkey: &webauthn_rs::prelude::Passkey) -> (bool, bool) {
    let v = serde_json::to_value(passkey).unwrap_or(Value::Null);
    let flag = |k: &str| v["cred"][k].as_bool().unwrap_or(false);
    (flag("backup_eligible"), flag("backup_state"))
}

// ── sign-in ────────────────────────────────────────────────────────────────────

async fn signin_begin(State(remote): State<Arc<Remote>>) -> Response {
    remote.housekeeping();
    let devices = remote.store.devices().unwrap_or_default();
    if devices.is_empty() {
        return refuse(
            StatusCode::FORBIDDEN,
            "no phone is paired; pair at the desk",
        );
    }
    let passkeys: Vec<_> = devices.into_iter().map(|d| d.passkey).collect();
    match remote.webauthn.start_passkey_authentication(&passkeys) {
        Ok((options, state)) => {
            let id = remote
                .core
                .lock()
                .unwrap()
                .add_challenge(state, Instant::now());
            Json(json!({ "challenge": id, "options": options })).into_response()
        }
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

#[derive(Deserialize)]
struct SigninFinish {
    challenge: String,
    credential: PublicKeyCredential,
}

async fn signin_finish(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    Json(body): Json<SigninFinish>,
) -> Response {
    let state = remote
        .core
        .lock()
        .unwrap()
        .take_challenge(&body.challenge, Instant::now());
    let Some(state) = state else {
        remote.fail(source, "a sign-in with an unknown or expired challenge");
        return refuse(StatusCode::FORBIDDEN, "sign in again");
    };
    let result = match remote
        .webauthn
        .finish_passkey_authentication(&body.credential, &state)
    {
        Ok(result) if result.user_verified() => result,
        Ok(_) => {
            remote.fail(source, "a sign-in without user verification");
            return refuse(StatusCode::FORBIDDEN, "unlock your phone to sign in");
        }
        Err(e) => {
            remote.fail(source, &format!("a sign-in that does not verify ({e})"));
            return refuse(StatusCode::FORBIDDEN, "this device is not paired");
        }
    };
    let Ok(mut devices) = remote.store.devices() else {
        return refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot read the paired devices",
        );
    };
    let Some(device) = devices
        .iter_mut()
        .find(|d| d.passkey.cred_id() == result.cred_id())
    else {
        remote.fail(source, "a sign-in by a device no longer paired");
        return refuse(StatusCode::FORBIDDEN, "this device is not paired");
    };
    device.passkey.update_credential(&result);
    device.last_used = store::now_secs();
    let (id, name, synced) = (device.id.clone(), device.name.clone(), device.synced);
    if let Err(e) = remote.store.save_devices(&devices) {
        return refuse(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }
    let token = remote.core.lock().unwrap().issue(&id, Instant::now());
    remote.store.log(&name, "signed in");
    remote.desk.changed();
    Json(json!({
        "token": token,
        "device": { "id": id, "name": name, "synced": synced },
        "idleSeconds": auth::TOKEN_IDLE.as_secs(),
        "maxSeconds": auth::TOKEN_MAX.as_secs(),
    }))
    .into_response()
}

// ── the WebSocket ──────────────────────────────────────────────────────────────

async fn ws(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    upgrade: WebSocketUpgrade,
) -> Response {
    upgrade
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| socket_loop(remote, source, socket))
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

fn device_view(remote: &Remote, id: &str) -> Value {
    let device = remote
        .store
        .devices()
        .unwrap_or_default()
        .into_iter()
        .find(|d| d.id == id);
    match device {
        Some(d) => json!({ "id": d.id, "name": d.name, "synced": d.synced }),
        None => Value::Null,
    }
}

async fn socket_loop(remote: Arc<Remote>, source: IpAddr, mut socket: WebSocket) {
    // The first message is the token, and nothing else.
    let first = tokio::time::timeout(SIGN_IN_WAIT, socket.recv()).await;
    let token = match first {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(&text)
            .ok()
            .filter(|v| v["type"] == "signIn")
            .and_then(|v| v["token"].as_str().map(str::to_owned)),
        _ => None,
    };
    let Some(token) = token else {
        remote.fail(source, "a connection without a token");
        let _ = socket.send(close(4001, "sign in first")).await;
        return;
    };
    let conn = remote.next_conn.fetch_add(1, Ordering::Relaxed);
    let (end_tx, mut end_rx) = oneshot::channel();
    let attached = remote
        .core
        .lock()
        .unwrap()
        .attach(&token, conn, end_tx, Instant::now());
    let device = match attached {
        Ok(device) => device,
        Err(TokenRefusal::Expired) => {
            let _ = socket.send(close(4001, "signed out")).await;
            return;
        }
        Err(TokenRefusal::Unknown) => {
            remote.fail(source, "a wrong token");
            let _ = socket.send(close(4001, "sign in first")).await;
            return;
        }
    };
    let view = device_view(&remote, &device);
    remote.desk.changed();
    let hello = json!({ "type": "signedIn", "device": view });
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    let mut tick = tokio::time::interval(Duration::from_secs(15));
    loop {
        tokio::select! {
            why = &mut end_rx => {
                let why = why.unwrap_or("signed out");
                let _ = socket.send(close(4002, why)).await;
                break;
            }
            _ = tick.tick() => {
                if !remote.core.lock().unwrap().still_live(&token, conn, Instant::now()) {
                    let _ = socket.send(close(4001, "signed out")).await;
                    break;
                }
            }
            message = socket.recv() => {
                let Some(Ok(message)) = message else { break };
                let text = match message {
                    Message::Text(text) => text,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => break,
                };
                let touched = remote.core.lock().unwrap().touch(&token, conn, Instant::now());
                let Ok((_, ends)) = touched else {
                    let _ = socket.send(close(4001, "signed out")).await;
                    break;
                };
                let message: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let reply = match message["type"].as_str() {
                    Some("whoami") => json!({
                        "type": "whoami",
                        "device": device_view(&remote, &device),
                        "endsInSeconds": ends.saturating_duration_since(Instant::now()).as_secs(),
                    }),
                    Some("signOut") => {
                        remote.core.lock().unwrap().sign_out(&token);
                        let _ = socket.send(close(1000, "signed out")).await;
                        break;
                    }
                    _ => json!({ "type": "error", "error": "not offered" }),
                };
                if socket.send(Message::Text(reply.to_string().into())).await.is_err() {
                    break;
                }
            }
        }
    }
    remote.desk.changed();
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;
