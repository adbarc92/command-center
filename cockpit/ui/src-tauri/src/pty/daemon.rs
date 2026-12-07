//! Who hosts the terminals: this process, or the session daemon
//! (`docs/superpowers/specs/session-daemon-design.md`).
//!
//! Decided once at start. With the `sessionDaemon` setting on, and the app neither elevated nor in
//! a job its daemon could not leave, the daemon hosts: the app connects to one if it runs, and
//! starts one, from its own copy under `<data>/sessiond/builds/`, with the first terminal. If
//! that fails before anything has run in a daemon, the app hosts from then on and logs why. It
//! never hosts beside a daemon.
//!
//! With the daemon, quitting the app leaves the terminals running, unless the operator chose
//! **End sessions and quit**; starting the app again lists them and the page adopts them, as a
//! reloaded page does.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine;
use sessiond::client::{self, Client, ConnectError};
use sessiond::launch;
use sessiond::layout::Layout;
use tauri::{AppHandle, Manager};

use super::{PtyEvents, PtyHost, PtyInfo, PtySpawnRequest, TauriEvents};
use crate::providers::LaunchSecrets;

/// The setting, a field of `config.json`: `"sessionDaemon": true`.
pub const SETTING: &str = "sessionDaemon";
/// How long a daemon just started gets to start listening.
const START_WAIT: Duration = Duration::from_secs(15);

pub struct Terminals {
    local: Arc<PtyHost>,
    daemon: Option<Arc<DaemonLink>>,
}

impl Default for Terminals {
    fn default() -> Self {
        Terminals {
            local: Arc::new(PtyHost::default()),
            daemon: None,
        }
    }
}

impl Terminals {
    /// Read the setting and decide.
    pub fn new(app: &AppHandle) -> Terminals {
        let wanted = app
            .try_state::<crate::config::ConfigStore>()
            .and_then(|store| crate::config::load(app, &store).ok())
            .is_some_and(|config| {
                config.extra.get(SETTING) == Some(&serde_json::Value::Bool(true))
            });
        if !wanted {
            return Terminals::default();
        }
        if let Some(why) = launch::cannot_use_daemon() {
            log::warn!("sessions: hosted by the app, and will end when it quits: {why}");
            return Terminals::default();
        }
        let data = match app.path().app_local_data_dir() {
            Ok(data) => data,
            Err(e) => {
                log::warn!("sessions: hosted by the app (no data folder: {e})");
                return Terminals::default();
            }
        };
        let source = std::env::current_exe()
            .map(|exe| exe.with_file_name(launch::EXE_NAME))
            .unwrap_or_default();
        Terminals {
            local: Arc::new(PtyHost::default()),
            daemon: Some(DaemonLink::new(
                Arc::new(TauriEvents { app: app.clone() }),
                data,
                source,
            )),
        }
    }

    /// The daemon, unless this app hosts.
    fn link(&self) -> Option<&Arc<DaemonLink>> {
        self.daemon
            .as_ref()
            .filter(|link| link.gave_up.lock().unwrap().is_none())
    }

    /// Whether quitting leaves the sessions running.
    pub fn keeps_sessions(&self) -> bool {
        self.link()
            .is_some_and(|link| !link.end_sessions.load(Ordering::SeqCst))
    }

    /// The operator chose **End sessions and quit**: the quit that follows ends them.
    pub fn end_sessions_at_quit(&self) {
        if let Some(link) = &self.daemon {
            link.end_sessions.store(true, Ordering::SeqCst);
        }
    }

    pub fn spawn(
        &self,
        req: PtySpawnRequest,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        self.start(req, None, events)
    }

    /// MODEL PROVIDERS: [`Self::spawn`], with `secrets` set last in the process's environment and
    /// the variables they name removed from it. They are never part of the request or its info.
    pub fn spawn_keyed(
        &self,
        req: PtySpawnRequest,
        secrets: LaunchSecrets,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        self.start(req, Some(secrets), events)
    }

