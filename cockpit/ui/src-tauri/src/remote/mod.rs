//! Remote Control: reach Vantage's sessions from a paired phone over the operator's private
//! network. Spec: `docs/superpowers/specs/remote-control-design.md`.
//!
//! Off by default. Settings → Remote Control → Turn on asks for the host name, the address and
//! port, and the certificate's two files, and shows a native confirmation before anything is
//! saved; the switch, devices, push subscriptions and audit log live in `<data>/remote/`
//! (`store`), never in `config.json`.

pub mod actions;
pub mod auth;
pub mod bridge;
pub mod idle;
pub mod net;
pub mod perms;
pub mod push;
pub mod server;
pub mod store;
pub mod tls;

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::{broadcast, oneshot, watch};
use webauthn_rs::prelude::Uuid;

use bridge::{
    AssetFile, CardAnswerBuilder, FallbackAssets, PublishedList, RemoteActionNotice,
    RemoteSessionItem, SessionHost, SessionsPayload, StaticAssets,
};
use push::PushScheduler;
use server::{Desk, Remote, ServeOptions};
use store::{DeviceView, Settings, Store};

use crate::agent_host::channels::{AnswerOutcome, Channels, ChatEnvelope, RemoteChannelInfo};
use crate::agent_host::protocol::{Delivery, PermissionMode};
use crate::config::{self, ConfigStore};
use crate::constellation_sidecar::{ConstellationClient, SidecarHealth};
use crate::providers::{self, Providers};
use crate::pty::Terminals;
use crate::runtime_bus::{RuntimeBus, RuntimeEvent};
use crate::sessions::{SessionIndex, TranscriptEntry};
use crate::task_brain::adapter::{
    ApprovalDecision, ApprovalReceipt, TaskBrainConfig, TaskBrainEngine,
};
use crate::task_brain::intake::{IntakeReceipt, IntakeSubmission, IntakeTokenStore, RateLimiter};
use crate::task_brain::launcher::{AiLaunchResult, ConversationServiceClient};
use crate::task_brain::types::TaskBrainSnapshot;

/// Sent to the desk webview whenever Remote Control's status, devices, or signed-in phones change.
pub const CHANGED_EVENT: &str = "remote://changed";
/// Sent to the desk webview whenever a paired phone takes an action on a chat.
pub const ACTION_EVENT: &str = "remote://action";

struct Running {
    /// Which start this is, so a late report from an endpoint already replaced stops nothing.
    generation: u64,
    remote: Arc<Remote>,
    stop: watch::Sender<bool>,
    not_after: u64,
}

/// Shared state bridged between Tauri subsystems (`Channels`, `RuntimeBus`, webview publisher) and
/// the active Remote Control server.
pub struct SharedRemoteState {
    published: Mutex<Option<PublishedList>>,
    push_scheduler: Mutex<PushScheduler>,
    chat_tx: broadcast::Sender<ChatEnvelope>,
    list_tx: broadcast::Sender<()>,
}

impl Default for SharedRemoteState {
    fn default() -> Self {
        let (chat_tx, _) = broadcast::channel(512);
        let (list_tx, _) = broadcast::channel(64);
        Self {
            published: Mutex::new(None),
            push_scheduler: Mutex::new(PushScheduler::default()),
            chat_tx,
            list_tx,
        }
    }
}

/// Tauri-managed: the endpoint while it runs, and why it is not running when it should be.
#[derive(Default)]
pub struct RemoteControl {
    generation: std::sync::atomic::AtomicU64,
    running: Mutex<Option<Running>>,
    problem: Mutex<Option<String>>,
    /// The pairing link shown at the desk, while it is open.
    pairing: Mutex<Option<(String, Instant)>>,
    shared: Arc<SharedRemoteState>,
}

/// Whether Remote Control's HTTPS listener is currently running.
pub fn is_listening(app: &AppHandle) -> bool {
    app.try_state::<RemoteControl>()
        .is_some_and(|c| c.running.lock().unwrap().is_some())
}

fn store_of(app: &AppHandle) -> Result<Store, String> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve the data directory: {e}"))?
        .join("remote");
    Store::open(dir)
}

// ── Task Brain ─────────────────────────────────────────────────────────────────

/// Intake captures accepted per source address in any trailing window.
const INTAKE_RATE_MAX: usize = 60;
const INTAKE_RATE_WINDOW: Duration = Duration::from_secs(60);
/// The Task Brain's optional local settings: `<data>/task_brain/settings.json`.
const TASK_BRAIN_SETTINGS: &str = "settings.json";
const TASK_BRAIN_SETTINGS_MAX_BYTES: u64 = 64 * 1024;
const NO_TASK_BRAIN: &str = "Task Brain is not available";

/// Tauri-managed: the Task Brain engine, built on first use, and the intake rate limiter.
pub struct TaskBrainState {
    engine: Mutex<Option<TaskBrainEngine>>,
    limiter: Mutex<RateLimiter>,
}

impl Default for TaskBrainState {
    fn default() -> Self {
        Self {
            engine: Mutex::new(None),
            limiter: Mutex::new(RateLimiter::new(INTAKE_RATE_MAX, INTAKE_RATE_WINDOW)),
        }
    }
}

/// Where the Task Brain reads from. Every folder is optional and must be an absolute path;
/// `VANTAGE_DOCS_HUB_DIR` and `VANTAGE_PAPER_INTAKE_DIR` override the saved ones.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct TaskBrainSettings {
    docs_hub_dir: Option<PathBuf>,
    /// Holds `staging/` and `checkoffs/`.
    paper_intake_dir: Option<PathBuf>,
    spinoff_dirs: Vec<PathBuf>,
}

