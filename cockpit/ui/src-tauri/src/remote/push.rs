//! Web Push (R4): Rust-side waiting tracker, push scheduler, endpoint allowlist, RFC 8291
//! (`aes128gcm`) payload encryption, and RFC 8292 (VAPID ES256) signing.
//!
//! Spec: `docs/superpowers/specs/remote-control-design.md` ("Push", "Tests").
//!
//! - Decided in Rust from Rust's own hosted chat state, completely independent of the webview's
//!   timers and desktop notification settings.
//! - A wait starts when Rust sees a pending card or a running-to-idle transition on a hosted chat
//!   (an already-idle chat at start is never pushed).
//! - Fires when a wait is unanswered for 2 minutes AND the desk is idle (≥ 2 min) or locked.
//! - At most one push per 5 minutes; each wait is pushed once; waits arriving during the cooldown
//!   are coalesced into the next eligible push.
//! - Payload is Vantage's own words ONLY ("1 session waits for you", "2 sessions wait for you";
//!   optional project folder names off by default). NEVER agent text, card content, or titles.
//! - Subscription endpoints must be `https:` on a known push service host (Apple, Google, Mozilla,
//!   Windows WNS) to prevent SSRF.

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use aes_gcm::aead::Aead;
use aes_gcm::{Aes128Gcm, KeyInit, Nonce};
use base64::Engine;
use hkdf::Hkdf;
use p256::ecdh::diffie_hellman;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use serde_json::json;
use sha2::Sha256;
use webauthn_rs::prelude::Url;

use super::auth::{b64, random};
use super::idle::DeskPresence;
use super::store::{self, PushSubscription};
use crate::agent_host::channels::ChatStatus;
use crate::providers::{KeyStore, Secret};

/// Wait must remain unanswered this long before pushing.
pub const WAIT_BEFORE_PUSH: Duration = Duration::from_secs(2 * 60);
/// Desk must be idle this long (or screen locked) before pushing.
pub const DESK_IDLE_THRESHOLD: Duration = Duration::from_secs(2 * 60);
/// Minimum interval between pushes.
pub const PUSH_COOLDOWN: Duration = Duration::from_secs(5 * 60);
/// Keystore entry id for the VAPID P-256 private scalar (base64url, 32 bytes).
pub const VAPID_KEY_ID: &str = "remote-vapid-p256";

/// Known push service host rules (RFC 8030 / browser vendors). Anything else is refused to block
/// SSRF against local or private services.
const EXACT_PUSH_HOSTS: &[&str] = &[
    "web.push.apple.com",
    "fcm.googleapis.com",
    "android.googleapis.com",
    "updates.push.services.mozilla.com",
];
const SUFFIX_PUSH_HOSTS: &[&str] = &[
    ".push.apple.com",
    ".push.services.mozilla.com",
    ".notify.windows.com",
];

/// Validate a phone-supplied Web Push subscription endpoint and keys.
pub fn validate_push_endpoint(endpoint: &str) -> Result<Url, String> {
    let url = Url::parse(endpoint.trim()).map_err(|_| "invalid push endpoint URL".to_owned())?;
    if url.scheme() != "https" {
        return Err("push endpoint must use https".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("push endpoint must not contain credentials".into());
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return Err("push endpoint must use the default HTTPS port".into());
        }
    }
    let Some(host) = url.host_str() else {
        return Err("push endpoint has no host".into());
    };
    let host = host.to_ascii_lowercase();
    let allowed = EXACT_PUSH_HOSTS.contains(&host.as_str())
        || SUFFIX_PUSH_HOSTS
            .iter()
            .any(|suffix| host.len() > suffix.len() && host.ends_with(suffix));
    if !allowed {
        return Err(format!("push host {host} is not a known push service"));
    }
    Ok(url)
}

pub fn validate_subscription(sub: &PushSubscription) -> Result<(), String> {
    validate_push_endpoint(&sub.endpoint)?;
    let p256dh = decode_b64url(&sub.p256dh)?;
    if p256dh.len() != 65 || p256dh[0] != 0x04 {
        return Err("invalid push p256dh public key".into());
    }
    PublicKey::from_sec1_bytes(&p256dh).map_err(|_| "invalid P-256 push key".to_owned())?;
    let auth = decode_b64url(&sub.auth)?;
    if auth.len() != 16 {
        return Err("invalid push auth secret".into());
    }
    Ok(())
}

