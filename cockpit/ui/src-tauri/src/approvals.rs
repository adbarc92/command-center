//! Authenticated external approval write-back and local HMAC seal bridge (A2 / A3).
//!
//! Provisional design record: `docs/decisions/0017-provisional-approval-writeback-and-pwa-triage.md`.
//!
//! Security invariants:
//! - The 256-bit HMAC-SHA256 signing key lives exclusively in the OS credential store
//!   (`providers::KeyStore`) under `vantage.approval-seal.v1` and is never returned to the
//!   webview or Remote Control phone.
//! - Every receipt is hash-chained (`prev_hash` + `payload_hash`) and MAC-sealed over
//!   `vantage-approval-v1:{prev_hash}:{payload_hash}` with constant-time verification.
//! - Existing receipts are verified end-to-end before appending any new receipt; tampered,
//!   unsealed, replayed, prompt-injection-flagged, or kill-switched approvals fail closed.
//! - Files live under `<data>/approvals/` with owner-only ACLs (`remote::perms`).
//! - `external_send_performed` is always `false`; Vantage performs zero outbound network calls.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

use crate::external_sources::{self, ExternalSources, FeedRead};
use crate::providers::{KeyStore, Providers, Secret};
use crate::remote::perms;

/// Key identifier inside `providers::KeyStore`.
pub const SEAL_KEY_ID: &str = "vantage.approval-seal.v1";
/// Current receipt schema version.
pub const SCHEMA_VERSION: u32 = 1;
/// Genesis `prev_hash` (32 zero bytes as 64 lowercase hex chars).
pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// Maximum note length in Unicode scalar values.
pub const NOTE_MAX_CHARS: usize = 500;
/// Maximum cards allowed in a single batch sign-off.
pub const MAX_BATCH_SIZE: usize = 64;

const SOURCE_ID_MAX: usize = 64;
const CARD_ID_MAX: usize = 128;
const NONCE_MAX: usize = 128;

// ── RFC 2104 HMAC-SHA256 (zero external crates) ──────────────────────────────

/// Compute RFC 2104 HMAC-SHA256 over `message` with `key`.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut key_block = Zeroizing::new([0u8; BLOCK]);
    if key.len() > BLOCK {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = Zeroizing::new([0x36u8; BLOCK]);
    let mut opad = Zeroizing::new([0x5cu8; BLOCK]);
    for i in 0..BLOCK {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad.as_slice());
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad.as_slice());
    outer.update(inner_digest);
    outer.finalize().into()
}

/// Constant-time equality comparison for byte slices.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode_32(text: &str) -> Option<Zeroizing<[u8; 32]>> {
    if text.len() != 64 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Zeroizing::new([0u8; 32]);
    for i in 0..32 {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn random_hex_16() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("random bytes failed: {e}"))?;
    Ok(hex_encode(&bytes))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── Types ────────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalDecisionKind {
    Approve,
    Reject,
    Defer,
}

impl ApprovalDecisionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
            Self::Defer => "defer",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ApprovalActor {
    DesktopOwner,
    #[serde(rename_all = "camelCase")]
    RemotePasskey {
        device_id: String,
        device_name: String,
    },
}

fn deserialize_some<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Request to seal a single external approval decision.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionInput {
    pub source_id: String,
    pub card_id: String,
    pub decision: ApprovalDecisionKind,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub child_ids: Vec<String>,
    #[serde(default)]
    pub prompt_injection_flags: Vec<String>,
    #[serde(default)]
    pub child_prompt_injection_flags: Vec<String>,
    #[serde(default)]
    pub kill_switch_level: u32,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default)]
    pub expected_content_hash: Option<String>,
    #[serde(default)]
    pub reviewed_title: Option<String>,
    #[serde(default)]
    pub reviewed_summary: Option<String>,
    #[serde(default)]
    pub reviewed_estimated_spend_usd: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_some")]
    pub reviewed_dry_run_summary: Option<Option<String>>,
    #[serde(default)]
    pub reviewed_children: Option<Vec<ReviewedChildSnapshot>>,
}

/// Snapshot of a child card's reviewed display fields submitted by the desktop UI from the exact
/// feed snapshot the owner viewed, eliminating async hash races between display and commit.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedChildSnapshot {
    pub card_id: String,
    pub title: String,
    pub summary: String,
    pub estimated_spend_usd: f64,
    #[serde(default)]
    pub dry_run_summary: Option<String>,
}

/// Immutable, hash-chained, HMAC-SHA256 sealed approval decision receipt.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SealedApprovalReceipt {
    pub schema_version: u32,
    pub receipt_id: String,
    pub source_id: String,
    pub card_id: String,
    pub decision: ApprovalDecisionKind,
    pub note: String,
    pub child_ids: Vec<String>,
    pub actor: ApprovalActor,
    pub decided_at_ms: i64,
    pub nonce: String,
    pub prev_hash: String,
    pub payload_hash: String,
    pub mac: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content_hash: String,
    pub external_send_performed: bool,
}

/// Per-source sealed bridge file written to `<data>/approvals/sealed/<source_id>.json`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SealedSourceBridge {
    pub schema_version: u32,
    pub source_id: String,
    pub updated_at_ms: i64,
    pub head_hash: String,
    pub receipts: Vec<SealedApprovalReceipt>,
    pub bridge_mac: String,
}

/// Verification outcome for the approval ledger.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChainVerification {
    pub valid: bool,
    pub count: usize,
    pub head_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Projected approval card ready for desktop or Remote Control PWA triage.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalCard {
    pub id: String,
    pub source_id: String,
    pub source_name: String,
    pub kind: String,
    pub priority: String,
    pub title: String,
    pub summary: String,
    pub estimated_spend_usd: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dry_run_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_path: Option<String>,
    pub child_ids: Vec<String>,
    pub prompt_injection_flags: Vec<String>,
    pub kill_switch_level: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sealed_receipt: Option<SealedApprovalReceipt>,
}

impl PendingApprovalCard {
    /// Canonical SHA-256 fingerprint of the reviewed card contents so decisions fail closed if
    /// the feed mutates spend, title, summary, dry-run preview, child IDs, or safety flags
    /// between review and commit.
    pub fn content_hash(&self) -> String {
        let canonical = json!({
            "sourceId": self.source_id,
            "id": self.id,
            "kind": self.kind,
            "priority": self.priority,
            "title": self.title,
            "summary": self.summary,
            "estimatedSpendUsd": self.estimated_spend_usd.to_bits(),
            "dryRunSummary": self.dry_run_summary,
            "childIds": self.child_ids,
            "promptInjectionFlags": self.prompt_injection_flags,
            "killSwitchLevel": self.kill_switch_level,
        });
        hex_encode(&Sha256::digest(canonical.to_string().as_bytes()))
    }
}

/// Snapshot of pending external approval cards + kill-switch level.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalApprovalsSnapshot {
    pub cards: Vec<PendingApprovalCard>,
    pub kill_switch_level: u32,
    pub chain_valid: bool,
    pub receipt_count: usize,
}

// ── Validation helpers ───────────────────────────────────────────────────────

fn valid_source_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= SOURCE_ID_MAX
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'))
}

fn valid_card_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= CARD_ID_MAX
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
}

fn valid_nonce(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= NONCE_MAX
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn clean_note(raw: &str) -> Result<String, String> {
    if raw
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return Err("approval note must not contain control characters".into());
    }
    let trimmed = raw.trim();
    if trimmed.chars().count() > NOTE_MAX_CHARS {
        return Err(format!("approval note exceeds {NOTE_MAX_CHARS} characters"));
    }
    Ok(trimmed.to_owned())
}

/// Inline data-URI check matching `cockpit/ui/src/lib/ui/screenshot.ts` so remote phones never
/// receive filesystem paths or arbitrary URLs.
pub fn is_safe_inline_screenshot(src: &str) -> bool {
    let lower = src.trim();
    (lower.starts_with("data:image/png;base64,")
        || lower.starts_with("data:image/jpeg;base64,")
        || lower.starts_with("data:image/webp;base64,"))
        && lower.len() <= 48 * 1024
        && !lower.chars().any(char::is_whitespace)
}

fn compute_payload_hash(receipt: &SealedApprovalReceipt) -> String {
    let mut canonical = json!({
        "schemaVersion": receipt.schema_version,
        "receiptId": receipt.receipt_id,
        "sourceId": receipt.source_id,
        "cardId": receipt.card_id,
        "decision": receipt.decision,
        "note": receipt.note,
        "childIds": receipt.child_ids,
        "actor": receipt.actor,
        "decidedAtMs": receipt.decided_at_ms,
        "nonce": receipt.nonce,
        "prevHash": receipt.prev_hash,
        "externalSendPerformed": receipt.external_send_performed,
    });
    // Preserve backward compatibility with legacy receipts created before `contentHash` existed:
    // only include `"contentHash"` in the canonical payload when non-empty.
    if !receipt.content_hash.is_empty() {
        canonical
            .as_object_mut()
            .expect("canonical payload is an object")
            .insert("contentHash".into(), json!(receipt.content_hash));
    }
    hex_encode(&Sha256::digest(canonical.to_string().as_bytes()))
}

fn compute_receipt_mac(key: &[u8; 32], prev_hash: &str, payload_hash: &str) -> String {
    let msg = format!("vantage-approval-v1:{prev_hash}:{payload_hash}");
    hex_encode(&hmac_sha256(key, msg.as_bytes()))
}