fn read_task_brain_settings(path: &Path) -> TaskBrainSettings {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return TaskBrainSettings::default();
    };
    if !meta.is_file() || meta.len() > TASK_BRAIN_SETTINGS_MAX_BYTES {
        log::warn!("task brain: ignoring settings.json: not a plain file under 64 KiB");
        return TaskBrainSettings::default();
    }
    let parsed = std::fs::read(path)
        .map_err(|e| e.to_string())
        .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string()));
    parsed.unwrap_or_else(|e| {
        log::warn!("task brain: ignoring unreadable settings.json: {e}");
        TaskBrainSettings::default()
    })
}

/// The environment's folder when it is set and absolute, else the saved one when absolute.
fn configured_dir(var: &str, saved: Option<PathBuf>) -> Option<PathBuf> {
    let from_env = std::env::var_os(var).map(PathBuf::from);
    from_env.into_iter().chain(saved).find(|p| p.is_absolute())
}

fn task_brain_config(app: &AppHandle) -> Result<TaskBrainConfig, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve the data directory: {e}"))?;
    let saved = read_task_brain_settings(&data_dir.join("task_brain").join(TASK_BRAIN_SETTINGS));
    let paper = configured_dir("VANTAGE_PAPER_INTAKE_DIR", saved.paper_intake_dir);
    Ok(TaskBrainConfig {
        docs_hub_dir: configured_dir("VANTAGE_DOCS_HUB_DIR", saved.docs_hub_dir),
        paper_intake_staging_dir: paper.as_ref().map(|p| p.join("staging")),
        paper_intake_checkoffs_dir: paper.map(|p| p.join("checkoffs")),
        spinoff_dirs: saved
            .spinoff_dirs
            .into_iter()
            .filter(|p| p.is_absolute())
            .collect(),
        data_dir,
        today_ymd: None,
    })
}

/// Run `work` on the Task Brain engine, building it on first use.
fn with_task_brain<T>(
    app: &AppHandle,
    work: impl FnOnce(&mut TaskBrainEngine) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.try_state::<TaskBrainState>().ok_or(NO_TASK_BRAIN)?;
    let mut slot = state.engine.lock().unwrap();
    if slot.is_none() {
        *slot = Some(TaskBrainEngine::new(task_brain_config(app)?));
    }
    match slot.as_mut() {
        Some(engine) => work(engine),
        None => Err(NO_TASK_BRAIN.into()),
    }
}

/// Hand a task to the local ConversationService (whose CSRF token never appears in an error).
fn launch_task(app: &AppHandle, task_id: &str, resume: bool) -> Result<AiLaunchResult, String> {
    let launcher = ConversationServiceClient::from_env()?;
    with_task_brain(app, |engine| {
        if resume {
            engine.resume_task(task_id, &launcher)
        } else {
            engine.port_to_ai(task_id, &launcher)
        }
    })
}

/// The intake token store, beside Remote Control's own files in `<data>/remote/`.
fn intake_tokens(store: &Store) -> Result<IntakeTokenStore, String> {
    IntakeTokenStore::open(store.dir().to_path_buf())
}

/// Subscribe to `RuntimeBus` and `Channels` so Rust tracks live chat events and waiting turns
/// independently of the webview. Call once during Tauri `setup` after `RuntimeBus` and `Channels`
/// are managed.
pub fn attach_runtime(app: &AppHandle) {
    let shared = Arc::clone(&app.state::<RemoteControl>().shared);
    if let Some(chats) = app.try_state::<Arc<Channels>>() {
        let chat_tx = shared.chat_tx.clone();
        chats.add_listener(Arc::new(move |envelope| {
            if !crate::benchmark::is_benchmark_channel(&envelope.channel_id) {
                let _ = chat_tx.send(envelope.clone());
            }
        }));
    }
    if let Some(bus) = app.try_state::<Arc<RuntimeBus>>() {
        let app_handle = app.clone();
        let shared = Arc::clone(&shared);
        bus.subscribe(move |event| {
            let now = Instant::now();
            match event {
                RuntimeEvent::ChatOpened { channel_id, .. } => {
                    if crate::benchmark::is_benchmark_channel(channel_id) {
                        return;
                    }
                    let info = app_handle
                        .try_state::<Arc<Channels>>()
                        .and_then(|c| c.remote_channel(channel_id));
                    if let Some(info) = info {
                        shared.push_scheduler.lock().unwrap().observe(
                            channel_id,
                            info.status,
                            Some(info.cwd),
                            now,
                        );
                    }
                    let _ = shared.list_tx.send(());
                }
                RuntimeEvent::ChatStatusChanged {
                    channel_id, status, ..
                } => {
                    if crate::benchmark::is_benchmark_channel(channel_id) {
                        return;
                    }
                    let cwd = app_handle
                        .try_state::<Arc<Channels>>()
                        .and_then(|c| c.remote_channel(channel_id))
                        .map(|i| i.cwd);
                    shared
                        .push_scheduler
                        .lock()
                        .unwrap()
                        .observe(channel_id, *status, cwd, now);
                    let _ = shared.list_tx.send(());
                }
                RuntimeEvent::ChatClosed { channel_id, .. } => {
                    if crate::benchmark::is_benchmark_channel(channel_id) {
                        return;
                    }
                    shared.push_scheduler.lock().unwrap().remove(channel_id);
                    let _ = shared.list_tx.send(());
                }
                RuntimeEvent::TurnCompleted { channel_id, .. } => {
                    if crate::benchmark::is_benchmark_channel(channel_id) {
                        return;
                    }
                    let _ = shared.list_tx.send(());
                }
                // PLAN USAGE (C7b): the desk's own; nothing of it goes to a phone.
                RuntimeEvent::PlanRateLimit { .. } => {}
            }
        });
    }
}

