//! The chats: one channel per chat tab, all in one helper process.
//!
//! Each channel keeps what the UI needs to pick up where it was after a reload (`seq`, the
//! session id, its status and mode, the cards pending) and turns what the helper says into
//! [`ChatEvent`]s, numbered per channel. Everything else the UI re-reads from the transcript.
//!
//! - **Status** is derived here: `waiting` while a card is pending, else `running` from a send
//!   until the turn's `result` and while a message sent from here is not yet completed or
//!   cancelled, else `idle`. What the SDK itself reports (compacting, say) rides along as `sdk`.
//! - **Sent messages** are kept, with their texts, until the CLI's `command_lifecycle` frames (or a
//!   turn's `result`) say they are completed, and each frame is told as a `delivery`. One the
//!   agent has not read (`started`) goes back to the composer (`requeue`, once) when it is
//!   cancelled, by Esc or otherwise, and when the channel ends.
//! - **Cards** ([`Requests`]) are pending until answered or withdrawn; only the first counts.
//! - **The helper** starts with the first chat, not with the app. When it dies, every card is
//!   withdrawn (`helperRestarted`) and every channel reopens, resuming its session, on its next
//!   send.
//! - **Idle channels close** after [`IDLE_CLOSE_MS`] with no turn running and no card pending, so
//!   their `claude` and MCP servers end. The next send reopens them. A `local-native` one has no
//!   process to end and keeps its conversation in the helper only, so it stays open.
//! - **Checkpoints** ([`crate::changes::checkpoints`]) are saved after each turn, on a thread of
//!   their own. A message may be waiting in the helper or the agent for that turn's end, so the
//!   helper holds the next turn back until it is told [`HostCommand::Checkpointed`]. A session that
//!   takes over from another in the same chat (`/clear`) starts from a snapshot of its own, for
//!   which the helper waits in the same way.

use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, Once, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use super::convert::{convert, Converted, KeyedEntry, Usage};
use super::protocol::{
    AdapterKind, ClosedReason, Delivery, HostCommand, HostEvent, PermissionMode, QueryMethod,
};
use super::requests::{PendingRequest, Requests};
use super::HelperEvent;
use crate::providers::RedactedEnv;
use crate::runtime_bus::{RuntimeBus, RuntimeEvent};

/// Maximum number of requeued composer texts kept per channel between attaches.
const MAX_REQUEUED: usize = 64;

/// A channel with no turn running and no card pending for this long is closed.
pub const IDLE_CLOSE_MS: u64 = 20 * 60 * 1000;
/// How often idle channels are looked for.
const SWEEP_EVERY: Duration = Duration::from_secs(60);
/// How long a `chat_query` waits for the helper's answer.
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);

const STOPPED: &str = "The chat helper has stopped. Send a message to start it again.";
/// What the failure band says of a turn the helper's crash cut short, with no card pending.
const HELPER_STOPPED_MID_TURN: &str =
    "The chat helper stopped in the middle of the turn. Send a message to continue.";
const NOT_RUNNING: &str = "The chat is not running. Send a message first.";

/// What the bridge needs of a running helper. [`super::HelperProcess`] is the real one.
pub trait HelperLink: Send {
    /// Queue a command. Never waits on the helper.
    fn send(&self, cmd: &HostCommand) -> io::Result<()>;
    fn pid(&self) -> u32;
    /// Ask it to exit, give it up to `grace`, then end its whole tree.
    fn shutdown(self: Box<Self>, grace: Duration);
}

/// Starts a helper: the link to it, and what it says.
pub type Spawn =
    dyn Fn() -> io::Result<(Box<dyn HelperLink>, mpsc::Receiver<HelperEvent>)> + Send + Sync;
/// Hands an event to the UI.
pub type Emit = dyn Fn(ChatEnvelope) + Send + Sync;

// ---------------------------------------------------------------------------------------------
// Contract types (`chat://event`, `chat_attach`, `chats_list`, `chat_answer`)
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChatStatus {
    Running,
    Idle,
    Waiting,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WithdrawReason {
    /// The agent took it back: the turn was interrupted, or the channel ended.
    Aborted,
    /// The helper stopped; the next send continues the session.
    HelperRestarted,
}

/// Where a message sent from here is, as the CLI's `command_lifecycle` frames say. `started`: the
/// agent has read it.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryState {
    Queued,
    Started,
    Completed,
    Cancelled,
}

impl DeliveryState {
    fn parse(state: &str) -> Option<DeliveryState> {
        match state {
            "queued" => Some(DeliveryState::Queued),
            "started" => Some(DeliveryState::Started),
            "completed" => Some(DeliveryState::Completed),
            "cancelled" => Some(DeliveryState::Cancelled),
            _ => None,
        }
    }
}

/// A message sent from here that the agent has not read yet.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnreadMessage {
    pub uuid: String,
    pub text: String,
    pub delivery: Delivery,
}

/// What the UI is told, through `chat://event`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ChatEvent {
    Message {
        entries: Vec<KeyedEntry>,
        parent_tool_use_id: Option<String>,
        /// The API message's id, whose `partial`s this message replaces.
        message_id: Option<String>,
    },
    Partial {
        message_id: String,
        block_index: usize,
        text: String,
    },
    /// The model has begun its answer to one request of the turn: the prompt is read.
    Responding {
        ttft_ms: Option<u64>,
    },
    Permission {
        request: PendingRequest,
    },
    Question {
        request: PendingRequest,
    },
    Withdrawn {
        request_id: String,
        why: WithdrawReason,
    },
    Status {
        status: ChatStatus,
        mode: PermissionMode,
        /// What the SDK reports it is doing, such as `compacting`.
        #[serde(skip_serializing_if = "Option::is_none")]
        sdk: Option<String>,
    },
    Usage {
        model: Option<String>,
        context_used: Option<u64>,
        context_max: Option<u64>,
    },
    TurnFailed {
        text: String,
        subtype: String,
    },
    /// Sent messages that will not run, back to the composer, with their texts (same order).
    Requeue {
        uuids: Vec<String>,
        texts: Vec<String>,
    },
    /// A sent message's lifecycle frame.
    Delivery {
        uuid: String,
        state: DeliveryState,
    },
    Task {
        task: Value,
    },
    SessionChanged {
        session_id: String,
    },
    /// The channel's `claude` has ended: `idle`, `ended`, `error` or `requested`. The next send
    /// starts it again.
    Closed {
        reason: String,
    },
    Error {
        message: String,
    },
}

/// One `chat://event`: the event, the channel it is on, and its number there (from 1).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatEnvelope {
    pub channel_id: String,
    pub seq: u64,
    pub event: ChatEvent,
}

/// `chat_attach`: what a reloaded page needs besides the transcript.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatSnapshot {
    pub seq: u64,
    pub session_id: String,
    pub status: ChatStatus,
    pub mode: PermissionMode,
    pub pending: Vec<PendingRequest>,
    /// Sent from here and not read yet, in send order.
    pub unread: Vec<UnreadMessage>,
    /// Texts requeued while no page was attached (or before `attach()`), in send order. Cleared
    /// once handed off.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requeued: Vec<String>,
    /// The model chosen or last reported on this channel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Which adapter runs this channel (`claude`, `acp` or `local-native`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter: Option<AdapterKind>,
}

/// Active (non-closed) managed chat channel, surfaced into `live::sessions_live`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagedChatLive {
    pub channel_id: String,
    pub session_id: String,
    pub status: ChatStatus,
    pub status_since_ms: Option<i64>,
    pub cwd: String,
    pub adapter: AdapterKind,
    pub source: String,
}

/// Snapshot of a hosted chat for Remote Control's server-side checks and fallback listing.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteChannelInfo {
    pub channel_id: String,
    pub session_id: String,
    pub cwd: String,
    pub profile_id: String,
    pub adapter: AdapterKind,
    pub source: String,
    pub status: ChatStatus,
    pub status_since_ms: i64,
    pub mode: PermissionMode,
    pub keyed: bool,
    pub model: Option<String>,
    pub pending: Vec<PendingRequest>,
    pub unread: Vec<UnreadMessage>,
}

/// Rank of a permission mode for monotonicity checks (`Plan < Default < AcceptEdits < Auto`).
pub fn mode_rank(mode: PermissionMode) -> u8 {
    match mode {
        PermissionMode::Plan => 0,
        PermissionMode::Default => 1,
        PermissionMode::AcceptEdits => 2,
        PermissionMode::Auto => 3,
    }
}

/// One of `chats_list`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatListing {
    pub channel_id: String,
    pub session_id: String,
    pub status: ChatStatus,
    /// The launch profile it was opened with: a reloaded page takes it back with that profile.
    pub profile_id: String,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AnswerOutcome {
    Ok,
    /// Answered already, or withdrawn: the answer went nowhere.
    Stale,
}

/// A chat to open, everything about it checked and resolved (`commands::plan_open`).
#[derive(Debug, Clone, PartialEq)]
pub struct OpenRequest {
    pub channel_id: String,
    pub session_id: String,
    pub resume: bool,
    pub cwd: String,
    pub permission_mode: PermissionMode,
    pub claude_path: String,
    /// For a keyed profile, resolved keys included: used for this open only, never kept.
    pub env: RedactedEnv,
    /// Inherited environment variables to delete before applying `env` (O9c).
    pub remove_env: Vec<String>,
    pub profile_id: String,
    /// MODEL PROVIDERS: the profile holds a key, so each reopen is built again from the saved
    /// profile and the key store ([`Channels::set_keyed_reopen`]).
    pub keyed: bool,
    /// Which runtime protocol this channel speaks.
    pub adapter: AdapterKind,
    /// Extra arguments passed to the adapter CLI (e.g. `["acp", "--stdio"]`).
    pub args: Vec<String>,
    /// Optional model selected before the first turn.
    pub model: Option<String>,
    /// Load only project settings so user plugins/MCPs do not bloat local model context.
    pub lean_context: bool,
}

/// MODEL PROVIDERS: a keyed chat's `claude`, environment and `remove_env`, built again from the
/// saved profile for `(profile_id, cwd, model)`, keys resolved.
pub type KeyedReopen = dyn Fn(&str, &str, Option<&str>) -> Result<(String, RedactedEnv, Vec<String>), String>
    + Send
    + Sync;

/// Events buffered while `Channels::state` is locked, dispatched once the lock is released.
#[derive(Default)]
struct Outbox {
    envelopes: Vec<ChatEnvelope>,
    bus: Vec<RuntimeEvent>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

/// A message sent from here, until it is completed or goes back to the composer.
struct Sent {
    uuid: String,
    text: String,
    delivery: Delivery,
    /// The agent has read it.
    started: bool,
    /// Cancelled unread: back to the composer at the next flush.
    cancelled: bool,
    /// If sent from a paired phone, that phone's name. Cancelled on any mode rise before read.
    from_remote: Option<String>,
}

struct Channel {
    id: String,
    checkpoints: Option<crate::changes::checkpoints::Queue>,
    seq: u64,
    session_id: String,
    cwd: String,
    claude_path: String,
    /// The profile's variables; none for a keyed profile, whose are built again at each open.
    env: RedactedEnv,
    /// Inherited variables to remove on reopen (empty for keyed profiles, rebuilt on reopen).
    remove_env: Vec<String>,
    keyed: bool,
    lean_context: bool,
    profile_id: String,
    adapter: AdapterKind,
    args: Vec<String>,
    mode: PermissionMode,
    model: Option<String>,
    requests: Requests,
    /// From a send, or the SDK starting a turn, until the turn's `result`.
    running: bool,
    /// What the SDK last said it is doing.
    sdk_status: Option<String>,
    /// Not open in the helper: the next send opens it, resuming its session if it has one.
    reopen_on_send: bool,
    /// Opened, and no `system/init` seen since.
    awaiting_init: bool,
    /// Has a session to resume: opened to resume one, or its `system/init` was seen.
    started: bool,
    /// Sent from here and not yet completed, in send order.
    sent: Vec<Sent>,
    /// Texts requeued since the last `attach()` (or `send()`), preserved if no window was attached.
    requeued: Vec<String>,
    /// Its CLI has said where a message is (`command_lifecycle`). One that never does (older
    /// versions) finishes every message at each turn's end, so none can keep the chat running.
    lifecycle_seen: bool,
    last_activity: Instant,
    /// Wall-clock time (epoch ms) when `status()` last transitioned.
    status_since_ms: i64,
    last_sent_text: Option<String>,
    /// Its `claude` processes.
    pids: Vec<u32>,
    /// The model of the main agent's last message.
    model_seen: Option<String>,
    /// The status last told to the UI.
    shown: Option<(ChatStatus, PermissionMode, Option<String>)>,
}

/// The running helper, and which one it is: events from an earlier one are not its.
struct Live {
    link: Box<dyn HelperLink>,
    generation: u64,
}

struct QueryWait {
    channel_id: String,
    reply: mpsc::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct State {
    channels: HashMap<String, Channel>,
    helper: Option<Live>,
    generation: u64,
    /// Channels the helper was asked to close, whose `closed` is still to come.
    closing: HashSet<String>,
    queries: HashMap<String, QueryWait>,
    next_call: u64,
}

type ChatListener = Arc<dyn Fn(&ChatEnvelope) + Send + Sync>;

/// Every chat, and the helper they run in. One per app, managed by Tauri.
pub struct Channels {
    state: Mutex<State>,
    /// Serializes helper startup so concurrent opens/sends start at most one helper without
    /// holding `state` across process spawn I/O.
    spawning: Mutex<()>,
    /// Lock-free count of chats with a turn running or a pending card, so GUI/window hooks
    /// (`tray::on_window_event`) never block on `state`.
    busy_count: AtomicUsize,
    spawn: Box<Spawn>,
    emit: Box<Emit>,
    sweeper: Once,
    /// MODEL PROVIDERS: how a keyed chat is reopened. Unset, a keyed chat does not reopen.
    keyed_reopen: OnceLock<Box<KeyedReopen>>,
    /// Internal runtime event bus, published outside `state`.
    bus: OnceLock<Arc<RuntimeBus>>,
    /// Additional live event subscribers (e.g. Remote Control), invoked outside `state`.
    listeners: RwLock<Vec<ChatListener>>,
    /// Helper events taken in, for tests to wait on.
    #[cfg(test)]
    handled: AtomicUsize,
}

impl Channel {
    fn new(req: OpenRequest) -> Channel {
        Channel {
            id: req.channel_id,
            checkpoints: None,
            seq: 0,
            session_id: req.session_id,
            cwd: req.cwd,
            claude_path: req.claude_path,
            env: if req.keyed {
                RedactedEnv::default()
            } else {
                req.env
            },
            remove_env: if req.keyed {
                Vec::new()
            } else {
                req.remove_env
            },
            keyed: req.keyed,
            lean_context: req.lean_context,
            profile_id: req.profile_id,
            adapter: req.adapter,
            args: req.args,
            mode: req.permission_mode,
            model: req.model,
            requests: Requests::default(),
            running: false,
            sdk_status: None,
            reopen_on_send: false,
            awaiting_init: true,
            started: req.resume,
            sent: Vec::new(),
            requeued: Vec::new(),
            lifecycle_seen: false,
            last_activity: Instant::now(),
            status_since_ms: now_ms(),
            last_sent_text: None,
            pids: Vec::new(),
            model_seen: None,
            shown: None,
        }
    }

    fn status(&self) -> ChatStatus {
        if !self.requests.is_empty() {
            ChatStatus::Waiting
        } else if self.running || self.sent.iter().any(|sent| !sent.cancelled) {
            ChatStatus::Running
        } else {
            ChatStatus::Idle
        }
    }