    fn start(
        &self,
        req: PtySpawnRequest,
        secrets: Option<LaunchSecrets>,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        let here = |req, secrets: Option<LaunchSecrets>, events| {
            self.local
                .spawn_keyed(req, secrets.unwrap_or_default(), events)
        };
        let Some(link) = self.link() else {
            return here(req, secrets, events);
        };
        match link.client(true) {
            Ok(Some(client)) => client.spawn_keyed(with_app_environment(req), secrets),
            Ok(None) => unreachable!("a client is started when asked to"),
            Err(LinkError::NotStarted(why)) if !link.ever_connected.load(Ordering::SeqCst) => {
                // No daemon runs and none could be started: host here from now on, and say why.
                // Never when one runs and refused this app: that would be two hosts.
                log::warn!("sessions: hosted by the app, and will end when it quits: {why}");
                *link.gave_up.lock().unwrap() = Some(why);
                here(req, secrets, events)
            }
            Err(why) => Err(why.into()),
        }
    }

    /// The daemon's client, if one runs. Never starts one.
    fn connected(&self, link: &DaemonLink, pty_id: &str) -> Result<Arc<Client>, String> {
        link.client(false)?
            .ok_or_else(|| format!("unknown pty: {pty_id}"))
    }

    pub fn info(&self, pty_id: &str) -> Result<PtyInfo, String> {
        match self.link() {
            None => self.local.info(pty_id),
            Some(_) => self
                .list()?
                .into_iter()
                .find(|info| info.pty_id == pty_id)
                .ok_or_else(|| format!("unknown pty: {pty_id}")),
        }
    }

    pub fn write(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
        match self.link() {
            None => self.local.write(pty_id, data),
            Some(link) => self.connected(link, pty_id)?.write(pty_id, data),
        }
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        match self.link() {
            None => self.local.resize(pty_id, cols, rows),
            Some(link) => self.connected(link, pty_id)?.resize(pty_id, cols, rows),
        }
    }

    pub fn kill(&self, pty_id: &str) -> Result<(), String> {
        match self.link() {
            None => self.local.kill(pty_id),
            Some(link) => self.connected(link, pty_id)?.kill(pty_id),
        }
    }

    pub fn forget(&self, pty_id: &str) -> Result<(), String> {
        match self.link() {
            None => self.local.forget(pty_id),
            Some(link) => match link.client(false)? {
                Some(client) => client.forget(pty_id),
                // Nothing to forget: forgetting is idempotent.
                None => Ok(()),
            },
        }
    }

    /// With the daemon: its terminals, if one runs. None is not an error.
    pub fn list(&self) -> Result<Vec<PtyInfo>, String> {
        match self.link() {
            None => Ok(self.local.list()),
            Some(link) => match link.client(false)? {
                Some(client) => client.list(),
                None => Ok(Vec::new()),
            },
        }
    }

    pub fn snapshot(&self, pty_id: &str) -> Result<(Vec<u8>, u64), String> {
        match self.link() {
            None => self.local.snapshot(pty_id),
            Some(link) => {
                let attached = self.connected(link, pty_id)?.attach(pty_id)?;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(attached.data_b64)
                    .map_err(|e| format!("snapshot: {e}"))?;
                Ok((bytes, attached.end_offset))
            }
        }
    }

    /// The process of every running terminal, and the terminal's id.
    pub fn live_pids(&self) -> Vec<(u32, String)> {
        let mut pids = self.local.live_pids();
        if let Some(link) = self.link() {
            if let Ok(Some(client)) = link.client(false) {
                pids.extend(client.pids().unwrap_or_default());
            }
        }
        pids
    }

    /// Running terminals, as last heard: asks nothing of the daemon, so the main thread may call it.
    pub fn live_count(&self) -> usize {
        let daemon = self
            .link()
            .and_then(|link| link.current())
            .map_or(0, |client| client.live_count());
        self.local.live_count() + daemon
    }

    /// The first exit request: end what this app hosts, and the daemon's sessions only if the
    /// operator chose to.
    pub fn on_quit(&self) {
        if let Some(link) = &self.daemon {
            if link.end_sessions.load(Ordering::SeqCst) {
                if let Ok(Some(client)) = link.client(false) {
                    if let Err(e) = client.shutdown() {
                        log::warn!("sessions: the session host did not end its sessions: {e}");
                    }
                }
            }
        }
        self.local.kill_all();
    }

    /// The last event there is: what this app hosts cannot outlive it.
    pub fn on_exit(&self) {
        self.local.kill_all();
    }

    /// For the tests: a host for terminals in this process.
    #[cfg(test)]
    pub fn local(&self) -> &PtyHost {
        &self.local
    }
}