struct TauriDesk(AppHandle, u64);

impl Desk for TauriDesk {
    fn confirm_pairing(&self, name: String, comparison: String, reply: oneshot::Sender<bool>) {
        let mut dialog = self
            .0
            .dialog()
            .message(format!(
                "Pair “{name}” with Vantage?\n\nComparison code: {comparison}\n\nThe phone \
                 shows the same code. Refuse if your phone shows no code or a different one."
            ))
            .title("Pair a phone")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Pair".to_owned(),
                "Refuse".to_owned(),
            ));
        if let Some(window) = crate::tray::main_window(&self.0) {
            dialog = dialog.parent(&window);
        }
        dialog.show(move |yes| {
            let _ = reply.send(yes);
        });
    }

    fn changed(&self) {
        let _ = self.0.emit(CHANGED_EVENT, ());
        crate::tray::refresh(&self.0);
    }

    fn notify(&self, text: &str) {
        use tauri_plugin_notification::NotificationExt;
        let _ = self
            .0
            .notification()
            .builder()
            .title("Vantage Remote Control")
            .body(text)
            .show();
    }

    fn stopped(&self, why: String) {
        let control = self.0.state::<RemoteControl>();
        let current = control
            .running
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|r| r.generation == self.1);
        if current {
            stop_running(&control);
            *control.problem.lock().unwrap() = Some(why);
        }
        self.changed();
    }
}

struct TauriSessionHost {
    app: AppHandle,
    shared: Arc<SharedRemoteState>,
    vapid_pub: Option<String>,
}

fn reject_remote_benchmark_channel(channel_id: &str) -> Result<(), String> {
    if crate::benchmark::is_benchmark_channel(channel_id) {
        return Err("benchmark channels are not accessible remotely".into());
    }
    Ok(())
}

impl SessionHost for TauriSessionHost {
    fn sessions_list(&self) -> SessionsPayload {
        if let Some(pub_list) = self.shared.published.lock().unwrap().as_ref() {
            if pub_list.is_fresh(Instant::now()) {
                return SessionsPayload {
                    list_source: "webview",
                    items: pub_list.items.clone(),
                };
            }
        }
        let channels = self
            .app
            .try_state::<Arc<Channels>>()
            .map(|c| c.remote_list())
            .unwrap_or_default();
        let ptys = self
            .app
            .try_state::<Arc<Terminals>>()
            .and_then(|t| t.list().ok())
            .unwrap_or_default();
        let waiting = self
            .shared
            .push_scheduler
            .lock()
            .unwrap()
            .waiting_channels();
        bridge::fallback_sessions_list(&channels, &waiting, &ptys)
    }

    fn chat_info(&self, channel_id: &str) -> Option<RemoteChannelInfo> {
        self.app
            .try_state::<Arc<Channels>>()
            .and_then(|c| c.remote_channel(channel_id))
    }

    fn is_profile_keyed(&self, profile_id: &str) -> bool {
        let Some(store) = self.app.try_state::<ConfigStore>() else {
            return true;
        };
        match config::load(&self.app, &store) {
            Ok(cfg) => cfg
                .profiles
                .iter()
                .find(|p| p.id == profile_id)
                .map_or(true, providers::is_keyed),
            // Fail closed: if saved config cannot be read, treat as keyed.
            Err(_) => true,
        }
    }

    fn chat_transcript(
        &self,
        store_key: &str,
        session_id: &str,
        source: Option<&str>,
        max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String> {
        let index = self
            .app
            .try_state::<Arc<SessionIndex>>()
            .ok_or("session index unavailable")?;
        index
            .source_for(source)?
            .transcript(store_key, session_id, max_entries)
    }

    fn locate_session(&self, session_id: &str) -> Option<(String, String)> {
        let index = self.app.try_state::<Arc<SessionIndex>>()?;
        index
            .scan(None)
            .into_iter()
            .find(|s| s.id == session_id)
            .map(|s| (s.store_key, s.source))
    }

    fn chat_send(
        &self,
        channel_id: &str,
        uuid: &str,
        text: &str,
        delivery: Delivery,
        device_name: &str,
    ) -> Result<(), String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.send_from_remote(channel_id, uuid, text, delivery, device_name.to_owned())
    }

