//! The Remote Control endpoint: TLS 1.3 accept loop, HTTP routes for the phone PWA and pairing /
//! passkey sign-in, and the authenticated WebSocket carrying the approved action table.
//!
//! Before anything is read from a connection: its source must be in the private block and not the
//! desk's own, not blocked for failures, and one of at most 4 connections. Then TLS 1.3. Then, on
//! every request: `Host` must name the endpoint, `Origin` must be its own page (required on the
//! API and the WebSocket, except a `POST /api/intake` carrying a bearer token), and a body or
//! message is at most 64 KiB. No cookies and no CORS: the API signs in with the WebSocket's first
//! message.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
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

use super::actions::{self, AuthLevel, CardClass, PhoneCardChoice};
use super::auth::{self, Core, Outcome, PairRefusal, RecheckRefusal, TokenRefusal};
#[cfg(test)]
use super::bridge::FallbackAssets;
use super::bridge::{RemoteActionNotice, SessionHost, StaticAssets};
use super::net::{Endpoint, SourcePolicy};
use super::push;
use super::store::{self, Device, PushSubscription, Store};
use crate::agent_host::channels::AnswerOutcome;
use crate::agent_host::protocol::{Delivery, PermissionMode};
use crate::task_brain::adapter::ApprovalDecision;
use crate::task_brain::intake::IntakeSubmission;
use crate::task_brain::types::TaskItem;

/// The only path that may be posted without an `Origin`, carrying its own bearer token instead.
const INTAKE_PATH: &str = "/api/intake";
/// The decisions a phone may make on a Task Brain card.
const TASK_DECISIONS: &[&str] = &["approve", "defer", "reject", "edit"];

/// The most an incoming request body or WebSocket message may hold.
pub const MAX_MESSAGE: usize = 64 * 1024;
/// Connections open at once.
pub const MAX_CONNECTIONS: usize = 4;
/// The first WebSocket message, the token, must come this soon.
const SIGN_IN_WAIT: Duration = Duration::from_secs(10);
const HANDSHAKE_WAIT: Duration = Duration::from_secs(10);
/// The relying party's name the phone shows beside the passkey.
pub const RP_NAME: &str = "Vantage";
/// Default number of transcript entries returned on initial chat subscribe.
const DEFAULT_HISTORY_ENTRIES: usize = 40;
/// Maximum transcript entries requested per page.
const MAX_HISTORY_ENTRIES: usize = 200;

/// What the endpoint needs from the desk. The app's is native dialogs and notifications; tests
/// have their own.
pub trait Desk: Send + Sync + 'static {
    /// Ask natively, not in the webview: "Pair *name*?", with the comparison code. Answer on
    /// `reply`; dropping it is a refusal.
    fn confirm_pairing(&self, name: String, comparison: String, reply: oneshot::Sender<bool>);
    /// What Settings / StatusBar shows has changed: devices, pairing, who is signed in.
    fn changed(&self);
    /// Tell the operator, outside the window.
    fn notify(&self, text: &str);
    /// The endpoint stopped by itself (the failure limit, the address gone, the certificate
    /// expired, or a phone turned Remote Control off).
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
    pub host: Arc<dyn SessionHost>,
    assets: Arc<dyn StaticAssets>,
    user_handle: Uuid,
    pub not_after: Option<u64>,
    next_conn: AtomicU64,
}