fn compute_bridge_mac(
    key: &[u8; 32],
    source_id: &str,
    updated_at_ms: i64,
    head_hash: &str,
    receipts: &[SealedApprovalReceipt],
) -> String {
    let canonical = json!({
        "schemaVersion": SCHEMA_VERSION,
        "sourceId": source_id,
        "updatedAtMs": updated_at_ms,
        "headHash": head_hash,
        "receiptMacs": receipts.iter().map(|r| r.mac.as_str()).collect::<Vec<_>>(),
    });
    let msg = format!("vantage-approval-bridge-v1:{canonical}");
    hex_encode(&hmac_sha256(key, msg.as_bytes()))
}

// ── Engine ───────────────────────────────────────────────────────────────────

/// Thread-safe, OS-keyed approval seal engine.
pub struct ApprovalSealEngine {
    dir: PathBuf,
    keys: Arc<dyn KeyStore>,
    lock: Mutex<()>,
    #[cfg(test)]
    fail_after_bridge_writes: Mutex<Option<usize>>,
    #[cfg(test)]
    fail_ledger_write: Mutex<bool>,
}

impl ApprovalSealEngine {
    pub fn new(dir: PathBuf, keys: Arc<dyn KeyStore>) -> Self {
        Self {
            dir,
            keys,
            lock: Mutex::new(()),
            #[cfg(test)]
            fail_after_bridge_writes: Mutex::new(None),
            #[cfg(test)]
            fail_ledger_write: Mutex::new(false),
        }
    }

    pub fn ledger_path(&self) -> PathBuf {
        self.dir.join("receipts.jsonl")
    }

    pub fn sealed_dir(&self) -> PathBuf {
        self.dir.join("sealed")
    }

    pub fn source_bridge_path(&self, source_id: &str) -> Result<PathBuf, String> {
        if !valid_source_id(source_id) {
            return Err("invalid approval sourceId".into());
        }
        Ok(self.sealed_dir().join(format!("{source_id}.json")))
    }