    fn chat_cancel(&self, channel_id: &str, uuid: &str) -> Result<(), String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.cancel(channel_id, uuid)
    }

    fn chat_interrupt(&self, channel_id: &str) -> Result<(), String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.interrupt(channel_id)
    }

    fn chat_set_mode(&self, channel_id: &str, mode: PermissionMode) -> Result<(), String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.set_mode(channel_id, mode)
    }

    fn chat_answer(
        &self,
        channel_id: &str,
        request_id: &str,
        build: CardAnswerBuilder,
    ) -> Result<AnswerOutcome, String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.answer_from_remote(channel_id, request_id, build)
    }

    fn chat_close(&self, channel_id: &str) -> Result<(), String> {
        reject_remote_benchmark_channel(channel_id)?;
        let chats = self
            .app
            .try_state::<Arc<Channels>>()
            .ok_or("chat host unavailable")?;
        chats.close(channel_id);
        Ok(())
    }

    fn pty_kill(&self, pty_id: &str) -> Result<(), String> {
        let ptys = self
            .app
            .try_state::<Arc<Terminals>>()
            .ok_or("terminal host unavailable")?;
        ptys.kill(pty_id)
    }

    fn subscribe_chat_events(&self) -> broadcast::Receiver<ChatEnvelope> {
        self.shared.chat_tx.subscribe()
    }

    fn subscribe_list_updates(&self) -> broadcast::Receiver<()> {
        self.shared.list_tx.subscribe()
    }

    fn vapid_public_key(&self) -> Option<String> {
        self.vapid_pub.clone()
    }

    fn emit_remote_action(&self, notice: RemoteActionNotice) {
        let _ = self
            .app
            .emit_to(crate::recovery::page(&self.app), ACTION_EVENT, &notice);
    }

    fn constellation(&self) -> Option<Arc<dyn ConstellationClient>> {
        self.app
            .try_state::<Arc<dyn ConstellationClient>>()
            .map(|client| Arc::clone(client.inner()))
    }

    fn task_brain_checkoff(&self, task_id: &str) -> Result<(), String> {
        with_task_brain(&self.app, |engine| engine.check_off(task_id))
    }

    fn task_brain_snapshot(&self) -> Result<TaskBrainSnapshot, String> {
        with_task_brain(&self.app, |engine| Ok(engine.snapshot()))
    }

    fn task_brain_intake(&self, sub: IntakeSubmission) -> Result<IntakeReceipt, String> {
        with_task_brain(&self.app, |engine| engine.submit_intake(sub))
    }

    fn task_brain_approve(
        &self,
        task_id: &str,
        decision: ApprovalDecision,
        device_name: &str,
    ) -> Result<ApprovalReceipt, String> {
        with_task_brain(&self.app, |engine| {
            engine.record_approval(task_id, decision, device_name)
        })
    }

    fn task_brain_port(&self, task_id: &str) -> Result<AiLaunchResult, String> {
        launch_task(&self.app, task_id, false)
    }

    fn task_brain_split(
        &self,
        task_id: &str,
        subtasks: Vec<String>,
    ) -> Result<Vec<String>, String> {
        with_task_brain(&self.app, |engine| engine.split_task(task_id, subtasks))
    }

    fn task_brain_resume(&self, task_id: &str) -> Result<AiLaunchResult, String> {
        launch_task(&self.app, task_id, true)
    }

    fn task_brain_verify_intake_token(&self, token: &str) -> bool {
        store_of(&self.app)
            .and_then(|store| intake_tokens(&store))
            .is_ok_and(|tokens| tokens.verify(token))
    }

    fn task_brain_intake_rate_allow(&self, source: IpAddr) -> bool {
        let Some(state) = self.app.try_state::<TaskBrainState>() else {
            return false;
        };
        let mut limiter = state.limiter.lock().unwrap();
        limiter.allow(source, Instant::now())
    }

    fn external_approvals_snapshot(
        &self,
    ) -> Result<crate::approvals::ExternalApprovalsSnapshot, String> {
        crate::approvals::load_external_snapshot(&self.app, true)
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
        let snapshot = crate::approvals::load_external_snapshot(&self.app, true)?;
        let card = snapshot
            .cards
            .iter()
            .find(|c| c.source_id == source_id && c.id == card_id)
            .ok_or_else(|| "approval card not found".to_owned())?;
        crate::approvals::verify_card_content_hash(&snapshot, card, expected_content_hash)?;
        let input = crate::approvals::build_verified_input_from_snapshot(
            &snapshot, source_id, card_id, decision, note, None,
        )?;
        let engine = self
            .app
            .try_state::<Arc<crate::approvals::ApprovalSealEngine>>()
            .ok_or("External approval engine is not available")?;
        engine.decide(
            input,
            crate::approvals::ApprovalActor::RemotePasskey {
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
            },
        )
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
        let snapshot = crate::approvals::load_external_snapshot(&self.app, true)?;
        let mut inputs = Vec::with_capacity(card_ids.len());
        for (card_id, expected_hash) in card_ids.iter().zip(expected_content_hashes.iter()) {
            let card = snapshot
                .cards
                .iter()
                .find(|c| c.source_id == source_id && c.id == *card_id)
                .ok_or_else(|| "approval card not found".to_owned())?;
            crate::approvals::verify_card_content_hash(&snapshot, card, expected_hash)?;
            inputs.push(crate::approvals::build_verified_input_from_snapshot(
                &snapshot,
                source_id,
                card_id,
                decision,
                note.clone(),
                None,
            )?);
        }
        let engine = self
            .app
            .try_state::<Arc<crate::approvals::ApprovalSealEngine>>()
            .ok_or("External approval engine is not available")?;
        engine.decide_batch(
            inputs,
            crate::approvals::ApprovalActor::RemotePasskey {
                device_id: device_id.to_owned(),
                device_name: device_name.to_owned(),
            },
        )
    }
}

/// Serves the built phone PWA (`remote.html`, `/assets/*`, `/manifest.webmanifest`, `/sw.js`)
/// from Tauri's embedded `frontendDist` asset resolver (or `../dist` in dev), with a safe fallback.
struct TauriStaticAssets {
    app: AppHandle,
}

impl TauriStaticAssets {
    fn resolve_bytes(&self, rel: &str) -> Option<Vec<u8>> {
        if let Some(asset) = self.app.asset_resolver().get(rel.to_owned()) {
            return Some(asset.bytes().to_vec());
        }
        // In `tauri dev`, `frontendDist` is not embedded; check `<manifest>/../dist/<rel>`.
        if cfg!(debug_assertions) {
            let dev_dist = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("dist")
                .join(rel);
            if let Ok(bytes) = std::fs::read(dev_dist) {
                return Some(bytes);
            }
        }
        None
    }
}