    fn open_command(&self, resume: bool, env: RedactedEnv, remove_env: Vec<String>) -> HostCommand {
        HostCommand::Open {
            channel_id: self.id.clone(),
            session_id: self.session_id.clone(),
            resume,
            cwd: self.cwd.clone(),
            permission_mode: self.mode,
            claude_path: self.claude_path.clone(),
            env,
            remove_env,
            model: self.model.clone(),
            adapter: self.adapter,
            args: self.args.clone(),
            disable_remote_control: self.keyed,
            lean_context: self.lean_context,
            checkpoints: self.checkpoints.is_some(),
        }
    }

    fn remote_info(&self) -> RemoteChannelInfo {
        RemoteChannelInfo {
            channel_id: self.id.clone(),
            session_id: self.session_id.clone(),
            cwd: crate::sessions::normalise_dir(&self.cwd),
            profile_id: self.profile_id.clone(),
            adapter: self.adapter,
            source: self.adapter.source_name().to_owned(),
            status: self.status(),
            status_since_ms: self.status_since_ms,
            mode: self.mode,
            keyed: self.keyed,
            model: self.model_seen.clone().or_else(|| self.model.clone()),
            pending: self.requests.pending().cloned().collect(),
            unread: self.unread(),
        }
    }

    /// Spec (Re-checks): whenever the chat's mode rises, any unread message sent from a phone
    /// was checked against the lower mode and must be cancelled and returned to the desk's
    /// composer so it never runs in a mode it was not checked for. Returns the uuids to cancel
    /// in the helper if the channel is open.
    fn cancel_unread_remote_on_mode_rise(
        &mut self,
        out: &mut Outbox,
        old_mode: PermissionMode,
        new_mode: PermissionMode,
    ) -> Vec<String> {
        if mode_rank(new_mode) <= mode_rank(old_mode) {
            return Vec::new();
        }
        let mut cancel_uuids = Vec::new();
        for sent in &mut self.sent {
            if !sent.started && !sent.cancelled && sent.from_remote.is_some() {
                sent.cancelled = true;
                cancel_uuids.push(sent.uuid.clone());
            }
        }
        if !cancel_uuids.is_empty() {
            self.flush_requeue(out);
        }
        cancel_uuids
    }

    /// No longer open in the helper; the next send opens it again.
    fn put_away(&mut self) {
        self.reopen_on_send = true;
        self.running = false;
        self.awaiting_init = false;
        self.sent.clear();
        self.sdk_status = None;
        self.pids.clear();
    }

    fn emit(&mut self, out: &mut Outbox, event: ChatEvent) {
        self.seq += 1;
        out.envelopes.push(ChatEnvelope {
            channel_id: self.id.clone(),
            seq: self.seq,
            event,
        });
    }

    /// Tell the UI the status, if it is not what it was last told.
    fn sync_status(&mut self, out: &mut Outbox) {
        let status = self.status();
        let now = (status, self.mode, self.sdk_status.clone());
        if self.shown.as_ref() == Some(&now) {
            return;
        }
        let status_changed = self
            .shown
            .as_ref()
            .is_some_and(|(prev, _, _)| *prev != status);
        if status_changed {
            self.status_since_ms = now_ms();
            out.bus.push(RuntimeEvent::ChatStatusChanged {
                channel_id: self.id.clone(),
                session_id: self.session_id.clone(),
                status,
            });
        }
        self.shown = Some(now.clone());
        let (status, mode, sdk) = now;
        self.emit(out, ChatEvent::Status { status, mode, sdk });
    }

    /// Messages cancelled unread go back to the composer, together and in send order.
    fn flush_requeue(&mut self, out: &mut Outbox) {
        let (back, kept): (Vec<Sent>, Vec<Sent>) = std::mem::take(&mut self.sent)
            .into_iter()
            .partition(|sent| sent.cancelled);
        self.sent = kept;
        self.requeue(out, back);
    }

    /// The channel is ending: every message it has not read goes back to the composer.
    fn requeue_unread(&mut self, out: &mut Outbox) {
        let (back, _read): (Vec<Sent>, Vec<Sent>) = std::mem::take(&mut self.sent)
            .into_iter()
            .partition(|sent| !sent.started);
        self.requeue(out, back);
    }

    fn requeue(&mut self, out: &mut Outbox, back: Vec<Sent>) {
        if back.is_empty() {
            return;
        }
        let (uuids, texts): (Vec<String>, Vec<String>) =
            back.into_iter().map(|sent| (sent.uuid, sent.text)).unzip();
        // O13d: retain requeued texts until handed off by `attach()` so a requeue while no
        // window is attached is not lost.
        self.requeued.extend(texts.iter().cloned());
        if self.requeued.len() > MAX_REQUEUED {
            let overflow = self.requeued.len() - MAX_REQUEUED;
            self.requeued.drain(..overflow);
        }
        self.emit(out, ChatEvent::Requeue { uuids, texts });
    }

    /// A lifecycle frame, or a `result` naming the message. A `cancelled` frame for one not read
    /// marks it to go back; one already read stays read.
    fn on_lifecycle(&mut self, out: &mut Outbox, uuid: &str, state: DeliveryState) {
        let Some(at) = self.sent.iter().position(|sent| sent.uuid == uuid) else {
            return;
        };
        match state {
            DeliveryState::Queued => {}
            DeliveryState::Started => self.sent[at].started = true,
            DeliveryState::Completed => {
                self.sent.remove(at);
            }
            DeliveryState::Cancelled if self.sent[at].started => {
                self.sent.remove(at);
            }
            DeliveryState::Cancelled => {
                self.sent[at].cancelled = true;
                return;
            }
        }
        let uuid = uuid.to_owned();
        self.emit(out, ChatEvent::Delivery { uuid, state });
    }

    fn unread(&self) -> Vec<UnreadMessage> {
        self.sent
            .iter()
            .filter(|sent| !sent.started && !sent.cancelled)
            .map(|sent| UnreadMessage {
                uuid: sent.uuid.clone(),
                text: sent.text.clone(),
                delivery: sent.delivery,
            })
            .collect()
    }

    fn withdraw_all(&mut self, out: &mut Outbox, why: WithdrawReason) {
        for request_id in self.requests.withdraw_all() {
            self.emit(out, ChatEvent::Withdrawn { request_id, why });
        }
    }

    /// Its `claude` has ended, and the helper has forgotten it.
    fn ended(&mut self, out: &mut Outbox, reason: ClosedReason, error: Option<String>) {
        self.withdraw_all(out, WithdrawReason::Aborted);
        self.requeue_unread(out);
        self.put_away();
        if let Some(message) = error {
            self.emit(out, ChatEvent::Error { message });
        }
        let reason = match reason {
            ClosedReason::Requested => "requested",
            ClosedReason::Ended => "ended",
            ClosedReason::Error => "error",
        };
        self.emit(
            out,
            ChatEvent::Closed {
                reason: reason.into(),
            },
        );
        out.bus.push(RuntimeEvent::ChatClosed {
            channel_id: self.id.clone(),
            session_id: self.session_id.clone(),
        });
        self.sync_status(out);
    }

    fn turn_completed(&self, out: &mut Outbox) {
        if let Some(queue) = &self.checkpoints {
            queue.finish(self.session_id.clone());
        }
        out.bus.push(RuntimeEvent::TurnCompleted {
            channel_id: self.id.clone(),
            session_id: self.session_id.clone(),
        });
    }

    fn on_sdk(&mut self, out: &mut Outbox, msg: &Value) -> Vec<String> {
        let mut cancel_uuids = Vec::new();
        if msg.get("type").and_then(Value::as_str) == Some("result") {
            // The SDK never takes back what it said it was doing, and the turn that did it is over:
            // left standing, the next turn would seem to be `requesting` before it has begun.
            self.sdk_status = None;
            // The messages a turn has answered are done, whatever frames came or did not.
            // So are those it read, the frames that would say so aside.
            let answered = msg.get("user_message_uuids").and_then(Value::as_array);
            let mut done: Vec<String> = answered
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let lifecycle_seen = self.lifecycle_seen;
            done.extend(
                self.sent
                    .iter()
                    .filter(|sent| sent.started || (!lifecycle_seen && !sent.cancelled))
                    .map(|sent| sent.uuid.clone()),
            );
            for uuid in done {
                self.on_lifecycle(out, &uuid, DeliveryState::Completed);
            }
        }
        let main_agent = msg.get("parent_tool_use_id").map_or(true, Value::is_null);
        if main_agent && msg.get("type").and_then(Value::as_str) == Some("assistant") {
            if let Some(model) = msg.pointer("/message/model").and_then(Value::as_str) {
                self.model_seen = Some(model.to_owned());
            }
        }
        match convert(msg) {
            Converted::Message {
                entries,
                parent_tool_use_id,
            } => {
                self.running = true;
                let message_id = msg
                    .pointer("/message/id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                self.emit(
                    out,
                    ChatEvent::Message {
                        entries,
                        parent_tool_use_id,
                        message_id,
                    },
                );
            }
            Converted::Partial {
                message_id,
                block_index,
                text,
            } => {
                self.running = true;
                self.emit(
                    out,
                    ChatEvent::Partial {
                        message_id,
                        block_index,
                        text,
                    },
                );
            }
            Converted::Responding { ttft_ms } => {
                self.running = true;
                self.emit(out, ChatEvent::Responding { ttft_ms });
            }
            Converted::Status(sdk) => {
                self.sdk_status = sdk.status;
                if let Some(mode) = sdk.permission_mode.and_then(parse_mode) {
                    let old_mode = self.mode;
                    self.mode = mode;
                    cancel_uuids = self.cancel_unread_remote_on_mode_rise(out, old_mode, mode);
                }
            }
            Converted::Usage(usage) => {
                self.running = false;
                let event = self.usage_event(&usage, msg);
                self.emit(out, event);
                self.turn_completed(out);
            }
            Converted::TurnFailed { text, subtype } => {
                self.running = false;
                self.emit(out, ChatEvent::TurnFailed { text, subtype });
                self.turn_completed(out);
            }
            Converted::TurnEnded => {
                self.running = false;
                self.turn_completed(out);
            }
            Converted::Task(task) => self.emit(out, ChatEvent::Task { task }),
            // Every turn starts with one (for ACP, emitted once on session boot as well).
            Converted::SessionChanged(session_id) => {
                if self.adapter == AdapterKind::Claude || !self.sent.is_empty() {
                    self.running = true;
                }
                self.awaiting_init = false;
                // The first id of a new chat only names the session that began when it was opened.
                let had_session = std::mem::replace(&mut self.started, true);
                if let Some(m) = msg
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|m| !m.is_empty())
                {
                    if self.model_seen.is_none() {
                        self.model_seen = Some(m.to_owned());
                    }
                }
                if session_id != self.session_id {
                    if let Some(queue) = self.checkpoints.as_ref().filter(|_| had_session) {
                        queue.begin();
                    }
                    self.session_id = session_id.clone();
                    self.emit(out, ChatEvent::SessionChanged { session_id });
                }
            }
            Converted::Lifecycle { uuid, state } => {
                self.lifecycle_seen = true;
                if let Some(state) = DeliveryState::parse(&state) {
                    self.on_lifecycle(out, &uuid, state);
                }
            }
            // PLAN USAGE (C7b): told on the bus, not to the chat. Only of a chat on the
            // operator's own login: a keyed profile's limits are another account's.
            Converted::RateLimit(note) => {
                if self.adapter == AdapterKind::Claude && !self.keyed {
                    out.bus.push(RuntimeEvent::PlanRateLimit {
                        window: note.window,
                        rejected: note.rejected,
                        resets_at_s: note.resets_at_s,
                    });
                }
            }
            Converted::Ignore => {}
        }
        self.sync_status(out);
        cancel_uuids
    }

    /// The main agent's model, and how much of its context the turn's last request filled.
    fn usage_event(&self, usage: &Usage, msg: &Value) -> ChatEvent {
        let model = self.model_seen.clone().or_else(|| usage.model.clone());
        let sum = |parts: [Option<u64>; 4]| parts.into_iter().flatten().reduce(|a, b| a + b);
        let last_request = msg
            .pointer("/usage/iterations")
            .and_then(Value::as_array)
            .and_then(|requests| requests.last());
        let context_used = match last_request {
            Some(request) => {
                let count = |key: &str| request.get(key).and_then(Value::as_u64);
                sum([
                    count("input_tokens"),
                    count("cache_read_input_tokens"),
                    count("cache_creation_input_tokens"),
                    count("output_tokens"),
                ])
            }
            None => sum([
                usage.input_tokens,
                usage.cache_read_input_tokens,
                usage.cache_creation_input_tokens,
                usage.output_tokens,
            ]),
        };
        let context_max = model.as_deref().and_then(|model| {
            msg.get("modelUsage")?
                .get(model)?
                .get("contextWindow")?
                .as_u64()
        });
        ChatEvent::Usage {
            model,
            context_used,
            context_max,
        }
    }
}

fn parse_mode(mode: String) -> Option<PermissionMode> {
    serde_json::from_value(Value::String(mode)).ok()
}

fn no_such(channel_id: &str) -> String {
    format!("There is no chat {channel_id}.")
}

/// Queue `cmd` for the helper, if there is one that is still running.
fn send_to(helper: &Option<Live>, cmd: &HostCommand) -> Result<(), String> {
    let live = helper.as_ref().ok_or_else(|| STOPPED.to_owned())?;
    live.link.send(cmd).map_err(|_| STOPPED.to_owned())
}

/// Answer the queries waiting on `channel_id` (on every channel, for `None`) with `error`.
fn fail_queries(queries: &mut HashMap<String, QueryWait>, channel_id: Option<&str>, error: &str) {
    queries.retain(|_, wait| {
        let fails = channel_id.map_or(true, |id| wait.channel_id == id);
        if fails {
            let _ = wait.reply.send(Err(error.to_owned()));
        }
        !fails
    });
}

impl Channels {
    /// MODEL PROVIDERS: how keyed chats are reopened. Set once, when the app starts.
    pub fn set_keyed_reopen(&self, reopen: Box<KeyedReopen>) {
        let _ = self.keyed_reopen.set(reopen);
    }

    /// Attach the internal runtime event bus. Set once during app setup.
    pub fn set_bus(&self, bus: Arc<RuntimeBus>) {
        let _ = self.bus.set(bus);
    }

    /// Subscribe to live [`ChatEnvelope`]s as a second consumer beside the desktop webview.
    pub fn add_listener(&self, listener: Arc<dyn Fn(&ChatEnvelope) + Send + Sync>) {
        self.listeners
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .push(listener);
    }