    fn load_or_create_key(&self) -> Result<Zeroizing<[u8; 32]>, String> {
        if let Some(secret) = self.keys.get(SEAL_KEY_ID)? {
            return hex_decode_32(secret.expose())
                .ok_or_else(|| "corrupted approval seal key in credential store".to_owned());
        }
        let mut raw = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut *raw).map_err(|e| format!("cannot generate seal key: {e}"))?;
        let encoded = Secret::new(hex_encode(&*raw));
        self.keys.set(SEAL_KEY_ID, &encoded)?;
        Ok(raw)
    }

    fn load_existing_key(&self) -> Result<Option<Zeroizing<[u8; 32]>>, String> {
        match self.keys.get(SEAL_KEY_ID)? {
            Some(secret) => hex_decode_32(secret.expose())
                .map(Some)
                .ok_or_else(|| "corrupted approval seal key in credential store".to_owned()),
            None => Ok(None),
        }
    }

    fn read_receipts_raw(&self) -> Result<Vec<SealedApprovalReceipt>, String> {
        let path = self.ledger_path();
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("cannot read approval ledger: {e}")),
        };
        let mut receipts = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            let receipt: SealedApprovalReceipt = serde_json::from_str(line).map_err(|e| {
                format!(
                    "malformed approval receipt at line {}: {e}",
                    idx.saturating_add(1)
                )
            })?;
            receipts.push(receipt);
        }
        Ok(receipts)
    }

    fn verify_receipts_with_key(
        key: &[u8; 32],
        receipts: &[SealedApprovalReceipt],
    ) -> Result<String, String> {
        let mut expected_prev = GENESIS_HASH.to_owned();
        let mut seen_nonces = HashSet::with_capacity(receipts.len());
        for (idx, r) in receipts.iter().enumerate() {
            let line_no = idx + 1;
            if r.schema_version != SCHEMA_VERSION {
                return Err(format!(
                    "unsupported schemaVersion {} at receipt {line_no}",
                    r.schema_version
                ));
            }
            if r.external_send_performed {
                return Err(format!(
                    "receipt {line_no} claims externalSendPerformed=true"
                ));
            }
            if !valid_source_id(&r.source_id) || !valid_card_id(&r.card_id) {
                return Err(format!("receipt {line_no} has invalid identifiers"));
            }
            if !valid_nonce(&r.nonce) || !seen_nonces.insert(r.nonce.as_str()) {
                return Err(format!("receipt {line_no} has invalid or replayed nonce"));
            }
            if !ct_eq(r.prev_hash.as_bytes(), expected_prev.as_bytes()) {
                return Err(format!("receipt {line_no} breaks prevHash chain"));
            }
            let expected_payload = compute_payload_hash(r);
            if !ct_eq(r.payload_hash.as_bytes(), expected_payload.as_bytes()) {
                return Err(format!("receipt {line_no} payloadHash mismatch"));
            }
            let expected_mac = compute_receipt_mac(key, &r.prev_hash, &r.payload_hash);
            if !ct_eq(r.mac.as_bytes(), expected_mac.as_bytes()) {
                return Err(format!("receipt {line_no} MAC verification failed"));
            }
            expected_prev = r.payload_hash.clone();
        }
        Ok(expected_prev)
    }

    fn validate_input(
        input: &ApprovalDecisionInput,
        used_nonces: &HashSet<String>,
    ) -> Result<String, String> {
        if !valid_source_id(&input.source_id) {
            return Err("invalid approval sourceId".into());
        }
        if !valid_card_id(&input.card_id) {
            return Err("invalid approval cardId".into());
        }
        for child in &input.child_ids {
            if !valid_card_id(child) {
                return Err("invalid child cardId".into());
            }
        }
        let note = clean_note(&input.note)?;
        if input.decision == ApprovalDecisionKind::Approve {
            if !input.prompt_injection_flags.is_empty()
                || !input.child_prompt_injection_flags.is_empty()
            {
                return Err("approval refused: prompt injection flags present".into());
            }
            if input.kill_switch_level != 0 {
                return Err("approval refused: kill switch is active".into());
            }
        }
        if let Some(nonce) = input.nonce.as_deref() {
            if !valid_nonce(nonce) {
                return Err("invalid approval nonce".into());
            }
            if used_nonces.contains(nonce) {
                return Err("approval refused: duplicate nonce replay".into());
            }
        }
        Ok(note)
    }

    fn validate_actor(actor: &ApprovalActor) -> Result<(), String> {
        match actor {
            ApprovalActor::DesktopOwner => Ok(()),
            ApprovalActor::RemotePasskey {
                device_id,
                device_name,
            } => {
                if device_id.trim().is_empty() || device_name.trim().is_empty() {
                    return Err("unauthenticated remote actor".into());
                }
                Ok(())
            }
        }
    }

    fn write_ledger_and_bridges(
        &self,
        key: &[u8; 32],
        receipts: &[SealedApprovalReceipt],
        touched_sources: &HashSet<String>,
    ) -> Result<(), String> {
        perms::make_user_only_dir(&self.dir)?;
        perms::make_user_only_dir(&self.sealed_dir())?;

        // Serialize ledger and every touched bridge in memory first so no partial disk writes
        // happen on serialization errors.
        let mut ledger_buf = String::with_capacity(receipts.len() * 384);
        for r in receipts {
            let line = serde_json::to_string(r).map_err(|e| e.to_string())?;
            ledger_buf.push_str(&line);
            ledger_buf.push('\n');
        }

        struct StagedBridgeWrite {
            path: PathBuf,
            previous: Option<Vec<u8>>,
            next: Vec<u8>,
        }

        let updated_at_ms = now_ms();
        let mut sorted_sources: Vec<&String> = touched_sources.iter().collect();
        sorted_sources.sort();
        let mut bridge_writes: Vec<StagedBridgeWrite> = Vec::with_capacity(sorted_sources.len());
        for source_id in sorted_sources {
            let path = self.source_bridge_path(source_id)?;
            let previous = match std::fs::read(&path) {
                Ok(b) => Some(b),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(format!("read prior source bridge {}: {e}", path.display())),
            };
            let source_receipts: Vec<SealedApprovalReceipt> = receipts
                .iter()
                .filter(|r| &r.source_id == source_id)
                .cloned()
                .collect();
            let head_hash = source_receipts
                .last()
                .map(|r| r.payload_hash.clone())
                .unwrap_or_else(|| GENESIS_HASH.to_owned());
            let bridge_mac =
                compute_bridge_mac(key, source_id, updated_at_ms, &head_hash, &source_receipts);
            let bridge = SealedSourceBridge {
                schema_version: SCHEMA_VERSION,
                source_id: source_id.clone(),
                updated_at_ms,
                head_hash,
                receipts: source_receipts,
                bridge_mac,
            };
            let mut json = serde_json::to_vec_pretty(&bridge).map_err(|e| e.to_string())?;
            json.push(b'\n');
            bridge_writes.push(StagedBridgeWrite {
                path,
                previous,
                next: json,
            });
        }

        // Write bridges first with rollback on any error, then commit the authoritative ledger
        // last (rolling back all bridges if the ledger write fails). Any rollback error is
        // propagated so callers never mistake a partially rolled-back store for a clean abort.
        let mut written_bridges: Vec<usize> = Vec::with_capacity(bridge_writes.len());
        let rollback_bridges = |indices: &[usize], writes: &[StagedBridgeWrite]| -> Vec<String> {
            let mut errs = Vec::new();
            for &idx in indices.iter().rev() {
                let staged = &writes[idx];
                match &staged.previous {
                    Some(prev) => {
                        if let Err(e) = perms::write_private(&staged.path, prev) {
                            errs.push(format!("restore {}: {e}", staged.path.display()));
                        }
                    }
                    None => {
                        if let Err(e) = std::fs::remove_file(&staged.path) {
                            if e.kind() != std::io::ErrorKind::NotFound {
                                errs.push(format!("remove {}: {e}", staged.path.display()));
                            }
                        }
                    }
                }
            }
            errs
        };

        for (idx, staged) in bridge_writes.iter().enumerate() {
            #[cfg(test)]
            let injected_bridge_err = self
                .fail_after_bridge_writes
                .lock()
                .unwrap()
                .is_some_and(|limit| idx >= limit);
            #[cfg(not(test))]
            let injected_bridge_err = false;

            let write_res = if injected_bridge_err {
                Err("injected bridge write failure".to_owned())
            } else {
                perms::write_private(&staged.path, &staged.next)
            };
            if let Err(e) = write_res {
                let rb_errs = rollback_bridges(&written_bridges, &bridge_writes);
                if rb_errs.is_empty() {
                    return Err(format!(
                        "write source bridge {}: {e}",
                        staged.path.display()
                    ));
                }
                return Err(format!(
                    "write source bridge {}: {e}; rollback errors: {}",
                    staged.path.display(),
                    rb_errs.join("; ")
                ));
            }
            written_bridges.push(idx);
        }

        #[cfg(test)]
        let injected_ledger_err = *self.fail_ledger_write.lock().unwrap();
        #[cfg(not(test))]
        let injected_ledger_err = false;

        let ledger_res = if injected_ledger_err {
            Err("injected ledger write failure".to_owned())
        } else {
            perms::write_private(&self.ledger_path(), ledger_buf.as_bytes())
        };
        if let Err(e) = ledger_res {
            let rb_errs = rollback_bridges(&written_bridges, &bridge_writes);
            if rb_errs.is_empty() {
                return Err(format!("write approval ledger: {e}"));
            }
            return Err(format!(
                "write approval ledger: {e}; rollback errors: {}",
                rb_errs.join("; ")
            ));
        }
        Ok(())
    }

    /// Seal and persist one approval decision. Fails closed if the input is blocked or the
    /// existing chain fails verification.
    pub fn decide(
        &self,
        input: ApprovalDecisionInput,
        actor: ApprovalActor,
    ) -> Result<SealedApprovalReceipt, String> {
        let mut results = self.decide_batch(vec![input], actor)?;
        results
            .pop()
            .ok_or_else(|| "no approval receipt produced".to_owned())
    }

    /// Atomically validate and seal a batch of approval decisions (all-or-nothing validation).
    pub fn decide_batch(
        &self,
        inputs: Vec<ApprovalDecisionInput>,
        actor: ApprovalActor,
    ) -> Result<Vec<SealedApprovalReceipt>, String> {
        Self::validate_actor(&actor)?;
        if inputs.is_empty() {
            return Err("approval batch is empty".into());
        }
        if inputs.len() > MAX_BATCH_SIZE {
            return Err(format!("approval batch exceeds {MAX_BATCH_SIZE} cards"));
        }

        let _guard = self.lock.lock().unwrap();
        let mut receipts = self.read_receipts_raw()?;
        let key = if receipts.is_empty() {
            self.load_or_create_key()?
        } else {
            let Some(existing) = self.load_existing_key()? else {
                return Err(
                    "approval ledger verification failed: receipts exist but seal key is missing"
                        .into(),
                );
            };
            existing
        };

        let mut head_hash = Self::verify_receipts_with_key(&key, &receipts)
            .map_err(|e| format!("approval ledger verification failed: {e}"))?;

        let mut used_nonces: HashSet<String> = receipts.iter().map(|r| r.nonce.clone()).collect();
        let terminal_receipts: Vec<(&str, &str, &str)> = receipts
            .iter()
            .filter(|r| r.decision != ApprovalDecisionKind::Defer)
            .map(|r| {
                (
                    r.source_id.as_str(),
                    r.card_id.as_str(),
                    r.content_hash.as_str(),
                )
            })
            .collect();
        let mut batch_cards: HashSet<(String, String)> = HashSet::with_capacity(inputs.len());
        let mut validated = Vec::with_capacity(inputs.len());
        for input in inputs {
            let input_hash = input.expected_content_hash.as_deref().unwrap_or("");
            let conflicts_terminal = terminal_receipts.iter().any(|&(s, c, h)| {
                s == input.source_id
                    && c == input.card_id
                    && (h.is_empty() || input_hash.is_empty() || h == input_hash)
            });
            if conflicts_terminal {
                return Err("approval refused: card already has a terminal sealed decision".into());
            }
            let card_key = (input.source_id.clone(), input.card_id.clone());
            if !batch_cards.insert(card_key) {
                return Err("approval refused: duplicate card in batch".into());
            }
            let note = Self::validate_input(&input, &used_nonces)?;
            let nonce = match input.nonce.clone() {
                Some(n) => n,
                None => random_hex_16()?,
            };
            if !used_nonces.insert(nonce.clone()) {
                return Err("approval refused: duplicate nonce in batch".into());
            }
            validated.push((input, note, nonce));
        }

        let mut created = Vec::with_capacity(validated.len());
        let mut touched_sources = HashSet::new();
        for (input, note, nonce) in validated {
            let receipt_id = format!("appr_{}", random_hex_16()?);
            let mut receipt = SealedApprovalReceipt {
                schema_version: SCHEMA_VERSION,
                receipt_id,
                source_id: input.source_id.clone(),
                card_id: input.card_id,
                decision: input.decision,
                note,
                child_ids: input.child_ids,
                actor: actor.clone(),
                decided_at_ms: now_ms(),
                nonce,
                prev_hash: head_hash.clone(),
                payload_hash: String::new(),
                mac: String::new(),
                content_hash: input.expected_content_hash.unwrap_or_default(),
                external_send_performed: false,
            };
            receipt.payload_hash = compute_payload_hash(&receipt);
            receipt.mac = compute_receipt_mac(&key, &receipt.prev_hash, &receipt.payload_hash);
            head_hash = receipt.payload_hash.clone();
            touched_sources.insert(input.source_id);
            receipts.push(receipt.clone());
            created.push(receipt);
        }

        self.write_ledger_and_bridges(&key, &receipts, &touched_sources)?;
        Ok(created)
    }

    /// Return verified receipts (fails closed if any receipt on disk is tampered or unsealed).
    pub fn list_receipts(&self) -> Result<Vec<SealedApprovalReceipt>, String> {
        let _guard = self.lock.lock().unwrap();
        let receipts = self.read_receipts_raw()?;
        if receipts.is_empty() {
            return Ok(Vec::new());
        }
        let Some(key) = self.load_existing_key()? else {
            return Err("approval seal key missing for non-empty ledger".into());
        };
        Self::verify_receipts_with_key(&key, &receipts)?;
        Ok(receipts)
    }

    /// Verify the full hash chain and HMAC signatures on disk.
    pub fn verify_chain(&self) -> ChainVerification {
        let _guard = self.lock.lock().unwrap();
        let receipts = match self.read_receipts_raw() {
            Ok(r) => r,
            Err(e) => {
                return ChainVerification {
                    valid: false,
                    count: 0,
                    head_hash: GENESIS_HASH.to_owned(),
                    error: Some(e),
                };
            }
        };
        if receipts.is_empty() {
            return ChainVerification {
                valid: true,
                count: 0,
                head_hash: GENESIS_HASH.to_owned(),
                error: None,
            };
        }
        let key = match self.load_existing_key() {
            Ok(Some(k)) => k,
            Ok(None) => {
                return ChainVerification {
                    valid: false,
                    count: receipts.len(),
                    head_hash: GENESIS_HASH.to_owned(),
                    error: Some("approval seal key missing".into()),
                };
            }
            Err(e) => {
                return ChainVerification {
                    valid: false,
                    count: receipts.len(),
                    head_hash: GENESIS_HASH.to_owned(),
                    error: Some(e),
                };
            }
        };
        match Self::verify_receipts_with_key(&key, &receipts) {
            Ok(head_hash) => ChainVerification {
                valid: true,
                count: receipts.len(),
                head_hash,
                error: None,
            },
            Err(e) => ChainVerification {
                valid: false,
                count: receipts.len(),
                head_hash: GENESIS_HASH.to_owned(),
                error: Some(e),
            },
        }
    }

    /// Verify an individual per-source sealed bridge file against the OS key.
    pub fn verify_source_bridge(&self, source_id: &str) -> Result<SealedSourceBridge, String> {
        let _guard = self.lock.lock().unwrap();
        let path = self.source_bridge_path(source_id)?;
        let bytes = std::fs::read(&path)
            .map_err(|e| format!("cannot read sealed bridge for {source_id}: {e}"))?;
        let bridge: SealedSourceBridge = serde_json::from_slice(&bytes)
            .map_err(|e| format!("malformed sealed bridge for {source_id}: {e}"))?;
        if bridge.schema_version != SCHEMA_VERSION || bridge.source_id != source_id {
            return Err("sealed bridge header mismatch".into());
        }
        let Some(key) = self.load_existing_key()? else {
            return Err("approval seal key missing".into());
        };
        let expected = compute_bridge_mac(
            &key,
            &bridge.source_id,
            bridge.updated_at_ms,
            &bridge.head_hash,
            &bridge.receipts,
        );
        if !ct_eq(bridge.bridge_mac.as_bytes(), expected.as_bytes()) {
            return Err("sealed bridge MAC verification failed".into());
        }
        for r in &bridge.receipts {
            if r.source_id != source_id {
                return Err("sealed bridge contains foreign sourceId".into());
            }
            let expected_payload = compute_payload_hash(r);
            if !ct_eq(r.payload_hash.as_bytes(), expected_payload.as_bytes()) {
                return Err("sealed bridge receipt payloadHash mismatch".into());
            }
            let expected_mac = compute_receipt_mac(&key, &r.prev_hash, &r.payload_hash);
            if !ct_eq(r.mac.as_bytes(), expected_mac.as_bytes()) {
                return Err("sealed bridge receipt MAC mismatch".into());
            }
        }
        // Cross-check the bridge against the authoritative verified ledger so an uncommitted
        // bridge can never validate receipts absent from receipts.jsonl.
        let ledger_receipts = self.read_receipts_raw()?;
        if !ledger_receipts.is_empty() {
            Self::verify_receipts_with_key(&key, &ledger_receipts)?;
        }
        let expected_source_receipts: Vec<SealedApprovalReceipt> = ledger_receipts
            .into_iter()
            .filter(|r| r.source_id == source_id)
            .collect();
        if bridge.receipts != expected_source_receipts {
            return Err("sealed bridge diverges from authoritative approval ledger".into());
        }
        Ok(bridge)
    }
}