fn content_type_for(rel: &str) -> &'static str {
    if rel.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if rel.ends_with(".js") || rel.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if rel.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if rel.ends_with(".webmanifest") || rel.ends_with(".json") {
        "application/manifest+json; charset=utf-8"
    } else if rel.ends_with(".svg") {
        "image/svg+xml"
    } else if rel.ends_with(".png") {
        "image/png"
    } else if rel.ends_with(".woff2") {
        "font/woff2"
    } else if rel.ends_with(".woff") {
        "font/woff"
    } else {
        "application/octet-stream"
    }
}

impl StaticAssets for TauriStaticAssets {
    fn get(&self, path: &str) -> Option<AssetFile> {
        let rel = match path {
            "/" | "/index.html" => "remote.html",
            "/manifest.webmanifest" => "remote-manifest.webmanifest",
            "/sw.js" => "remote-sw.js",
            other => other.trim_start_matches('/'),
        };
        if let Some(bytes) = self.resolve_bytes(rel) {
            return Some(AssetFile {
                content_type: content_type_for(rel),
                bytes,
            });
        }
        FallbackAssets.get(path)
    }
}

fn stop_running(control: &RemoteControl) {
    if let Some(running) = control.running.lock().unwrap().take() {
        running
            .remote
            .core
            .lock()
            .unwrap()
            .end_all("Remote Control was turned off");
        let _ = running.stop.send(true);
    }
    *control.pairing.lock().unwrap() = None;
}

/// Background task polling the Rust-side waiting tracker every 15s and delivering Web Push when a
/// hosted chat wait goes unanswered for 2 minutes while the desk is idle or locked.
async fn run_push_loop(
    app: AppHandle,
    store: Store,
    shared: Arc<SharedRemoteState>,
    vapid_key: p256::SecretKey,
    subject: String,
    mut stop: watch::Receiver<bool>,
) {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            log::warn!("remote push: cannot build HTTP client: {e}");
            return;
        }
    };
    let mut tick = tokio::time::interval(Duration::from_secs(15));
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            _ = tick.tick() => {
                if *stop.borrow() {
                    break;
                }
                let include_projects = store
                    .settings()
                    .ok()
                    .flatten()
                    .is_some_and(|s| s.push_project_names);
                // Sync current channel list in case any channel opened before Remote Control started.
                if let Some(chats) = app.try_state::<Arc<Channels>>() {
                    let now = Instant::now();
                    let mut sched = shared.push_scheduler.lock().unwrap();
                    for ch in chats.remote_list() {
                        sched.observe(&ch.channel_id, ch.status, Some(ch.cwd), now);
                    }
                }
                let presence = idle::current_presence();
                let notice = shared
                    .push_scheduler
                    .lock()
                    .unwrap()
                    .poll(presence, include_projects, Instant::now());
                let Some(notice) = notice else { continue };
                let subs = store.push_subscriptions().unwrap_or_default();
                for sub in subs {
                    match push::send_web_push(&client, &vapid_key, &subject, &sub, &notice).await {
                        Ok(true) => {
                            store.log("", "sent push notification");
                        }
                        Ok(false) => {
                            let _ = store.remove_push_subscription(&sub.device_id);
                            store.log("", "removed expired push subscription");
                        }
                        Err(e) => {
                            log::warn!("remote push delivery failed: {e}");
                        }
                    }
                }
            }
        }
    }
}

/// Start the endpoint from saved settings. Every check is made again: the address must still be
/// the desk's and private, the key file closed to others, the certificate valid for the name.
async fn start(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let control = app.state::<RemoteControl>();
    stop_running(&control);
    let store = store_of(app)?;
    let name = net::check_name(&settings.name)?;
    let address: IpAddr = settings
        .address
        .parse()
        .map_err(|_| format!("{} is not an address", settings.address))?;
    let own = net::own_addresses();
    let block = net::check_bind(address, &own)?;
    if settings.port == 0 {
        return Err("choose a port".into());
    }
    let cert = tls::load(
        settings.cert_path.as_ref(),
        settings.key_path.as_ref(),
        &name,
    )?;
    let endpoint = net::Endpoint {
        name: name.clone(),
        port: settings.port,
    };
    let vapid = app
        .try_state::<Arc<Providers>>()
        .and_then(|p| push::load_or_create_vapid(&*p.keys).ok());
    let vapid_pub = vapid.as_ref().map(push::vapid_public_key_b64);

    let generation = control
        .generation
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    let host = Arc::new(TauriSessionHost {
        app: app.clone(),
        shared: Arc::clone(&control.shared),
        vapid_pub,
    });
    let assets = Arc::new(TauriStaticAssets { app: app.clone() });
    let remote = Arc::new(Remote::new(
        endpoint,
        store.clone(),
        Arc::new(TauriDesk(app.clone(), generation)),
        host,
        assets,
        settings.user_handle,
        Some(cert.not_after),
    )?);
    let listener = tokio::net::TcpListener::bind(SocketAddr::new(address, settings.port))
        .await
        .map_err(|e| format!("cannot listen on {address}:{}: {e}", settings.port))?;
    let (stop, stopped) = watch::channel(false);
    let options = ServeOptions {
        tls: Some(tokio_rustls::TlsAcceptor::from(cert.config)),
        policy: net::SourcePolicy::new(block, own),
        address: Some(address),
        not_after: Some(cert.not_after),
    };
    remote.housekeeping();
    remote.store.log(
        "",
        &format!(
            "listening on {address}:{} for {}",
            settings.port,
            remote.endpoint.origin()
        ),
    );
    tauri::async_runtime::spawn(server::serve(
        listener,
        Arc::clone(&remote),
        options,
        stopped.clone(),
    ));
    if let Some(vapid_key) = vapid {
        let subject = format!("https://{name}");
        tauri::async_runtime::spawn(run_push_loop(
            app.clone(),
            store,
            Arc::clone(&control.shared),
            vapid_key,
            subject,
            stopped,
        ));
    }
    *control.running.lock().unwrap() = Some(Running {
        generation,
        remote,
        stop,
        not_after: cert.not_after,
    });
    *control.problem.lock().unwrap() = None;
    crate::tray::refresh(app);
    Ok(())
}