/// The request with the app's whole environment under its own variables: the daemon's is the one
/// it started with, which may be stale by now.
fn with_app_environment(mut req: PtySpawnRequest) -> PtySpawnRequest {
    req.env = Some(merged_environment(std::env::vars(), req.env.take()));
    req
}

fn merged_environment(
    app: impl Iterator<Item = (String, String)>,
    request: Option<HashMap<String, String>>,
) -> HashMap<String, String> {
    let request = request.unwrap_or_default();
    let key = |name: &str| {
        if cfg!(windows) {
            name.to_ascii_uppercase()
        } else {
            name.to_owned()
        }
    };
    let overridden: HashSet<String> = request.keys().map(|k| key(k)).collect();
    let mut env: HashMap<String, String> = app
        .filter(|(name, _)| !overridden.contains(&key(name)))
        .collect();
    env.extend(request);
    env
}

/// Why there is no daemon to use.
#[derive(Debug)]
enum LinkError {
    /// One runs, and refused this app or failed its checks.
    Refused(String),
    /// None runs, and none could be started.
    NotStarted(String),
}

impl From<LinkError> for String {
    fn from(e: LinkError) -> String {
        match e {
            LinkError::Refused(why) | LinkError::NotStarted(why) => why,
        }
    }
}

/// The app's connection to the daemon, made when first needed.
pub struct DaemonLink {
    events: Arc<dyn PtyEvents>,
    data: PathBuf,
    layout: Layout,
    /// The daemon's executable as shipped beside the app.
    source: PathBuf,
    client: Mutex<Option<Arc<Client>>>,
    /// Held while connecting or starting, so that two calls do not start two daemons.
    connecting: Mutex<()>,
    ever_connected: AtomicBool,
    /// Why this app hosts after all.
    gave_up: Mutex<Option<String>>,
    end_sessions: AtomicBool,
    me: Weak<DaemonLink>,
}

impl DaemonLink {
    fn new(events: Arc<dyn PtyEvents>, data: PathBuf, source: PathBuf) -> Arc<DaemonLink> {
        let layout = Layout::new(&data);
        Arc::new_cyclic(|me| DaemonLink {
            events,
            data,
            layout,
            source,
            client: Mutex::new(None),
            connecting: Mutex::new(()),
            ever_connected: AtomicBool::new(false),
            gave_up: Mutex::new(None),
            end_sessions: AtomicBool::new(false),
            me: me.clone(),
        })
    }

    fn current(&self) -> Option<Arc<Client>> {
        self.client
            .lock()
            .unwrap()
            .clone()
            .filter(|client| client.is_connected())
    }

    /// The connected client; with `start`, a daemon is started if none runs.
    fn client(&self, start: bool) -> Result<Option<Arc<Client>>, LinkError> {
        if let Some(client) = self.current() {
            return Ok(Some(client));
        }
        let _connecting = self.connecting.lock().unwrap();
        if let Some(client) = self.current() {
            return Ok(Some(client));
        }
        match self.connect() {
            Ok(client) => return Ok(Some(client)),
            Err(ConnectError::NoDaemon) if !start => return Ok(None),
            Err(ConnectError::NoDaemon) => {}
            Err(ConnectError::Refused(why)) => return Err(LinkError::Refused(why)),
        }
        let installed =
            launch::install(&self.source, &self.layout).map_err(LinkError::NotStarted)?;
        launch::spawn_detached(&installed, &self.data).map_err(LinkError::NotStarted)?;
        let deadline = Instant::now() + START_WAIT;
        loop {
            std::thread::sleep(Duration::from_millis(50));
            match self.connect() {
                Ok(client) => return Ok(Some(client)),
                Err(ConnectError::NoDaemon) if Instant::now() < deadline => {}
                Err(ConnectError::NoDaemon) => {
                    return Err(LinkError::NotStarted(
                        "the session host did not start in time".to_owned(),
                    ))
                }
                Err(ConnectError::Refused(why)) => return Err(LinkError::Refused(why)),
            }
        }
    }

    fn connect(&self) -> Result<Arc<Client>, ConnectError> {
        let layout = self.layout.clone();
        let me = self.me.clone();
        let client = client::connect(
            &self.layout,
            &move |info| client::copy_for(&layout, info),
            &launch::build_id(&self.source).unwrap_or_default(),
            Arc::clone(&self.events),
            Box::new(move || {
                if let Some(link) = me.upgrade() {
                    std::thread::spawn(move || link.lost());
                }
            }),
        )?;
        self.ever_connected.store(true, Ordering::SeqCst);
        *self.client.lock().unwrap() = Some(Arc::clone(&client));
        Ok(client)
    }