// ── External feed projection (A1 + A2 + A3 unified) ──────────────────────────

fn sanitize_flags(val: Option<&Value>) -> Vec<String> {
    let Some(v) = val else {
        return vec!["malformed_prompt_injection_flags".into()];
    };
    let Some(arr) = v.as_array() else {
        return vec!["malformed_prompt_injection_flags".into()];
    };
    if arr.is_empty() {
        return Vec::new();
    }
    let mut valid: Vec<String> = arr
        .iter()
        .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_owned)
        .collect();
    if valid.len() != arr.len() {
        valid.push("malformed_prompt_injection_flags".into());
    }
    valid
}

fn string_list(val: Option<&Value>) -> Option<Vec<String>> {
    let arr = val?.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str()?;
        if s.is_empty() {
            return None;
        }
        out.push(s.to_owned());
    }
    Some(out)
}

fn valid_priority(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 2 && b[0] == b'P' && b[1].is_ascii_digit()
}

/// Extract fail-closed approval cards from enabled external feeds, attaching latest sealed
/// receipts. When `remote_only` is true, non-inline `screenshotPath` values are stripped so no
/// host filesystem path ever crosses `/api/ws`.
pub fn project_external_approvals(
    reads: &[FeedRead],
    receipts: &[SealedApprovalReceipt],
    chain_valid: bool,
    remote_only: bool,
) -> ExternalApprovalsSnapshot {
    let mut latest_by_rev: HashMap<(&str, &str, &str), &SealedApprovalReceipt> = HashMap::new();
    let mut latest_legacy: HashMap<(&str, &str), &SealedApprovalReceipt> = HashMap::new();
    for r in receipts {
        if r.content_hash.is_empty() {
            latest_legacy.insert((r.source_id.as_str(), r.card_id.as_str()), r);
        } else {
            // Once a newer revision-bound receipt exists for this card, invalidate any older
            // legacy (hashless) receipt so it can never match an unseen future revision.
            latest_legacy.remove(&(r.source_id.as_str(), r.card_id.as_str()));
            latest_by_rev.insert(
                (
                    r.source_id.as_str(),
                    r.card_id.as_str(),
                    r.content_hash.as_str(),
                ),
                r,
            );
        }
    }

    let mut cards = Vec::new();
    let mut kill_switch_level = 0u32;

    for read in reads {
        let Some(feed) = &read.feed else {
            continue;
        };
        for item in &feed.items {
            if item.kind != "work" || item.status != "waiting" {
                continue;
            }
            let Some(appr) = item.approval.as_ref().and_then(Value::as_object) else {
                continue;
            };
            // Always fold safety metadata (killSwitchLevel) even if display fields are malformed
            // so a malformed child card can never lower or hide the feed's kill-switch level.
            let raw_level = match appr.get("killSwitchLevel").and_then(Value::as_u64) {
                Some(n) => u32::try_from(n).unwrap_or(u32::MAX),
                None => 1,
            };
            kill_switch_level = kill_switch_level.max(raw_level);
            let Some(kind) = appr.get("kind").and_then(Value::as_str) else {
                continue;
            };
            let Some(priority) = appr
                .get("priority")
                .and_then(Value::as_str)
                .filter(|p| valid_priority(p))
            else {
                continue;
            };
            let Some(spend) = appr
                .get("estimatedSpendUsd")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0)
            else {
                continue;
            };
            let Some(child_ids) = string_list(appr.get("childIds")) else {
                continue;
            };
            let Some(level_u64) = appr.get("killSwitchLevel").and_then(Value::as_u64) else {
                continue;
            };
            let Ok(level) = u32::try_from(level_u64) else {
                continue;
            };
            let dry_run_summary = match appr.get("dryRunSummary") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                _ => continue,
            };
            let raw_screenshot = match appr.get("screenshotPath") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                _ => continue,
            };
            let screenshot_path = if remote_only {
                raw_screenshot.filter(|s| is_safe_inline_screenshot(s))
            } else {
                raw_screenshot
            };
            let flags = sanitize_flags(appr.get("promptInjectionFlags"));
            kill_switch_level = kill_switch_level.max(level);
            cards.push(PendingApprovalCard {
                id: item.id.clone(),
                source_id: feed.source_id.clone(),
                source_name: feed.source_name.clone(),
                kind: kind.to_owned(),
                priority: priority.to_owned(),
                title: item.title.clone(),
                summary: item.detail.clone().unwrap_or_default(),
                estimated_spend_usd: spend,
                dry_run_summary,
                screenshot_path,
                child_ids,
                prompt_injection_flags: flags,
                kill_switch_level: level,
                content_hash: String::new(),
                sealed_receipt: None,
            });
        }
    }

    cards.sort_by(|a, b| a.priority.cmp(&b.priority).then_with(|| a.id.cmp(&b.id)));
    let mut snapshot = ExternalApprovalsSnapshot {
        cards,
        kill_switch_level,
        chain_valid,
        receipt_count: receipts.len(),
    };
    // Compute composite content hashes (including every referenced child's content hash) before
    // matching receipts, so a modified card or modified child never inherits a prior receipt.
    let hashes: Vec<String> = snapshot
        .cards
        .iter()
        .map(|c| snapshot_card_content_hash(&snapshot, c))
        .collect();
    for (card, hash) in snapshot.cards.iter_mut().zip(hashes) {
        card.content_hash = hash;
        if let Some(&receipt) = latest_by_rev
            .get(&(
                card.source_id.as_str(),
                card.id.as_str(),
                card.content_hash.as_str(),
            ))
            .or_else(|| latest_legacy.get(&(card.source_id.as_str(), card.id.as_str())))
        {
            card.sealed_receipt = Some(receipt.clone());
        }
    }
    snapshot
}

/// Canonical SHA-256 fingerprint for `card` within `snapshot`, incorporating both the card's own
/// contents and every referenced child card's content hash so mutating a child invalidates any
/// pending parent batch review.
pub fn snapshot_card_content_hash(
    snapshot: &ExternalApprovalsSnapshot,
    card: &PendingApprovalCard,
) -> String {
    let self_hash = card.content_hash();
    if card.child_ids.is_empty() {
        return self_hash;
    }
    let child_hashes: Vec<(&str, String)> = card
        .child_ids
        .iter()
        .map(|cid| {
            let h = snapshot
                .cards
                .iter()
                .find(|c| c.source_id == card.source_id && c.id == *cid)
                .map(PendingApprovalCard::content_hash)
                .unwrap_or_else(|| "MISSING".to_owned());
            (cid.as_str(), h)
        })
        .collect();
    let canonical = json!({
        "selfHash": self_hash,
        "children": child_hashes,
    });
    hex_encode(&Sha256::digest(canonical.to_string().as_bytes()))
}

/// Build an [`ApprovalDecisionInput`] strictly from the verified server-side snapshot (used by
/// Remote Control so a phone can NEVER strip `promptInjectionFlags` or `killSwitchLevel`).
pub fn build_verified_input_from_snapshot(
    snapshot: &ExternalApprovalsSnapshot,
    source_id: &str,
    card_id: &str,
    decision: ApprovalDecisionKind,
    note: String,
    nonce: Option<String>,
) -> Result<ApprovalDecisionInput, String> {
    let card = snapshot
        .cards
        .iter()
        .find(|c| c.source_id == source_id && c.id == card_id)
        .ok_or_else(|| "approval card not found".to_owned())?;
    let by_id: HashMap<&str, &PendingApprovalCard> = snapshot
        .cards
        .iter()
        .filter(|c| c.source_id == source_id)
        .map(|c| (c.id.as_str(), c))
        .collect();
    let mut child_flags = Vec::new();
    for cid in &card.child_ids {
        match by_id.get(cid.as_str()) {
            Some(child) => child_flags.extend(child.prompt_injection_flags.iter().cloned()),
            // Fail closed: if any referenced child card is missing or was dropped for malformed
            // fields, we cannot verify it is free of prompt-injection flags.
            None => child_flags.push(format!("missing_or_malformed_child:{cid}")),
        }
    }
    Ok(ApprovalDecisionInput {
        source_id: card.source_id.clone(),
        card_id: card.id.clone(),
        decision,
        note,
        child_ids: card.child_ids.clone(),
        prompt_injection_flags: card.prompt_injection_flags.clone(),
        child_prompt_injection_flags: child_flags,
        kill_switch_level: snapshot.kill_switch_level.max(card.kill_switch_level),
        nonce,
        expected_content_hash: Some(snapshot_card_content_hash(snapshot, card)),
        reviewed_title: None,
        reviewed_summary: None,
        reviewed_estimated_spend_usd: None,
        reviewed_dry_run_summary: None,
        reviewed_children: None,
    })
}