    pub fn new(spawn: Box<Spawn>, emit: Box<Emit>) -> Arc<Self> {
        Arc::new(Channels {
            state: Mutex::new(State::default()),
            spawning: Mutex::new(()),
            busy_count: AtomicUsize::new(0),
            spawn,
            emit,
            sweeper: Once::new(),
            keyed_reopen: OnceLock::new(),
            bus: OnceLock::new(),
            listeners: RwLock::new(Vec::new()),
            #[cfg(test)]
            handled: AtomicUsize::new(0),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic halfway through an update leaves a channel no worse than a lost event would.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Recompute the lock-free busy counter from `state`. Must be called before releasing `state`
    /// after any change that can alter a channel's status or membership.
    fn sync_busy_count(&self, state: &State) {
        let busy = state
            .channels
            .values()
            .filter(|channel| channel.status() != ChatStatus::Idle)
            .count();
        self.busy_count.store(busy, AtomicOrdering::Relaxed);
    }

    /// Deliver buffered UI envelopes and internal runtime events. Always called with `self.state`
    /// unlocked so emitters and bus subscribers can never deadlock on `Channels`.
    fn dispatch(&self, out: Outbox) {
        let listeners: Vec<ChatListener> = self
            .listeners
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for envelope in out.envelopes {
            for listener in &listeners {
                listener(&envelope);
            }
            (self.emit)(envelope);
        }
        if let Some(bus) = self.bus.get() {
            for event in &out.bus {
                bus.publish(event);
            }
        }
    }

    /// Open a chat in the helper, starting the helper if it is not running. A chat that is open
    /// already is left as it is.
    pub fn open(self: &Arc<Self>, mut req: OpenRequest) -> Result<(), String> {
        if self.lock().channels.contains_key(&req.channel_id) {
            return Ok(());
        }
        self.ensure_helper()?;
        // Take the baseline before the helper can change files, outside the state lock.
        let checkpoints = if crate::benchmark::is_benchmark_channel(&req.channel_id) {
            None
        } else {
            let (chats, channel_id) = (Arc::downgrade(self), req.channel_id.clone());
            crate::changes::checkpoints::watch(req.cwd.clone(), move || {
                if let Some(chats) = chats.upgrade() {
                    chats.checkpointed(&channel_id);
                }
            })
        };
        let mut out = Outbox::default();
        {
            let mut state = self.lock();
            if state.channels.contains_key(&req.channel_id) {
                return Ok(());
            }
            let resume = req.resume;
            let (open_env, open_remove_env) = if req.keyed {
                (
                    std::mem::take(&mut req.env),
                    std::mem::take(&mut req.remove_env),
                )
            } else {
                (req.env.clone(), req.remove_env.clone())
            };
            let mut channel = Channel::new(req);
            channel.checkpoints = checkpoints;
            send_to(
                &state.helper,
                &channel.open_command(resume, open_env, open_remove_env),
            )?;
            out.bus.push(RuntimeEvent::ChatOpened {
                channel_id: channel.id.clone(),
                session_id: channel.session_id.clone(),
            });
            channel.sync_status(&mut out);
            state.channels.insert(channel.id.clone(), channel);
            self.sync_busy_count(&state);
        }
        self.dispatch(out);
        Ok(())
    }

    /// Send a message. A chat that is not open in the helper (it was idle, it ended, the helper
    /// stopped) is opened first, resuming its session.
    pub fn send(
        self: &Arc<Self>,
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
    ) -> Result<(), String> {
        self.send_inner(channel_id, uuid, text, delivery, None)
    }

    /// Send a message originating from a paired phone. Tracked so any subsequent mode rise cancels
    /// it while still unread and returns it to the desk's composer.
    pub fn send_from_remote(
        self: &Arc<Self>,
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
        device_name: String,
    ) -> Result<(), String> {
        self.send_inner(channel_id, uuid, text, delivery, Some(device_name))
    }

    /// The checkpoint of a turn that ended, or the start of a new session, is saved or could not
    /// be: the helper may let the chat go on. A chat that is not open there any more has none waiting.
    fn checkpointed(&self, channel_id: &str) {
        let state = self.lock();
        let open = |channel: &Channel| !channel.reopen_on_send;
        if state.channels.get(channel_id).is_some_and(open) {
            let channel_id = channel_id.to_owned();
            // Failing, the helper has stopped, and what it held back with it.
            let _ = send_to(&state.helper, &HostCommand::Checkpointed { channel_id });
        }
    }

    pub(crate) fn flush_checkpoints(&self, session_id: &str) {
        let queue = self
            .lock()
            .channels
            .values()
            .find(|c| c.session_id == session_id)
            .and_then(|c| c.checkpoints.clone());
        if let Some(queue) = queue {
            queue.flush();
        }
    }

    fn send_inner(
        self: &Arc<Self>,
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
        from_remote: Option<String>,
    ) -> Result<(), String> {
        // An immediately following send must not race the previous snapshot.
        let queue = self
            .lock()
            .channels
            .get(channel_id)
            .and_then(|c| c.checkpoints.clone());
        if let Some(queue) = queue {
            queue.flush();
        }
        let mut ensured_helper = false;
        let mut keyed_resolved: Option<(String, RedactedEnv, Vec<String>)> = None;
        let mut out = Outbox::default();
        loop {
            let mut state = self.lock();
            let (reopen_on_send, keyed, profile_id, cwd, model) = {
                let channel = state
                    .channels
                    .get(channel_id)
                    .ok_or_else(|| no_such(channel_id))?;
                (
                    channel.reopen_on_send,
                    channel.keyed,
                    channel.profile_id.clone(),
                    channel.cwd.clone(),
                    channel.model.clone(),
                )
            };
            if reopen_on_send {
                let need_keyed = keyed && keyed_resolved.is_none();
                let need_helper = state.helper.is_none() && !ensured_helper;
                if need_keyed || need_helper {
                    drop(state);
                    // Resolve keychain/config and spawn helper strictly outside `self.state`.
                    if need_keyed {
                        let reopen = self
                            .keyed_reopen
                            .get()
                            .ok_or("This chat's keys cannot be read here.")?;
                        keyed_resolved = Some(reopen(&profile_id, &cwd, model.as_deref())?);
                    }
                    if need_helper {
                        self.ensure_helper()?;
                        ensured_helper = true;
                    }
                    continue;
                }
            }
            let State {
                channels, helper, ..
            } = &mut *state;
            let Some(channel) = channels.get_mut(channel_id) else {
                return Err(no_such(channel_id));
            };
            if channel.reopen_on_send {
                let (env, remove_env) =
                    if let Some((claude_path, env, remove_env)) = keyed_resolved.take() {
                        channel.claude_path = claude_path;
                        (env, remove_env)
                    } else {
                        (channel.env.clone(), channel.remove_env.clone())
                    };
                send_to(
                    helper,
                    &channel.open_command(channel.started, env, remove_env),
                )?;
                channel.reopen_on_send = false;
                channel.awaiting_init = true;
            }
            send_to(
                helper,
                &HostCommand::Send {
                    channel_id: channel_id.to_owned(),
                    uuid: uuid.to_owned(),
                    text: text.to_owned(),
                    delivery,
                },
            )?;
            channel.requeued.clear();
            channel.flush_requeue(&mut out);
            channel.sent.push(Sent {
                uuid: uuid.to_owned(),
                text: text.to_owned(),
                delivery,
                started: false,
                cancelled: false,
                from_remote: from_remote.clone(),
            });
            channel.last_sent_text = Some(text.to_owned());
            // Running from here on, as long as it is unfinished (`status`); the turn sets `running`.
            channel.last_activity = Instant::now();
            channel.sync_status(&mut out);
            self.sync_busy_count(&state);
            break;
        }
        self.dispatch(out);
        Ok(())
    }

    /// Cancel a single unread queued or steering message by its uuid.
    pub fn cancel(&self, channel_id: &str, uuid: &str) -> Result<(), String> {
        self.command(channel_id, |_| {
            Some(HostCommand::Cancel {
                channel_id: channel_id.to_owned(),
                uuid: uuid.to_owned(),
            })
        })
    }

    /// Interrupt the turn. The messages it cancels come back as a `requeue`.
    pub fn interrupt(&self, channel_id: &str) -> Result<(), String> {
        self.command(channel_id, |_| {
            Some(HostCommand::Interrupt {
                channel_id: channel_id.to_owned(),
            })
        })
    }

    pub fn set_mode(&self, channel_id: &str, mode: PermissionMode) -> Result<(), String> {
        let mut out = Outbox::default();
        let res = {
            let mut state = self.lock();
            let State {
                channels, helper, ..
            } = &mut *state;
            let channel = channels
                .get_mut(channel_id)
                .ok_or_else(|| no_such(channel_id))?;
            if channel.lean_context && mode == PermissionMode::Auto {
                return Err(
                    "Auto permission mode is not available for local or custom endpoints.".into(),
                );
            }
            let old_mode = channel.mode;
            channel.mode = mode;
            let cancelled = channel.cancel_unread_remote_on_mode_rise(&mut out, old_mode, mode);
            channel.last_activity = Instant::now();
            channel.sync_status(&mut out);
            let res = if !channel.reopen_on_send {
                for uuid in cancelled {
                    let _ = send_to(
                        helper,
                        &HostCommand::Cancel {
                            channel_id: channel_id.to_owned(),
                            uuid,
                        },
                    );
                }
                send_to(
                    helper,
                    &HostCommand::SetMode {
                        channel_id: channel_id.to_owned(),
                        mode,
                    },
                )
            } else {
                Ok(())
            };
            self.sync_busy_count(&state);
            res
        };
        self.dispatch(out);
        res
    }

    pub fn set_model(&self, channel_id: &str, model: &str) -> Result<(), String> {
        self.command(channel_id, |channel| {
            channel.model = Some(model.to_owned());
            Some(HostCommand::SetModel {
                channel_id: channel_id.to_owned(),
                model: model.to_owned(),
            })
        })
    }

    /// Update a chat with `change`, and send the helper the command it returns if the chat is
    /// open there (if not, the change is kept for when it opens).
    fn command(
        &self,
        channel_id: &str,
        change: impl FnOnce(&mut Channel) -> Option<HostCommand>,
    ) -> Result<(), String> {
        let mut out = Outbox::default();
        let res = {
            let mut state = self.lock();
            let State {
                channels, helper, ..
            } = &mut *state;
            let channel = channels
                .get_mut(channel_id)
                .ok_or_else(|| no_such(channel_id))?;
            let cmd = change(channel);
            channel.last_activity = Instant::now();
            channel.sync_status(&mut out);
            let res = match cmd {
                Some(cmd) if !channel.reopen_on_send => send_to(helper, &cmd),
                _ => Ok(()),
            };
            self.sync_busy_count(&state);
            res
        };
        self.dispatch(out);
        res
    }

    /// Answer a card. Only the first answer to a pending one goes to the agent.
    pub fn answer(
        &self,
        channel_id: &str,
        request_id: &str,
        result: Value,
    ) -> Result<AnswerOutcome, String> {
        let mut out = Outbox::default();
        let outcome = {
            let mut state = self.lock();
            let State {
                channels, helper, ..
            } = &mut *state;
            let channel = channels
                .get_mut(channel_id)
                .ok_or_else(|| no_such(channel_id))?;
            if channel.requests.answer(request_id).is_err() {
                return Ok(AnswerOutcome::Stale);
            }
            channel.last_activity = Instant::now();
            let sent = send_to(
                helper,
                &HostCommand::Answer {
                    channel_id: channel_id.to_owned(),
                    request_id: request_id.to_owned(),
                    result,
                },
            );
            channel.sync_status(&mut out);
            self.sync_busy_count(&state);
            sent.map(|()| AnswerOutcome::Ok)
        };
        self.dispatch(out);
        outcome
    }

    /// Answer a card atomically from Remote Control: inspects the stored [`PendingRequest`],
    /// current mode, keyed flag and profile_id under the state lock, builds the SDK
    /// `PermissionResult` via `build`, and settles the card in one critical section.
    pub fn answer_from_remote(
        &self,
        channel_id: &str,
        request_id: &str,
        build: impl FnOnce(&PendingRequest, PermissionMode, bool, &str) -> Result<Value, String>,
    ) -> Result<AnswerOutcome, String> {
        let mut out = Outbox::default();
        let outcome = {
            let mut state = self.lock();
            let State {
                channels, helper, ..
            } = &mut *state;
            let channel = channels
                .get_mut(channel_id)
                .ok_or_else(|| no_such(channel_id))?;
            let Some(req) = channel
                .requests
                .pending()
                .find(|r| r.request_id == request_id)
                .cloned()
            else {
                return Ok(AnswerOutcome::Stale);
            };
            let result = build(&req, channel.mode, channel.keyed, &channel.profile_id)?;
            if channel.requests.answer(request_id).is_err() {
                return Ok(AnswerOutcome::Stale);
            }
            channel.last_activity = Instant::now();
            let sent = send_to(
                helper,
                &HostCommand::Answer {
                    channel_id: channel_id.to_owned(),
                    request_id: request_id.to_owned(),
                    result,
                },
            );
            channel.sync_status(&mut out);
            self.sync_busy_count(&state);
            sent.map(|()| AnswerOutcome::Ok)
        };
        self.dispatch(out);
        outcome
    }

    /// Snapshot of all hosted channels for Remote Control. Benchmark channels are excluded.
    pub fn remote_list(&self) -> Vec<RemoteChannelInfo> {
        let state = self.lock();
        let mut list: Vec<RemoteChannelInfo> = state
            .channels
            .values()
            .filter(|channel| !crate::benchmark::is_benchmark_channel(&channel.id))
            .map(Channel::remote_info)
            .collect();
        list.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
        list
    }

    /// Snapshot of one hosted channel for Remote Control. Benchmark channels are excluded.
    pub fn remote_channel(&self, channel_id: &str) -> Option<RemoteChannelInfo> {
        if crate::benchmark::is_benchmark_channel(channel_id) {
            return None;
        }
        self.lock()
            .channels
            .get(channel_id)
            .map(Channel::remote_info)
    }

    /// Ask the chat's SDK session something, and wait for its answer.
    pub fn query(
        &self,
        channel_id: &str,
        method: QueryMethod,
        args: Vec<Value>,
    ) -> Result<Value, String> {
        let (call_id, reply) = {
            let mut state = self.lock();
            let channel = state
                .channels
                .get(channel_id)
                .ok_or_else(|| no_such(channel_id))?;
            if channel.reopen_on_send {
                return Err(NOT_RUNNING.into());
            }
            state.next_call += 1;
            let call_id = format!("q{}", state.next_call);
            let (tx, reply) = mpsc::channel();
            let wait = QueryWait {
                channel_id: channel_id.to_owned(),
                reply: tx,
            };
            state.queries.insert(call_id.clone(), wait);
            let cmd = HostCommand::Query {
                channel_id: channel_id.to_owned(),
                call_id: call_id.clone(),
                method,
                args,
            };
            if let Err(err) = send_to(&state.helper, &cmd) {
                state.queries.remove(&call_id);
                return Err(err);
            }
            (call_id, reply)
        };
        match reply.recv_timeout(QUERY_TIMEOUT) {
            Ok(answer) => answer,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.lock().queries.remove(&call_id);
                Err("The chat did not answer in time.".into())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(STOPPED.into()),
        }
    }

    /// Forget a chat, and close it in the helper.
    pub fn close(&self, channel_id: &str) {
        let mut out = Outbox::default();
        {
            let mut state = self.lock();
            let Some(channel) = state.channels.remove(channel_id) else {
                return;
            };
            if !channel.reopen_on_send {
                let close = HostCommand::Close {
                    channel_id: channel_id.to_owned(),
                };
                if send_to(&state.helper, &close).is_ok() {
                    state.closing.insert(channel_id.to_owned());
                }
            }
            fail_queries(&mut state.queries, Some(channel_id), "The chat was closed.");
            out.bus.push(RuntimeEvent::ChatClosed {
                channel_id: channel.id,
                session_id: channel.session_id,
            });
            self.sync_busy_count(&state);
        }
        self.dispatch(out);
    }

    pub fn attach(&self, channel_id: &str) -> Result<ChatSnapshot, String> {
        let mut state = self.lock();
        let channel = state
            .channels
            .get_mut(channel_id)
            .ok_or_else(|| no_such(channel_id))?;
        let requeued = std::mem::take(&mut channel.requeued);
        Ok(ChatSnapshot {
            seq: channel.seq,
            session_id: channel.session_id.clone(),
            status: channel.status(),
            mode: channel.mode,
            pending: channel.requests.pending().cloned().collect(),
            unread: channel.unread(),
            requeued,
            model: channel.model_seen.clone().or_else(|| channel.model.clone()),
            adapter: Some(channel.adapter),
        })
    }

    pub fn list(&self) -> Vec<ChatListing> {
        let state = self.lock();
        let mut list: Vec<ChatListing> = state
            .channels
            .values()
            .map(|channel| ChatListing {
                channel_id: channel.id.clone(),
                session_id: channel.session_id.clone(),
                status: channel.status(),
                profile_id: channel.profile_id.clone(),
            })
            .collect();
        list.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
        list
    }

    /// The chats with a turn running or a card pending: what quitting would cut off.
    /// Lock-free so window/tray event hooks never contend on `self.state`.
    pub fn busy_count(&self) -> usize {
        self.busy_count.load(AtomicOrdering::Relaxed)
    }

    /// Each chat's `claude` processes, and the chat's id.
    pub fn live_pids(&self) -> Vec<(u32, String)> {
        let state = self.lock();
        state
            .channels
            .values()
            .filter(|channel| !channel.reopen_on_send)
            .flat_map(|channel| channel.pids.iter().map(|pid| (*pid, channel.id.clone())))
            .collect()
    }

    /// All active (non-closed) managed chat channels, including ACP/Antigravity/Neon channels that
    /// do not write `~/.claude/sessions/<pid>.json`.
    pub fn live_sessions(&self) -> Vec<ManagedChatLive> {
        let state = self.lock();
        let mut out: Vec<ManagedChatLive> = state
            .channels
            .values()
            .filter(|channel| !channel.reopen_on_send)
            .map(|channel| ManagedChatLive {
                channel_id: channel.id.clone(),
                session_id: channel.session_id.clone(),
                status: channel.status(),
                status_since_ms: Some(channel.status_since_ms),
                cwd: crate::sessions::normalise_dir(&channel.cwd),
                adapter: channel.adapter,
                source: channel.adapter.source_name().to_owned(),
            })
            .collect();
        out.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
        out
    }

    /// Close the chats that have had no turn running and no card pending for
    /// [`IDLE_CLOSE_MS`], so their `claude` and MCP servers end. They reopen on their next send.
    pub fn sweep_idle(&self, now: Instant) {
        let idle_for = Duration::from_millis(IDLE_CLOSE_MS);
        let mut out = Outbox::default();
        {
            let mut state = self.lock();
            let State {
                channels,
                helper,
                closing,
                queries,
                ..
            } = &mut *state;
            for channel in channels.values_mut() {
                // Closing one of the helper's own loop ends no process, and loses its history.
                let idle = channel.adapter != AdapterKind::LocalNative
                    && !channel.reopen_on_send
                    && channel.status() == ChatStatus::Idle
                    && now.saturating_duration_since(channel.last_activity) >= idle_for;
                if !idle {
                    continue;
                }
                // A message cancelled unread whose frame was the last one heard goes back now.
                channel.flush_requeue(&mut out);
                let close = HostCommand::Close {
                    channel_id: channel.id.clone(),
                };
                if send_to(helper, &close).is_ok() {
                    closing.insert(channel.id.clone());
                }
                channel.put_away();
                fail_queries(queries, Some(&channel.id), "The chat was closed.");
                channel.emit(
                    &mut out,
                    ChatEvent::Closed {
                        reason: "idle".into(),
                    },
                );
                out.bus.push(RuntimeEvent::ChatClosed {
                    channel_id: channel.id.clone(),
                    session_id: channel.session_id.clone(),
                });
                channel.sync_status(&mut out);
            }
            self.sync_busy_count(&state);
        }
        self.dispatch(out);
    }

    /// App exit: tell the helper to close its chats and exit, give it up to `grace`, then end
    /// everything it started. The UI is going, so it is told nothing.
    pub fn shutdown(&self, grace: Duration) {
        let live = {
            let mut state = self.lock();
            for channel in state.channels.values_mut() {
                channel.put_away();
            }
            fail_queries(&mut state.queries, None, STOPPED);
            state.closing.clear();
            let live = state.helper.take();
            self.sync_busy_count(&state);
            live
        };
        if let Some(live) = live {
            live.link.shutdown(grace);
        }
    }

    #[cfg(test)]
    fn helper_pid(&self) -> Option<u32> {
        self.lock().helper.as_ref().map(|live| live.link.pid())
    }

    /// Start the helper if it is not running, and the thread that hears what it says.
    /// Never holds `self.state` while spawning the helper process.
    fn ensure_helper(self: &Arc<Self>) -> Result<(), String> {
        if self.lock().helper.is_some() {
            return Ok(());
        }
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        if self.lock().helper.is_some() {
            return Ok(());
        }
        let (link, events) =
            (self.spawn)().map_err(|e| format!("The chat helper could not start: {e}"))?;
        let pid = link.pid();
        let generation = {
            let mut state = self.lock();
            state.generation += 1;
            let generation = state.generation;
            log::info!("chat helper started, pid {pid}");
            state.helper = Some(Live { link, generation });
            state.closing.clear();
            generation
        };
        let channels = Arc::clone(self);
        let listening = std::thread::Builder::new()
            .name("agent-host-events".into())
            .spawn(move || {
                for event in events {
                    channels.handle(generation, event);
                }
            });
        if let Err(err) = listening {
            // A helper nobody listens to is no use; dropping it outside `state` ends it.
            let dead = {
                let mut state = self.lock();
                if state
                    .helper
                    .as_ref()
                    .is_some_and(|h| h.generation == generation)
                {
                    state.helper.take()
                } else {
                    None
                }
            };
            drop(dead);
            return Err(format!("The chat helper could not start: {err}"));
        }
        self.start_sweeper();
        Ok(())
    }

    /// Look for idle chats every [`SWEEP_EVERY`], for as long as there are chats.
    fn start_sweeper(self: &Arc<Self>) {
        self.sweeper.call_once(|| {
            let channels = Arc::downgrade(self);
            let started = std::thread::Builder::new()
                .name("chat-idle-sweep".into())
                .spawn(move || loop {
                    std::thread::sleep(SWEEP_EVERY);
                    let Some(channels) = channels.upgrade() else {
                        return;
                    };
                    channels.sweep_idle(Instant::now());
                });
            if let Err(err) = started {
                log::warn!("cannot start the idle chat sweep: {err}");
            }
        });
    }

    /// One thing helper number `generation` said. Nothing an earlier helper says counts.
    fn handle(&self, generation: u64, event: HelperEvent) {
        let mut out = Outbox::default();
        let mut dead_helper = None;
        {
            let mut state = self.lock();
            let current = state.helper.as_ref().map(|live| live.generation);
            if current == Some(generation) {
                match event {
                    HelperEvent::Exited => {
                        dead_helper = self.helper_exited(&mut state, &mut out);
                    }
                    HelperEvent::Event(event) => self.on_event(&mut state, &mut out, event),
                }
                self.sync_busy_count(&state);
            }
        }
        // Drop dead helper and emit events strictly outside `self.state`.
        drop(dead_helper);
        self.dispatch(out);
        #[cfg(test)]
        self.handled.fetch_add(1, AtomicOrdering::SeqCst);
    }

    /// The helper died. Its job goes at once, and everything in it; every card is withdrawn, and
    /// every chat reopens on its next send.
    fn helper_exited(&self, state: &mut State, out: &mut Outbox) -> Option<Live> {
        let dead = state.helper.take();
        if let Some(dead) = dead.as_ref() {
            log::warn!("the chat helper (pid {}) stopped", dead.link.pid());
        }
        state.closing.clear();
        fail_queries(&mut state.queries, None, STOPPED);
        for channel in state.channels.values_mut() {
            let was_open = !channel.reopen_on_send;
            let mid_turn = channel.status() != ChatStatus::Idle;
            let waiting = !channel.requests.is_empty();
            channel.withdraw_all(out, WithdrawReason::HelperRestarted);
            if mid_turn {
                // A withdrawn card already tells the failure band that the turn stopped.
                if !waiting {
                    channel.emit(
                        out,
                        ChatEvent::Error {
                            message: HELPER_STOPPED_MID_TURN.into(),
                        },
                    );
                }
                channel.emit(
                    out,
                    ChatEvent::Closed {
                        reason: "error".into(),
                    },
                );
            }
            channel.requeue_unread(out);
            channel.put_away();
            if was_open {
                out.bus.push(RuntimeEvent::ChatClosed {
                    channel_id: channel.id.clone(),
                    session_id: channel.session_id.clone(),
                });
            }
            channel.sync_status(out);
        }
        dead
    }

    fn on_event(&self, state: &mut State, out: &mut Outbox, event: HostEvent) {
        let State {
            channels,
            helper,
            closing,
            queries,
            ..
        } = state;
        match event {
            HostEvent::Ready {
                sdk_version,
                claude_version,
            } => log::info!(
                "chat helper ready: Agent SDK {sdk_version}, Claude Code {}",
                claude_version.as_deref().unwrap_or("unknown")
            ),
            HostEvent::Sdk {
                channel_id,
                message,
            } => {
                if let Some(channel) = channels.get_mut(&channel_id) {
                    channel.last_activity = Instant::now();
                    // Messages cancelled together go back together: a run of `cancelled` frames
                    // is told at the first other event.
                    let cancelled = message.get("type").and_then(Value::as_str)
                        == Some("command_lifecycle")
                        && message.get("state").and_then(Value::as_str) == Some("cancelled");
                    if !cancelled {
                        channel.flush_requeue(out);
                    }
                    let cancel_uuids = channel.on_sdk(out, &message);
                    if !channel.reopen_on_send {
                        for uuid in cancel_uuids {
                            let _ = send_to(
                                helper,
                                &HostCommand::Cancel {
                                    channel_id: channel_id.clone(),
                                    uuid,
                                },
                            );
                        }
                    }
                }
            }
            card @ (HostEvent::Permission { .. } | HostEvent::Question { .. }) => {
                let question = matches!(card, HostEvent::Question { .. });
                let Some((channel_id, request)) = PendingRequest::from_event(card) else {
                    return;
                };
                if let Some(channel) = channels.get_mut(&channel_id) {
                    channel.last_activity = Instant::now();
                    channel.requests.add(request.clone());
                    let event = if question {
                        ChatEvent::Question { request }
                    } else {
                        ChatEvent::Permission { request }
                    };
                    channel.emit(out, event);
                    channel.sync_status(out);
                }
            }
            HostEvent::Withdrawn {
                channel_id,
                request_id,
            } => {
                if let Some(channel) = channels.get_mut(&channel_id) {
                    if channel.requests.withdraw(&request_id) {
                        let why = WithdrawReason::Aborted;
                        channel.emit(out, ChatEvent::Withdrawn { request_id, why });
                        channel.sync_status(out);
                    }
                }
            }
            HostEvent::StillQueued { channel_id, uuids } => {
                if let Some(channel) = channels.get_mut(&channel_id) {
                    for sent in &mut channel.sent {
                        if !sent.started && uuids.contains(&sent.uuid) {
                            sent.cancelled = true;
                        }
                    }
                    channel.flush_requeue(out);
                    channel.sync_status(out);
                }
            }
            HostEvent::QueryResult {
                call_id,
                ok,
                value,
                error,
                ..
            } => {
                if let Some(wait) = queries.remove(&call_id) {
                    let answer = if ok {
                        Ok(value.unwrap_or(Value::Null))
                    } else {
                        Err(error.unwrap_or_else(|| "The query failed.".into()))
                    };
                    let _ = wait.reply.send(answer);
                }
            }
            HostEvent::Closed {
                channel_id,
                reason,
                error,
            } => {
                // The answer to a close this side asked for, whatever reason it gives (the
                // stream may have ended on its own first): the chat was put away when it was
                // asked, and may have been opened again since.
                if closing.remove(&channel_id) {
                    return;
                }
                fail_queries(queries, Some(&channel_id), "The chat has ended.");
                if let Some(channel) = channels.get_mut(&channel_id) {
                    channel.ended(out, reason, error);
                }
            }
            HostEvent::Pid { channel_id, pid } => {
                if let Some(channel) = channels.get_mut(&channel_id) {
                    if !channel.pids.contains(&pid) {
                        channel.pids.push(pid);
                    }
                }
            }
            HostEvent::Error {
                channel_id,
                message,
            } => match channel_id.and_then(|id| channels.get_mut(&id)) {
                Some(channel) => channel.emit(out, ChatEvent::Error { message }),
                None => log::warn!("chat helper: {message}"),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::atomic::Ordering;

    const P01: &str = include_str!("../../../agent-host/samples/p01-queue-interrupt.ndjson");
    /// The session p01 ran in.
    const P01_SESSION: &str = "81c4c586-1939-4d56-9bc4-f4c007346592";
    const P12: &str = include_str!("../../../agent-host/samples/p12-priority.ndjson");

    /// What the helper would have said for a probe's recorded lines: its SDK messages, its
    /// permission requests and what `interrupt` returned.
    fn sample(text: &str, channel: &str) -> Vec<HostEvent> {
        let mut out = Vec::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).unwrap();
            if v["dir"] != "out" {
                continue;
            }
            let msg = &v["msg"];
            let string = |v: &Value| v.as_str().unwrap_or_default().to_owned();
            if msg.get("type").is_some() {
                out.push(HostEvent::Sdk {
                    channel_id: channel.into(),
                    message: msg.clone(),
                });
            } else if let Some(p) = msg.get("__canUseTool") {
                out.push(HostEvent::Permission {
                    channel_id: channel.into(),
                    request_id: string(&p["requestId"]),
                    tool_name: string(&p["toolName"]),
                    input: p["input"].clone(),
                    title: None,
                    reason: p["decisionReason"].as_str().map(str::to_owned),
                    blocked_path: None,
                    suggestions: p["suggestions"].as_array().cloned(),
                    suppress_always_allow_rule: None,
                    default_to_no: None,
                    tool_use_id: string(&p["toolUseID"]),
                });
            } else if let Some(r) = msg.get("__interrupt_cancelQueued_return") {
                out.push(HostEvent::StillQueued {
                    channel_id: channel.into(),
                    uuids: serde_json::from_value(r["cancelled"].clone()).unwrap(),
                });
            }
        }
        out
    }

    /// The lines of one `__part` of a probe's sample.
    fn part(text: &str, name: &str) -> String {
        let mut inside = false;
        let mut out = String::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).unwrap();
            if let Some(p) = v["msg"]["__part"].as_str() {
                inside = p == name;
                continue;
            }
            if inside {
                out.push_str(line);
                out.push('\n');
            }
        }
        assert!(!out.is_empty(), "no part {name}");
        out
    }

    /// Plays a probe's sample through the chats: what the probe sent is sent (with its priority as
    /// the delivery), its card answers are answered, and what the helper said is fed.
    fn replay(chats: &Arc<Channels>, fake: &Fake, text: &str, channel: &str) {
        replay_with(chats, fake, text, channel, |_, _| {});
    }

    fn replay_with(
        chats: &Arc<Channels>,
        fake: &Fake,
        text: &str,
        channel: &str,
        mut before: impl FnMut(&Arc<Channels>, &Value),
    ) {
        let mut card = String::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).unwrap();
            before(chats, &v);
            let msg = &v["msg"];
            if v["dir"] == "in" {
                if msg["type"] == "user" {
                    let delivery = if msg["priority"] == "later" {
                        Delivery::Queue
                    } else {
                        Delivery::Steer
                    };
                    let said = msg["message"]["content"].as_str().unwrap();
                    let uuid = msg["uuid"].as_str().unwrap();
                    chats.send(channel, uuid, said, delivery).unwrap();
                } else if let Some(answer) = msg.get("__canUseToolAnswer") {
                    let _ = chats.answer(channel, &card, answer.clone());
                }
                continue;
            }
            if let Some(p) = msg.get("__canUseTool") {
                card = p["requestId"].as_str().unwrap_or_default().to_owned();
            }
            let one = format!("{line}\n");
            fake.feed(chats, sample(&one, channel).into_iter().map(event));
        }
    }