fn decode_b64url(s: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .map_err(|_| "invalid base64url encoding".to_owned())
}

// ── Rust-side waiting tracker & scheduler ──────────────────────────────────────

#[derive(Clone, Debug)]
struct TrackedChat {
    last_status: ChatStatus,
    /// Present when this chat is currently in a push-eligible wait (pending card or
    /// running-to-idle transition seen by Rust).
    waiting_since: Option<Instant>,
    /// Whether the current wait episode has already been pushed.
    pushed: bool,
    /// Folder basename for optional project-name display (sanitized, never agent text).
    project_name: Option<String>,
}

/// Pure, time-injected scheduler for Web Push notifications, driven solely by Rust's `Channels`
/// state (never by the webview).
#[derive(Default)]
pub struct PushScheduler {
    chats: HashMap<String, TrackedChat>,
    last_push: Option<Instant>,
}

/// What a due push contains (Vantage's own words only).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushNotice {
    pub title: String,
    pub body: String,
    pub waiting_count: usize,
}

impl PushScheduler {
    /// Observe a hosted chat's status. Called on `ChatOpened`, `ChatStatusChanged`, or periodic
    /// sync from `Channels`.
    pub fn observe(
        &mut self,
        channel_id: &str,
        status: ChatStatus,
        project_name: Option<String>,
        now: Instant,
    ) {
        let project = project_name.and_then(|p| sanitize_project(&p));
        match self.chats.get_mut(channel_id) {
            Some(entry) => {
                if project.is_some() {
                    entry.project_name = project;
                }
                let prev = entry.last_status;
                entry.last_status = status;
                match status {
                    ChatStatus::Waiting => {
                        if entry.waiting_since.is_none() {
                            entry.waiting_since = Some(now);
                            entry.pushed = false;
                        }
                    }
                    ChatStatus::Idle => {
                        // Only a running-to-idle transition we observed starts a wait; an
                        // already-idle chat stays non-waiting.
                        if prev == ChatStatus::Running {
                            entry.waiting_since = Some(now);
                            entry.pushed = false;
                        }
                    }
                    ChatStatus::Running => {
                        entry.waiting_since = None;
                        entry.pushed = false;
                    }
                }
            }
            None => {
                let waiting_since = (status == ChatStatus::Waiting).then_some(now);
                self.chats.insert(
                    channel_id.to_owned(),
                    TrackedChat {
                        last_status: status,
                        waiting_since,
                        pushed: false,
                        project_name: project,
                    },
                );
            }
        }
    }

    pub fn remove(&mut self, channel_id: &str) {
        self.chats.remove(channel_id);
    }

    /// Check whether a push is due right now. Marks all currently due unpushed waits as pushed
    /// when returning `Some`.
    pub fn poll(
        &mut self,
        presence: DeskPresence,
        include_project_names: bool,
        now: Instant,
    ) -> Option<PushNotice> {
        if !presence.away(DESK_IDLE_THRESHOLD) {
            return None;
        }
        if self
            .last_push
            .is_some_and(|last| now.duration_since(last) < PUSH_COOLDOWN)
        {
            return None;
        }
        let due_ids: Vec<String> = self
            .chats
            .iter()
            .filter(|(_, c)| {
                !c.pushed
                    && c.waiting_since
                        .is_some_and(|since| now.duration_since(since) >= WAIT_BEFORE_PUSH)
            })
            .map(|(id, _)| id.clone())
            .collect();
        if due_ids.is_empty() {
            return None;
        }
        // Count every chat currently waiting (including those arriving during cooldown), and mark
        // every due unpushed wait as pushed so each wait pushes at most once.
        let mut projects = BTreeSet::new();
        let mut waiting_total = 0usize;
        for (id, chat) in &mut self.chats {
            if chat.waiting_since.is_some() {
                waiting_total += 1;
                if let Some(p) = &chat.project_name {
                    projects.insert(p.clone());
                }
            }
            if due_ids.contains(id) {
                chat.pushed = true;
            }
        }
        self.last_push = Some(now);
        Some(build_push_notice(
            waiting_total.max(due_ids.len()),
            &projects,
            include_project_names,
        ))
    }

    /// Currently waiting chat ids (for Rust's fallback list when the webview is stale).
    pub fn waiting_channels(&self) -> BTreeSet<String> {
        self.chats
            .iter()
            .filter(|(_, c)| c.waiting_since.is_some())
            .map(|(id, _)| id.clone())
            .collect()
    }
}

