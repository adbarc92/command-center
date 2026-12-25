//! Seam between the Remote Control HTTP/WebSocket server and Vantage's session hosts
//! (`Channels`, `Terminals`, `SessionIndex`, `ConfigStore`, and the webview's published list).
//!
//! Keeping this behind [`SessionHost`] and [`StaticAssets`] lets every server, action-table,
//! re-check, and passkey test run fast and deterministically without spinning up Tauri.

use std::collections::BTreeSet;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::agent_host::channels::{AnswerOutcome, ChatEnvelope, ChatStatus, RemoteChannelInfo};
use crate::agent_host::protocol::{AdapterKind, Delivery, PermissionMode};
use crate::agent_host::requests::PendingRequest;
use crate::approvals::{ApprovalDecisionKind, ExternalApprovalsSnapshot, SealedApprovalReceipt};
use crate::sessions::TranscriptEntry;
use crate::task_brain::adapter::{ApprovalDecision, ApprovalReceipt};
use crate::task_brain::intake::{IntakeReceipt, IntakeSubmission};
use crate::task_brain::launcher::AiLaunchResult;
use crate::task_brain::types::TaskBrainSnapshot;

/// What a host without a Task Brain answers.
const NO_TASK_BRAIN: &str = "Task Brain is not available";

/// If the desktop webview has not published its sidebar list within this window, the phone
/// receives the fallback list built directly from Rust's host state ("as Vantage's host sees it").
pub const PUBLISHED_LIST_MAX_AGE: Duration = Duration::from_secs(60);

/// One session row sent to the phone's Waiting / Running / Idle lists.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionItem {
    pub id: String,
    pub title: String,
    pub project: String,
    pub section: RemoteSection,
    /// One plain line explaining why it waits (from `whyWaiting`), if waiting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// `"chat"`, `"pty"`, or `"external"` (not hosted by Vantage).
    pub host_kind: String,
    /// Backend channel id when `host_kind == "chat"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    /// Backend pty id when `host_kind == "pty"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty_id: Option<String>,
    /// Session source (`claude-code`, `antigravity`, etc.) for reading transcripts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Store key for reading transcripts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<AdapterKind>,
    #[serde(default)]
    pub pending_count: usize,
    #[serde(default)]
    pub keyed: bool,
    /// Wall-clock ms since epoch of last status/activity change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RemoteSection {
    Waiting,
    Running,
    Idle,
}

/// Complete session list delivered to the phone.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionsPayload {
    /// `"webview"` when fresh (< 60s), or `"host"` ("as Vantage's host sees it").
    pub list_source: &'static str,
    pub items: Vec<RemoteSessionItem>,
}

/// Emitted to the desktop webview on `remote://action` so the conversation marks each remote
/// action with `"from <device>"`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteActionNotice {
    pub channel_id: String,
    pub session_id: String,
    pub device: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

/// Static file returned by [`StaticAssets`].
pub struct AssetFile {
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}

/// Serves the built phone PWA (`/`, `/assets/*`, `/sw.js`, `/manifest.webmanifest`).
pub trait StaticAssets: Send + Sync + 'static {
    fn get(&self, path: &str) -> Option<AssetFile>;
}

/// Minimal embedded fallback used when the Vite phone bundle is not built (e.g. unit tests).
pub struct FallbackAssets;

impl StaticAssets for FallbackAssets {
    fn get(&self, path: &str) -> Option<AssetFile> {
        match path {
            "/" | "/index.html" => Some(AssetFile {
                content_type: "text/html; charset=utf-8",
                bytes: b"<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Vantage Remote</title></head><body><main id=\"app\"><h1>Vantage Remote Control</h1></main></body></html>".to_vec(),
            }),
            "/manifest.webmanifest" => Some(AssetFile {
                content_type: "application/manifest+json; charset=utf-8",
                bytes: br#"{"name":"Vantage","short_name":"Vantage","start_url":"/","display":"standalone"}"#.to_vec(),
            }),
            "/sw.js" => Some(AssetFile {
                content_type: "text/javascript; charset=utf-8",
                bytes: b"self.addEventListener('fetch', () => {});".to_vec(),
            }),
            _ => None,
        }
    }
}

/// Builder closure passed to `Channels::answer_from_remote`.
pub type CardAnswerBuilder =
    Box<dyn FnOnce(&PendingRequest, PermissionMode, bool, &str) -> Result<Value, String> + Send>;