/// At app start: when the switch is on, start the endpoint. A failure is shown in Settings.
pub fn start_if_on(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let settings = match store_of(&app).and_then(|s| s.settings()) {
            Ok(Some(settings)) if settings.enabled => settings,
            Ok(_) => return,
            Err(e) => {
                *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e);
                return;
            }
        };
        if let Err(e) = start(&app, &settings).await {
            log::warn!("remote control: not started: {e}");
            *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e);
        }
    });
}

/// At Quit: stop the endpoint. The switch stays as it is.
pub fn stop_at_quit(app: &AppHandle) {
    if let Some(control) = app.try_state::<RemoteControl>() {
        stop_running(&control);
    }
}

// ── commands ───────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    url: String,
    qr_svg: String,
    expires_in_seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    listening: bool,
    problem: Option<String>,
    name: Option<String>,
    address: Option<String>,
    port: Option<u16>,
    cert_path: Option<String>,
    key_path: Option<String>,
    /// Seconds since 1970, while listening.
    cert_expires: Option<u64>,
    cert_expires_soon: bool,
    push_project_names: bool,
    devices: Vec<DeviceView>,
    signed_in: Vec<String>,
    pairing: Option<Pairing>,
    /// The desk's addresses Remote Control could listen on.
    addresses: Vec<String>,
    log: Vec<String>,
}

fn status(app: &AppHandle) -> Result<Status, String> {
    let control = app.state::<RemoteControl>();
    let store = store_of(app)?;
    let settings = store.settings()?;
    let running = control.running.lock().unwrap();
    let (signed_in, cert_expires, pairing) = match running.as_ref() {
        Some(r) => {
            let core = r.remote.core.lock().unwrap();
            let pairing = core.pairing_expires().and_then(|expires| {
                let (url, _) = control.pairing.lock().unwrap().clone()?;
                let left = expires.saturating_duration_since(Instant::now()).as_secs();
                (left > 0).then(|| Pairing {
                    qr_svg: qr_svg(&url),
                    url,
                    expires_in_seconds: left,
                })
            });
            (core.signed_in(), Some(r.not_after), pairing)
        }
        None => (Vec::new(), None, None),
    };
    let devices = store.devices()?;
    let names = |ids: Vec<String>| {
        ids.iter()
            .filter_map(|id| devices.iter().find(|d| &d.id == id).map(|d| d.name.clone()))
            .collect()
    };
    let now = store::now_secs();
    let problem = control.problem.lock().unwrap().clone();
    Ok(Status {
        enabled: settings.as_ref().is_some_and(|s| s.enabled),
        listening: running.is_some(),
        problem,
        name: settings.as_ref().map(|s| s.name.clone()),
        address: settings.as_ref().map(|s| s.address.clone()),
        port: settings.as_ref().map(|s| s.port),
        cert_path: settings.as_ref().map(|s| s.cert_path.clone()),
        key_path: settings.as_ref().map(|s| s.key_path.clone()),
        cert_expires,
        cert_expires_soon: cert_expires
            .is_some_and(|t| t.saturating_sub(now) < tls::EXPIRY_WARNING.as_secs()),
        push_project_names: settings.as_ref().is_some_and(|s| s.push_project_names),
        signed_in: names(signed_in),
        devices: devices.iter().map(|d| d.view()).collect(),
        pairing,
        addresses: net::bindable(&net::own_addresses())
            .into_iter()
            .map(|a| a.to_string())
            .collect(),
        log: store.log_tail(20),
    })
}

fn qr_svg(url: &str) -> String {
    use qrcode::render::svg;
    qrcode::QrCode::new(url.as_bytes())
        .map(|code| {
            code.render::<svg::Color>()
                .min_dimensions(200, 200)
                .quiet_zone(true)
                .build()
        })
        .unwrap_or_default()
}

/// A native yes/no question, answered off the event loop.
async fn confirm(app: &AppHandle, title: &str, message: String, yes: &str) -> bool {
    let (tx, rx) = oneshot::channel();
    let mut dialog = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.to_owned(),
            "Cancel".to_owned(),
        ));
    if let Some(window) = crate::tray::main_window(app) {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |answer| {
        let _ = tx.send(answer);
    });
    rx.await.unwrap_or(false)
}

/// `remote_status {} -> Status`
#[tauri::command]
pub async fn remote_status(app: AppHandle) -> Result<Status, String> {
    status(&app)
}