pub fn verify_card_content_hash(
    snapshot: &ExternalApprovalsSnapshot,
    card: &PendingApprovalCard,
    expected_content_hash: &str,
) -> Result<(), String> {
    if expected_content_hash.trim().is_empty() {
        return Err("approval refused: missing reviewed contentHash".into());
    }
    let live_hash = snapshot_card_content_hash(snapshot, card);
    if !ct_eq(expected_content_hash.as_bytes(), live_hash.as_bytes()) {
        return Err(
            "approval refused: card contents changed since review; refresh and review again".into(),
        );
    }
    Ok(())
}

fn verify_reviewed_card_unchanged(
    snapshot: &ExternalApprovalsSnapshot,
    card: &PendingApprovalCard,
    submitted: &ApprovalDecisionInput,
) -> Result<(), String> {
    if card
        .sealed_receipt
        .as_ref()
        .is_some_and(|r| r.decision != ApprovalDecisionKind::Defer)
    {
        return Err("approval refused: card already has a terminal sealed decision".into());
    }
    if submitted.child_ids != card.child_ids {
        return Err(
            "approval refused: card childIds changed since review; refresh and review again".into(),
        );
    }
    if let Some(ref expected_hash) = submitted.expected_content_hash {
        verify_card_content_hash(snapshot, card, expected_hash)?;
    }
    if let Some(ref title) = submitted.reviewed_title {
        if title != &card.title {
            return Err(
                "approval refused: card title changed since review; refresh and review again"
                    .into(),
            );
        }
    }
    if let Some(ref summary) = submitted.reviewed_summary {
        if summary != &card.summary {
            return Err(
                "approval refused: card summary changed since review; refresh and review again"
                    .into(),
            );
        }
    }
    if let Some(spend) = submitted.reviewed_estimated_spend_usd {
        if !spend.is_finite() || (spend - card.estimated_spend_usd).abs() > 1e-9 {
            return Err(
                "approval refused: card estimated spend changed since review; refresh and review again"
                    .into(),
            );
        }
    }
    if let Some(ref dry_run) = submitted.reviewed_dry_run_summary {
        if dry_run != &card.dry_run_summary {
            return Err(
                "approval refused: card dry-run preview changed since review; refresh and review again"
                    .into(),
            );
        }
    }
    if let Some(ref reviewed_children) = submitted.reviewed_children {
        if reviewed_children.len() != card.child_ids.len() {
            return Err(
                "approval refused: reviewed child count mismatch; refresh and review again".into(),
            );
        }
        for (expected_cid, rev_child) in card.child_ids.iter().zip(reviewed_children.iter()) {
            if &rev_child.card_id != expected_cid {
                return Err(
                    "approval refused: reviewed child IDs changed; refresh and review again".into(),
                );
            }
            let Some(live_child) = snapshot
                .cards
                .iter()
                .find(|c| c.source_id == card.source_id && c.id == *expected_cid)
            else {
                return Err(
                    "approval refused: reviewed child card is missing; refresh and review again"
                        .into(),
                );
            };
            if rev_child.title != live_child.title
                || rev_child.summary != live_child.summary
                || !rev_child.estimated_spend_usd.is_finite()
                || (rev_child.estimated_spend_usd - live_child.estimated_spend_usd).abs() > 1e-9
                || rev_child.dry_run_summary != live_child.dry_run_summary
            {
                return Err(
                    "approval refused: child card contents changed since review; refresh and review again"
                        .into(),
                );
            }
        }
    }
    Ok(())
}

// ── Tauri integration ────────────────────────────────────────────────────────

pub fn manage(app: &AppHandle) -> Arc<ApprovalSealEngine> {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("vantage-approvals"));
    let keys = Arc::clone(&app.state::<Arc<Providers>>().keys);
    Arc::new(ApprovalSealEngine::new(data_dir.join("approvals"), keys))
}

pub fn load_external_snapshot(
    app: &AppHandle,
    remote_only: bool,
) -> Result<ExternalApprovalsSnapshot, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("cannot resolve config directory: {e}"))?;
    let sources = app.state::<ExternalSources>();
    let reads = external_sources::read_all_default(&config_dir, &sources)?;
    let engine = app.state::<Arc<ApprovalSealEngine>>();
    let verification = engine.verify_chain();
    let receipts = if verification.valid {
        engine.list_receipts()?
    } else {
        Vec::new()
    };
    Ok(project_external_approvals(
        &reads,
        &receipts,
        verification.valid,
        remote_only,
    ))
}

/// Re-validate a single desktop/remote decision against the live external-feed snapshot so a
/// stale webview or caller cannot bypass newly active kill switches or child injection flags.
pub fn decide_against_snapshot(
    engine: &ApprovalSealEngine,
    snapshot: &ExternalApprovalsSnapshot,
    input: ApprovalDecisionInput,
    actor: ApprovalActor,
) -> Result<SealedApprovalReceipt, String> {
    let card = snapshot
        .cards
        .iter()
        .find(|c| c.source_id == input.source_id && c.id == input.card_id)
        .ok_or_else(|| "approval card not found".to_owned())?;
    verify_reviewed_card_unchanged(snapshot, card, &input)?;
    let verified = build_verified_input_from_snapshot(
        snapshot,
        &input.source_id,
        &input.card_id,
        input.decision,
        input.note,
        input.nonce,
    )?;
    engine.decide(verified, actor)
}

/// Re-validate a batch of decisions against the live external-feed snapshot before sealing.
pub fn decide_batch_against_snapshot(
    engine: &ApprovalSealEngine,
    snapshot: &ExternalApprovalsSnapshot,
    inputs: Vec<ApprovalDecisionInput>,
    actor: ApprovalActor,
) -> Result<Vec<SealedApprovalReceipt>, String> {
    if inputs.is_empty() {
        return Err("approval batch is empty".into());
    }
    let mut verified = Vec::with_capacity(inputs.len());
    for input in inputs {
        let card = snapshot
            .cards
            .iter()
            .find(|c| c.source_id == input.source_id && c.id == input.card_id)
            .ok_or_else(|| "approval card not found".to_owned())?;
        verify_reviewed_card_unchanged(snapshot, card, &input)?;
        verified.push(build_verified_input_from_snapshot(
            snapshot,
            &input.source_id,
            &input.card_id,
            input.decision,
            input.note,
            input.nonce,
        )?);
    }
    engine.decide_batch(verified, actor)
}

#[tauri::command]
pub async fn approvals_decide(
    app: AppHandle,
    input: ApprovalDecisionInput,
) -> Result<SealedApprovalReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = load_external_snapshot(&app, false)?;
        let engine = app.state::<Arc<ApprovalSealEngine>>();
        decide_against_snapshot(&engine, &snapshot, input, ApprovalActor::DesktopOwner)
    })
    .await
    .map_err(|e| format!("approval worker failed: {e}"))?
}

#[tauri::command]
pub async fn approvals_decide_batch(
    app: AppHandle,
    inputs: Vec<ApprovalDecisionInput>,
) -> Result<Vec<SealedApprovalReceipt>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = load_external_snapshot(&app, false)?;
        let engine = app.state::<Arc<ApprovalSealEngine>>();
        decide_batch_against_snapshot(&engine, &snapshot, inputs, ApprovalActor::DesktopOwner)
    })
    .await
    .map_err(|e| format!("approval batch worker failed: {e}"))?
}

#[tauri::command]
pub async fn approvals_list_receipts(app: AppHandle) -> Result<Vec<SealedApprovalReceipt>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let engine = app.state::<Arc<ApprovalSealEngine>>();
        engine.list_receipts()
    })
    .await
    .map_err(|e| format!("approval list worker failed: {e}"))?
}

#[tauri::command]
pub async fn approvals_verify_chain(app: AppHandle) -> ChainVerification {
    tauri::async_runtime::spawn_blocking(move || {
        let engine = app.state::<Arc<ApprovalSealEngine>>();
        engine.verify_chain()
    })
    .await
    .unwrap_or_else(|e| ChainVerification {
        valid: false,
        count: 0,
        head_hash: GENESIS_HASH.to_owned(),
        error: Some(format!("approval verify worker failed: {e}")),
    })
}

#[tauri::command]
pub async fn approvals_list_pending(app: AppHandle) -> Result<ExternalApprovalsSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || load_external_snapshot(&app, false))
        .await
        .map_err(|e| format!("approval snapshot worker failed: {e}"))?
}

