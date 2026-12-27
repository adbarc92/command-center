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
fn resolve_request(app: &AppHandle, req: &mut PtySpawnRequest) -> Result<Option<Resolved>, String> {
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
        crate::providers::check_local_endpoint(&asked)?;
        return Ok(crate::providers::local_terminal_here(&asked).map(|secrets| (secrets, None)));
    };
    crate::providers::check_local_endpoint(profile)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{FakeKeyStore, KeyRef, Secret};
    use std::collections::HashMap;

    type Env = Option<HashMap<String, String>>;

    fn address(url: &str) -> Env {
        Some([("ANTHROPIC_BASE_URL".to_owned(), url.to_owned())].into())
    }

    /// The default config, its Claude Code profile made from `preset` with this environment.
    fn config(preset: &str, env: Env, keyed: bool) -> AppConfig {
        let mut config = AppConfig::default();
        let profile = config
            .profiles
            .iter_mut()
            .find(|p| p.id == "claude")
            .unwrap();
        profile.provider = Some(preset.into());
        profile.env = env;
        let key = KeyRef {
            keychain: "k1".into(),
        };
        profile.secret_env = keyed.then(|| [("ANTHROPIC_AUTH_TOKEN".to_owned(), key)].into());
        config
    }

    fn request(env: Env) -> PtySpawnRequest {
        PtySpawnRequest {
            pty_id: "t1".into(),
            cwd: "C:/w".into(),
            program: "claude".into(),
            args: Vec::new(),
            env,
            cols: 80.0,
            rows: 24.0,
            session_id: Some("3c65e413-4448-41b2-bec4-d6b28ee32e1d".into()),
            profile_id: Some("claude".into()),
            title: None,
            resume: false,
            prompt: None,
        }
    }

    fn keys() -> FakeKeyStore {
        let keys = FakeKeyStore::default();
        keys.set("k1", &Secret::new("sk-FAKE-terminal".into()))
            .unwrap();
        keys
    }

    /// MODEL PROVIDERS: with no address Claude Code would go to Anthropic's cloud, key and all.
    #[test]
    fn a_network_terminal_without_an_address_does_not_start() {
        for keyed in [false, true] {
            for env in [None, address(""), address(" ")] {
                let config = config("network", env.clone(), keyed);
                let err = resolve_from(&config, &keys(), &mut request(env))
                    .map(|_| ())
                    .unwrap_err();
                assert!(err.contains("without an ANTHROPIC_BASE_URL"), "{err}");
            }
            let env = address("http://192.168.1.20:8080");
            let config = config("network", env.clone(), keyed);
            let (_, holds) = resolve_from(&config, &keys(), &mut request(env))
                .unwrap()
                .expect("isolated");
            assert_eq!(holds.is_some(), keyed);
        }
    }

    /// A start without a key runs with the request's variables: they are what is checked.
    #[test]
    fn a_terminal_without_a_key_is_checked_by_what_it_starts_with() {
        let url = "http://192.168.1.20:8080";
        let saved = config("network", address(url), false);
        assert!(resolve_from(&saved, &keys(), &mut request(None)).is_err());
        let blank = config("network", None, false);
        assert!(resolve_from(&blank, &keys(), &mut request(address(url))).is_ok());
    }

    #[test]
    fn a_local_terminal_with_a_blank_address_gets_the_default() {
        for keyed in [false, true] {
            let config = config("lmstudio", address(" "), keyed);
            let (secrets, _) = resolve_from(&config, &keys(), &mut request(address(" ")))
                .unwrap()
                .expect("isolated");
            assert_eq!(
                secrets.set.get("ANTHROPIC_BASE_URL"),
                Some("http://localhost:1234")
            );
        }
    }
}