    /// The connection ended. If the daemon is still there, connect again and hand each terminal's
    /// retained output to the page, which keeps what it lacks. If not, its terminals have ended.
    fn lost(&self) {
        let before: Vec<String> = self
            .client
            .lock()
            .unwrap()
            .as_ref()
            .map(|client| client.live_ids())
            .unwrap_or_default();
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(200));
            // Whichever client there is now, this one or one a command made meanwhile: its
            // daemon has none of these terminals attached yet.
            let client = {
                let _connecting = self.connecting.lock().unwrap();
                match self.current() {
                    Some(client) => client,
                    None => match self.connect() {
                        Ok(client) => client,
                        Err(_) => continue,
                    },
                }
            };
            let Ok(list) = client.list() else {
                continue;
            };
            for id in &before {
                match list.iter().find(|info| &info.pty_id == id) {
                    Some(info) => {
                        client.catch_up(id);
                        if !info.alive {
                            self.events.exit(id, info.exit_code);
                        }
                    }
                    None => self.events.exit(id, None),
                }
            }
            return;
        }
        log::warn!("sessions: the session host stopped; its sessions have ended");
        for id in before {
            self.events.exit(&id, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_s_variables_win_over_the_app_s() {
        let app = [
            ("Path".to_owned(), "app-path".to_owned()),
            ("HOME".to_owned(), "/srv/app".to_owned()),
        ];
        let request = HashMap::from([("PATH".to_owned(), "request-path".to_owned())]);
        let env = merged_environment(app.into_iter(), Some(request));
        assert_eq!(env.get("PATH").map(String::as_str), Some("request-path"));
        assert_eq!(env.get("HOME").map(String::as_str), Some("/srv/app"));
        if cfg!(windows) {
            // One PATH, whichever case it was written in.
            assert!(!env.contains_key("Path"));
        } else {
            assert_eq!(env.get("Path").map(String::as_str), Some("app-path"));
        }
    }

    #[test]
    fn without_the_setting_the_app_hosts_and_quitting_ends_its_sessions() {
        let terminals = Terminals::default();
        assert!(!terminals.keeps_sessions());
        assert!(terminals.list().unwrap().is_empty());
        assert_eq!(terminals.live_count(), 0);
    }

    #[test]
    fn with_the_daemon_quitting_keeps_sessions_unless_ending_them_was_chosen() {
        struct Nothing;
        impl PtyEvents for Nothing {
            fn data(&self, _: &str, _: u64, _: &[u8]) {}
            fn exit(&self, _: &str, _: Option<i64>) {}
        }
        let data = std::env::temp_dir().join(format!("vantage-terminals-{}", std::process::id()));
        let terminals = Terminals {
            local: Arc::new(PtyHost::default()),
            daemon: Some(DaemonLink::new(
                Arc::new(Nothing),
                data.clone(),
                data.join("none"),
            )),
        };
        assert!(terminals.keeps_sessions());
        // No daemon runs, and listing starts none.
        assert!(terminals.list().unwrap().is_empty());
        assert!(!data.join("sessiond").join("builds").exists());
        terminals.end_sessions_at_quit();
        assert!(!terminals.keeps_sessions());
        // A daemon that cannot be started, before anything ran in one: the app hosts after all.
        let terminals = Terminals {
            local: Arc::new(PtyHost::default()),
            daemon: Some(DaemonLink::new(
                Arc::new(Nothing),
                data.clone(),
                data.join("none"),
            )),
        };
        let request = PtySpawnRequest {
            pty_id: "p1".into(),
            cwd: "".into(),
            program: "definitely-not-a-program-here".into(),
            args: Vec::new(),
            env: None,
            cols: 80.0,
            rows: 24.0,
            session_id: None,
            profile_id: None,
            title: None,
            resume: false,
            prompt: None,
        };
        let _ = terminals.spawn(request, Arc::new(Nothing));
        assert!(!terminals.keeps_sessions(), "hosted by the app now");
        let _ = std::fs::remove_dir_all(data);
    }
}