    /// The helpers started so far: what each was sent, and the test's end of its events.
    #[derive(Default)]
    struct Fake {
        sent: Mutex<Vec<Vec<HostCommand>>>,
        feeds: Mutex<Vec<mpsc::Sender<HelperEvent>>>,
        shutdowns: Mutex<Vec<Duration>>,
        envelopes: Mutex<Vec<ChatEnvelope>>,
    }

    struct FakeLink {
        fake: Arc<Fake>,
        n: usize,
    }

    impl HelperLink for FakeLink {
        fn send(&self, cmd: &HostCommand) -> io::Result<()> {
            self.fake.sent.lock().unwrap()[self.n].push(cmd.clone());
            Ok(())
        }
        fn pid(&self) -> u32 {
            1000 + self.n as u32
        }
        fn shutdown(self: Box<Self>, grace: Duration) {
            self.fake.shutdowns.lock().unwrap().push(grace);
        }
    }

    fn host() -> (Arc<Channels>, Arc<Fake>) {
        let fake = Arc::new(Fake::default());
        let (spawned, emitted) = (Arc::clone(&fake), Arc::clone(&fake));
        let chats = Channels::new(
            Box::new(move || {
                let (tx, rx) = mpsc::channel();
                let mut sent = spawned.sent.lock().unwrap();
                sent.push(Vec::new());
                spawned.feeds.lock().unwrap().push(tx);
                let link = FakeLink {
                    fake: Arc::clone(&spawned),
                    n: sent.len() - 1,
                };
                Ok((Box::new(link) as Box<dyn HelperLink>, rx))
            }),
            Box::new(move |envelope| emitted.envelopes.lock().unwrap().push(envelope)),
        );
        (chats, fake)
    }

    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    impl Fake {
        /// Hand the newest helper's events to the channels, and wait until they have them.
        fn feed(&self, chats: &Channels, events: impl IntoIterator<Item = HelperEvent>) {
            let feed = self.feeds.lock().unwrap().last().unwrap().clone();
            self.feed_on(chats, &feed, events);
        }

        fn feed_on(
            &self,
            chats: &Channels,
            feed: &mpsc::Sender<HelperEvent>,
            events: impl IntoIterator<Item = HelperEvent>,
        ) {
            for event in events {
                let before = chats.handled.load(Ordering::SeqCst);
                feed.send(event).unwrap();
                wait_until("the event", || {
                    chats.handled.load(Ordering::SeqCst) > before
                });
            }
        }

        fn helpers(&self) -> usize {
            self.sent.lock().unwrap().len()
        }

        /// What helper `n` was sent.
        fn sent(&self, n: usize) -> Vec<HostCommand> {
            self.sent.lock().unwrap()[n].clone()
        }

        fn envelopes(&self, channel: &str) -> Vec<ChatEnvelope> {
            let all = self.envelopes.lock().unwrap();
            all.iter()
                .filter(|e| e.channel_id == channel)
                .cloned()
                .collect()
        }

        fn events(&self, channel: &str) -> Vec<ChatEvent> {
            self.envelopes(channel)
                .into_iter()
                .map(|e| e.event)
                .collect()
        }

        fn statuses(&self, channel: &str) -> Vec<ChatStatus> {
            self.events(channel)
                .into_iter()
                .filter_map(|e| match e {
                    ChatEvent::Status { status, .. } => Some(status),
                    _ => None,
                })
                .collect()
        }

        fn forget_events(&self) {
            self.envelopes.lock().unwrap().clear();
        }
    }