/// What the Remote Control server needs from Vantage's session backend.
pub trait SessionHost: Send + Sync + 'static {
    /// Current Waiting / Running / Idle list (published webview list when fresh, else Rust host
    /// fallback).
    fn sessions_list(&self) -> SessionsPayload;

    /// Live snapshot of a single hosted chat channel.
    fn chat_info(&self, channel_id: &str) -> Option<RemoteChannelInfo>;

    /// Live check of whether `profile_id` currently holds a provider key in saved config.
    /// Fail-closed (`true`) if the saved config cannot be read.
    fn is_profile_keyed(&self, profile_id: &str) -> bool;

    /// Read the newest `max_entries` entries of a session's saved transcript (works across all
    /// configured session sources: Claude Code, Antigravity, etc.).
    fn chat_transcript(
        &self,
        store_key: &str,
        session_id: &str,
        source: Option<&str>,
        max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String>;

    /// Resolve `(store_key, source)` for a hosted chat's `session_id` if known.
    fn locate_session(&self, session_id: &str) -> Option<(String, String)>;

    /// Send a plain-text message from a paired phone.
    fn chat_send(
        &self,
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
        device_name: &str,
    ) -> Result<(), String>;

    /// Cancel one unread queued or steering message.
    fn chat_cancel(&self, channel_id: &str, uuid: &str) -> Result<(), String>;

    /// Stop / interrupt the running turn.
    fn chat_interrupt(&self, channel_id: &str) -> Result<(), String>;

    /// Lower a chat's permission mode.
    fn chat_set_mode(&self, channel_id: &str, mode: PermissionMode) -> Result<(), String>;

    /// Answer a pending card atomically using a Rust-side builder.
    fn chat_answer(
        &self,
        channel_id: &str,
        request_id: &str,
        build: CardAnswerBuilder,
    ) -> Result<AnswerOutcome, String>;

    /// Close a hosted chat.
    fn chat_close(&self, channel_id: &str) -> Result<(), String>;

    /// End a hosted terminal session (never writes input).
    fn pty_kill(&self, pty_id: &str) -> Result<(), String>;

    /// Subscribe to live `ChatEnvelope` events for streaming to connected phones.
    fn subscribe_chat_events(&self) -> broadcast::Receiver<ChatEnvelope>;

    /// Subscribe to notifications that the session list changed.
    fn subscribe_list_updates(&self) -> broadcast::Receiver<()>;

    /// Base64url VAPID public key for Web Push subscription on the phone, if available.
    fn vapid_public_key(&self) -> Option<String>;

    /// Notify the desktop webview of a remote action so the conversation marks it `"from <device>"`.
    fn emit_remote_action(&self, notice: RemoteActionNotice);

    // ── Task Brain (defaults: no Task Brain; every call refused, no token valid) ──

    fn constellation(
        &self,
    ) -> Option<std::sync::Arc<dyn crate::constellation_sidecar::ConstellationClient>> {
        None
    }

    fn task_brain_checkoff(&self, _task_id: &str) -> Result<(), String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// The desk's full Task Brain snapshot. The server sends only its `for_remote()` projection.
    fn task_brain_snapshot(&self) -> Result<TaskBrainSnapshot, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// File one mobile capture (L0 captures are refused with a blocked receipt, never stored).
    fn task_brain_intake(&self, _sub: IntakeSubmission) -> Result<IntakeReceipt, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// Record a human decision on a task. Stages execution only; nothing is sent anywhere.
    fn task_brain_approve(
        &self,
        _task_id: &str,
        _decision: ApprovalDecision,
        _device_name: &str,
    ) -> Result<ApprovalReceipt, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// Hand a task to an AI backend.
    fn task_brain_port(&self, _task_id: &str) -> Result<AiLaunchResult, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// Split a task into linked subtasks; returns the children's ids.
    fn task_brain_split(
        &self,
        _task_id: &str,
        _subtasks: Vec<String>,
    ) -> Result<Vec<String>, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// Resume a task's earlier AI conversation.
    fn task_brain_resume(&self, _task_id: &str) -> Result<AiLaunchResult, String> {
        Err(NO_TASK_BRAIN.into())
    }

    /// Whether `token` is the current intake bearer token.
    fn task_brain_verify_intake_token(&self, _token: &str) -> bool {
        false
    }

    /// Whether `source` may post one more intake capture now (an allowed one is counted).
    fn task_brain_intake_rate_allow(&self, _source: IpAddr) -> bool {
        false
    }

    // ── External approval queue (A2/A3; fail-closed defaults) ────────────────

    /// Remote-safe external approval queue snapshot (only inline data-URI screenshots).
    fn external_approvals_snapshot(&self) -> Result<ExternalApprovalsSnapshot, String> {
        Err("External approvals are not available".into())
    }

    /// Seal one remote decision on an external approval card (server-verified flags, kill switch,
    /// and reviewed content hash).
    #[allow(clippy::too_many_arguments)]
    fn external_approval_decide(
        &self,
        _source_id: &str,
        _card_id: &str,
        _expected_content_hash: &str,
        _decision: ApprovalDecisionKind,
        _note: String,
        _device_id: &str,
        _device_name: &str,
    ) -> Result<SealedApprovalReceipt, String> {
        Err("External approvals are not available".into())
    }

    /// Atomically validate and seal a remote batch decision across external approval cards.
    #[allow(clippy::too_many_arguments)]
    fn external_approval_batch_decide(
        &self,
        _source_id: &str,
        _card_ids: Vec<String>,
        _expected_content_hashes: Vec<String>,
        _decision: ApprovalDecisionKind,
        _note: String,
        _device_id: &str,
        _device_name: &str,
    ) -> Result<Vec<SealedApprovalReceipt>, String> {
        Err("External approvals are not available".into())
    }
}

