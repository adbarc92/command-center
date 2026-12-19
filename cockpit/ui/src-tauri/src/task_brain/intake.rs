//! Mobile intake: the phone's bearer token (only its SHA-256 is kept), a per-IP sliding-window
//! rate limiter, and the submission and receipt wire types.

use std::collections::{HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::IpAddr;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::privacy::PrivacyTier;
use super::types::Domain;
use crate::remote::perms::{make_user_only_dir, write_private};

const TOKEN_FILE: &str = "intake_token.json";
const LABEL_MAX_CHARS: usize = 64;
/// Tracked addresses before idle ones are swept.
const LIMITER_SWEEP_AT: usize = 1024;

/// A new token. `plaintext` is shown once and never written anywhere.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntakeTokenCreated {
    pub plaintext: String,
    pub label: String,
    pub created_at_ms: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredToken {
    sha256: String,
    label: String,
    created_at_ms: i64,
}

/// The single intake token, hashed at rest in `<dir>/intake_token.json`.
pub struct IntakeTokenStore {
    dir: PathBuf,
}

impl IntakeTokenStore {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        make_user_only_dir(&dir)?;
        Ok(Self { dir })
    }

    /// Mint 32 random bytes as the token, replacing any earlier one.
    pub fn create_or_rotate(&self, label: &str) -> Result<IntakeTokenCreated, String> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers: {e}"))?;
        let plaintext = URL_SAFE_NO_PAD.encode(bytes);
        let stored = StoredToken {
            sha256: sha256_hex(&plaintext),
            label: label.trim().chars().take(LABEL_MAX_CHARS).collect(),
            created_at_ms: now_ms(),
        };
        let json = serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?;
        make_user_only_dir(&self.dir)?;
        write_private(&self.path(), &json)?;
        Ok(IntakeTokenCreated {
            plaintext,
            label: stored.label,
            created_at_ms: stored.created_at_ms,
        })
    }

    /// Whether `candidate` is the current token, compared in constant time over the digests.
    pub fn verify(&self, candidate: &str) -> bool {
        let Some(stored) = self.load() else {
            return false;
        };
        let digest = sha256_hex(candidate);
        !candidate.is_empty() && ct_eq(digest.as_bytes(), stored.sha256.as_bytes())
    }

    pub fn revoke(&self) -> Result<(), String> {
        match std::fs::remove_file(self.path()) {
            Err(e) if e.kind() != ErrorKind::NotFound => {
                Err(format!("cannot revoke intake token: {e}"))
            }
            _ => Ok(()),
        }
    }

    pub fn has_token(&self) -> bool {
        self.load().is_some()
    }

    fn path(&self) -> PathBuf {
        self.dir.join(TOKEN_FILE)
    }

    fn load(&self) -> Option<StoredToken> {
        let bytes = std::fs::read(self.path()).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

fn sha256_hex(text: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(64);
    for &b in digest.as_slice() {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn now_ms() -> i64 {
    let now = SystemTime::now();
    let since = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

/// At most `max_requests` per address in any trailing `window`.
pub struct RateLimiter {
    max_requests: usize,
    window: Duration,
    seen: HashMap<IpAddr, VecDeque<Instant>>,
}

impl RateLimiter {
    pub fn new(max_requests: usize, window: Duration) -> Self {
        Self {
            max_requests,
            window,
            seen: HashMap::new(),
        }
    }

    /// Whether `ip` may make one more request at `now`; an allowed request is counted.
    pub fn allow(&mut self, ip: IpAddr, now: Instant) -> bool {
        let window = self.window;
        let live = |t: &Instant| now.saturating_duration_since(*t) < window;
        if self.seen.len() >= LIMITER_SWEEP_AT {
            self.seen.retain(|_, hits| hits.back().is_some_and(live));
        }
        let hits = self.seen.entry(ip).or_default();
        while hits.front().is_some_and(|t| !live(t)) {
            hits.pop_front();
        }
        if hits.len() >= self.max_requests {
            return false;
        }
        hits.push_back(now);
        true
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IntakeTargetQueue {
    #[default]
    Auto,
    Life,
    Ai,
}

impl IntakeTargetQueue {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Life => "life",
            Self::Ai => "ai",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeSubmission {
    pub text: String,
    pub title: Option<String>,
    /// `note`, `voice`, `task` or `life`.
    #[serde(default = "default_kind")]
    pub kind: String,
    /// `None` lets the desk pick the domain.
    pub domain: Option<Domain>,
    #[serde(default)]
    pub target_queue: IntakeTargetQueue,
}

fn default_kind() -> String {
    "note".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeReceipt {
    pub id: String,
    pub tier: PrivacyTier,
    pub blocked: bool,
    pub queue: String,
    pub reasons: Vec<String>,
}