fn sanitize_project(raw: &str) -> Option<String> {
    let base = std::path::Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw);
    let clean: String = base.chars().filter(|c| !c.is_control()).take(40).collect();
    let trimmed = clean.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Build the notification payload using Vantage's own words ONLY — never agent text, card content,
/// or session titles.
pub fn build_push_notice(
    waiting_count: usize,
    projects: &BTreeSet<String>,
    include_project_names: bool,
) -> PushNotice {
    let base = match waiting_count {
        1 => "1 session waits for you".to_owned(),
        n => format!("{n} sessions wait for you"),
    };
    let body = if include_project_names && !projects.is_empty() {
        let names: Vec<&str> = projects.iter().take(3).map(String::as_str).collect();
        format!("{base} ({})", names.join(", "))
    } else {
        base
    };
    PushNotice {
        title: "Vantage".to_owned(),
        body,
        waiting_count,
    }
}

// ── VAPID keys (RFC 8292) & aes128gcm encryption (RFC 8291) ────────────────────

/// Load or generate the desk's P-256 VAPID keypair, keeping the private scalar in the OS
/// credential store (`providers::KeyStore`).
pub fn load_or_create_vapid(keys: &dyn KeyStore) -> Result<SecretKey, String> {
    if let Some(saved) = keys.get(VAPID_KEY_ID)? {
        let raw = decode_b64url(saved.expose())?;
        if raw.len() == 32 {
            if let Ok(sk) = SecretKey::from_slice(&raw) {
                return Ok(sk);
            }
        }
    }
    let sk = SecretKey::from_slice(&random::<32>())
        .or_else(|_| {
            // Practically impossible for 32 random bytes to be 0 or >= n, retry once.
            SecretKey::from_slice(&random::<32>())
        })
        .map_err(|e| format!("cannot generate VAPID key: {e}"))?;
    let encoded = b64(&sk.to_bytes());
    keys.set(VAPID_KEY_ID, &Secret::new(encoded))?;
    Ok(sk)
}

/// Uncompressed 65-byte P-256 public key as base64url (for `PushManager.subscribe`'s
/// `applicationServerKey`).
pub fn vapid_public_key_b64(sk: &SecretKey) -> String {
    let point = sk.public_key().to_encoded_point(false);
    b64(point.as_bytes())
}

/// Build the `Authorization: vapid t=<jwt>, k=<pub>` header (RFC 8292).
pub fn vapid_authorization(
    sk: &SecretKey,
    endpoint: &Url,
    subject: &str,
    now_secs: u64,
) -> Result<String, String> {
    let aud = format!(
        "{}://{}",
        endpoint.scheme(),
        endpoint.host_str().ok_or("no host")?
    );
    let header = b64(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({
        "aud": aud,
        "exp": now_secs + 12 * 3600,
        "sub": subject,
    })
    .to_string();
    let payload = b64(claims.as_bytes());
    let signing_input = format!("{header}.{payload}");
    let signing_key = SigningKey::from(sk.clone());
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = b64(&sig.to_bytes());
    let pub_b64 = vapid_public_key_b64(sk);
    Ok(format!("vapid t={signing_input}.{sig_b64}, k={pub_b64}"))
}

/// Encrypt a plaintext push payload per RFC 8291 (`aes128gcm` content encoding).
pub fn encrypt_web_push(
    sub_p256dh_b64: &str,
    sub_auth_b64: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let ua_pub_bytes = decode_b64url(sub_p256dh_b64)?;
    let ua_pub = PublicKey::from_sec1_bytes(&ua_pub_bytes).map_err(|_| "invalid subscriber key")?;
    let auth_secret = decode_b64url(sub_auth_b64)?;
    if auth_secret.len() != 16 {
        return Err("invalid auth secret".into());
    }

    // Ephemeral P-256 keypair + 16-byte random salt.
    let as_secret =
        SecretKey::from_slice(&random::<32>()).map_err(|_| "ephemeral key generation failed")?;
    let as_pub_point = as_secret.public_key().to_encoded_point(false);
    let as_pub_bytes = as_pub_point.as_bytes();
    let salt = random::<16>();

    // ECDH shared secret.
    let shared = diffie_hellman(as_secret.to_nonzero_scalar(), ua_pub.as_affine());

    // Step 1 (RFC 8291 §3.3): IKM = HKDF-Expand(HKDF-Extract(auth_secret, ecdh_secret), key_info, 32)
    let mut key_info = Vec::with_capacity(14 + 65 + 65);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(&ua_pub_bytes);
    key_info.extend_from_slice(as_pub_bytes);
    let hk_auth = Hkdf::<Sha256>::new(Some(&auth_secret), shared.raw_secret_bytes());
    let mut ikm = [0u8; 32];
    hk_auth
        .expand(&key_info, &mut ikm)
        .map_err(|_| "HKDF expand ikm failed")?;

    // Step 2 (RFC 8188 §2.2-2.3): CEK (16 bytes) and Nonce (12 bytes) from (salt, ikm).
    let hk_cek = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut cek = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    hk_cek
        .expand(b"Content-Encoding: aes128gcm\0", &mut cek)
        .map_err(|_| "HKDF expand cek failed")?;
    hk_cek
        .expand(b"Content-Encoding: nonce\0", &mut nonce_bytes)
        .map_err(|_| "HKDF expand nonce failed")?;

    // Plaintext + final record delimiter 0x02 (RFC 8188 §2).
    let mut padded = Vec::with_capacity(plaintext.len() + 1);
    padded.extend_from_slice(plaintext);
    padded.push(0x02);

    let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|_| "AES key init failed")?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), padded.as_ref())
        .map_err(|_| "AES-GCM encrypt failed")?;

    // RFC 8188 header: salt (16) || rs (4, u32 BE = 4096) || idlen (1 = 65) || keyid (65) || ciphertext
    let rs: u32 = 4096;
    let mut body = Vec::with_capacity(16 + 4 + 1 + as_pub_bytes.len() + ciphertext.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&rs.to_be_bytes());
    body.push(as_pub_bytes.len() as u8);
    body.extend_from_slice(as_pub_bytes);
    body.extend_from_slice(&ciphertext);
    Ok(body)
}