/// `remote_turn_on { name, address, port } -> Status`: the operator picks the certificate and key
/// files here, then confirms natively. Nothing is saved before that confirmation.
#[tauri::command]
pub async fn remote_turn_on(
    app: AppHandle,
    name: String,
    address: String,
    port: u16,
) -> Result<Status, String> {
    let name = net::check_name(&name)?;
    let ip: IpAddr = address
        .trim()
        .parse()
        .map_err(|_| format!("{address} is not an address"))?;
    net::check_bind(ip, &net::own_addresses())?;
    if port == 0 {
        return Err("choose a port".into());
    }
    let pick = |title: &str| {
        let mut picker = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter("PEM", &["pem", "crt", "key"]);
        if let Some(window) = crate::tray::main_window(&app) {
            picker = picker.set_parent(&window);
        }
        picker.blocking_pick_file().and_then(|p| p.into_path().ok())
    };
    let Some(cert_path) = pick(&format!("The certificate for {name}")) else {
        return status(&app);
    };
    let Some(key_path) = pick(&format!("The private key for {name}")) else {
        return status(&app);
    };
    tls::load(&cert_path, &key_path, &name)?;
    let store = store_of(&app)?;
    let previous = store.settings()?;
    let origin = net::Endpoint {
        name: name.clone(),
        port,
    }
    .origin();
    let yes = confirm(
        &app,
        "Turn on Remote Control?",
        format!(
            "Vantage will listen at {origin} on {ip}, for phones you pair at this desk.\n\n\
             Certificate: {}\nKey: {}",
            cert_path.display(),
            key_path.display()
        ),
        "Turn on",
    )
    .await;
    if !yes {
        return status(&app);
    }
    let push_project_names = previous.as_ref().is_some_and(|p| p.push_project_names);
    let settings = Settings {
        enabled: true,
        name,
        address: ip.to_string(),
        port,
        cert_path: cert_path.to_string_lossy().into_owned(),
        key_path: key_path.to_string_lossy().into_owned(),
        user_handle: previous
            .map(|p| p.user_handle)
            .unwrap_or_else(|| Uuid::from_bytes(auth::random::<16>())),
        push_project_names,
    };
    store.save_settings(&settings)?;
    store.log("", "turned on at the desk");
    if let Err(e) = start(&app, &settings).await {
        *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e.clone());
        return Err(e);
    }
    let _ = app.emit(CHANGED_EVENT, ());
    status(&app)
}

/// `remote_turn_off {} -> Status`, after a native confirmation.
#[tauri::command]
pub async fn remote_turn_off(app: AppHandle) -> Result<Status, String> {
    let yes = confirm(
        &app,
        "Turn off Remote Control?",
        "Signed-in phones are signed out, and no phone can reach Vantage until you turn it on \
         again here."
            .into(),
        "Turn off",
    )
    .await;
    if yes {
        let store = store_of(&app)?;
        store.turn_off()?;
        store.log("", "turned off at the desk");
        let control = app.state::<RemoteControl>();
        stop_running(&control);
        *control.problem.lock().unwrap() = None;
        let _ = app.emit(CHANGED_EVENT, ());
        crate::tray::refresh(&app);
    }
    status(&app)
}

/// `remote_pair_start {} -> Status`: a new one-time pairing code, shown as a QR code.
#[tauri::command]
pub async fn remote_pair_start(app: AppHandle) -> Result<Status, String> {
    {
        let control = app.state::<RemoteControl>();
        let running = control.running.lock().unwrap();
        let Some(running) = running.as_ref() else {
            return Err("turn Remote Control on first".into());
        };
        let code = running
            .remote
            .core
            .lock()
            .unwrap()
            .start_pairing(Instant::now());
        // The code goes after `#`, so the phone never sends it in a request line.
        let url = format!("{}/#pair={code}", running.remote.endpoint.origin());
        *control.pairing.lock().unwrap() = Some((url, Instant::now()));
        running.remote.store.log("", "pairing code shown");
    }
    status(&app)
}

/// `remote_pair_cancel {} -> Status`
#[tauri::command]
pub async fn remote_pair_cancel(app: AppHandle) -> Result<Status, String> {
    {
        let control = app.state::<RemoteControl>();
        if let Some(running) = control.running.lock().unwrap().as_ref() {
            running.remote.core.lock().unwrap().cancel_pairing();
        }
        *control.pairing.lock().unwrap() = None;
    }
    status(&app)
}

/// `remote_device_revoke { id } -> Status`, after a native confirmation. Its sign-ins end at once.
#[tauri::command]
pub async fn remote_device_revoke(app: AppHandle, id: String) -> Result<Status, String> {
    let store = store_of(&app)?;
    let Some(device) = store.devices()?.into_iter().find(|d| d.id == id) else {
        return status(&app);
    };
    let yes = confirm(
        &app,
        "Revoke this phone?",
        format!(
            "“{}” will be signed out and can no longer sign in. To use it again, pair it again.",
            device.name
        ),
        "Revoke",
    )
    .await;
    if yes {
        let devices: Vec<_> = store
            .devices()?
            .into_iter()
            .filter(|d| d.id != id)
            .collect();
        store.save_devices(&devices)?;
        let _ = store.remove_push_subscription(&id);
        store.log(&device.name, "revoked at the desk");
        if let Some(running) = app
            .state::<RemoteControl>()
            .running
            .lock()
            .unwrap()
            .as_ref()
        {
            running.remote.end_device(&id);
        }
        let _ = app.emit(CHANGED_EVENT, ());
    }
    status(&app)
}

/// `remote_set_push_project_names { enabled } -> Status`: opt-in for showing project folder names
/// on lock-screen Web Push notifications (off by default).
#[tauri::command]
pub async fn remote_set_push_project_names(
    app: AppHandle,
    enabled: bool,
) -> Result<Status, String> {
    let store = store_of(&app)?;
    if let Some(mut settings) = store.settings()? {
        settings.push_project_names = enabled;
        store.save_settings(&settings)?;
        store.log(
            "",
            if enabled {
                "push project names turned on"
            } else {
                "push project names turned off"
            },
        );
    }
    status(&app)
}

/// `remote_publish_sessions { items }`: called by the desktop webview whenever its sorted sidebar
/// list changes and at least every 30 seconds. Display only — every remote action is checked
/// against Rust's own state.
#[tauri::command]
pub async fn remote_publish_sessions(app: AppHandle, mut items: Vec<RemoteSessionItem>) {
    items.retain(|i| {
        !i.channel_id
            .as_deref()
            .is_some_and(crate::benchmark::is_benchmark_channel)
    });
    let control = app.state::<RemoteControl>();
    let changed = {
        let mut slot = control.shared.published.lock().unwrap();
        let diff = slot.as_ref().map_or(true, |prev| prev.items != items);
        *slot = Some(PublishedList {
            at: Instant::now(),
            items,
        });
        diff
    };
    if changed {
        let _ = control.shared.list_tx.send(());
    }
}