    fn open_req(channel: &str, session: &str) -> OpenRequest {
        OpenRequest {
            channel_id: channel.into(),
            session_id: session.into(),
            resume: false,
            cwd: "C:/work".into(),
            permission_mode: PermissionMode::Auto,
            claude_path: "C:/claude.exe".into(),
            env: BTreeMap::from([("A".to_owned(), "b".to_owned())]).into(),
            remove_env: Vec::new(),
            profile_id: "claude".into(),
            keyed: false,
            adapter: AdapterKind::Claude,
            args: Vec::new(),
            model: None,
            lean_context: false,
        }
    }

    fn event(e: HostEvent) -> HelperEvent {
        HelperEvent::Event(e)
    }

    fn permission(channel: &str, request: &str) -> HelperEvent {
        event(HostEvent::Permission {
            channel_id: channel.into(),
            request_id: request.into(),
            tool_name: "Bash".into(),
            input: json!({"command": "ls"}),
            title: None,
            reason: None,
            blocked_path: None,
            suggestions: None,
            suppress_always_allow_rule: None,
            default_to_no: None,
            tool_use_id: format!("tool-{request}"),
        })
    }

    fn sdk(channel: &str, message: Value) -> HelperEvent {
        event(HostEvent::Sdk {
            channel_id: channel.into(),
            message,
        })
    }

    fn init(channel: &str, session: &str) -> HelperEvent {
        sdk(
            channel,
            json!({"type": "system", "subtype": "init", "session_id": session}),
        )
    }

    fn lifecycle(channel: &str, uuid: &str, state: &str) -> HelperEvent {
        sdk(
            channel,
            json!({"type": "command_lifecycle", "command_uuid": uuid, "state": state}),
        )
    }

    fn unread_uuids(chats: &Channels, channel: &str) -> Vec<String> {
        chats
            .attach(channel)
            .unwrap()
            .unread
            .into_iter()
            .map(|m| m.uuid)
            .collect()
    }

    fn closed(channel: &str, reason: ClosedReason, error: Option<&str>) -> HelperEvent {
        event(HostEvent::Closed {
            channel_id: channel.into(),
            reason,
            error: error.map(str::to_owned),
        })
    }

    fn withdrawn(request: &str, why: WithdrawReason) -> ChatEvent {
        ChatEvent::Withdrawn {
            request_id: request.into(),
            why,
        }
    }

    fn answers(fake: &Fake, n: usize) -> usize {
        let sent = fake.sent(n);
        sent.iter()
            .filter(|c| matches!(c, HostCommand::Answer { .. }))
            .count()
    }

    #[test]
    fn opening_starts_the_helper_once_and_opens_the_channel_in_it() {
        let (chats, fake) = host();
        assert_eq!(fake.helpers(), 0, "nothing starts before a chat opens");
        chats.open(open_req("a", "s-a")).unwrap();
        chats.open(open_req("b", "s-b")).unwrap();
        // Opening one that is open already changes nothing.
        chats.open(open_req("a", "s-other")).unwrap();
        assert_eq!(fake.helpers(), 1);
        let opened: Vec<HostCommand> = fake.sent(0);
        assert_eq!(opened.len(), 2, "{opened:?}");
        assert_eq!(
            opened[0],
            HostCommand::Open {
                channel_id: "a".into(),
                session_id: "s-a".into(),
                resume: false,
                cwd: "C:/work".into(),
                permission_mode: PermissionMode::Auto,
                claude_path: "C:/claude.exe".into(),
                adapter: AdapterKind::Claude,
                args: Vec::new(),
                env: BTreeMap::from([("A".to_owned(), "b".to_owned())]).into(),
                remove_env: Vec::new(),
                model: None,
                disable_remote_control: false,
                lean_context: false,
                checkpoints: false,
            }
        );
        assert_eq!(chats.attach("a").unwrap().session_id, "s-a");
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
        let mut listed = chats.list();
        listed.sort_by(|x, y| x.channel_id.cmp(&y.channel_id));
        assert_eq!(
            listed,
            [
                ChatListing {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    status: ChatStatus::Idle,
                    profile_id: "claude".into(),
                },
                ChatListing {
                    channel_id: "b".into(),
                    session_id: "s-b".into(),
                    status: ChatStatus::Idle,
                    profile_id: "claude".into(),
                },
            ]
        );
        assert!(chats.attach("nope").is_err());
    }

    #[test]
    fn seq_increases_per_channel_and_attach_returns_the_current_one() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        chats.open(open_req("b", "s-b")).unwrap();
        chats.send("a", "u1", "hello", Delivery::Steer).unwrap();
        let replay = sample(P01, "a");
        assert!(replay.len() > 50, "{}", replay.len());
        fake.feed(&chats, replay.into_iter().take(60).map(event));
        fake.feed(&chats, [init("b", "s-b")]);

        for channel in ["a", "b"] {
            let seqs: Vec<u64> = fake.envelopes(channel).iter().map(|e| e.seq).collect();
            let expected: Vec<u64> = (1..=seqs.len() as u64).collect();
            assert_eq!(seqs, expected, "{channel}");
            assert_eq!(chats.attach(channel).unwrap().seq, seqs.len() as u64);
        }
        assert!(fake.envelopes("a").len() > 10);
    }