/// Send one encrypted Web Push notification to `sub`. Returns `Ok(false)` if the push service
/// responded 404/410 (subscription gone and should be removed).
pub async fn send_web_push(
    client: &reqwest::Client,
    vapid_key: &SecretKey,
    subject: &str,
    sub: &PushSubscription,
    notice: &PushNotice,
) -> Result<bool, String> {
    let url = validate_push_endpoint(&sub.endpoint)?;
    let payload = json!({
        "title": notice.title,
        "body": notice.body,
        "waiting": notice.waiting_count,
    })
    .to_string();
    let encrypted = encrypt_web_push(&sub.p256dh, &sub.auth, payload.as_bytes())?;
    let auth_header = vapid_authorization(vapid_key, &url, subject, store::now_secs())?;
    let resp = client
        .post(url.as_str())
        .header("TTL", "300")
        .header("Urgency", "high")
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("Authorization", auth_header)
        .body(encrypted)
        .send()
        .await
        .map_err(|e| format!("push request failed: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 404 || status.as_u16() == 410 {
        return Ok(false);
    }
    if !status.is_success() {
        return Err(format!("push service returned {status}"));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::FakeKeyStore;

    #[test]
    fn push_endpoint_allowlist_accepts_known_vendors_and_refuses_others() {
        for good in [
            "https://web.push.apple.com/QAbc123",
            "https://fcm.googleapis.com/fcm/send/abc",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
            "https://wns2-bl2p.notify.windows.com/w/?token=abc",
        ] {
            assert!(validate_push_endpoint(good).is_ok(), "{good}");
        }
        for bad in [
            "http://fcm.googleapis.com/fcm/send/abc",
            "https://127.0.0.1/push",
            "https://localhost/push",
            "https://100.64.0.5/push",
            "https://evil.example.com/push",
            "https://fcm.googleapis.com.evil.com/push",
            "https://user:pass@fcm.googleapis.com/push",
            "https://fcm.googleapis.com:8443/push",
            "https://push.apple.com/abc",
        ] {
            assert!(validate_push_endpoint(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn push_timing_two_minute_wait_idle_or_locked_five_minute_cap_and_once_per_wait() {
        let mut sched = PushScheduler::default();
        let t0 = Instant::now();
        let active = DeskPresence {
            idle: Some(Duration::from_secs(10)),
            locked: false,
        };
        let idle = DeskPresence {
            idle: Some(Duration::from_secs(120)),
            locked: false,
        };
        let locked = DeskPresence {
            idle: Some(Duration::from_secs(0)),
            locked: true,
        };

        // Already-idle chat at startup does NOT start a wait.
        sched.observe("c0", ChatStatus::Idle, Some("proj".into()), t0);
        assert!(sched
            .poll(idle, false, t0 + Duration::from_secs(300))
            .is_none());

        // Running -> Idle starts a wait at t0 + 10s.
        sched.observe("c1", ChatStatus::Running, Some("proj".into()), t0);
        let wait_start = t0 + Duration::from_secs(10);
        sched.observe("c1", ChatStatus::Idle, Some("proj".into()), wait_start);

        // Before 2 minutes: no push even if desk is idle.
        assert!(sched
            .poll(idle, false, wait_start + Duration::from_secs(119))
            .is_none());

        // At 2 minutes, if desk is active (not idle, not locked): no push.
        assert!(sched
            .poll(active, false, wait_start + Duration::from_secs(120))
            .is_none());

        // At 2 minutes, if desk is idle: pushes once!
        let p1 = sched
            .poll(idle, false, wait_start + Duration::from_secs(120))
            .expect("should push");
        assert_eq!(p1.body, "1 session waits for you");

        // Same wait is NOT pushed a second time even after cooldown.
        assert!(sched
            .poll(idle, false, wait_start + Duration::from_secs(600))
            .is_none());

        // A second chat enters Waiting right after p1 -> blocked by 5-minute cooldown.
        let w2 = wait_start + Duration::from_secs(130);
        sched.observe("c2", ChatStatus::Waiting, Some("other".into()), w2);
        assert!(sched
            .poll(locked, false, w2 + Duration::from_secs(120))
            .is_none());

        // Once 5-minute cooldown from p1 elapses, coalesces count of waiting chats!
        let p2 = sched
            .poll(
                locked,
                false,
                wait_start + Duration::from_secs(120) + PUSH_COOLDOWN,
            )
            .expect("should push after cooldown");
        assert_eq!(p2.body, "2 sessions wait for you");
    }

    #[test]
    fn canary_agent_text_never_appears_in_push_payload() {
        const CANARY: &str = "CANARY-AGENT-SECRET-9941";
        let mut sched = PushScheduler::default();
        let t0 = Instant::now();
        sched.observe("c1", ChatStatus::Waiting, Some("/work/vantage".into()), t0);
        let notice = sched
            .poll(
                DeskPresence {
                    idle: Some(Duration::from_secs(180)),
                    locked: false,
                },
                false,
                t0 + WAIT_BEFORE_PUSH,
            )
            .unwrap();
        assert_eq!(notice.body, "1 session waits for you");
        assert!(!notice.body.contains(CANARY));
        assert!(!notice.title.contains(CANARY));
        // Project names off by default: folder name not even included.
        assert!(!notice.body.contains("vantage"));

        // With opt-in project names enabled, only the sanitized basename appears.
        let mut projects = BTreeSet::new();
        projects.insert("vantage".into());
        let with_proj = build_push_notice(1, &projects, true);
        assert_eq!(with_proj.body, "1 session waits for you (vantage)");
    }

    #[test]
    fn vapid_key_persists_in_keystore_and_encrypts_rfc8291_payload() {
        let ks = FakeKeyStore::default();
        let k1 = load_or_create_vapid(&ks).unwrap();
        let k2 = load_or_create_vapid(&ks).unwrap();
        assert_eq!(vapid_public_key_b64(&k1), vapid_public_key_b64(&k2));

        let url = validate_push_endpoint("https://fcm.googleapis.com/fcm/send/test").unwrap();
        let auth =
            vapid_authorization(&k1, &url, "mailto:vantage@localhost", 1_700_000_000).unwrap();
        assert!(auth.starts_with("vapid t="));
        assert!(auth.contains(", k="));

        // Encrypt against a synthetic subscriber P-256 keypair.
        let sub_sk = SecretKey::from_slice(&random::<32>()).unwrap();
        let sub_pub = b64(sub_sk.public_key().to_encoded_point(false).as_bytes());
        let sub_auth = b64(&random::<16>());
        let ciphertext =
            encrypt_web_push(&sub_pub, &sub_auth, b"{\"body\":\"1 session waits\"}").unwrap();
        // RFC 8188 header (86 bytes) + ciphertext + 16-byte GCM tag.
        assert!(ciphertext.len() > 86 + 16);
        assert_eq!(ciphertext[20], 65);
    }
}