/// Build Rust's own fallback list ("as Vantage's host sees it") when the webview's published list
/// is absent or older than 60 seconds. Terminal sessions appear with no status (per spec).
pub fn fallback_sessions_list(
    channels: &[RemoteChannelInfo],
    waiting_channels: &BTreeSet<String>,
    ptys: &[crate::pty::PtyInfo],
) -> SessionsPayload {
    let mut items = Vec::new();
    for ch in channels {
        let waiting = ch.status == ChatStatus::Waiting || waiting_channels.contains(&ch.channel_id);
        let section = if waiting {
            RemoteSection::Waiting
        } else if ch.status == ChatStatus::Running {
            RemoteSection::Running
        } else {
            RemoteSection::Idle
        };
        let why = if !ch.pending.is_empty() {
            Some("Needs your answer to go on".to_owned())
        } else if waiting {
            Some("Finished its turn".to_owned())
        } else {
            None
        };
        let project = std::path::Path::new(&ch.cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&ch.cwd)
            .to_owned();
        items.push(RemoteSessionItem {
            id: ch.session_id.clone(),
            title: if project.is_empty() {
                ch.session_id.clone()
            } else {
                format!("{project} chat")
            },
            project,
            section,
            why,
            host_kind: "chat".into(),
            channel_id: Some(ch.channel_id.clone()),
            pty_id: None,
            source: Some(ch.source.clone()),
            store_key: None,
            mode: Some(ch.mode),
            model: ch.model.clone(),
            adapter: Some(ch.adapter),
            pending_count: ch.pending.len(),
            keyed: ch.keyed,
            since_ms: Some(ch.status_since_ms),
        });
    }
    for pty in ptys {
        if !pty.alive {
            continue;
        }
        let project = std::path::Path::new(&pty.cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&pty.cwd)
            .to_owned();
        // Spec: when falling back to Rust's list, terminal sessions show no status (placed in Idle).
        items.push(RemoteSessionItem {
            id: pty.session_id.clone().unwrap_or_else(|| pty.pty_id.clone()),
            title: pty.title.clone().unwrap_or_else(|| "Terminal".to_owned()),
            project,
            section: RemoteSection::Idle,
            why: None,
            host_kind: "pty".into(),
            channel_id: None,
            pty_id: Some(pty.pty_id.clone()),
            source: None,
            store_key: None,
            mode: None,
            model: None,
            adapter: None,
            pending_count: 0,
            keyed: false,
            since_ms: Some(pty.started_at_ms),
        });
    }
    SessionsPayload {
        list_source: "host",
        items,
    }
}

/// Stored webview-published list with its timestamp.
pub struct PublishedList {
    pub at: Instant,
    pub items: Vec<RemoteSessionItem>,
}

impl PublishedList {
    pub fn is_fresh(&self, now: Instant) -> bool {
        now.duration_since(self.at) < PUBLISHED_LIST_MAX_AGE
    }
}