// ── Unit & Security Oracle Tests ─────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MemoryKeyStore {
        entries: Mutex<HashMap<String, String>>,
    }

    impl KeyStore for MemoryKeyStore {
        fn set(&self, id: &str, value: &Secret) -> Result<(), String> {
            self.entries
                .lock()
                .unwrap()
                .insert(id.to_owned(), value.expose().to_owned());
            Ok(())
        }

        fn get(&self, id: &str) -> Result<Option<Secret>, String> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .map(Secret::new))
        }

        fn delete(&self, id: &str) -> Result<(), String> {
            self.entries.lock().unwrap().remove(id);
            Ok(())
        }

        fn name(&self) -> &'static str {
            "in-memory test keystore"
        }
    }

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "vantage-approvals-test-{label}-{}",
            random_hex_16().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_input(card_id: &str, decision: ApprovalDecisionKind) -> ApprovalDecisionInput {
        ApprovalDecisionInput {
            source_id: "desk-queue".into(),
            card_id: card_id.into(),
            decision,
            note: "Verified dry-run".into(),
            child_ids: vec!["c1".into(), "c2".into()],
            prompt_injection_flags: vec![],
            child_prompt_injection_flags: vec![],
            kill_switch_level: 0,
            nonce: None,
            expected_content_hash: None,
            reviewed_title: None,
            reviewed_summary: None,
            reviewed_estimated_spend_usd: None,
            reviewed_dry_run_summary: None,
            reviewed_children: None,
        }
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_test_case_2() {
        // RFC 4231 Test Case 2: Key = "Jefe", Data = "what do ya want for nothing?"
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn seals_hash_chained_receipts_and_verifies_source_bridge() {
        let dir = temp_dir("chain");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        let r1 = engine
            .decide(
                sample_input("card-1", ApprovalDecisionKind::Approve),
                ApprovalActor::DesktopOwner,
            )
            .unwrap();
        assert_eq!(r1.prev_hash, GENESIS_HASH);
        assert!(!r1.external_send_performed);

        let r2 = engine
            .decide(
                sample_input("card-2", ApprovalDecisionKind::Reject),
                ApprovalActor::RemotePasskey {
                    device_id: "dev-1".into(),
                    device_name: "Phone".into(),
                },
            )
            .unwrap();
        assert_eq!(r2.prev_hash, r1.payload_hash);

        let check = engine.verify_chain();
        assert!(check.valid, "{:?}", check.error);
        assert_eq!(check.count, 2);
        assert_eq!(check.head_hash, r2.payload_hash);

        let bridge = engine.verify_source_bridge("desk-queue").unwrap();
        assert_eq!(bridge.receipts.len(), 2);
        assert_eq!(bridge.head_hash, r2.payload_hash);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_tampered_unsealed_wrong_key_and_replayed_receipts() {
        let dir = temp_dir("tamper");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), Arc::clone(&keys) as Arc<dyn KeyStore>);

        let mut first = sample_input("card-1", ApprovalDecisionKind::Approve);
        first.nonce = Some("nonce-fixed-01".into());
        engine.decide(first, ApprovalActor::DesktopOwner).unwrap();

        // Replay with identical nonce must fail closed.
        let mut replay = sample_input("card-2", ApprovalDecisionKind::Approve);
        replay.nonce = Some("nonce-fixed-01".into());
        let err = engine
            .decide(replay, ApprovalActor::DesktopOwner)
            .unwrap_err();
        assert!(err.contains("replay"), "unexpected err: {err}");

        // Tampering with decision in ledger must break verification and block new appends.
        let ledger = engine.ledger_path();
        let original = std::fs::read_to_string(&ledger).unwrap();
        let tampered = original.replace("\"approve\"", "\"reject\"");
        std::fs::write(&ledger, &tampered).unwrap();

        let check = engine.verify_chain();
        assert!(!check.valid);
        assert!(engine.list_receipts().is_err());
        assert!(engine
            .decide(
                sample_input("card-3", ApprovalDecisionKind::Approve),
                ApprovalActor::DesktopOwner,
            )
            .is_err());

        // Restore valid ledger, then swap signing key -> MAC verification must fail.
        std::fs::write(&ledger, &original).unwrap();
        assert!(engine.verify_chain().valid);
        keys.set(SEAL_KEY_ID, &Secret::new("11".repeat(32)))
            .unwrap();
        assert!(!engine.verify_chain().valid);
        assert!(engine.verify_source_bridge("desk-queue").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_injection_flagged_kill_switched_and_unauthenticated_approvals() {
        let dir = temp_dir("refusal");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        let mut flagged = sample_input("card-inj", ApprovalDecisionKind::Approve);
        flagged.prompt_injection_flags = vec!["ignore_previous_instructions".into()];
        assert!(engine
            .decide(flagged.clone(), ApprovalActor::DesktopOwner)
            .is_err());

        // Rejecting a flagged card is still permitted.
        flagged.decision = ApprovalDecisionKind::Reject;
        assert!(engine.decide(flagged, ApprovalActor::DesktopOwner).is_ok());

        // Child injection flags block parent batch approve.
        let mut child_flagged = sample_input("card-batch", ApprovalDecisionKind::Approve);
        child_flagged.child_prompt_injection_flags = vec!["hidden_instruction".into()];
        assert!(engine
            .decide(child_flagged, ApprovalActor::DesktopOwner)
            .is_err());

        // Kill switch blocks approve.
        let mut paused = sample_input("card-ks", ApprovalDecisionKind::Approve);
        paused.kill_switch_level = 1;
        assert!(engine.decide(paused, ApprovalActor::DesktopOwner).is_err());

        // Path traversal sourceId refused.
        let mut bad_source = sample_input("card-path", ApprovalDecisionKind::Approve);
        bad_source.source_id = "../escape".into();
        assert!(engine
            .decide(bad_source, ApprovalActor::DesktopOwner)
            .is_err());

        // Empty remote actor identity refused.
        assert!(engine
            .decide(
                sample_input("card-anon", ApprovalDecisionKind::Approve),
                ApprovalActor::RemotePasskey {
                    device_id: "".into(),
                    device_name: "".into(),
                },
            )
            .is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_decide_is_atomic_on_validation_failure() {
        let dir = temp_dir("batch");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        let ok_card = sample_input("card-ok", ApprovalDecisionKind::Approve);
        let mut bad_card = sample_input("card-bad", ApprovalDecisionKind::Approve);
        bad_card.prompt_injection_flags = vec!["exfil".into()];

        assert!(engine
            .decide_batch(vec![ok_card, bad_card], ApprovalActor::DesktopOwner)
            .is_err());
        // Zero receipts written because validation failed atomically.
        assert_eq!(engine.list_receipts().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_decide_rolls_back_on_bridge_and_ledger_persistence_failures() {
        let dir = temp_dir("persist_rollback");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        let mut seed = sample_input("card-seed", ApprovalDecisionKind::Approve);
        seed.source_id = "source-a".into();
        engine.decide(seed, ApprovalActor::DesktopOwner).unwrap();
        assert_eq!(engine.list_receipts().unwrap().len(), 1);
        assert_eq!(
            engine
                .verify_source_bridge("source-a")
                .unwrap()
                .receipts
                .len(),
            1
        );

        // Case 1: fail AFTER source-a bridge has already been overwritten (index 1 = source-b).
        *engine.fail_after_bridge_writes.lock().unwrap() = Some(1);
        let mut a2 = sample_input("card-a2", ApprovalDecisionKind::Approve);
        a2.source_id = "source-a".into();
        let mut b1 = sample_input("card-b1", ApprovalDecisionKind::Approve);
        b1.source_id = "source-b".into();
        assert!(engine
            .decide_batch(vec![a2.clone(), b1.clone()], ApprovalActor::DesktopOwner)
            .is_err());
        *engine.fail_after_bridge_writes.lock().unwrap() = None;

        // source-a was written and rolled back cleanly; source-b does not exist; ledger still 1.
        assert_eq!(engine.list_receipts().unwrap().len(), 1);
        assert!(engine.verify_chain().valid);
        assert_eq!(
            engine
                .verify_source_bridge("source-a")
                .unwrap()
                .receipts
                .len(),
            1
        );
        assert!(!engine.source_bridge_path("source-b").unwrap().exists());

        // Case 2: both bridges succeed, then ledger persistence fails -> BOTH bridges roll back.
        *engine.fail_ledger_write.lock().unwrap() = true;
        assert!(engine
            .decide_batch(vec![a2, b1], ApprovalActor::DesktopOwner)
            .is_err());
        *engine.fail_ledger_write.lock().unwrap() = false;

        assert_eq!(engine.list_receipts().unwrap().len(), 1);
        assert!(engine.verify_chain().valid);
        assert_eq!(
            engine
                .verify_source_bridge("source-a")
                .unwrap()
                .receipts
                .len(),
            1
        );
        assert!(!engine.source_bridge_path("source-b").unwrap().exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_revalidation_refuses_stale_webview_input_when_live_feed_blocks() {
        let dir = temp_dir("desktop_reval");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        let snapshot = ExternalApprovalsSnapshot {
            cards: vec![
                PendingApprovalCard {
                    id: "batch-1".into(),
                    source_id: "desk-queue".into(),
                    source_name: "Desk Queue".into(),
                    kind: "desk_batch_bundle".into(),
                    priority: "P1".into(),
                    title: "Batch".into(),
                    summary: "".into(),
                    estimated_spend_usd: 0.0,
                    dry_run_summary: None,
                    screenshot_path: None,
                    child_ids: vec!["child-flagged".into()],
                    prompt_injection_flags: vec![],
                    kill_switch_level: 0,
                    content_hash: String::new(),
                    sealed_receipt: None,
                },
                PendingApprovalCard {
                    id: "child-flagged".into(),
                    source_id: "desk-queue".into(),
                    source_name: "Desk Queue".into(),
                    kind: "desk_batch_bundle".into(),
                    priority: "P1".into(),
                    title: "Child".into(),
                    summary: "".into(),
                    estimated_spend_usd: 0.0,
                    dry_run_summary: None,
                    screenshot_path: None,
                    child_ids: vec![],
                    prompt_injection_flags: vec!["prompt_injection".into()],
                    kill_switch_level: 1,
                    content_hash: String::new(),
                    sealed_receipt: None,
                },
            ],
            kill_switch_level: 1,
            chain_valid: true,
            receipt_count: 0,
        };

        let mut stale_input = sample_input("batch-1", ApprovalDecisionKind::Approve);
        stale_input.child_ids = vec!["child-flagged".into()];
        assert!(decide_against_snapshot(
            &engine,
            &snapshot,
            stale_input,
            ApprovalActor::DesktopOwner
        )
        .is_err());
        assert_eq!(engine.list_receipts().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_terminal_conflicts_content_mutations_and_preserves_rejected_child_flags() {
        let dir = temp_dir("terminal_and_content");
        let keys = Arc::new(MemoryKeyStore::default());
        let engine = ApprovalSealEngine::new(dir.clone(), keys);

        // 1. Deferring a card allows revisiting and approving it later, but once terminally
        // approved (e.g. from phone), a conflicting desktop reject MUST fail closed.
        let mut defer_card = sample_input("card-life", ApprovalDecisionKind::Defer);
        defer_card.child_ids = vec![];
        engine
            .decide(
                defer_card,
                ApprovalActor::RemotePasskey {
                    device_id: "phone-1".into(),
                    device_name: "Phone".into(),
                },
            )
            .unwrap();
        let mut approve_card = sample_input("card-life", ApprovalDecisionKind::Approve);
        approve_card.child_ids = vec![];
        engine
            .decide(
                approve_card,
                ApprovalActor::RemotePasskey {
                    device_id: "phone-1".into(),
                    device_name: "Phone".into(),
                },
            )
            .unwrap();
        let mut conflict_reject = sample_input("card-life", ApprovalDecisionKind::Reject);
        conflict_reject.child_ids = vec![];
        assert!(engine
            .decide(conflict_reject, ApprovalActor::DesktopOwner)
            .is_err());

        // Duplicate card key inside a single batch must fail atomically.
        let dup_a = sample_input("card-dup", ApprovalDecisionKind::Approve);
        let dup_b = sample_input("card-dup", ApprovalDecisionKind::Reject);
        assert!(engine
            .decide_batch(vec![dup_a, dup_b], ApprovalActor::DesktopOwner)
            .is_err());

        // 2. Post-review content mutation (spend increased or childIds replaced) is refused.
        let mut mutated_snap = ExternalApprovalsSnapshot {
            cards: vec![PendingApprovalCard {
                id: "card-spend".into(),
                source_id: "desk-queue".into(),
                source_name: "Desk Queue".into(),
                kind: "desk_batch_bundle".into(),
                priority: "P1".into(),
                title: "Deploy".into(),
                summary: "Clean".into(),
                estimated_spend_usd: 500.0,
                dry_run_summary: Some("dry-run".into()),
                screenshot_path: None,
                child_ids: vec!["c1".into()],
                prompt_injection_flags: vec![],
                kill_switch_level: 0,
                content_hash: String::new(),
                sealed_receipt: None,
            }],
            kill_switch_level: 0,
            chain_valid: true,
            receipt_count: 2,
        };
        let mut reviewed_zero_spend = sample_input("card-spend", ApprovalDecisionKind::Approve);
        reviewed_zero_spend.child_ids = vec!["c1".into()];
        reviewed_zero_spend.reviewed_estimated_spend_usd = Some(0.0);
        assert!(decide_against_snapshot(
            &engine,
            &mutated_snap,
            reviewed_zero_spend,
            ApprovalActor::DesktopOwner,
        )
        .is_err());

        // 2b. JSON null for reviewedDryRunSummary must deserialize as Some(None) so adding a
        // dry-run preview after review fails closed; changing summary also fails closed.
        let json_null_input: ApprovalDecisionInput = serde_json::from_value(json!({
            "sourceId": "desk-queue",
            "cardId": "card-spend",
            "decision": "approve",
            "childIds": ["c1"],
            "reviewedTitle": "Deploy",
            "reviewedSummary": "Clean",
            "reviewedEstimatedSpendUsd": 500.0,
            "reviewedDryRunSummary": null
        }))
        .unwrap();
        assert_eq!(json_null_input.reviewed_dry_run_summary, Some(None));
        assert!(decide_against_snapshot(
            &engine,
            &mutated_snap,
            json_null_input,
            ApprovalActor::DesktopOwner,
        )
        .is_err());
        let json_changed_summary: ApprovalDecisionInput = serde_json::from_value(json!({
            "sourceId": "desk-queue",
            "cardId": "card-spend",
            "decision": "approve",
            "childIds": ["c1"],
            "reviewedTitle": "Deploy",
            "reviewedSummary": "Different description",
            "reviewedEstimatedSpendUsd": 500.0,
            "reviewedDryRunSummary": "dry-run"
        }))
        .unwrap();
        assert!(decide_against_snapshot(
            &engine,
            &mutated_snap,
            json_changed_summary,
            ApprovalActor::DesktopOwner,
        )
        .is_err());

        // 3. Even after a flagged child is rejected (carries a terminal receipt), the complete
        // safety projection retains the child so approving its parent still fails closed.
        let mut child_reject = sample_input("child-bad", ApprovalDecisionKind::Reject);
        child_reject.child_ids = vec![];
        let child_receipt = engine
            .decide(child_reject, ApprovalActor::DesktopOwner)
            .unwrap();
        mutated_snap.cards.push(PendingApprovalCard {
            id: "parent-batch".into(),
            source_id: "desk-queue".into(),
            source_name: "Desk Queue".into(),
            kind: "desk_batch_bundle".into(),
            priority: "P1".into(),
            title: "Parent".into(),
            summary: "".into(),
            estimated_spend_usd: 0.0,
            dry_run_summary: None,
            screenshot_path: None,
            child_ids: vec!["child-bad".into()],
            prompt_injection_flags: vec![],
            kill_switch_level: 0,
            content_hash: String::new(),
            sealed_receipt: None,
        });
        mutated_snap.cards.push(PendingApprovalCard {
            id: "child-bad".into(),
            source_id: "desk-queue".into(),
            source_name: "Desk Queue".into(),
            kind: "desk_batch_bundle".into(),
            priority: "P1".into(),
            title: "Bad child".into(),
            summary: "".into(),
            estimated_spend_usd: 0.0,
            dry_run_summary: None,
            screenshot_path: None,
            child_ids: vec![],
            prompt_injection_flags: vec!["exfil_payload".into()],
            kill_switch_level: 0,
            content_hash: String::new(),
            sealed_receipt: Some(child_receipt),
        });
        let mut parent_approve = sample_input("parent-batch", ApprovalDecisionKind::Approve);
        parent_approve.child_ids = vec!["child-bad".into()];
        assert!(decide_against_snapshot(
            &engine,
            &mutated_snap,
            parent_approve,
            ApprovalActor::DesktopOwner,
        )
        .is_err());

        // 4. Malformed child item dropped during feed projection must still block parent approval
        // fail-closed (missing_or_malformed_child + folded killSwitchLevel).
        let read = FeedRead {
            key: "k1".into(),
            label: "Desk".into(),
            path: "feed.json".into(),
            attention: true,
            problem: None,
            feed: Some(crate::external_sources::Feed {
                source_id: "desk-queue".into(),
                source_name: "Desk".into(),
                updated_at: "2026-12-25T00:00:00Z".into(),
                updated_ms: 1,
                skipped: 0,
                over_limit: 0,
                items: vec![
                    crate::external_sources::FeedItem {
                        id: "parent-ok".into(),
                        kind: "work",
                        title: "Parent".into(),
                        status: "waiting".into(),
                        detail: Some("Clean parent".into()),
                        approval: Some(json!({
                            "kind": "desk_batch_bundle",
                            "priority": "P1",
                            "estimatedSpendUsd": 0.0,
                            "childIds": ["child-malformed"],
                            "promptInjectionFlags": [],
                            "killSwitchLevel": 0
                        })),
                        updated_at: "2026-12-25T00:00:00Z".into(),
                        updated_ms: 1,
                        project: None,
                        session: None,
                        graph: None,
                        link: None,
                    },
                    crate::external_sources::FeedItem {
                        id: "child-malformed".into(),
                        kind: "work",
                        title: "Malformed Child".into(),
                        status: "waiting".into(),
                        detail: None,
                        approval: Some(json!({
                            "kind": "desk_batch_bundle",
                            "priority": "P1",
                            "estimatedSpendUsd": -5.0,
                            "childIds": [],
                            "promptInjectionFlags": ["injected"],
                            "killSwitchLevel": 0
                        })),
                        updated_at: "2026-12-25T00:00:00Z".into(),
                        updated_ms: 1,
                        project: None,
                        session: None,
                        graph: None,
                        link: None,
                    },
                ],
            }),
        };
        let projected = project_external_approvals(&[read], &[], true, false);
        assert_eq!(projected.cards.len(), 1);
        let mut parent_input = sample_input("parent-ok", ApprovalDecisionKind::Approve);
        parent_input.child_ids = vec!["child-malformed".into()];
        assert!(decide_against_snapshot(
            &engine,
            &projected,
            parent_input,
            ApprovalActor::DesktopOwner,
        )
        .is_err());

        // 5. Mutating a child's spend invalidates the parent's composite snapshot contentHash,
        // and mutating an approved card's spend prevents old receipts from matching the new revision.
        let mut child_mut_feed = crate::external_sources::Feed {
            source_id: "desk-queue".into(),
            source_name: "Desk".into(),
            updated_at: "2026-12-25T00:00:00Z".into(),
            updated_ms: 2,
            skipped: 0,
            over_limit: 0,
            items: vec![
                crate::external_sources::FeedItem {
                    id: "p-batch".into(),
                    kind: "work",
                    title: "Parent batch".into(),
                    status: "waiting".into(),
                    detail: Some("Two children".into()),
                    approval: Some(json!({
                        "kind": "desk_batch_bundle",
                        "priority": "P1",
                        "estimatedSpendUsd": 0.0,
                        "childIds": ["c-clean"],
                        "promptInjectionFlags": [],
                        "killSwitchLevel": 0
                    })),
                    updated_at: "2026-12-25T00:00:00Z".into(),
                    updated_ms: 2,
                    project: None,
                    session: None,
                    graph: None,
                    link: None,
                },
                crate::external_sources::FeedItem {
                    id: "c-clean".into(),
                    kind: "work",
                    title: "Clean child".into(),
                    status: "waiting".into(),
                    detail: Some("Child cost".into()),
                    approval: Some(json!({
                        "kind": "desk_batch_bundle",
                        "priority": "P1",
                        "estimatedSpendUsd": 0.0,
                        "childIds": [],
                        "promptInjectionFlags": [],
                        "killSwitchLevel": 0
                    })),
                    updated_at: "2026-12-25T00:00:00Z".into(),
                    updated_ms: 2,
                    project: None,
                    session: None,
                    graph: None,
                    link: None,
                },
            ],
        };
        let make_read = |f: crate::external_sources::Feed| FeedRead {
            key: "k1".into(),
            label: "Desk".into(),
            path: "feed.json".into(),
            attention: true,
            problem: None,
            feed: Some(f),
        };
        let snap_v1 =
            project_external_approvals(&[make_read(child_mut_feed.clone())], &[], true, false);
        let parent_v1_hash = snap_v1
            .cards
            .iter()
            .find(|c| c.id == "p-batch")
            .unwrap()
            .content_hash
            .clone();
        let mut clean_approve = sample_input("c-clean", ApprovalDecisionKind::Approve);
        clean_approve.child_ids = vec![];
        clean_approve.expected_content_hash = Some(
            snap_v1
                .cards
                .iter()
                .find(|c| c.id == "c-clean")
                .unwrap()
                .content_hash
                .clone(),
        );
        let c_receipt = decide_against_snapshot(
            &engine,
            &snap_v1,
            clean_approve,
            ApprovalActor::DesktopOwner,
        )
        .unwrap();
        assert!(!c_receipt.content_hash.is_empty());

        child_mut_feed.items[1].approval = Some(json!({
            "kind": "desk_batch_bundle",
            "priority": "P1",
            "estimatedSpendUsd": 250.0,
            "childIds": [],
            "promptInjectionFlags": [],
            "killSwitchLevel": 0
        }));
        let all_receipts = engine.list_receipts().unwrap();
        let snap_v2 =
            project_external_approvals(&[make_read(child_mut_feed)], &all_receipts, true, false);
        assert!(snap_v2
            .cards
            .iter()
            .find(|c| c.id == "c-clean")
            .unwrap()
            .sealed_receipt
            .is_none());
        let mut stale_parent = sample_input("p-batch", ApprovalDecisionKind::Approve);
        stale_parent.child_ids = vec!["c-clean".into()];
        stale_parent.expected_content_hash = Some(parent_v1_hash);
        assert!(decide_against_snapshot(
            &engine,
            &snap_v2,
            stale_parent,
            ApprovalActor::DesktopOwner,
        )
        .is_err());
        let mut stale_parent_by_children = sample_input("p-batch", ApprovalDecisionKind::Approve);
        stale_parent_by_children.child_ids = vec!["c-clean".into()];
        stale_parent_by_children.reviewed_children = Some(vec![ReviewedChildSnapshot {
            card_id: "c-clean".into(),
            title: "Clean child".into(),
            summary: "Child cost".into(),
            estimated_spend_usd: 0.0,
            dry_run_summary: None,
        }]);
        assert!(decide_against_snapshot(
            &engine,
            &snap_v2,
            stale_parent_by_children,
            ApprovalActor::DesktopOwner,
        )
        .is_err());

        // 5c. A-to-B-to-A revision match: reject revision B ($250), then revert feed back to A ($0)
        // -> project_external_approvals MUST recover revision A's original approval receipt.
        let mut reject_v2 = sample_input("c-clean", ApprovalDecisionKind::Reject);
        reject_v2.child_ids = vec![];
        reject_v2.expected_content_hash = Some(
            snap_v2
                .cards
                .iter()
                .find(|c| c.id == "c-clean")
                .unwrap()
                .content_hash
                .clone(),
        );
        decide_against_snapshot(&engine, &snap_v2, reject_v2, ApprovalActor::DesktopOwner).unwrap();
        let all_receipts_ab = engine.list_receipts().unwrap();
        let snap_back_to_v1 = project_external_approvals(
            &[make_read(crate::external_sources::Feed {
                source_id: "desk-queue".into(),
                source_name: "Desk".into(),
                updated_at: "2026-12-25T00:00:00Z".into(),
                updated_ms: 3,
                skipped: 0,
                over_limit: 0,
                items: vec![crate::external_sources::FeedItem {
                    id: "c-clean".into(),
                    kind: "work",
                    title: "Clean child".into(),
                    status: "waiting".into(),
                    detail: Some("Child cost".into()),
                    approval: Some(json!({
                        "kind": "desk_batch_bundle",
                        "priority": "P1",
                        "estimatedSpendUsd": 0.0,
                        "childIds": [],
                        "promptInjectionFlags": [],
                        "killSwitchLevel": 0
                    })),
                    updated_at: "2026-12-25T00:00:00Z".into(),
                    updated_ms: 3,
                    project: None,
                    session: None,
                    graph: None,
                    link: None,
                }],
            })],
            &all_receipts_ab,
            true,
            false,
        );
        assert_eq!(
            snap_back_to_v1
                .cards
                .iter()
                .find(|c| c.id == "c-clean")
                .unwrap()
                .sealed_receipt
                .as_ref()
                .map(|r| r.decision),
            Some(ApprovalDecisionKind::Approve)
        );

        // 6. Legacy receipt backward compatibility: a receipt persisted WITHOUT `contentHash`
        // (payloadHash computed over canonical JSON omitting `contentHash`) still passes verify_chain.
        let legacy_dir = temp_dir("legacy_receipt");
        let legacy_keys = Arc::new(MemoryKeyStore::default());
        let raw_key = [0x42u8; 32];
        legacy_keys
            .set(SEAL_KEY_ID, &Secret::new(hex_encode(&raw_key)))
            .unwrap();
        let legacy_engine = ApprovalSealEngine::new(legacy_dir.clone(), legacy_keys);
        let legacy_canonical = json!({
            "schemaVersion": SCHEMA_VERSION,
            "receiptId": "appr_legacy_1",
            "sourceId": "desk-queue",
            "cardId": "legacy-card",
            "decision": "approve",
            "note": "ok",
            "childIds": [],
            "actor": { "kind": "desktopOwner" },
            "decidedAtMs": 1_700_000_000_000i64,
            "nonce": "legacy_nonce_1",
            "prevHash": GENESIS_HASH,
            "externalSendPerformed": false,
        });
        let legacy_payload_hash =
            hex_encode(&Sha256::digest(legacy_canonical.to_string().as_bytes()));
        let legacy_mac = compute_receipt_mac(&raw_key, GENESIS_HASH, &legacy_payload_hash);
        let legacy_line = json!({
            "schemaVersion": SCHEMA_VERSION,
            "receiptId": "appr_legacy_1",
            "sourceId": "desk-queue",
            "cardId": "legacy-card",
            "decision": "approve",
            "note": "ok",
            "childIds": [],
            "actor": { "kind": "desktopOwner" },
            "decidedAtMs": 1_700_000_000_000i64,
            "nonce": "legacy_nonce_1",
            "prevHash": GENESIS_HASH,
            "payloadHash": legacy_payload_hash,
            "mac": legacy_mac,
            "externalSendPerformed": false,
        });
        std::fs::write(legacy_engine.ledger_path(), format!("{legacy_line}\n")).unwrap();
        assert!(legacy_engine.verify_chain().valid);
        let legacy_receipts = legacy_engine.list_receipts().unwrap();
        assert_eq!(legacy_receipts.len(), 1);

        // 6b. Mixed-ledger regression: legacy approval followed by a hash-bound rejection on
        // revision B must NOT allow the superseded legacy approval to match unseen revision C.
        let mut rev_b_reject = legacy_receipts[0].clone();
        rev_b_reject.receipt_id = "appr_rev_b".into();
        rev_b_reject.decision = ApprovalDecisionKind::Reject;
        rev_b_reject.content_hash = "b".repeat(64);
        let mixed_receipts = vec![legacy_receipts[0].clone(), rev_b_reject];
        let unseen_c = project_external_approvals(
            &[make_read(crate::external_sources::Feed {
                source_id: "desk-queue".into(),
                source_name: "Desk".into(),
                updated_at: "2026-12-25T00:00:00Z".into(),
                updated_ms: 4,
                skipped: 0,
                over_limit: 0,
                items: vec![crate::external_sources::FeedItem {
                    id: "legacy-card".into(),
                    kind: "work",
                    title: "Unseen rev C".into(),
                    status: "waiting".into(),
                    detail: Some("New unseen revision".into()),
                    approval: Some(json!({
                        "kind": "desk_batch_bundle",
                        "priority": "P1",
                        "estimatedSpendUsd": 999.0,
                        "childIds": [],
                        "promptInjectionFlags": [],
                        "killSwitchLevel": 0
                    })),
                    updated_at: "2026-12-25T00:00:00Z".into(),
                    updated_ms: 4,
                    project: None,
                    session: None,
                    graph: None,
                    link: None,
                }],
            })],
            &mixed_receipts,
            true,
            false,
        );
        assert!(unseen_c.cards[0].sealed_receipt.is_none());
        let _ = std::fs::remove_dir_all(&legacy_dir);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