impl Remote {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        endpoint: Endpoint,
        store: Store,
        desk: Arc<dyn Desk>,
        host: Arc<dyn SessionHost>,
        assets: Arc<dyn StaticAssets>,
        user_handle: Uuid,
        not_after: Option<u64>,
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
            host,
            assets,
            user_handle,
            not_after,
            next_conn: AtomicU64::new(1),
        })
    }

    pub fn cert_expires_soon(&self) -> bool {
        self.not_after.is_some_and(|t| {
            t.saturating_sub(store::now_secs()) < super::tls::EXPIRY_WARNING.as_secs()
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

    /// Verify a single-use passkey re-check bound to `device_id` and `action_digest`.
    fn verify_recheck(
        &self,
        source: IpAddr,
        device_id: &str,
        action_digest: &[u8; 32],
        recheck: Option<&RecheckProof>,
    ) -> Result<(), String> {
        let Some(proof) = recheck else {
            return Err("re-check required for this action".into());
        };
        let taken = self.core.lock().unwrap().take_recheck(
            &proof.challenge,
            device_id,
            action_digest,
            Instant::now(),
        );
        let state = match taken {
            Ok(state) => state,
            Err(RecheckRefusal::UnknownOrExpired) => {
                self.fail(source, "re-check with unknown or expired challenge");
                return Err("re-check expired; try again".into());
            }
            Err(RecheckRefusal::WrongDevice) => {
                self.fail(source, "re-check signed for another device");
                return Err("re-check does not belong to this device".into());
            }
            Err(RecheckRefusal::WrongAction) => {
                self.fail(source, "re-check reused for a different action");
                return Err("re-check was for a different action".into());
            }
        };
        let result = match self
            .webauthn
            .finish_passkey_authentication(&proof.credential, &state)
        {
            Ok(result) if result.user_verified() => result,
            Ok(_) => {
                self.fail(source, "re-check without user verification");
                return Err("unlock your phone to confirm this action".into());
            }
            Err(e) => {
                self.fail(source, &format!("re-check failed verification ({e})"));
                return Err("re-check did not verify".into());
            }
        };
        let mut devices = self
            .store
            .devices()
            .map_err(|_| "cannot read paired devices".to_owned())?;
        let Some(dev) = devices
            .iter_mut()
            .find(|d| d.id == device_id && d.passkey.cred_id() == result.cred_id())
        else {
            self.fail(
                source,
                "re-check credential does not match signed-in device",
            );
            return Err("re-check credential mismatch".into());
        };
        dev.passkey.update_credential(&result);
        dev.last_used = store::now_secs();
        let _ = self.store.save_devices(&devices);
        Ok(())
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
        .route("/", get(page_root))
        .route("/manifest.webmanifest", get(page_manifest))
        .route("/sw.js", get(page_sw))
        .route("/assets/{*path}", get(page_asset))
        .route("/api/pair/begin", post(pair_begin))
        .route("/api/pair/options", post(pair_options))
        .route("/api/pair/finish", post(pair_finish))
        .route("/api/signin/begin", post(signin_begin))
        .route("/api/signin/finish", post(signin_finish))
        .route(INTAKE_PATH, post(api_intake))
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
    // A shortcut posting a capture sends no `Origin`; it must then carry a bearer token, which
    // `api_intake` verifies. A present `Origin` must still be the endpoint's own.
    let intake_bearer = req.uri().path() == INTAKE_PATH
        && req.method() == Method::POST
        && headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|v| v.starts_with("Bearer "));
    let origin_ok = match origin {
        Some(o) => remote.endpoint.origin_matches(o),
        None => !api || intake_bearer,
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
    let is_sw = req.uri().path() == "/sw.js";
    let mut response = next.run(req).await;
    let authority = remote
        .endpoint
        .origin()
        .trim_start_matches("https://")
        .to_owned();
    let csp = format!(
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data:; font-src 'self'; manifest-src 'self'; worker-src 'self'; \
         connect-src 'self' wss://{authority}; base-uri 'none'; form-action 'none'; \
         frame-ancestors 'none'"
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
    if is_sw {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        h.insert(
            header::HeaderName::from_static("service-worker-allowed"),
            HeaderValue::from_static("/"),
        );
    } else {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

fn serve_asset(assets: &dyn StaticAssets, path: &str) -> Response {
    match assets.get(path) {
        Some(file) => ([(header::CONTENT_TYPE, file.content_type)], file.bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn page_root(State(remote): State<Arc<Remote>>) -> Response {
    serve_asset(&*remote.assets, "/")
}

async fn page_manifest(State(remote): State<Arc<Remote>>) -> Response {
    serve_asset(&*remote.assets, "/manifest.webmanifest")
}

async fn page_sw(State(remote): State<Arc<Remote>>) -> Response {
    serve_asset(&*remote.assets, "/sw.js")
}

async fn page_asset(
    State(remote): State<Arc<Remote>>,
    AxumPath(path): AxumPath<String>,
) -> Response {
    // Only single-level safe filenames under /assets/.
    let valid = !path.is_empty()
        && path.len() <= 160
        && !path.contains("..")
        && !path.contains('/')
        && !path.contains('\\')
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid {
        return StatusCode::NOT_FOUND.into_response();
    }
    serve_asset(&*remote.assets, &format!("/assets/{path}"))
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

// ── mobile intake ──────────────────────────────────────────────────────────────

/// `POST /api/intake` with `Authorization: Bearer <intake token>`: file one capture. The token
/// can only capture: it reads no task, session or device, and approves nothing. The capture's
/// text is never written to `remote.log`.
async fn api_intake(
    State(remote): State<Arc<Remote>>,
    Extension(Peer(source)): Extension<Peer>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty());
    if !token.is_some_and(|t| remote.host.task_brain_verify_intake_token(t)) {
        remote.fail(source, "invalid intake token");
        return refuse(StatusCode::UNAUTHORIZED, "invalid intake token");
    }
    if !remote.host.task_brain_intake_rate_allow(source) {
        return refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "too many captures; try again in a minute",
        );
    }
    let Ok(submission) = serde_json::from_slice::<IntakeSubmission>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "invalid capture");
    };
    if submission.target_queue == crate::task_brain::intake::IntakeTargetQueue::Ai {
        if let Err(msg) = actions::check_plain_text(&submission.text) {
            return refuse(StatusCode::BAD_REQUEST, msg);
        }
        if let Some(title) = submission.title.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Err(msg) = actions::check_plain_text(title) {
                return refuse(StatusCode::BAD_REQUEST, msg);
            }
        }
    }
    match remote.host.task_brain_intake(submission) {
        Ok(receipt) => {
            remote.store.log("intake", "received intake capture");
            Json(receipt).into_response()
        }
        Err(_) => refuse(StatusCode::BAD_REQUEST, "capture rejected"),
    }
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

fn device_by_id(remote: &Remote, id: &str) -> Option<Device> {
    remote
        .store
        .devices()
        .unwrap_or_default()
        .into_iter()
        .find(|d| d.id == id)
}

fn device_view(remote: &Remote, id: &str) -> Value {
    match device_by_id(remote, id) {
        Some(d) => json!({ "id": d.id, "name": d.name, "synced": d.synced }),
        None => Value::Null,
    }
}

#[derive(Deserialize)]
struct RecheckProof {
    challenge: String,
    credential: PublicKeyCredential,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum RecheckRequestAction {
    AllowPermission {
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    ApprovePlan {
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    SendText {
        #[serde(rename = "channelId")]
        channel_id: String,
        text: String,
    },
    CardText {
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        action: String,
        text: String,
    },
    RevokeDevice {
        #[serde(rename = "targetDeviceId")]
        target_device_id: String,
    },
    ApproveTaskAction {
        #[serde(rename = "taskId")]
        task_id: String,
        decision: String,
    },
    PortTask {
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(default)]
        resume: bool,
    },
    ApproveExternalCard {
        #[serde(rename = "sourceId")]
        source_id: String,
        #[serde(rename = "cardId")]
        card_id: String,
        #[serde(rename = "contentHash")]
        content_hash: String,
        decision: String,
    },
    ApproveExternalBatch {
        #[serde(rename = "sourceId")]
        source_id: String,
        #[serde(rename = "cardIds")]
        card_ids: Vec<String>,
        #[serde(rename = "contentHashes")]
        content_hashes: Vec<String>,
        decision: String,
    },
}

fn attach_id(mut reply: Value, req_id: Option<&Value>) -> Value {
    if let (Some(id), Some(obj)) = (req_id, reply.as_object_mut()) {
        obj.insert("id".into(), id.clone());
    }
    reply
}

fn err_reply(req_id: Option<&Value>, msg: impl Into<String>) -> Value {
    attach_id(json!({ "type": "error", "error": msg.into() }), req_id)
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
    let device_id = match attached {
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
    let view = device_view(&remote, &device_id);
    remote.desk.changed();
    let hello = json!({
        "type": "signedIn",
        "device": view,
        "certExpiresSoon": remote.cert_expires_soon(),
        "certExpires": remote.not_after,
        "vapidPublicKey": remote.host.vapid_public_key(),
    });
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        remote.desk.changed();
        return;
    }

    let mut chat_rx = remote.host.subscribe_chat_events();
    let mut list_rx = remote.host.subscribe_list_updates();
    let mut subscribed_channel: Option<String> = None;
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
            ev = chat_rx.recv() => {
                if let Ok(envelope) = ev {
                    if subscribed_channel.as_deref() == Some(envelope.channel_id.as_str()) {
                        let msg = json!({
                            "type": "chatEvent",
                            "envelope": envelope,
                        });
                        if socket.send(Message::Text(msg.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
            changed = list_rx.recv() => {
                if changed.is_ok() {
                    let list = remote.host.sessions_list();
                    let msg = json!({
                        "type": "sessionsUpdated",
                        "listSource": list.list_source,
                        "items": list.items,
                    });
                    if socket.send(Message::Text(msg.to_string().into())).await.is_err() {
                        break;
                    }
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
                let req_id = message.get("id");
                let device_name = device_by_id(&remote, &device_id)
                    .map(|d| d.name)
                    .unwrap_or_else(|| "phone".into());

                match message["type"].as_str() {
                    Some("constellationSnapshot") => {
                        let snapshot = match remote.host.constellation() {
                            Some(client) => tokio::task::spawn_blocking(move || client.constellation_snapshot()).await.ok(),
                            None => None,
                        };
                        let reply = match snapshot {
                            Some(snapshot) => attach_id(json!({"type":"constellationSnapshot","snapshot":snapshot}), req_id),
                            None => err_reply(req_id, "Constellation unavailable"),
                        };
                        if socket.send(Message::Text(reply.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Some("signOut") => {
                        remote.core.lock().unwrap().sign_out(&token);
                        remote.store.log(&device_name, "signed out");
                        let _ = socket.send(close(1000, "signed out")).await;
                        break;
                    }
                    Some("turnOff") => {
                        // Spec: any signed-in phone can turn Remote Control off with no re-check.
                        let _ = remote.store.turn_off();
                        remote.store.log(&device_name, "turned Remote Control off from phone");
                        let _ = socket.send(Message::Text(
                            attach_id(json!({ "type": "ok" }), req_id).to_string().into(),
                        )).await;
                        remote.core.lock().unwrap().end_all("Remote Control was turned off");
                        remote.desk.notify(&format!("Remote Control was turned off from {device_name}."));
                        remote.desk.stopped(format!("Turned off from {device_name}"));
                        break;
                    }
                    _ => {
                        let reply = handle_ws_message(
                            &remote,
                            source,
                            &device_id,
                            &device_name,
                            ends,
                            &mut subscribed_channel,
                            &message,
                            req_id,
                        );
                        if socket.send(Message::Text(reply.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
    remote.desk.changed();
}

#[allow(clippy::too_many_arguments)]
fn handle_ws_message(
    remote: &Remote,
    source: IpAddr,
    device_id: &str,
    device_name: &str,
    ends: Instant,
    subscribed_channel: &mut Option<String>,
    message: &Value,
    req_id: Option<&Value>,
) -> Value {
    match message["type"].as_str() {
        Some("whoami") => attach_id(
            json!({
                "type": "whoami",
                "device": device_view(remote, device_id),
                "endsInSeconds": ends.saturating_duration_since(Instant::now()).as_secs(),
                "certExpiresSoon": remote.cert_expires_soon(),
            }),
            req_id,
        ),

        Some("sessionsList") => {
            let list = remote.host.sessions_list();
            attach_id(
                json!({
                    "type": "sessionsList",
                    "listSource": list.list_source,
                    "items": list.items,
                }),
                req_id,
            )
        }

        Some("chatSubscribe") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            let max_entries = message["maxEntries"]
                .as_u64()
                .map(|n| (n as usize).clamp(1, MAX_HISTORY_ENTRIES))
                .unwrap_or(DEFAULT_HISTORY_ENTRIES);
            let keyed = info.keyed || remote.host.is_profile_keyed(&info.profile_id);
            let (entries, has_more) = load_transcript_page(
                &*remote.host,
                &info.session_id,
                message["storeKey"].as_str(),
                message["source"].as_str().or(Some(info.source.as_str())),
                max_entries,
            );
            *subscribed_channel = Some(channel_id.to_owned());
            attach_id(
                json!({
                    "type": "chatSubscribed",
                    "channelId": channel_id,
                    "chat": info,
                    "keyed": keyed,
                    "entries": entries,
                    "hasMore": has_more,
                }),
                req_id,
            )
        }

        Some("chatUnsubscribe") => {
            *subscribed_channel = None;
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("chatHistory") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            let max_entries = message["maxEntries"]
                .as_u64()
                .map(|n| (n as usize).clamp(1, MAX_HISTORY_ENTRIES))
                .unwrap_or(DEFAULT_HISTORY_ENTRIES);
            let (entries, has_more) = load_transcript_page(
                &*remote.host,
                &info.session_id,
                message["storeKey"].as_str(),
                message["source"].as_str().or(Some(info.source.as_str())),
                max_entries,
            );
            attach_id(
                json!({
                    "type": "chatHistory",
                    "channelId": channel_id,
                    "entries": entries,
                    "hasMore": has_more,
                }),
                req_id,
            )
        }

        Some("recheckBegin") => {
            let Ok(action) =
                serde_json::from_value::<RecheckRequestAction>(message["action"].clone())
            else {
                return err_reply(req_id, "invalid re-check action");
            };
            let digest = match compute_recheck_digest(remote, &action) {
                Ok(d) => d,
                Err(e) => return err_reply(req_id, e),
            };
            let Some(dev) = device_by_id(remote, device_id) else {
                return err_reply(req_id, "this device is no longer paired");
            };
            // Bind the WebAuthn challenge exclusively to THIS signed-in device's passkey.
            match remote.webauthn.start_passkey_authentication(&[dev.passkey]) {
                Ok((options, state)) => {
                    let challenge = remote.core.lock().unwrap().add_recheck(
                        device_id.to_owned(),
                        digest,
                        state,
                        Instant::now(),
                    );
                    attach_id(
                        json!({
                            "type": "recheckOptions",
                            "challenge": challenge,
                            "options": options,
                        }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e.to_string()),
            }
        }

        Some("chatSend") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(text) = message["text"].as_str() else {
                return err_reply(req_id, "missing text");
            };
            let delivery = match message.get("delivery").and_then(Value::as_str) {
                Some("queue") => Delivery::Queue,
                Some("steer") | None => Delivery::Steer,
                Some(_) => return err_reply(req_id, "unsupported delivery"),
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            let keyed = info.keyed || remote.host.is_profile_keyed(&info.profile_id);
            let auth_level = match actions::check_send(channel_id, text, info.mode, keyed) {
                Ok(level) => level,
                Err(e) => return err_reply(req_id, e),
            };
            if let AuthLevel::Recheck(digest) = auth_level {
                let proof: Option<RecheckProof> = message
                    .get("recheck")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                    return err_reply(req_id, e);
                }
                // Re-check mode hasn't shifted between check and verify.
                if let Some(now_info) = remote.host.chat_info(channel_id) {
                    if now_info.mode != info.mode
                        || now_info.keyed
                        || remote.host.is_profile_keyed(&now_info.profile_id)
                    {
                        return err_reply(req_id, "chat state changed; try again");
                    }
                }
            }
            let uuid = message["uuid"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .map(str::to_owned)
                .unwrap_or_else(|| Uuid::from_bytes(auth::random::<16>()).to_string());
            if let Err(e) = remote
                .host
                .chat_send(channel_id, &uuid, text, delivery, device_name)
            {
                return err_reply(req_id, e);
            }
            // Log action only — NEVER message text!
            remote
                .store
                .log(device_name, &format!("sent reply to chat {channel_id}"));
            remote.host.emit_remote_action(RemoteActionNotice {
                channel_id: channel_id.to_owned(),
                session_id: info.session_id,
                device: device_name.to_owned(),
                action: "reply".into(),
                uuid: Some(uuid.clone()),
                request_id: None,
            });
            attach_id(json!({ "type": "ok", "uuid": uuid }), req_id)
        }

        Some("chatCancel") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(uuid) = message["uuid"].as_str() else {
                return err_reply(req_id, "missing uuid");
            };
            if let Err(e) = remote.host.chat_cancel(channel_id, uuid) {
                return err_reply(req_id, e);
            }
            remote.store.log(
                device_name,
                &format!("cancelled unread message on {channel_id}"),
            );
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("chatInterrupt") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            if let Err(e) = remote.host.chat_interrupt(channel_id) {
                return err_reply(req_id, e);
            }
            remote
                .store
                .log(device_name, &format!("stopped turn on {channel_id}"));
            remote.host.emit_remote_action(RemoteActionNotice {
                channel_id: channel_id.to_owned(),
                session_id: info.session_id,
                device: device_name.to_owned(),
                action: "stop".into(),
                uuid: None,
                request_id: None,
            });
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("chatSetMode") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Ok(target_mode) = serde_json::from_value::<PermissionMode>(message["mode"].clone())
            else {
                return err_reply(req_id, "invalid mode");
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            if !actions::can_lower_mode(info.mode, target_mode) {
                return err_reply(
                    req_id,
                    "only lowering a chat's mode is allowed from a phone",
                );
            }
            if let Err(e) = remote.host.chat_set_mode(channel_id, target_mode) {
                return err_reply(req_id, e);
            }
            remote.store.log(
                device_name,
                &format!("lowered mode on {channel_id} to {target_mode:?}"),
            );
            remote.host.emit_remote_action(RemoteActionNotice {
                channel_id: channel_id.to_owned(),
                session_id: info.session_id,
                device: device_name.to_owned(),
                action: format!("mode:{target_mode:?}"),
                uuid: None,
                request_id: None,
            });
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("chatAnswer") => {
            let Some(channel_id) = message["channelId"].as_str() else {
                return err_reply(req_id, "missing channelId");
            };
            let Some(request_id) = message["requestId"].as_str() else {
                return err_reply(req_id, "missing requestId");
            };
            let Ok(claimed_class) =
                serde_json::from_value::<CardClass>(message["cardClass"].clone())
            else {
                return err_reply(req_id, "missing or invalid cardClass");
            };
            let Ok(choice) = serde_json::from_value::<PhoneCardChoice>(message["answer"].clone())
            else {
                return err_reply(req_id, "missing or invalid card answer");
            };
            let Some(info) = remote.host.chat_info(channel_id) else {
                return err_reply(req_id, "chat not found");
            };
            let Some(card) = info.pending.iter().find(|r| r.request_id == request_id) else {
                return attach_id(
                    json!({ "type": "chatAnswered", "outcome": "stale" }),
                    req_id,
                );
            };
            let keyed = info.keyed || remote.host.is_profile_keyed(&info.profile_id);
            let prebuilt = match actions::build_card_answer(
                channel_id,
                card,
                claimed_class,
                &choice,
                info.mode,
                keyed,
            ) {
                Ok(b) => b,
                Err(e) => return err_reply(req_id, e),
            };
            if let AuthLevel::Recheck(digest) = prebuilt.auth {
                let proof: Option<RecheckProof> = message
                    .get("recheck")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                    return err_reply(req_id, e);
                }
            }
            // Atomically re-validate and build SDK PermissionResult inside Channels lock!
            let ch_id = channel_id.to_owned();
            let host_ref = Arc::clone(&remote.host);
            let expected_mode = info.mode;
            let expected_auth = prebuilt.auth.clone();
            let choice_for_lock = choice.clone();
            let outcome = match remote.host.chat_answer(
                channel_id,
                request_id,
                Box::new(move |req, live_mode, live_keyed, profile_id| {
                    let is_keyed = live_keyed || host_ref.is_profile_keyed(profile_id);
                    if live_mode != expected_mode {
                        return Err("chat mode changed; try again".into());
                    }
                    let built = actions::build_card_answer(
                        &ch_id,
                        req,
                        claimed_class,
                        &choice_for_lock,
                        live_mode,
                        is_keyed,
                    )?;
                    if built.auth != expected_auth {
                        return Err("authorization changed; try again".into());
                    }
                    Ok(built.result)
                }),
            ) {
                Ok(o) => o,
                Err(e) => return err_reply(req_id, e),
            };
            if outcome == AnswerOutcome::Ok {
                remote.store.log(
                    device_name,
                    &format!("{} on {channel_id}", prebuilt.log_action),
                );
                remote.host.emit_remote_action(RemoteActionNotice {
                    channel_id: channel_id.to_owned(),
                    session_id: info.session_id,
                    device: device_name.to_owned(),
                    action: prebuilt.log_action.to_owned(),
                    uuid: None,
                    request_id: Some(request_id.to_owned()),
                });
            }
            attach_id(
                json!({ "type": "chatAnswered", "outcome": outcome }),
                req_id,
            )
        }

        Some("spawnAnswer") => {
            let Some(ok) = message["ok"].as_bool() else {
                return err_reply(req_id, "missing ok");
            };
            if let Err(e) = actions::validate_spawn_answer(ok) {
                return err_reply(req_id, e);
            }
            remote.store.log(device_name, "declined agent spawn card");
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("sessionEnd") => match message["hostKind"].as_str() {
            Some("chat") => {
                let Some(channel_id) = message["channelId"].as_str() else {
                    return err_reply(req_id, "missing channelId");
                };
                if let Err(e) = remote.host.chat_close(channel_id) {
                    return err_reply(req_id, e);
                }
                remote
                    .store
                    .log(device_name, &format!("ended chat {channel_id}"));
                attach_id(json!({ "type": "ok" }), req_id)
            }
            Some("pty") => {
                let Some(pty_id) = message["ptyId"].as_str() else {
                    return err_reply(req_id, "missing ptyId");
                };
                if let Err(e) = remote.host.pty_kill(pty_id) {
                    return err_reply(req_id, e);
                }
                remote
                    .store
                    .log(device_name, &format!("ended terminal {pty_id}"));
                attach_id(json!({ "type": "ok" }), req_id)
            }
            _ => err_reply(req_id, "only hosted chats and terminals can be ended"),
        },

        Some("devicesList") => {
            let devices: Vec<_> = remote
                .store
                .devices()
                .unwrap_or_default()
                .iter()
                .map(|d| d.view())
                .collect();
            let push_subscribed = remote
                .store
                .push_subscriptions()
                .unwrap_or_default()
                .iter()
                .any(|s| s.device_id == device_id);
            attach_id(
                json!({
                    "type": "devicesList",
                    "thisDeviceId": device_id,
                    "devices": devices,
                    "pushSubscribed": push_subscribed,
                    "vapidPublicKey": remote.host.vapid_public_key(),
                }),
                req_id,
            )
        }

        Some("deviceRevoke") => {
            let Some(target_id) = message["deviceId"].as_str() else {
                return err_reply(req_id, "missing deviceId");
            };
            if target_id == device_id {
                return err_reply(
                    req_id,
                    "use sign out for this device, or revoke from the desk",
                );
            }
            let digest = actions::digest::revoke_device(target_id);
            let proof: Option<RecheckProof> = message
                .get("recheck")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                return err_reply(req_id, e);
            }
            let Ok(devices) = remote.store.devices() else {
                return err_reply(req_id, "cannot read paired devices");
            };
            let Some(target) = devices.iter().find(|d| d.id == target_id) else {
                return err_reply(req_id, "device not found");
            };
            let target_name = target.name.clone();
            let kept: Vec<_> = devices.into_iter().filter(|d| d.id != target_id).collect();
            if let Err(e) = remote.store.save_devices(&kept) {
                return err_reply(req_id, e);
            }
            let _ = remote.store.remove_push_subscription(target_id);
            remote.end_device(target_id);
            remote
                .store
                .log(device_name, &format!("revoked device {target_name}"));
            remote.desk.changed();
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("pushSubscribe") => {
            let Some(endpoint) = message["endpoint"].as_str() else {
                return err_reply(req_id, "missing endpoint");
            };
            let Some(p256dh) = message["p256dh"].as_str() else {
                return err_reply(req_id, "missing p256dh");
            };
            let Some(auth_secret) = message["auth"].as_str() else {
                return err_reply(req_id, "missing auth");
            };
            let sub = PushSubscription {
                device_id: device_id.to_owned(),
                endpoint: endpoint.to_owned(),
                p256dh: p256dh.to_owned(),
                auth: auth_secret.to_owned(),
            };
            if let Err(e) = push::validate_subscription(&sub) {
                return err_reply(req_id, e);
            }
            if let Err(e) = remote.store.upsert_push_subscription(sub) {
                return err_reply(req_id, e);
            }
            remote.store.log(device_name, "enabled push notifications");
            attach_id(json!({ "type": "ok" }), req_id)
        }

        Some("pushUnsubscribe") => {
            let _ = remote.store.remove_push_subscription(device_id);
            remote.store.log(device_name, "disabled push notifications");
            attach_id(json!({ "type": "ok" }), req_id)
        }

        // Authenticated phones see personal checklist tasks, never secrets.
        Some("taskBrainCheckoff") => {
            let (task_id, _) = match requested_task(remote, message) {
                Ok(found) => found,
                Err(e) => return err_reply(req_id, e),
            };
            match remote.host.task_brain_checkoff(task_id) {
                Ok(()) => attach_id(json!({"type":"taskBrainChecked"}), req_id),
                Err(_) => err_reply(req_id, "cannot check off this task"),
            }
        }
        Some("taskBrainSnapshot") => match remote.host.task_brain_snapshot() {
            Ok(snapshot) => attach_id(
                json!({ "type": "taskBrainSnapshot", "snapshot": snapshot.for_remote() }),
                req_id,
            ),
            Err(e) => err_reply(req_id, e),
        },

        Some("taskBrainIntake") => {
            let Ok(submission) =
                serde_json::from_value::<IntakeSubmission>(message["submission"].clone())
            else {
                return err_reply(req_id, "missing or invalid submission");
            };
            if submission.target_queue == crate::task_brain::intake::IntakeTargetQueue::Ai {
                if let Err(msg) = actions::check_plain_text(&submission.text) {
                    return err_reply(req_id, msg);
                }
                if let Some(title) = submission.title.as_deref().filter(|s| !s.trim().is_empty()) {
                    if let Err(msg) = actions::check_plain_text(title) {
                        return err_reply(req_id, msg);
                    }
                }
            }
            match remote.host.task_brain_intake(submission) {
                Ok(receipt) => {
                    // Log action only — NEVER capture text!
                    remote.store.log(device_name, "submitted intake capture");
                    attach_id(
                        json!({ "type": "taskBrainIntakeReceipt", "receipt": receipt }),
                        req_id,
                    )
                }
                Err(_) => err_reply(req_id, "capture rejected"),
            }
        }

        Some("taskBrainApprove") => {
            let (task_id, item) = match requested_task(remote, message) {
                Ok(found) => found,
                Err(e) => return err_reply(req_id, e),
            };
            let Ok(decision) =
                serde_json::from_value::<ApprovalDecision>(message["decision"].clone())
            else {
                return err_reply(req_id, "missing or invalid decision");
            };
            let decision_kind = decision.kind();
            if actions::needs_recheck_for_task_item(
                item.approval_kind,
                item.domain,
                &item.context_bundle.gates,
                decision_kind,
            ) {
                let digest = actions::digest::approve_task_action(task_id, decision_kind);
                let proof: Option<RecheckProof> = message
                    .get("recheck")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                    return err_reply(req_id, e);
                }
            }
            match remote
                .host
                .task_brain_approve(task_id, decision, device_name)
            {
                Ok(receipt) => {
                    // Log the decision only — NEVER note text!
                    remote.store.log(
                        device_name,
                        &format!("task approval {decision_kind} on {task_id}"),
                    );
                    attach_id(
                        json!({ "type": "taskBrainApproved", "receipt": receipt }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        Some("taskBrainPort") => {
            let (task_id, _) = match requested_task(remote, message) {
                Ok(found) => found,
                Err(e) => return err_reply(req_id, e),
            };
            let digest = actions::digest::port_task(task_id, false);
            let proof: Option<RecheckProof> = message
                .get("recheck")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                return err_reply(req_id, e);
            }
            match remote.host.task_brain_port(task_id) {
                Ok(result) => {
                    remote
                        .store
                        .log(device_name, &format!("sent task {task_id} to AI"));
                    attach_id(
                        json!({ "type": "taskBrainLaunched", "result": result }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        Some("taskBrainSplit") => {
            let (task_id, _) = match requested_task(remote, message) {
                Ok(found) => found,
                Err(e) => return err_reply(req_id, e),
            };
            let Ok(subtasks) = serde_json::from_value::<Vec<String>>(message["subtasks"].clone())
            else {
                return err_reply(req_id, "missing or invalid subtasks");
            };
            match remote.host.task_brain_split(task_id, subtasks) {
                Ok(child_ids) => {
                    // Log the count only — NEVER subtask text!
                    remote.store.log(
                        device_name,
                        &format!("split task {task_id} into {} subtasks", child_ids.len()),
                    );
                    attach_id(
                        json!({ "type": "taskBrainSplitResult", "childIds": child_ids }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        Some("taskBrainResume") => {
            let (task_id, _) = match requested_task(remote, message) {
                Ok(found) => found,
                Err(e) => return err_reply(req_id, e),
            };
            let digest = actions::digest::port_task(task_id, true);
            let proof: Option<RecheckProof> = message
                .get("recheck")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                return err_reply(req_id, e);
            }
            match remote.host.task_brain_resume(task_id) {
                Ok(result) => {
                    remote
                        .store
                        .log(device_name, &format!("resumed AI on task {task_id}"));
                    attach_id(
                        json!({ "type": "taskBrainLaunched", "result": result }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        // ── External approval queue triage (A3; provisional ADR 0017) ────────
        Some("externalApprovalsList") => match remote.host.external_approvals_snapshot() {
            Ok(snapshot) => bound_external_approvals_reply(snapshot, req_id),
            Err(e) => err_reply(req_id, e),
        },

        Some("externalApprovalDecide") => {
            let Some(source_id) = message["sourceId"].as_str() else {
                return err_reply(req_id, "missing sourceId");
            };
            let Some(card_id) = message["cardId"].as_str() else {
                return err_reply(req_id, "missing cardId");
            };
            let Ok(decision) = serde_json::from_value::<crate::approvals::ApprovalDecisionKind>(
                message["decision"].clone(),
            ) else {
                return err_reply(req_id, "invalid decision");
            };
            let Some(content_hash) = message["contentHash"].as_str() else {
                return err_reply(req_id, "missing contentHash");
            };
            let note = message["note"].as_str().unwrap_or_default().to_owned();
            // Every remote external approval decision requires a fresh action-bound WebAuthn
            // re-check bound to the displayed card's canonical content hash, verified against
            // both the pre-recheck snapshot and the commit snapshot.
            let snap = match remote.host.external_approvals_snapshot() {
                Ok(s) => s,
                Err(e) => return err_reply(req_id, e),
            };
            let Some(card) = snap
                .cards
                .iter()
                .find(|c| c.source_id == source_id && c.id == card_id)
            else {
                return err_reply(req_id, "approval card not found");
            };
            if let Err(e) = crate::approvals::verify_card_content_hash(&snap, card, content_hash) {
                return err_reply(req_id, e);
            }
            let digest = actions::digest::approve_external_card(
                source_id,
                card_id,
                content_hash,
                decision.as_str(),
            );
            let proof: Option<RecheckProof> = message
                .get("recheck")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                return err_reply(req_id, e);
            }
            match remote.host.external_approval_decide(
                source_id,
                card_id,
                content_hash,
                decision,
                note,
                device_id,
                device_name,
            ) {
                Ok(receipt) => {
                    remote.store.log(
                        device_name,
                        &format!(
                            "external approval {} on {source_id}/{card_id}",
                            decision.as_str()
                        ),
                    );
                    attach_id(
                        json!({ "type": "externalApprovalReceipt", "receipt": receipt }),
                        req_id,
                    )
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        Some("externalApprovalBatchDecide") => {
            let Some(source_id) = message["sourceId"].as_str() else {
                return err_reply(req_id, "missing sourceId");
            };
            let Ok(card_ids) = serde_json::from_value::<Vec<String>>(message["cardIds"].clone())
            else {
                return err_reply(req_id, "missing or invalid cardIds");
            };
            if card_ids.is_empty() || card_ids.len() > crate::approvals::MAX_BATCH_SIZE {
                return err_reply(req_id, "invalid cardIds batch size");
            }
            let Ok(decision) = serde_json::from_value::<crate::approvals::ApprovalDecisionKind>(
                message["decision"].clone(),
            ) else {
                return err_reply(req_id, "invalid decision");
            };
            let Ok(content_hashes) =
                serde_json::from_value::<Vec<String>>(message["contentHashes"].clone())
            else {
                return err_reply(req_id, "missing or invalid contentHashes");
            };
            if content_hashes.len() != card_ids.len() {
                return err_reply(req_id, "mismatched cardIds and contentHashes length");
            }
            let note = message["note"].as_str().unwrap_or_default().to_owned();
            let snap = match remote.host.external_approvals_snapshot() {
                Ok(s) => s,
                Err(e) => return err_reply(req_id, e),
            };
            let mut card_hashes = Vec::with_capacity(card_ids.len());
            for (cid, expected_hash) in card_ids.iter().zip(content_hashes.iter()) {
                let Some(card) = snap
                    .cards
                    .iter()
                    .find(|c| c.source_id == source_id && c.id == *cid)
                else {
                    return err_reply(req_id, "approval card not found");
                };
                if let Err(e) =
                    crate::approvals::verify_card_content_hash(&snap, card, expected_hash)
                {
                    return err_reply(req_id, e);
                }
                card_hashes.push((cid.clone(), expected_hash.clone()));
            }
            let digest =
                actions::digest::approve_external_batch(source_id, &card_hashes, decision.as_str());
            let proof: Option<RecheckProof> = message
                .get("recheck")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if let Err(e) = remote.verify_recheck(source, device_id, &digest, proof.as_ref()) {
                return err_reply(req_id, e);
            }
            let count = card_ids.len();
            match remote.host.external_approval_batch_decide(
                source_id,
                card_ids,
                content_hashes,
                decision,
                note,
                device_id,
                device_name,
            ) {
                Ok(receipts) => {
                    remote.store.log(
                        device_name,
                        &format!(
                            "external approval batch {} ({count} cards) on {source_id}",
                            decision.as_str()
                        ),
                    );
                    bound_external_batch_receipts_reply(receipts, req_id)
                }
                Err(e) => err_reply(req_id, e),
            }
        }

        _ => err_reply(req_id, "not offered"),
    }
}

/// Serialized JSON reply cap for `/api/ws` external approval frames (4 KiB headroom under
/// `MAX_MESSAGE` = 64 KiB so framing and envelope overhead never trip the WebSocket limit).
const MAX_EXTERNAL_APPROVALS_WS_BYTES: usize = MAX_MESSAGE - 4 * 1024;

fn truncate_display_text(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_owned();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push_str("… [truncated]");
    out
}

fn bound_external_approvals_reply(
    mut snapshot: crate::approvals::ExternalApprovalsSnapshot,
    req_id: Option<&Value>,
) -> Value {
    // Populate composite canonical content hashes (including children) BEFORE filtering
    // terminal cards or truncating display fields so the phone binds its WebAuthn re-check to
    // the exact unmodified parent + child card contents.
    let pre_hashes: Vec<String> = snapshot
        .cards
        .iter()
        .map(|c| {
            if c.content_hash.is_empty() {
                crate::approvals::snapshot_card_content_hash(&snapshot, c)
            } else {
                c.content_hash.clone()
            }
        })
        .collect();
    for (card, hash) in snapshot.cards.iter_mut().zip(pre_hashes) {
        card.content_hash = hash;
    }
    // Filter terminal (approve/reject) cards strictly at presentation time so the underlying
    // snapshot still retains every child card's safety metadata for verification.
    snapshot.cards.retain(|c| {
        !c.sealed_receipt
            .as_ref()
            .is_some_and(|r| r.decision != crate::approvals::ApprovalDecisionKind::Defer)
    });
    for card in &mut snapshot.cards {
        card.title = truncate_display_text(&card.title, 256);
        card.summary = truncate_display_text(&card.summary, 1024);
        if let Some(ref dry) = card.dry_run_summary {
            card.dry_run_summary = Some(truncate_display_text(dry, 4096));
        }
    }
    let total_cards = snapshot.cards.len();
    let mut previews_omitted = 0usize;
    let mut truncated = false;

    let build =
        |snap: &crate::approvals::ExternalApprovalsSnapshot, omitted: usize, trunc: bool| {
            let mut msg = json!({
                "type": "externalApprovalsSnapshot",
                "snapshot": snap,
                "totalCards": total_cards,
            });
            if omitted > 0 {
                msg["previewsOmitted"] = json!(omitted);
            }
            if trunc {
                msg["truncated"] = json!(true);
            }
            attach_id(msg, req_id)
        };

    // O(N) single-pass byte budgeting: compute each card's serialized size once instead of
    // re-serializing the entire queue quadratically.
    const ENVELOPE_OVERHEAD: usize = 512;
    let mut card_sizes: Vec<usize> = snapshot
        .cards
        .iter()
        .map(|c| serde_json::to_vec(c).map(|b| b.len() + 1).unwrap_or(2048))
        .collect();
    let mut running_bytes: usize = ENVELOPE_OVERHEAD + card_sizes.iter().sum::<usize>();

    // Pass 1: drop inline screenshot previews from the tail until running budget fits.
    if running_bytes > MAX_EXTERNAL_APPROVALS_WS_BYTES {
        for idx in (0..snapshot.cards.len()).rev() {
            if running_bytes <= MAX_EXTERNAL_APPROVALS_WS_BYTES {
                break;
            }
            if let Some(prev) = snapshot.cards[idx].screenshot_path.take() {
                previews_omitted += 1;
                let saved = prev.len().saturating_add(24);
                card_sizes[idx] = card_sizes[idx].saturating_sub(saved);
                running_bytes = running_bytes.saturating_sub(saved);
            }
        }
    }

    // Pass 2: if still over budget, drop the largest cards first in O(N log N) without
    // re-serializing on every removal.
    if running_bytes > MAX_EXTERNAL_APPROVALS_WS_BYTES && !snapshot.cards.is_empty() {
        let mut order: Vec<usize> = (0..snapshot.cards.len()).collect();
        order.sort_by(|&a, &b| card_sizes[b].cmp(&card_sizes[a]).then_with(|| b.cmp(&a)));
        let mut keep = vec![true; snapshot.cards.len()];
        for idx in order {
            if running_bytes <= MAX_EXTERNAL_APPROVALS_WS_BYTES {
                break;
            }
            keep[idx] = false;
            running_bytes = running_bytes.saturating_sub(card_sizes[idx]);
            truncated = true;
        }
        let mut idx = 0usize;
        snapshot.cards.retain(|_| {
            let k = keep[idx];
            idx += 1;
            k
        });
    }

    // Final exact envelope check (at most a handful of tail pops if JSON escaping ran slightly
    // above the precomputed estimate).
    let mut reply = build(&snapshot, previews_omitted, truncated);
    while !snapshot.cards.is_empty()
        && !serde_json::to_vec(&reply)
            .map(|b| b.len() <= MAX_EXTERNAL_APPROVALS_WS_BYTES)
            .unwrap_or(false)
    {
        snapshot.cards.pop();
        truncated = true;
        reply = build(&snapshot, previews_omitted, truncated);
    }
    reply
}

fn bound_external_batch_receipts_reply(
    mut receipts: Vec<crate::approvals::SealedApprovalReceipt>,
    req_id: Option<&Value>,
) -> Value {
    let total = receipts.len();
    let mut truncated = false;
    // Never mutate receipt fields (`note`, `childIds`, etc.) because they are covered by
    // `payloadHash` + HMAC `mac`. When a batch reply exceeds MAX_EXTERNAL_APPROVALS_WS_BYTES,
    // paginate by trimming intact trailing receipts and signalling `truncated: true` so the
    // client reloads the authoritative snapshot.
    loop {
        let mut msg = json!({
            "type": "externalApprovalBatchReceipts",
            "receipts": &receipts,
            "totalReceipts": total,
        });
        if truncated {
            msg["truncated"] = json!(true);
        }
        let candidate = attach_id(msg, req_id);
        if receipts.is_empty()
            || serde_json::to_vec(&candidate)
                .map(|b| b.len() <= MAX_EXTERNAL_APPROVALS_WS_BYTES)
                .unwrap_or(false)
        {
            return candidate;
        }
        receipts.pop();
        truncated = true;
    }
}

fn compute_recheck_digest(
    remote: &Remote,
    action: &RecheckRequestAction,
) -> Result<[u8; 32], String> {
    match action {
        RecheckRequestAction::AllowPermission {
            channel_id,
            request_id,
        } => {
            let info = remote.host.chat_info(channel_id).ok_or("chat not found")?;
            if info.keyed || remote.host.is_profile_keyed(&info.profile_id) {
                return Err("allowing tools in a keyed session is desk only".into());
            }
            let card = info
                .pending
                .iter()
                .find(|r| r.request_id == *request_id)
                .ok_or("card is no longer pending")?;
            if actions::classify_card(card) != CardClass::Permission {
                return Err("card is not a permission request".into());
            }
            if card.default_to_no == Some(true) {
                return Err("this request must be approved at your desk".into());
            }
            Ok(actions::digest::allow_permission(channel_id, request_id))
        }
        RecheckRequestAction::ApprovePlan {
            channel_id,
            request_id,
        } => {
            let info = remote.host.chat_info(channel_id).ok_or("chat not found")?;
            if info.keyed || remote.host.is_profile_keyed(&info.profile_id) {
                return Err("plan cards on a keyed session are desk only".into());
            }
            let card = info
                .pending
                .iter()
                .find(|r| r.request_id == *request_id)
                .ok_or("card is no longer pending")?;
            if actions::classify_card(card) != CardClass::Plan {
                return Err("card is not a plan approval".into());
            }
            if card.default_to_no == Some(true) {
                return Err("this plan must be approved at your desk".into());
            }
            Ok(actions::digest::approve_plan(channel_id, request_id))
        }
        RecheckRequestAction::SendText { channel_id, text } => {
            let info = remote.host.chat_info(channel_id).ok_or("chat not found")?;
            let keyed = info.keyed || remote.host.is_profile_keyed(&info.profile_id);
            match actions::check_send(channel_id, text, info.mode, keyed)? {
                AuthLevel::Recheck(d) => Ok(d),
                AuthLevel::Phone => Ok(actions::digest::send_text(channel_id, info.mode, text)),
            }
        }
        RecheckRequestAction::CardText {
            channel_id,
            request_id,
            action,
            text,
        } => {
            let info = remote.host.chat_info(channel_id).ok_or("chat not found")?;
            if info.keyed || remote.host.is_profile_keyed(&info.profile_id) {
                return Err("sending text to a keyed session is desk only".into());
            }
            if !info.pending.iter().any(|r| r.request_id == *request_id) {
                return Err("card is no longer pending".into());
            }
            if action == "questionFreeText" {
                let mut any = false;
                for line in text.lines() {
                    if line.is_empty() {
                        continue;
                    }
                    let (_, val) = line.split_once('=').ok_or("malformed question answer")?;
                    actions::check_plain_text(val)?;
                    any = true;
                }
                if !any {
                    return Err("empty answer".into());
                }
            } else {
                actions::check_plain_text(text)?;
            }
            Ok(actions::digest::card_text(
                channel_id, request_id, action, info.mode, text,
            ))
        }
        RecheckRequestAction::RevokeDevice { target_device_id } => {
            let exists = remote
                .store
                .devices()
                .unwrap_or_default()
                .iter()
                .any(|d| d.id == *target_device_id);
            if !exists {
                return Err("device not found".into());
            }
            Ok(actions::digest::revoke_device(target_device_id))
        }
        RecheckRequestAction::ApproveTaskAction { task_id, decision } => {
            if !TASK_DECISIONS.contains(&decision.as_str()) {
                return Err("unknown task decision".into());
            }
            remote_task(remote, task_id)?;
            Ok(actions::digest::approve_task_action(task_id, decision))
        }
        RecheckRequestAction::PortTask { task_id, resume } => {
            remote_task(remote, task_id)?;
            Ok(actions::digest::port_task(task_id, *resume))
        }
        RecheckRequestAction::ApproveExternalCard {
            source_id,
            card_id,
            content_hash,
            decision,
        } => {
            let kind = match decision.as_str() {
                "approve" => crate::approvals::ApprovalDecisionKind::Approve,
                "reject" => crate::approvals::ApprovalDecisionKind::Reject,
                "defer" => crate::approvals::ApprovalDecisionKind::Defer,
                _ => return Err("unknown external approval decision".into()),
            };
            let snap = remote.host.external_approvals_snapshot()?;
            let card = snap
                .cards
                .iter()
                .find(|c| c.source_id == *source_id && c.id == *card_id)
                .ok_or("approval card not found")?;
            crate::approvals::verify_card_content_hash(&snap, card, content_hash)?;
            if card
                .sealed_receipt
                .as_ref()
                .is_some_and(|r| r.decision != crate::approvals::ApprovalDecisionKind::Defer)
            {
                return Err("approval card already has a terminal sealed decision".into());
            }
            let verified = crate::approvals::build_verified_input_from_snapshot(
                &snap,
                source_id,
                card_id,
                kind,
                String::new(),
                None,
            )?;
            if kind == crate::approvals::ApprovalDecisionKind::Approve
                && (!verified.prompt_injection_flags.is_empty()
                    || !verified.child_prompt_injection_flags.is_empty()
                    || verified.kill_switch_level != 0)
            {
                return Err("approval blocked by safety policy".into());
            }
            Ok(actions::digest::approve_external_card(
                source_id,
                card_id,
                content_hash,
                decision,
            ))
        }
        RecheckRequestAction::ApproveExternalBatch {
            source_id,
            card_ids,
            content_hashes,
            decision,
        } => {
            let kind = match decision.as_str() {
                "approve" => crate::approvals::ApprovalDecisionKind::Approve,
                "reject" => crate::approvals::ApprovalDecisionKind::Reject,
                "defer" => crate::approvals::ApprovalDecisionKind::Defer,
                _ => return Err("unknown external approval decision".into()),
            };
            if card_ids.is_empty()
                || card_ids.len() > crate::approvals::MAX_BATCH_SIZE
                || card_ids.len() != content_hashes.len()
            {
                return Err("invalid batch size or contentHashes".into());
            }
            let snap = remote.host.external_approvals_snapshot()?;
            let mut card_hashes = Vec::with_capacity(card_ids.len());
            for (card_id, expected_hash) in card_ids.iter().zip(content_hashes.iter()) {
                let card = snap
                    .cards
                    .iter()
                    .find(|c| c.source_id == *source_id && c.id == *card_id)
                    .ok_or("approval card not found")?;
                crate::approvals::verify_card_content_hash(&snap, card, expected_hash)?;
                if card
                    .sealed_receipt
                    .as_ref()
                    .is_some_and(|r| r.decision != crate::approvals::ApprovalDecisionKind::Defer)
                {
                    return Err("approval card already has a terminal sealed decision".into());
                }
                let verified = crate::approvals::build_verified_input_from_snapshot(
                    &snap,
                    source_id,
                    card_id,
                    kind,
                    String::new(),
                    None,
                )?;
                if kind == crate::approvals::ApprovalDecisionKind::Approve
                    && (!verified.prompt_injection_flags.is_empty()
                        || !verified.child_prompt_injection_flags.is_empty()
                        || verified.kill_switch_level != 0)
                {
                    return Err("approval batch blocked by safety policy".into());
                }
                card_hashes.push((card_id.clone(), expected_hash.clone()));
            }
            Ok(actions::digest::approve_external_batch(
                source_id,
                &card_hashes,
                decision,
            ))
        }
    }
}

/// A task the phone may see and act on in the authenticated projection. Secret tasks
/// answer exactly as missing ones do.
fn remote_task(remote: &Remote, task_id: &str) -> Result<TaskItem, String> {
    remote
        .host
        .task_brain_snapshot()?
        .for_remote()
        .items
        .into_iter()
        .find(|i| i.id == task_id)
        .ok_or_else(|| "task not found".to_owned())
}

/// The `taskId` a phone message names, with its task from the remote projection.
fn requested_task<'m>(remote: &Remote, message: &'m Value) -> Result<(&'m str, TaskItem), String> {
    let task_id = message["taskId"].as_str().ok_or("missing taskId")?;
    Ok((task_id, remote_task(remote, task_id)?))
}

/// Read up to `max_entries` from the transcript store, trimming individual huge blocks so the
/// phone stays fast and light.
fn load_transcript_page(
    host: &dyn SessionHost,
    session_id: &str,
    hint_store_key: Option<&str>,
    hint_source: Option<&str>,
    max_entries: usize,
) -> (Vec<crate::sessions::TranscriptEntry>, bool) {
    let resolved = match (hint_store_key, hint_source) {
        (Some(sk), src) if !sk.is_empty() => Some((sk.to_owned(), src.map(str::to_owned))),
        _ => host
            .locate_session(session_id)
            .map(|(sk, src)| (sk, Some(src))),
    };
    let Some((store_key, source)) = resolved else {
        return (Vec::new(), false);
    };
    let ask = (max_entries + 1).min(MAX_HISTORY_ENTRIES + 1);
    match host.chat_transcript(&store_key, session_id, source.as_deref(), ask) {
        Ok(mut entries) => {
            let has_more = entries.len() > max_entries;
            if has_more {
                let drop_count = entries.len() - max_entries;
                entries.drain(..drop_count);
            }
            (entries, has_more)
        }
        Err(_) => (Vec::new(), false),
    }
}

/// Helper for tests that only need fallback assets.
#[cfg(test)]
pub fn fallback_assets() -> Arc<dyn StaticAssets> {
    Arc::new(FallbackAssets)
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "task_brain_tests.rs"]
mod task_brain_tests;
