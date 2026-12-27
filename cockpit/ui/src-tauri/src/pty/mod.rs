//! Terminals: the app's commands for them, over whichever host has them.
//!
//! The host itself (`PtyHost`, its threads and replay ring) is in the `sessiond` crate, which the
//! session daemon uses too. Who hosts is decided once at start ([`Terminals`]): this process, as
//! before, or the session daemon (behind the `sessionDaemon` setting, off by default), which keeps
//! them running when the app quits. Never both.

mod daemon;

use std::sync::Arc;

use base64::Engine;
use tauri::{AppHandle, Emitter};

use crate::config::{AppConfig, LaunchProfile};
use crate::providers::{KeyStore, LaunchSecrets};

pub use sessiond::pty::*;

pub use daemon::Terminals;

pub const DATA_EVENT: &str = "pty://data";
pub const EXIT_EVENT: &str = "pty://exit";

/// Events are addressed to the page that hosts the terminals rather than broadcast, so no other
/// webview is ever a recipient of terminal output.
pub(crate) struct TauriEvents {
    pub(crate) app: AppHandle,
}

impl PtyEvents for TauriEvents {
    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
        let payload = PtyDataEvent {
            pty_id,
            offset,
            data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
        };
        let _ = self
            .app
            .emit_to(crate::recovery::page(&self.app), DATA_EVENT, payload);
    }

    fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
        let _ = self.app.emit_to(
            crate::recovery::page(&self.app),
            EXIT_EVENT,
            PtyExitEvent { pty_id, exit_code },
        );
        // One fewer live session: the tray's "Quit (ends N…)" label is now stale.
        crate::tray::refresh(&self.app);
    }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

type Host<'a> = tauri::State<'a, Arc<Terminals>>;

/// Run a blocking host call off the async workers.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("pty task failed: {e}"))?
}

/// What a start removes from its environment and sets in it, last, and the profile whose key that
/// holds, if it holds one.
type Resolved = (LaunchSecrets, Option<LaunchProfile>);

/// MODEL PROVIDERS: a request for a profile that holds a key, rebuilt from the saved profile:
/// its program, arguments and environment, never the request's. One for Claude Code on a local or
/// custom endpoint runs as asked, cut off from Anthropic. `None` for any other start.
fn resolve_request(
    app: &AppHandle,
    req: &mut PtySpawnRequest,
) -> Result<Option<Resolved>, String> {
    use tauri::Manager;
    if req.profile_id.is_none() {
        return Ok(None);
    }
    // A plain terminal starts with nothing resolved, whatever profile it names.
    if req.program.is_empty() && req.args.is_empty() {
        return Ok(None);
    }
    let store = app.state::<crate::config::ConfigStore>();
    let config = crate::config::load(app, &store).map_err(|_| {
        "The settings file cannot be read, so Vantage cannot tell which keys this profile needs."
            .to_owned()
    })?;
    let providers = app.state::<Arc<crate::providers::Providers>>();
    resolve_from(&config, &*providers.keys, req)
}

/// [`resolve_request`], from the config as saved.
fn resolve_from(
    config: &AppConfig,
    keys: &dyn KeyStore,
    req: &mut PtySpawnRequest,
) -> Result<Option<Resolved>, String> {
    let saved = config
        .profiles
        .iter()
        .find(|p| Some(p.id.as_str()) == req.profile_id.as_deref());
    let Some(profile) = saved.filter(|p| crate::providers::is_keyed(p)) else {
        // By the program and variables it starts with, the request's: a change to the profile that
        // could not be saved is in them, and not in the config.
        let asked = LaunchProfile {
            program: req.program.clone(),
            env: req.env.clone(),
            ..saved.cloned().unwrap_or_default()
        };
        return Ok(crate::providers::local_terminal_here(&asked).map(|secrets| (secrets, None)));
    };
    let keyed = crate::providers::keyed_terminal_here(
        profile,
        &crate::providers::TerminalAsk {
            resume: req.resume,
            session_id: req.session_id.as_deref(),
            cwd: &req.cwd,
            prompt: req.prompt.as_deref(),
        },
        keys,
    )?;
    req.program = keyed.program;
    req.args = keyed.args;
    req.env = Some(keyed.env);
    Ok(Some((keyed.secrets, Some(profile.clone()))))
}

/// `pty_spawn { req } -> PtyInfo`
#[tauri::command]
pub async fn pty_spawn(
    app: AppHandle,
    host: Host<'_>,
    req: PtySpawnRequest,
) -> Result<PtyInfo, String> {
    let (host, spawner) = (host.inner(), Arc::clone(host.inner()));
    let events: Arc<dyn PtyEvents> = Arc::new(TauriEvents { app: app.clone() });
    let keys_from = app.clone();
    let spawned = blocking(move || {
        let mut req = req;
        match resolve_request(&keys_from, &mut req)? {
            Some((secrets, keyed)) => {
                let cwd = req.cwd.clone();
                let info = spawner.spawn_keyed(req, secrets, events)?;
                // After the start: the folder has been checked and reached by then.
                if let Some(profile) = keyed.filter(|_| !cwd.is_empty()) {
                    crate::providers::warn_project_redirects(&keys_from, &profile, &cwd);
                }
                Ok(info)
            }
            None => spawner.spawn(req, events),
        }
    })
    .await;
    // Whatever came of it: a start that fails counted as live for as long as it lasted.
    crate::tray::refresh(&app);
    let info = spawned?;
    // The refresh may have had to wait for the main thread. Say how things stand now.
    let host = Arc::clone(host);
    let id = info.pty_id.clone();
    Ok(blocking(move || host.info(&id)).await.unwrap_or(info))
}

/// `pty_write { ptyId, data }` — `data` is UTF-8 text.
#[tauri::command]
pub async fn pty_write(host: Host<'_>, pty_id: String, data: String) -> Result<(), String> {
    let host = Arc::clone(host.inner());
    blocking(move || host.write(&pty_id, data.as_bytes())).await
}

/// `pty_resize { ptyId, cols, rows }`
#[tauri::command]
pub async fn pty_resize(
    host: Host<'_>,
    pty_id: String,
    cols: f64,
    rows: f64,
) -> Result<(), String> {
    let host = Arc::clone(host.inner());
    blocking(move || host.resize(&pty_id, dimension(cols, 80), dimension(rows, 24))).await
}

/// `pty_kill { ptyId }`
#[tauri::command]
pub async fn pty_kill(host: Host<'_>, pty_id: String) -> Result<(), String> {
    let host = Arc::clone(host.inner());
    blocking(move || host.kill(&pty_id)).await
}

/// `pty_forget { ptyId }`
#[tauri::command]
pub async fn pty_forget(host: Host<'_>, pty_id: String) -> Result<(), String> {
    let host = Arc::clone(host.inner());
    blocking(move || host.forget(&pty_id)).await
}

/// `pty_list {} -> PtyInfo[]`
#[tauri::command]
pub async fn pty_list(host: Host<'_>) -> Result<Vec<PtyInfo>, String> {
    let host = Arc::clone(host.inner());
    blocking(move || host.list()).await
}

/// `pty_snapshot { ptyId } -> PtySnapshot`
#[tauri::command]
pub async fn pty_snapshot(host: Host<'_>, pty_id: String) -> Result<PtySnapshot, String> {
    let host = Arc::clone(host.inner());
    blocking(move || {
        let (bytes, end_offset) = host.snapshot(&pty_id)?;
        Ok(PtySnapshot::new(&bytes, end_offset))
    })
    .await
}