// ── Task Brain commands (the desk's own view: L0 items included, never sent to a phone) ──

/// Run Task Brain work on the blocking pool: scans read files and AI launches wait on sockets.
async fn task_brain_blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&app))
        .await
        .map_err(|e| format!("Task Brain stopped: {e}"))?
}

/// A new intake token, shown once at the desk and never stored in plain text.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeToken {
    token: String,
    label: String,
    created_at_ms: i64,
}

#[derive(Serialize)]
pub struct ShortcutSetup {
    token: String,
    url: String,
    snippet: String,
}

#[tauri::command]
pub async fn remote_create_intake_token(
    app: AppHandle,
    label: Option<String>,
) -> Result<ShortcutSetup, String> {
    let origin = app
        .state::<RemoteControl>()
        .running
        .lock()
        .unwrap()
        .as_ref()
        .ok_or("turn Remote Control on first")?
        .remote
        .endpoint
        .origin();
    let url = format!("{origin}/api/intake");
    let token = task_brain_create_intake_token(app, label).await?.token;
    let snippet = format!(
        "POST {url}\nAuthorization: Bearer {token}\nContent-Type: application/json\n\n{{\"text\":\"Shortcut Input\"}}"
    );
    Ok(ShortcutSetup {
        token,
        url,
        snippet,
    })
}

#[tauri::command]
pub async fn remote_intake_token_status(app: AppHandle) -> Result<bool, String> {
    task_brain_has_intake_token(app).await
}

#[tauri::command]
pub async fn remote_revoke_intake_token(app: AppHandle) -> Result<(), String> {
    task_brain_revoke_intake_token(app).await
}

#[tauri::command]
pub async fn constellation_status(app: AppHandle) -> Result<SidecarHealth, String> {
    task_brain_blocking(app, |app| {
        Ok(app.state::<Arc<dyn ConstellationClient>>().health())
    })
    .await
}

/// `task_brain_snapshot {} -> TaskBrainSnapshot`
#[tauri::command]
pub async fn task_brain_snapshot(app: AppHandle) -> Result<TaskBrainSnapshot, String> {
    task_brain_blocking(app, |app| {
        with_task_brain(app, |engine| Ok(engine.snapshot()))
    })
    .await
}

/// `task_brain_intake { submission } -> IntakeReceipt`
#[tauri::command]
pub async fn task_brain_intake(
    app: AppHandle,
    submission: IntakeSubmission,
) -> Result<IntakeReceipt, String> {
    task_brain_blocking(app, move |app| {
        with_task_brain(app, |engine| engine.submit_intake(submission))
    })
    .await
}

/// `task_brain_approve { taskId, decision } -> ApprovalReceipt`: stages execution only.
#[tauri::command]
pub async fn task_brain_approve(
    app: AppHandle,
    task_id: String,
    decision: ApprovalDecision,
) -> Result<ApprovalReceipt, String> {
    task_brain_blocking(app, move |app| {
        with_task_brain(app, |engine| {
            engine.record_approval(&task_id, decision, "desk")
        })
    })
    .await
}

/// `task_brain_port { taskId } -> AiLaunchResult`
#[tauri::command]
pub async fn task_brain_port(app: AppHandle, task_id: String) -> Result<AiLaunchResult, String> {
    task_brain_blocking(app, move |app| launch_task(app, &task_id, false)).await
}

/// `task_brain_split { taskId, subtasks } -> string[]` (the children's ids)
#[tauri::command]
pub async fn task_brain_split(
    app: AppHandle,
    task_id: String,
    subtasks: Vec<String>,
) -> Result<Vec<String>, String> {
    task_brain_blocking(app, move |app| {
        with_task_brain(app, |engine| engine.split_task(&task_id, subtasks))
    })
    .await
}

/// `task_brain_resume { taskId } -> AiLaunchResult`
#[tauri::command]
pub async fn task_brain_resume(app: AppHandle, task_id: String) -> Result<AiLaunchResult, String> {
    task_brain_blocking(app, move |app| launch_task(app, &task_id, true)).await
}

/// `task_brain_create_intake_token { label? } -> IntakeToken`: replaces any earlier token. The
/// plain token is in this answer only.
#[tauri::command]
pub async fn task_brain_create_intake_token(
    app: AppHandle,
    label: Option<String>,
) -> Result<IntakeToken, String> {
    let label = label
        .filter(|l| !l.trim().is_empty())
        .unwrap_or_else(|| "Intake shortcut".to_owned());
    let store = store_of(&app)?;
    let created = intake_tokens(&store)?.create_or_rotate(&label)?;
    store.log("", "intake token created");
    Ok(IntakeToken {
        token: created.plaintext,
        label: created.label,
        created_at_ms: created.created_at_ms,
    })
}

/// `task_brain_revoke_intake_token {}`: captures with the old token are refused from now on.
#[tauri::command]
pub async fn task_brain_revoke_intake_token(app: AppHandle) -> Result<(), String> {
    let store = store_of(&app)?;
    intake_tokens(&store)?.revoke()?;
    store.log("", "intake token revoked");
    Ok(())
}

/// `task_brain_has_intake_token {} -> boolean`
#[tauri::command]
pub async fn task_brain_has_intake_token(app: AppHandle) -> Result<bool, String> {
    Ok(intake_tokens(&store_of(&app)?)?.has_token())
}