    #[test]
    fn session_changed_is_told_only_when_the_id_changes() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        // p01's turns each start with a `system/init` of the same session.
        fake.feed(&chats, sample(P01, "a").into_iter().map(event));
        let changed = |fake: &Fake| {
            let events = fake.events("a");
            events
                .into_iter()
                .filter(|e| matches!(e, ChatEvent::SessionChanged { .. }))
                .collect::<Vec<_>>()
        };
        assert!(changed(&fake).is_empty());
        // `/clear` starts a new one.
        fake.feed(&chats, [init("a", "s-new"), init("a", "s-new")]);
        assert_eq!(
            changed(&fake),
            [ChatEvent::SessionChanged {
                session_id: "s-new".into()
            }]
        );
        assert_eq!(chats.attach("a").unwrap().session_id, "s-new");
    }

    #[test]
    fn a_message_carries_its_api_message_id() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        let replay = sample(P01, "a");
        let raw = replay
            .iter()
            .find_map(|e| match e {
                HostEvent::Sdk { message, .. } if message["type"] == "assistant" => {
                    Some(message.clone())
                }
                _ => None,
            })
            .unwrap();
        fake.feed(&chats, [sdk("a", raw.clone())]);
        let message_id = fake.events("a").into_iter().find_map(|e| match e {
            ChatEvent::Message {
                message_id,
                entries,
                parent_tool_use_id,
            } => {
                assert!(!entries.is_empty());
                assert_eq!(parent_tool_use_id, None);
                Some(message_id)
            }
            _ => None,
        });
        let expected = raw["message"]["id"].as_str().unwrap().to_owned();
        assert!(expected.starts_with("msg_"), "{expected}");
        assert_eq!(message_id, Some(Some(expected)));
    }

    #[test]
    fn answer_after_withdraw_returns_stale() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.feed(&chats, [permission("a", "r1")]);
        fake.feed(
            &chats,
            [event(HostEvent::Withdrawn {
                channel_id: "a".into(),
                request_id: "r1".into(),
            })],
        );
        assert!(fake
            .events("a")
            .contains(&withdrawn("r1", WithdrawReason::Aborted)));
        let outcome = chats.answer("a", "r1", json!({"behavior": "allow"}));
        assert_eq!(outcome, Ok(AnswerOutcome::Stale));
        assert_eq!(answers(&fake, 0), 0, "a stale answer goes nowhere");
        assert!(chats.attach("a").unwrap().pending.is_empty());
    }

    #[test]
    fn second_answer_returns_stale() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.feed(&chats, [permission("a", "r1")]);
        let allow = json!({"behavior": "allow", "updatedInput": {"command": "ls"}});
        assert_eq!(
            chats.answer("a", "r1", allow.clone()),
            Ok(AnswerOutcome::Ok)
        );
        assert_eq!(
            chats.answer("a", "r1", json!({"behavior": "deny"})),
            Ok(AnswerOutcome::Stale)
        );
        assert_eq!(answers(&fake, 0), 1);
        assert_eq!(
            fake.sent(0).last(),
            Some(&HostCommand::Answer {
                channel_id: "a".into(),
                request_id: "r1".into(),
                result: allow
            })
        );
        // The agent takes back the answered request as it moves on: nothing to tell.
        fake.forget_events();
        fake.feed(
            &chats,
            [event(HostEvent::Withdrawn {
                channel_id: "a".into(),
                request_id: "r1".into(),
            })],
        );
        assert!(fake.events("a").is_empty(), "{:?}", fake.events("a"));
    }

    #[test]
    fn status_is_waiting_while_a_request_is_pending() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        fake.feed(&chats, [permission("a", "r1")]);
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Waiting);
        let pending = chats.attach("a").unwrap().pending;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].request_id, "r1");
        // A question is a card too.
        fake.feed(
            &chats,
            [event(HostEvent::Question {
                channel_id: "a".into(),
                request_id: "r2".into(),
                tool_use_id: "t2".into(),
                questions: vec![json!({"question": "Which?"})],
            })],
        );
        chats
            .answer("a", "r1", json!({"behavior": "allow"}))
            .unwrap();
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Waiting);
        chats
            .answer("a", "r2", json!({"behavior": "allow"}))
            .unwrap();
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Running);
        let result = sample(P01, "a")
            .into_iter()
            .find(|e| matches!(e, HostEvent::Sdk { message, .. } if message["type"] == "result"))
            .unwrap();
        fake.feed(&chats, [event(result)]);
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
        assert_eq!(
            fake.statuses("a"),
            [
                ChatStatus::Idle,
                ChatStatus::Running,
                ChatStatus::Waiting,
                ChatStatus::Running,
                ChatStatus::Idle
            ]
        );
        assert!(fake
            .events("a")
            .iter()
            .any(|e| matches!(e, ChatEvent::Usage { .. })));
    }

    #[test]
    fn an_interrupted_turn_ends_without_a_failure() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        let aborted = sample(P01, "a")
            .into_iter()
            .find(|e| {
                matches!(e, HostEvent::Sdk { message, .. }
                    if message["type"] == "result" && message["terminal_reason"] == "aborted_tools")
            })
            .unwrap();
        fake.feed(&chats, [event(aborted)]);
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
        assert!(!fake
            .events("a")
            .iter()
            .any(|e| matches!(e, ChatEvent::TurnFailed { .. })));
    }

    #[test]
    fn what_the_sdk_says_it_is_doing_rides_along_with_the_status() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.forget_events();
        fake.feed(
            &chats,
            [sdk(
                "a",
                json!({"type": "system", "subtype": "status", "status": "compacting",
                       "permissionMode": "plan"}),
            )],
        );
        assert_eq!(
            fake.events("a"),
            [ChatEvent::Status {
                status: ChatStatus::Idle,
                mode: PermissionMode::Plan,
                sdk: Some("compacting".into())
            }]
        );
        assert_eq!(chats.attach("a").unwrap().mode, PermissionMode::Plan);
    }

    #[test]
    fn a_turn_tells_when_its_model_responds_and_leaves_no_sdk_status_behind() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        replay(&chats, &fake, &part(P12, "next"), "a");
        let events = fake.events("a");
        let responding: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, ChatEvent::Responding { .. }))
            .collect();
        assert_eq!(responding.len(), 2, "one for each request of the turn");
        assert!(matches!(
            responding[0],
            ChatEvent::Responding {
                ttft_ms: Some(1228)
            }
        ));
        assert_eq!(
            serde_json::to_value(responding[0]).unwrap(),
            json!({"type": "responding", "ttftMs": 1228})
        );
        assert!(events
            .iter()
            .any(|e| matches!(e, ChatEvent::Status { sdk: Some(sdk), .. } if sdk == "requesting")));
        assert!(matches!(
            events.last(),
            Some(ChatEvent::Status {
                status: ChatStatus::Idle,
                sdk: None,
                ..
            })
        ));
    }

    #[test]
    fn interrupt_requeues_still_queued_messages() {
        let (chats, fake) = host();
        chats.open(open_req("a", P01_SESSION)).unwrap();
        chats.interrupt("a").unwrap();
        assert_eq!(
            fake.sent(0).last(),
            Some(&HostCommand::Interrupt {
                channel_id: "a".into()
            })
        );
        fake.forget_events();
        replay(&chats, &fake, P01, "a");
        let requeued: Vec<ChatEvent> = fake
            .events("a")
            .into_iter()
            .filter(|e| matches!(e, ChatEvent::Requeue { .. }))
            .collect();
        // Only the two Esc took back unread, once each and together, in the order they were
        // sent; not the prompt of the interrupted turn, which its `cancelled` frame also names.
        assert_eq!(
            requeued,
            [ChatEvent::Requeue {
                uuids: vec![
                    "e6bfa6b9-58da-4b45-b91e-e3b6a31a02ca".into(),
                    "b1233d46-c224-408b-bf71-55a1897ce075".into()
                ],
                texts: vec!["QUEUED-FIVE: say five".into(), "QUEUED-SIX: say six".into()]
            }]
        );
        assert!(unread_uuids(&chats, "a").is_empty());
    }

    /// p12, part `next`: a message sent while a command runs is read after it, in the same turn.
    #[test]
    fn a_steer_is_read_after_the_running_step_in_the_same_turn() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        replay(&chats, &fake, &part(P12, "next"), "a");
        let steer = "513eb5df-fd78-463d-9b2a-2ad26553286f";
        let events = fake.events("a");
        let at = |want: &dyn Fn(&ChatEvent) -> bool| events.iter().position(want).unwrap();
        let delivery = |state: DeliveryState| move |e: &ChatEvent| matches!(e, ChatEvent::Delivery { uuid, state: s } if uuid == steer && *s == state);
        let queued = at(&delivery(DeliveryState::Queued));
        let started = at(&delivery(DeliveryState::Started));
        let completed = at(&delivery(DeliveryState::Completed));
        let tool_result = at(&|e| match e {
            ChatEvent::Message { entries, .. } => serde_json::to_string(entries)
                .unwrap()
                .contains("tool_result"),
            _ => false,
        });
        let turn_end = at(&|e| matches!(e, ChatEvent::Usage { .. }));
        assert!(queued < tool_result, "queued while the command ran");
        assert!(tool_result < started, "read once the command ended");
        assert!(
            started < turn_end && completed <= turn_end + 1,
            "in the same turn"
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ChatEvent::Usage { .. }))
                .count(),
            1,
            "one turn"
        );
        assert!(!events
            .iter()
            .any(|e| matches!(e, ChatEvent::Requeue { .. })));
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
    }

    /// p12, part `later`: a queued message waits for the turn to end, and the chat stays running
    /// in between.
    #[test]
    fn a_queued_message_waits_for_the_end_of_the_turn_and_keeps_the_chat_running() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.forget_events();
        let queued = "477db77d-a9eb-4417-a244-5046730d18a8";
        let mut unread_mid_turn = Vec::new();
        replay_with(&chats, &fake, &part(P12, "later"), "a", |chats, line| {
            if line["msg"]["type"] == "result" && unread_mid_turn.is_empty() {
                let snapshot = chats.attach("a").unwrap();
                unread_mid_turn = snapshot.unread;
            }
        });
        assert_eq!(
            unread_mid_turn,
            [UnreadMessage {
                uuid: queued.into(),
                text: "Reply with the single word MARKLATER and nothing else.".into(),
                delivery: Delivery::Queue
            }],
            "still unread when the first turn ends"
        );
        let events = fake.events("a");
        let first_end = events
            .iter()
            .position(|e| matches!(e, ChatEvent::Usage { .. }))
            .unwrap();
        let started = events
            .iter()
            .position(|e| matches!(e, ChatEvent::Delivery { uuid, state: DeliveryState::Started } if uuid == queued))
            .unwrap();
        assert!(first_end < started, "read only after the turn ended");
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ChatEvent::Usage { .. }))
                .count(),
            2,
            "a turn of its own"
        );
        // Running from the first send to the last turn's end: never idle in between.
        let mut statuses: Vec<ChatStatus> = fake
            .statuses("a")
            .into_iter()
            .filter(|s| *s != ChatStatus::Waiting)
            .collect();
        statuses.dedup();
        assert_eq!(statuses, [ChatStatus::Running, ChatStatus::Idle]);
        assert!(fake
            .sent(0)
            .iter()
            .any(|c| matches!(c, HostCommand::Send { uuid, delivery: Delivery::Queue, .. } if uuid == queued)));
    }

    #[test]
    fn unread_messages_come_back_when_the_helper_dies_but_read_ones_do_not() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "first", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started"), init("a", "s")]);
        chats.send("a", "u2", "second", Delivery::Steer).unwrap();
        chats.send("a", "u3", "third", Delivery::Queue).unwrap();
        fake.feed(&chats, [lifecycle("a", "u2", "queued")]);
        fake.forget_events();
        fake.feed(&chats, [HelperEvent::Exited]);
        let requeued: Vec<ChatEvent> = fake
            .events("a")
            .into_iter()
            .filter(|e| matches!(e, ChatEvent::Requeue { .. }))
            .collect();
        assert_eq!(
            requeued,
            [ChatEvent::Requeue {
                uuids: vec!["u2".into(), "u3".into()],
                texts: vec!["second".into(), "third".into()]
            }]
        );
    }

    #[test]
    fn a_send_cancelled_before_its_turn_starts_leaves_the_chat_idle() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "one", Delivery::Steer).unwrap();
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Running);
        fake.feed(
            &chats,
            [event(HostEvent::StillQueued {
                channel_id: "a".into(),
                uuids: vec!["u1".into()],
            })],
        );
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
    }

    #[test]
    fn a_cli_without_lifecycle_frames_finishes_its_messages_at_the_turns_end() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "one", Delivery::Steer).unwrap();
        fake.feed(
            &chats,
            [
                init("a", "s"),
                sdk("a", json!({"type": "result", "subtype": "success"})),
            ],
        );
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Idle);
    }

    #[test]
    fn a_cancelled_frame_heard_last_still_requeues_before_an_idle_close() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "one", Delivery::Queue).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "cancelled")]);
        fake.forget_events();
        let later = Instant::now() + Duration::from_millis(IDLE_CLOSE_MS) + Duration::from_secs(1);
        chats.sweep_idle(later);
        assert!(fake.events("a").contains(&ChatEvent::Requeue {
            uuids: vec!["u1".into()],
            texts: vec!["one".into()]
        }));
    }

    #[test]
    fn a_cancelled_frame_requeues_an_unread_message_once() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "one", Delivery::Queue).unwrap();
        fake.forget_events();
        fake.feed(
            &chats,
            [
                lifecycle("a", "u1", "queued"),
                lifecycle("a", "u1", "cancelled"),
                event(HostEvent::StillQueued {
                    channel_id: "a".into(),
                    uuids: vec!["u1".into()],
                }),
                closed("a", ClosedReason::Ended, None),
            ],
        );
        let requeues = fake
            .events("a")
            .into_iter()
            .filter(|e| matches!(e, ChatEvent::Requeue { .. }))
            .count();
        assert_eq!(requeues, 1);
    }

    #[test]
    fn a_channel_that_ends_withdraws_its_cards_as_aborted() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        fake.feed(&chats, [init("a", "s"), permission("a", "r1")]);
        fake.forget_events();
        fake.feed(
            &chats,
            [closed("a", ClosedReason::Error, Some("claude exited"))],
        );
        assert_eq!(
            fake.events("a"),
            [
                withdrawn("r1", WithdrawReason::Aborted),
                ChatEvent::Error {
                    message: "claude exited".into()
                },
                ChatEvent::Closed {
                    reason: "error".into()
                },
                ChatEvent::Status {
                    status: ChatStatus::Idle,
                    mode: PermissionMode::Auto,
                    sdk: None
                },
            ]
        );
        assert_eq!(chats.answer("a", "r1", json!({})), Ok(AnswerOutcome::Stale));
        // The next send opens it again, resuming the session.
        chats.send("a", "u2", "again", Delivery::Steer).unwrap();
        let sent = fake.sent(0);
        assert!(
            matches!(
                &sent[sent.len() - 2],
                HostCommand::Open { resume: true, .. }
            ),
            "{sent:?}"
        );
    }

    #[test]
    fn helper_exit_withdraws_pending_with_helper_restarted_and_marks_reopen() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.open(open_req("b", "s-b")).unwrap();
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        fake.feed(
            &chats,
            [
                init("a", "s-a"),
                permission("a", "r1"),
                event(HostEvent::Pid {
                    channel_id: "a".into(),
                    pid: 4242,
                }),
            ],
        );
        assert_eq!(chats.live_pids(), [(4242, "a".to_owned())]);
        fake.forget_events();

        fake.feed(&chats, [HelperEvent::Exited]);
        assert_eq!(
            fake.events("a"),
            [
                withdrawn("r1", WithdrawReason::HelperRestarted),
                // Mid-turn. The withdrawn card already says the turn stopped while waiting.
                ChatEvent::Closed {
                    reason: "error".into()
                },
                ChatEvent::Status {
                    status: ChatStatus::Idle,
                    mode: PermissionMode::Auto,
                    sdk: None
                },
            ]
        );
        assert!(chats.attach("a").unwrap().pending.is_empty());
        assert!(chats.live_pids().is_empty());
        assert_eq!(chats.helper_pid(), None, "the dead helper was let go");
        assert!(
            fake.shutdowns.lock().unwrap().is_empty(),
            "dropped, not waited on"
        );
        {
            let state = chats.lock();
            assert!(state.channels.values().all(|c| c.reopen_on_send));
        }
        // Anything the old helper still says is not listened to.
        fake.forget_events();
        fake.feed(&chats, [permission("a", "r9")]);
        assert!(fake.events("a").is_empty());
        assert!(chats.attach("a").unwrap().pending.is_empty());
    }

    #[test]
    fn a_helper_crash_mid_turn_closes_the_chat_with_an_error() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.open(open_req("b", "s-b")).unwrap();
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        fake.feed(&chats, [init("a", "s-a")]);
        fake.forget_events();

        fake.feed(&chats, [HelperEvent::Exited]);
        assert_eq!(
            fake.events("a"),
            [
                ChatEvent::Error {
                    message: HELPER_STOPPED_MID_TURN.into()
                },
                ChatEvent::Closed {
                    reason: "error".into()
                },
                ChatEvent::Status {
                    status: ChatStatus::Idle,
                    mode: PermissionMode::Auto,
                    sdk: None
                },
            ]
        );
        assert!(
            !fake
                .events("b")
                .iter()
                .any(|e| matches!(e, ChatEvent::Closed { .. } | ChatEvent::Error { .. })),
            "a chat with no turn running only goes idle"
        );
    }

    #[test]
    fn chats_with_a_turn_running_or_a_card_pending_count_as_live() {
        let (chats, fake) = host();
        for (id, session) in [("a", "s-a"), ("b", "s-b"), ("c", "s-c")] {
            chats.open(open_req(id, session)).unwrap();
        }
        assert_eq!(chats.busy_count(), 0);
        chats.send("a", "u1", "go", Delivery::Steer).unwrap();
        fake.feed(&chats, [init("b", "s-b"), permission("b", "r1")]);
        assert_eq!(chats.busy_count(), 2);
        fake.feed(&chats, [HelperEvent::Exited]);
        assert_eq!(chats.busy_count(), 0);
    }

    /// MODEL PROVIDERS: a keyed chat keeps no key; each reopen is built from the saved profile,
    /// so a replaced key is the one the next open uses.
    #[test]
    fn a_keyed_chat_keeps_no_key_and_reopens_with_the_key_as_it_is_now() {
        let (chats, fake) = host();
        let key = Arc::new(Mutex::new("sk-FAKE-first".to_owned()));
        let now = Arc::clone(&key);
        chats.set_keyed_reopen(Box::new(move |profile, cwd, model| {
            assert_eq!((profile, cwd, model), ("claude", "C:/work", Some("picked")));
            let mut env = RedactedEnv::default();
            env.insert("ANTHROPIC_AUTH_TOKEN", now.lock().unwrap().clone());
            Ok((
                "C:/claude2.exe".into(),
                env,
                vec!["ANTHROPIC_API_KEY".into()],
            ))
        }));
        let mut req = open_req("a", "s-a");
        req.keyed = true;
        req.env.insert("ANTHROPIC_AUTH_TOKEN", "sk-FAKE-first");
        req.remove_env = vec!["ANTHROPIC_API_KEY".into()];
        chats.open(req).unwrap();
        let first = format!("{:?}", fake.sent(0));
        assert!(!first.contains("sk-FAKE"), "Debug prints no key: {first}");
        match &fake.sent(0)[0] {
            HostCommand::Open {
                env, remove_env, ..
            } => {
                assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN"), Some("sk-FAKE-first"));
                assert_eq!(remove_env, &["ANTHROPIC_API_KEY"]);
            }
            other => panic!("{other:?}"),
        }
        {
            let state = chats.lock();
            assert!(
                state.channels["a"].env.is_empty(),
                "the channel keeps no key"
            );
            assert!(state.channels["a"].remove_env.is_empty());
        }
        fake.feed(&chats, [init("a", "s-a")]);
        chats.set_model("a", "picked").unwrap();
        fake.feed(&chats, [HelperEvent::Exited]);
        *key.lock().unwrap() = "sk-FAKE-second".into();
        chats.send("a", "u2", "again", Delivery::Steer).unwrap();
        match &fake.sent(1)[0] {
            HostCommand::Open {
                env,
                remove_env,
                claude_path,
                resume,
                ..
            } => {
                assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN"), Some("sk-FAKE-second"));
                assert_eq!(remove_env, &["ANTHROPIC_API_KEY"]);
                assert_eq!(claude_path, "C:/claude2.exe");
                assert!(resume);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_keyed_chat_does_not_reopen_without_a_way_to_read_its_keys() {
        let (chats, fake) = host();
        let mut req = open_req("a", "s-a");
        req.keyed = true;
        chats.open(req).unwrap();
        fake.feed(&chats, [init("a", "s-a"), HelperEvent::Exited]);
        let err = chats.send("a", "u2", "again", Delivery::Steer).unwrap_err();
        assert!(err.contains("keys"), "{err}");
    }

    #[test]
    fn send_after_a_helper_exit_reopens_with_resume_and_holds_the_message_until_init() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.set_model("a", "opus").unwrap();
        chats.set_mode("a", PermissionMode::AcceptEdits).unwrap();
        fake.feed(&chats, [init("a", "s-a")]);
        fake.feed(&chats, [HelperEvent::Exited]);
        assert_eq!(fake.helpers(), 1, "a crash alone starts nothing");

        chats.send("a", "u2", "again", Delivery::Steer).unwrap();
        assert_eq!(fake.helpers(), 2);
        assert_eq!(
            fake.sent(1),
            [
                HostCommand::Open {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    resume: true,
                    cwd: "C:/work".into(),
                    permission_mode: PermissionMode::AcceptEdits,
                    claude_path: "C:/claude.exe".into(),
                    adapter: AdapterKind::Claude,
                    args: Vec::new(),
                    env: BTreeMap::from([("A".to_owned(), "b".to_owned())]).into(),
                    remove_env: Vec::new(),
                    model: Some("opus".into()),
                    disable_remote_control: false,
                    lean_context: false,
                    checkpoints: false,
                },
                HostCommand::Send {
                    channel_id: "a".into(),
                    uuid: "u2".into(),
                    text: "again".into(),
                    delivery: Delivery::Steer,
                },
            ]
        );
        assert_eq!(unread_uuids(&chats, "a"), ["u2"]);

        // The resume fails before the session starts: the message is not lost.
        fake.forget_events();
        fake.feed(
            &chats,
            [closed("a", ClosedReason::Error, Some("no such session"))],
        );
        assert!(fake.events("a").contains(&ChatEvent::Requeue {
            uuids: vec!["u2".into()],
            texts: vec!["again".into()]
        }));

        // Sent again, and this time the session reads it: it is no longer unread.
        chats.send("a", "u3", "again", Delivery::Steer).unwrap();
        assert_eq!(fake.helpers(), 2, "the helper is still running");
        assert_eq!(unread_uuids(&chats, "a"), ["u3"]);
        fake.feed(&chats, [lifecycle("a", "u3", "started"), init("a", "s-a")]);
        assert!(unread_uuids(&chats, "a").is_empty());
        fake.forget_events();
        fake.feed(&chats, [closed("a", ClosedReason::Ended, None)]);
        assert!(!fake
            .events("a")
            .iter()
            .any(|e| matches!(e, ChatEvent::Requeue { .. })));
    }

    #[test]
    fn a_chat_whose_session_never_started_is_not_resumed() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.send("a", "u1", "hi", Delivery::Steer).unwrap();
        fake.feed(
            &chats,
            [closed("a", ClosedReason::Error, Some("bad config"))],
        );

        chats.send("a", "u2", "hi", Delivery::Steer).unwrap();
        let sent = fake.sent(0);
        assert!(
            matches!(
                &sent[sent.len() - 2],
                HostCommand::Open { resume: false, .. }
            ),
            "{sent:?}"
        );
    }

    #[test]
    fn sweep_idle_closes_idle_channels_but_never_one_with_a_pending_request_or_a_running_turn() {
        let (chats, fake) = host();
        for (channel, session) in [("idle", "s1"), ("asking", "s2"), ("busy", "s3")] {
            chats.open(open_req(channel, session)).unwrap();
        }
        fake.feed(&chats, [permission("asking", "r1")]);
        chats.send("busy", "u1", "work", Delivery::Steer).unwrap();
        let closes = |fake: &Fake| -> Vec<String> {
            fake.sent(0)
                .into_iter()
                .filter_map(|c| match c {
                    HostCommand::Close { channel_id } => Some(channel_id),
                    _ => None,
                })
                .collect()
        };

        chats.sweep_idle(Instant::now());
        assert!(closes(&fake).is_empty(), "nothing has been idle for long");

        fake.forget_events();
        let later = Instant::now() + Duration::from_millis(IDLE_CLOSE_MS) + Duration::from_secs(1);
        chats.sweep_idle(later);
        assert_eq!(closes(&fake), ["idle"]);
        assert_eq!(
            fake.events("idle"),
            [ChatEvent::Closed {
                reason: "idle".into()
            }]
        );
        assert!(fake.events("asking").is_empty());
        assert!(fake.events("busy").is_empty());
        assert_eq!(chats.attach("asking").unwrap().pending.len(), 1);

        // The helper says it has closed it, as asked: nothing more to tell.
        fake.forget_events();
        fake.feed(&chats, [closed("idle", ClosedReason::Requested, None)]);
        assert!(fake.events("idle").is_empty(), "{:?}", fake.events("idle"));
        chats.sweep_idle(later);
        assert_eq!(closes(&fake), ["idle"], "closed once");

        // The next send reopens it.
        chats.send("idle", "u2", "back", Delivery::Steer).unwrap();
        let sent = fake.sent(0);
        assert!(
            matches!(
                &sent[sent.len() - 2],
                HostCommand::Open { channel_id, resume: false, .. } if channel_id == "idle"
            ),
            "{sent:?}"
        );
    }

    /// The helper ends each instance of a channel once, for whatever reason it gives: the answer
    /// to a close must not end the instance that a send has opened since.
    #[test]
    fn the_answer_to_a_close_is_never_taken_for_the_reopened_chat() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        let later = Instant::now() + Duration::from_millis(IDLE_CLOSE_MS) + Duration::from_secs(1);
        chats.sweep_idle(later);
        chats.send("a", "u1", "back", Delivery::Steer).unwrap();
        fake.forget_events();
        // The old instance's stream had ended on its own just as it was asked to close.
        fake.feed(&chats, [closed("a", ClosedReason::Ended, None)]);
        assert!(fake.events("a").is_empty(), "{:?}", fake.events("a"));
        assert_eq!(unread_uuids(&chats, "a"), ["u1"]);
        assert_eq!(chats.attach("a").unwrap().status, ChatStatus::Running);
        // The new instance's own end is the chat's.
        fake.feed(&chats, [closed("a", ClosedReason::Ended, None)]);
        assert!(fake.events("a").contains(&ChatEvent::Requeue {
            uuids: vec!["u1".into()],
            texts: vec!["back".into()]
        }));
    }

    #[test]
    fn a_query_without_a_value_answers_null() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        let asking = Arc::clone(&chats);
        let asked =
            std::thread::spawn(move || asking.query("a", QueryMethod::SupportedCommands, vec![]));
        let call_id = {
            let mut call = None;
            wait_until("the query", || {
                call = fake.sent(0).into_iter().find_map(|c| match c {
                    HostCommand::Query {
                        call_id, method, ..
                    } => {
                        assert_eq!(method, QueryMethod::SupportedCommands);
                        Some(call_id)
                    }
                    _ => None,
                });
                call.is_some()
            });
            call.unwrap()
        };
        fake.feed(
            &chats,
            [event(HostEvent::QueryResult {
                channel_id: "a".into(),
                call_id,
                ok: true,
                value: None,
                error: None,
            })],
        );
        assert_eq!(asked.join().unwrap(), Ok(Value::Null));

        // A failure is the helper's error.
        let asking = Arc::clone(&chats);
        let asked =
            std::thread::spawn(move || asking.query("a", QueryMethod::GetContextUsage, vec![]));
        wait_until("the second query", || {
            fake.sent(0)
                .iter()
                .filter(|c| matches!(c, HostCommand::Query { .. }))
                .count()
                == 2
        });
        let call_id = match fake.sent(0).last() {
            Some(HostCommand::Query { call_id, .. }) => call_id.clone(),
            other => panic!("{other:?}"),
        };
        fake.feed(
            &chats,
            [event(HostEvent::QueryResult {
                channel_id: "a".into(),
                call_id,
                ok: false,
                value: None,
                error: Some("nope".into()),
            })],
        );
        assert_eq!(asked.join().unwrap(), Err("nope".into()));
    }

    #[test]
    fn a_query_waiting_when_the_helper_dies_fails_at_once() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        let asking = Arc::clone(&chats);
        let asked =
            std::thread::spawn(move || asking.query("a", QueryMethod::SupportedModels, vec![]));
        wait_until("the query", || {
            fake.sent(0)
                .iter()
                .any(|c| matches!(c, HostCommand::Query { .. }))
        });
        fake.feed(&chats, [HelperEvent::Exited]);
        assert!(asked.join().unwrap().is_err());
        // Not running now: a query does not start it.
        assert!(chats
            .query("a", QueryMethod::SupportedModels, vec![])
            .is_err());
        assert_eq!(fake.helpers(), 1);
    }

    #[test]
    fn closing_a_chat_forgets_it_and_closes_it_in_the_helper() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.feed(
            &chats,
            [event(HostEvent::Pid {
                channel_id: "a".into(),
                pid: 77,
            })],
        );
        chats.close("a");
        assert_eq!(
            fake.sent(0).last(),
            Some(&HostCommand::Close {
                channel_id: "a".into()
            })
        );
        assert!(chats.attach("a").is_err());
        assert!(chats.list().is_empty());
        assert!(chats.live_pids().is_empty());
        assert!(chats.send("a", "u", "x", Delivery::Steer).is_err());
        // Closing what is not there is no error.
        chats.close("a");
    }

    #[test]
    fn shutdown_asks_the_helper_to_exit_and_then_hears_nothing_from_it() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        fake.feed(&chats, [permission("a", "r1")]);
        let feed = fake.feeds.lock().unwrap()[0].clone();
        chats.shutdown(Duration::from_millis(2500));
        assert_eq!(
            *fake.shutdowns.lock().unwrap(),
            [Duration::from_millis(2500)]
        );
        fake.forget_events();
        fake.feed_on(&chats, &feed, [HelperEvent::Exited]);
        assert!(fake.events("a").is_empty());
        // Nothing to shut down a second time.
        chats.shutdown(Duration::from_millis(2500));
        assert_eq!(fake.shutdowns.lock().unwrap().len(), 1);
    }

    #[test]
    fn events_reach_the_ui_in_the_wire_shape() {
        let envelope = ChatEnvelope {
            channel_id: "a".into(),
            seq: 7,
            event: withdrawn("r1", WithdrawReason::HelperRestarted),
        };
        assert_eq!(
            serde_json::to_value(envelope).unwrap(),
            json!({"channelId": "a", "seq": 7,
                   "event": {"type": "withdrawn", "requestId": "r1", "why": "helperRestarted"}})
        );
        let status = ChatEvent::Status {
            status: ChatStatus::Waiting,
            mode: PermissionMode::AcceptEdits,
            sdk: None,
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            json!({"type": "status", "status": "waiting", "mode": "acceptEdits"})
        );
        let usage = ChatEvent::Usage {
            model: Some("m".into()),
            context_used: Some(5),
            context_max: None,
        };
        assert_eq!(
            serde_json::to_value(usage).unwrap(),
            json!({"type": "usage", "model": "m", "contextUsed": 5, "contextMax": null})
        );
        assert_eq!(
            serde_json::to_value(ChatEvent::TurnFailed {
                text: "t".into(),
                subtype: "s".into()
            })
            .unwrap(),
            json!({"type": "turnFailed", "text": "t", "subtype": "s"})
        );
        assert_eq!(
            serde_json::to_value(AnswerOutcome::Stale).unwrap(),
            json!("stale")
        );
    }

    #[test]
    fn usage_names_the_main_model_and_the_context_it_used() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s")).unwrap();
        let assistant = json!({"type": "assistant", "uuid": "x1", "session_id": "s",
            "parent_tool_use_id": null,
            "message": {"id": "msg_1", "model": "claude-opus-5-5", "role": "assistant",
                        "content": [{"type": "text", "text": "hi"}]}});
        let result = json!({"type": "result", "subtype": "success", "is_error": false,
            "usage": {"input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 300,
                      "cache_creation_input_tokens": 40,
                      "iterations": [{"input_tokens": 1, "output_tokens": 1,
                                      "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0},
                                     {"input_tokens": 1, "output_tokens": 2,
                                      "cache_read_input_tokens": 200, "cache_creation_input_tokens": 40}]},
            "modelUsage": {"claude-haiku-5-5": {"contextWindow": 200000},
                           "claude-opus-5-5": {"contextWindow": 1000000}}});
        fake.feed(&chats, [sdk("a", assistant), sdk("a", result)]);
        let usage = fake
            .events("a")
            .into_iter()
            .find(|e| matches!(e, ChatEvent::Usage { .. }));
        assert_eq!(
            usage,
            Some(ChatEvent::Usage {
                model: Some("claude-opus-5-5".into()),
                context_used: Some(243),
                context_max: Some(1_000_000),
            })
        );
    }

    /// The real helper process, but for its script: a crash must end everything it started and
    /// withdraw the cards it had out.
    #[cfg(windows)]
    #[test]
    fn a_helper_crash_ends_its_tree_and_withdraws_the_cards() {
        use crate::agent_host::tests::{fake_helper, process};
        let Some(node) = crate::agent_host::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        // On `open` it starts a `ping` that holds its stdout, reports it as the channel's
        // `claude`, and asks for a permission.
        let dir = fake_helper(
            "crash",
            r#"
            const { spawn } = require('child_process');
            const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
            require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
              const cmd = JSON.parse(line);
              if (cmd.type === 'go') emit({ type: 'ready', sdkVersion: 'fake', claudeVersion: null });
              if (cmd.type !== 'open') return;
              const ping = spawn('ping', ['-n', '100', '127.0.0.1'], { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true, detached: true });
              emit({ type: 'pid', channelId: cmd.channelId, pid: ping.pid });
              emit({ type: 'permission', channelId: cmd.channelId, requestId: 'r1', toolName: 'Bash',
                     input: { command: 'ping' }, toolUseId: 't1' });
            });
            setInterval(() => {}, 1000);
            "#,
        );
        let envelopes = Arc::new(Mutex::new(Vec::<ChatEnvelope>::new()));
        let seen = Arc::clone(&envelopes);
        let chats = Channels::new(
            super::super::helper_spawner(dir.clone(), dir.join("agent-host.log"), Some(node)),
            Box::new(move |e| seen.lock().unwrap().push(e)),
        );
        chats.open(open_req("a", "s")).unwrap();
        wait_until("the card and the pid", || {
            chats.attach("a").unwrap().pending.len() == 1 && !chats.live_pids().is_empty()
        });
        let ping = process(chats.live_pids()[0].0);
        let helper = process(chats.helper_pid().unwrap());

        helper.kill();
        wait_until("the withdrawal", || {
            envelopes
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.event == withdrawn("r1", WithdrawReason::HelperRestarted))
        });
        assert!(ping.ends_within(3000), "ping outlived the helper's job");
        assert_eq!(chats.helper_pid(), None);
        assert!(chats.attach("a").unwrap().pending.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn busy_count_is_lock_free_while_state_mutex_is_held() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.send("a", "u1", "working", Delivery::Steer).unwrap();
        assert_eq!(chats.busy_count(), 1);

        // Hold `state` on this thread and read `busy_count()` from another thread: if it locked
        // `state`, joining the thread would deadlock.
        let _guard = chats.lock();
        let reader = Arc::clone(&chats);
        let count = std::thread::spawn(move || reader.busy_count())
            .join()
            .unwrap();
        assert_eq!(count, 1);
        drop(_guard);

        fake.feed(&chats, [closed("a", ClosedReason::Ended, None)]);
        assert_eq!(chats.busy_count(), 0);
    }

    #[test]
    fn state_lock_is_not_held_across_spawn_reopen_emit_or_bus_callbacks() {
        let chats_cell: Arc<OnceLock<Arc<Channels>>> = Arc::new(OnceLock::new());
        let fake = Arc::new(Fake::default());

        let (spawn_fake, spawn_cell) = (Arc::clone(&fake), Arc::clone(&chats_cell));
        let (emit_fake, emit_cell) = (Arc::clone(&fake), Arc::clone(&chats_cell));

        let chats = Channels::new(
            Box::new(move || {
                // Re-acquiring `state` via `list()` inside `spawn` would deadlock if held!
                if let Some(ch) = spawn_cell.get() {
                    let _ = ch.list();
                }
                let (tx, rx) = mpsc::channel();
                let mut sent = spawn_fake.sent.lock().unwrap();
                sent.push(Vec::new());
                spawn_fake.feeds.lock().unwrap().push(tx);
                let link = FakeLink {
                    fake: Arc::clone(&spawn_fake),
                    n: sent.len() - 1,
                };
                Ok((Box::new(link) as Box<dyn HelperLink>, rx))
            }),
            Box::new(move |envelope| {
                // Re-acquiring `state` via `list()` inside `emit` would deadlock if held!
                if let Some(ch) = emit_cell.get() {
                    let _ = ch.list();
                }
                emit_fake.envelopes.lock().unwrap().push(envelope);
            }),
        );
        let _ = chats_cell.set(Arc::clone(&chats));

        let reopen_chats = Arc::clone(&chats);
        chats.set_keyed_reopen(Box::new(move |_, _, _| {
            // Re-acquiring `state` inside `keyed_reopen` would deadlock if held!
            let _ = reopen_chats.list();
            Ok(("C:/claude.exe".into(), RedactedEnv::default(), Vec::new()))
        }));

        let bus = RuntimeBus::new();
        let bus_chats = Arc::clone(&chats);
        let bus_events = Arc::new(Mutex::new(Vec::new()));
        let seen_bus = Arc::clone(&bus_events);
        bus.subscribe(move |ev| {
            // Re-acquiring `state` inside a RuntimeBus subscriber would deadlock if held!
            let _ = bus_chats.list();
            let _ = bus_chats.busy_count();
            seen_bus.lock().unwrap().push(ev.clone());
        });
        chats.set_bus(Arc::clone(&bus));

        let mut req = open_req("a", "s-a");
        req.keyed = true;
        chats.open(req).unwrap();
        chats.send("a", "u1", "hi", Delivery::Steer).unwrap();
        fake.feed(&chats, [HelperEvent::Exited]);
        // Reopening a keyed chat exercises `keyed_reopen` + `spawn` + `emit` + `bus`!
        chats.send("a", "u2", "reopen", Delivery::Steer).unwrap();
        chats.close("a");

        assert!(
            !bus_events.lock().unwrap().is_empty(),
            "RuntimeBus received lifecycle events"
        );
    }

    #[test]
    fn requeue_before_attach_is_preserved_in_snapshot_and_cleared_once_handed_off() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats
            .send("a", "u1", "first draft", Delivery::Steer)
            .unwrap();
        chats
            .send("a", "u2", "second draft", Delivery::Queue)
            .unwrap();
        // Requeue happens before any window has called `attach()`.
        fake.feed(
            &chats,
            [event(HostEvent::StillQueued {
                channel_id: "a".into(),
                uuids: vec!["u1".into(), "u2".into()],
            })],
        );

        let snap1 = chats.attach("a").unwrap();
        assert_eq!(snap1.requeued, vec!["first draft", "second draft"]);
        let snap1_json = serde_json::to_value(&snap1).unwrap();
        assert_eq!(
            snap1_json["requeued"],
            json!(["first draft", "second draft"])
        );

        // Cleared once handed off, and omitted from JSON when empty.
        let snap2 = chats.attach("a").unwrap();
        assert!(snap2.requeued.is_empty());
        let snap2_json = serde_json::to_value(&snap2).unwrap();
        assert!(snap2_json.get("requeued").is_none(), "{snap2_json}");
    }

    #[test]
    fn runtime_bus_receives_chat_lifecycle_events_in_order() {
        let (chats, fake) = host();
        let bus = RuntimeBus::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&recorded);
        bus.subscribe(move |ev| sink.lock().unwrap().push(ev.clone()));
        chats.set_bus(Arc::clone(&bus));

        chats.open(open_req("a", "s-a")).unwrap();
        chats.send("a", "u1", "hi", Delivery::Steer).unwrap();
        fake.feed(
            &chats,
            [lifecycle("a", "u1", "started"), permission("a", "r1")],
        );
        chats
            .answer("a", "r1", json!({"behavior": "allow"}))
            .unwrap();
        fake.feed(
            &chats,
            [sdk("a", json!({"type": "result", "subtype": "success"}))],
        );
        chats.close("a");

        assert_eq!(
            *recorded.lock().unwrap(),
            vec![
                RuntimeEvent::ChatOpened {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                },
                RuntimeEvent::ChatStatusChanged {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    status: ChatStatus::Running,
                },
                RuntimeEvent::ChatStatusChanged {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    status: ChatStatus::Waiting,
                },
                RuntimeEvent::ChatStatusChanged {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    status: ChatStatus::Running,
                },
                RuntimeEvent::TurnCompleted {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                },
                RuntimeEvent::ChatStatusChanged {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                    status: ChatStatus::Idle,
                },
                RuntimeEvent::ChatClosed {
                    channel_id: "a".into(),
                    session_id: "s-a".into(),
                },
            ]
        );
    }

    /// PLAN USAGE (C7b). A made-up event in the shape of the SDK's.
    #[test]
    fn a_rate_limit_event_goes_to_the_bus_only_from_a_chat_on_the_operators_own_login() {
        let (chats, fake) = host();
        let bus = RuntimeBus::new();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&recorded);
        bus.subscribe(move |ev| {
            if matches!(ev, RuntimeEvent::PlanRateLimit { .. }) {
                sink.lock().unwrap().push(ev.clone());
            }
        });
        chats.set_bus(Arc::clone(&bus));
        chats.open(open_req("a", "s-a")).unwrap();
        // A keyed profile's limits are another account's.
        chats
            .open(OpenRequest {
                keyed: true,
                ..open_req("k", "s-k")
            })
            .unwrap();
        let limit = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_893_474_000, "utilization": 1.0},
        });
        fake.feed(&chats, [sdk("k", limit.clone()), sdk("a", limit)]);
        assert_eq!(
            *recorded.lock().unwrap(),
            vec![RuntimeEvent::PlanRateLimit {
                window: Some("five_hour".into()),
                rejected: true,
                resets_at_s: Some(1_893_474_000),
            }]
        );
    }

    /// Runs git in `dir`, and gives what it says.
    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "git {args:?}: {said}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// Chats whose helper has a message waiting for each turn's end. As the real one does, it lets
    /// the next turn go on when it is told of the checkpoint, and that turn writes `file` at once.
    fn host_with_queued_turns(file: std::path::PathBuf) -> (Arc<Channels>, Arc<Fake>) {
        struct Eager {
            link: FakeLink,
            file: std::path::PathBuf,
        }
        impl HelperLink for Eager {
            fn send(&self, cmd: &HostCommand) -> io::Result<()> {
                if matches!(cmd, HostCommand::Checkpointed { .. }) {
                    let turn = checkpointed(&self.link.fake) + 2;
                    std::fs::write(&self.file, format!("turn {turn}\n")).unwrap();
                }
                self.link.send(cmd)
            }
            fn pid(&self) -> u32 {
                self.link.pid()
            }
            fn shutdown(self: Box<Self>, _grace: Duration) {}
        }
        let fake = Arc::new(Fake::default());
        let spawned = Arc::clone(&fake);
        let chats = Channels::new(
            Box::new(move || {
                let (tx, rx) = mpsc::channel();
                spawned.sent.lock().unwrap().push(Vec::new());
                spawned.feeds.lock().unwrap().push(tx);
                let fake = Arc::clone(&spawned);
                let (link, file) = (FakeLink { fake, n: 0 }, file.clone());
                Ok((Box::new(Eager { link, file }) as Box<dyn HelperLink>, rx))
            }),
            Box::new(|_| {}),
        );
        (chats, fake)
    }

    /// How often the helper was told that a checkpoint is saved.
    fn checkpointed(fake: &Fake) -> usize {
        let sent = fake.sent(0);
        let told = |c: &&HostCommand| matches!(c, HostCommand::Checkpointed { .. });
        sent.iter().filter(told).count()
    }

    /// The next turn starts as soon as the helper lets it, so it must not before the checkpoint of
    /// the turn before it is saved: its changes would be in there.
    #[test]
    fn a_queued_turn_goes_on_only_once_the_checkpoint_before_it_is_saved() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        git(dir.path(), &["init", "-q"]);
        std::fs::write(&file, "start\n").unwrap();
        let (chats, fake) = host_with_queued_turns(file.clone());
        let mut req = open_req("a", "s-a");
        req.cwd = dir.path().to_string_lossy().into_owned();
        chats.open(req).unwrap();
        assert!(
            matches!(
                fake.sent(0)[..],
                [HostCommand::Open {
                    checkpoints: true,
                    ..
                }]
            ),
            "the helper is not told to wait: {:?}",
            fake.sent(0)
        );
        chats.send("a", "u1", "first", Delivery::Steer).unwrap();
        chats.send("a", "u2", "second", Delivery::Queue).unwrap();
        std::fs::write(&file, "turn 1\n").unwrap();
        // Ended well, interrupted or failed: each turn is saved, and each lets one more go on.
        for (told, result) in [
            json!({"type": "result", "subtype": "success"}),
            json!({"type": "result", "terminal_reason": "aborted_tools", "is_error": true}),
            json!({"type": "result", "subtype": "error_max_turns", "is_error": true}),
        ]
        .into_iter()
        .enumerate()
        {
            fake.feed(&chats, [sdk("a", result)]);
            chats.flush_checkpoints("s-a");
            assert_eq!(checkpointed(&fake), told + 1);
        }
        let saved = |turn: u32| {
            let at = format!("refs/vantage/checkpoints/s-a/{turn}:a.txt");
            git(dir.path(), &["cat-file", "blob", &at])
        };
        assert_eq!(saved(0), "start\n");
        assert_eq!(saved(1), "turn 1\n");
        assert_eq!(saved(2), "turn 2\n");
        assert_eq!(saved(3), "turn 3\n");
        chats.close("a");
    }

    /// `/clear` goes on in a new session, which starts from the files as they are then.
    #[test]
    fn a_session_after_clear_neither_shows_nor_reverts_the_edits_of_the_one_before() {
        use crate::changes::checkpoints::{list, revert, scoped_changes, scoped_diff, Scope};
        let result = || json!({"type": "result", "subtype": "success"});
        // The new id comes with the turn that is `/clear`, or only with the one after it.
        for named_by_clear in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path();
            let (a, b) = (path.join("a.txt"), path.join("b.txt"));
            git(path, &["init", "-q"]);
            git(path, &["config", "core.autocrlf", "false"]);
            std::fs::write(&a, "start\n").unwrap();
            std::fs::write(&b, "start\n").unwrap();
            let (chats, fake) = host();
            let mut req = open_req("a", "s-temp");
            req.cwd = path.to_string_lossy().into_owned();
            chats.open(req).unwrap();

            // The first id the SDK gives names the session that is open: it keeps its start, and
            // nothing waits for a snapshot.
            std::fs::write(&a, "session A\n").unwrap();
            fake.feed(&chats, [init("a", "s-a"), sdk("a", result())]);
            chats.flush_checkpoints("s-a");
            assert_eq!(checkpointed(&fake), 1);
            assert_eq!(list(path, "s-a").unwrap(), [0, 1]);
            let start = "refs/vantage/checkpoints/s-a/0:a.txt";
            assert_eq!(git(path, &["cat-file", "blob", start]), "start\n");

            if named_by_clear {
                fake.feed(&chats, [init("a", "s-b"), sdk("a", result())]);
            } else {
                fake.feed(&chats, [sdk("a", result()), init("a", "s-b")]);
            }
            chats.flush_checkpoints("s-b");
            assert_eq!(
                checkpointed(&fake),
                3,
                "one for the turn, one for the start"
            );
            // Every turn names its session again: that is no new one.
            std::fs::write(&b, "session B\n").unwrap();
            fake.feed(&chats, [init("a", "s-b"), sdk("a", result())]);
            chats.flush_checkpoints("s-b");
            assert_eq!(checkpointed(&fake), 4);

            let turn = *list(path, "s-b").unwrap().last().unwrap();
            let session = Scope::Session {
                session_id: "s-b".into(),
                turn,
            };
            let files = scoped_changes(path, &session).unwrap().files;
            let changed: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
            assert_eq!(changed, ["b.txt"]);
            assert_eq!(scoped_diff(path, &session, "a.txt").unwrap().text, "");

            revert(path, "s-b", 0, turn).unwrap();
            assert_eq!(std::fs::read_to_string(&a).unwrap(), "session A\n");
            assert_eq!(std::fs::read_to_string(&b).unwrap(), "start\n");
            chats.close("a");
        }
    }

    #[test]
    fn a_checkpoint_that_cannot_be_saved_does_not_hold_the_next_turn_back_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let (chats, fake) = host();
        let mut req = open_req("a", "s-a");
        let cwd = dir.path().join("project");
        std::fs::create_dir(&cwd).unwrap();
        req.cwd = cwd.to_string_lossy().into_owned();
        chats.open(req).unwrap();
        std::fs::remove_dir(&cwd).unwrap();
        let result = json!({"type": "result", "subtype": "success"});
        fake.feed(&chats, [sdk("a", result)]);
        chats.flush_checkpoints("s-a");
        assert_eq!(checkpointed(&fake), 1);

        // One saved after the chat ended is not told: the helper has nothing waiting for it.
        fake.feed(&chats, [closed("a", ClosedReason::Ended, None)]);
        chats.checkpointed("a");
        assert_eq!(checkpointed(&fake), 1);
    }

    #[test]
    fn a_local_native_channel_is_named_so_and_is_not_closed_when_idle() {
        let (chats, fake) = host();
        let mut local = open_req("local", "s-local");
        local.adapter = AdapterKind::LocalNative;
        chats.open(local).unwrap();
        assert!(matches!(
            fake.sent(0).last(),
            Some(HostCommand::Open {
                adapter: AdapterKind::LocalNative,
                ..
            })
        ));
        let live = chats.live_sessions();
        assert_eq!(live[0].source, "local-native");
        assert_eq!(live[0].adapter, AdapterKind::LocalNative);
        let later = Instant::now() + Duration::from_millis(IDLE_CLOSE_MS) + Duration::from_secs(1);
        chats.sweep_idle(later);
        assert_eq!(chats.live_sessions().len(), 1);
        assert!(!fake
            .sent(0)
            .iter()
            .any(|cmd| matches!(cmd, HostCommand::Close { .. })));
    }

    #[test]
    fn cancel_sends_host_command_and_requeues_cancelled_message() {
        let (chats, fake) = host();
        chats.open(open_req("a", "s-a")).unwrap();
        chats.send("a", "u1", "first", Delivery::Steer).unwrap();
        fake.feed(&chats, [lifecycle("a", "u1", "started")]);
        chats.send("a", "u2", "cancel me", Delivery::Queue).unwrap();
        chats.cancel("a", "u2").unwrap();
        assert_eq!(
            fake.sent(0).last(),
            Some(&HostCommand::Cancel {
                channel_id: "a".into(),
                uuid: "u2".into(),
            })
        );
        fake.feed(
            &chats,
            [event(HostEvent::StillQueued {
                channel_id: "a".into(),
                uuids: vec!["u2".into()],
            })],
        );
        assert!(fake.events("a").contains(&ChatEvent::Requeue {
            uuids: vec!["u2".into()],
            texts: vec!["cancel me".into()],
        }));
        assert!(chats.cancel("missing", "u2").is_err());
    }

    #[test]
    fn live_sessions_reports_active_claude_and_acp_channels_and_omits_closed_ones() {
        let (chats, fake) = host();
        chats.open(open_req("claude-ch", "s-claude")).unwrap();
        let mut acp = open_req("neon-ch", "s-neon");
        acp.adapter = AdapterKind::Acp;
        acp.profile_id = "antigravity".into();
        acp.cwd = r"D:\work\proj".into();
        chats.open(acp).unwrap();
        chats
            .send("neon-ch", "u1", "hello", Delivery::Steer)
            .unwrap();

        let live = chats.live_sessions();
        assert_eq!(live.len(), 2);
        assert_eq!(live[0].channel_id, "claude-ch");
        assert_eq!(live[0].source, crate::sessions::CLAUDE_CODE);
        assert_eq!(live[0].status, ChatStatus::Idle);
        assert_eq!(live[1].channel_id, "neon-ch");
        assert_eq!(live[1].session_id, "s-neon");
        assert_eq!(live[1].source, crate::antigravity::ANTIGRAVITY);
        assert_eq!(live[1].status, ChatStatus::Running);
        assert_eq!(live[1].cwd, "D:/work/proj");

        // Closing one in helper (idle/ended) drops it from `live_sessions`.
        fake.feed(&chats, [closed("claude-ch", ClosedReason::Ended, None)]);
        let live2 = chats.live_sessions();
        assert_eq!(live2.len(), 1);
        assert_eq!(live2[0].channel_id, "neon-ch");
    }
}
