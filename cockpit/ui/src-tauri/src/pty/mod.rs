//! Terminals inside the app: each session's agent CLI runs in a pseudo-terminal owned here.
//!
//! [`PtyHost`] (Tauri-managed) holds one record per `ptyId`. A record outlives its process: when
//! the child exits the record stays, `alive: false`, until the UI calls `pty_forget` — so a tab
//! can keep showing the last screen and the exit code.
//!
//! Per pty there are three threads:
//!
//! - a **reader** that blocks on the pty and hands chunks to
//! - a **pump** that coalesces them (flush every [`FLUSH_INTERVAL`] or at [`FLUSH_BYTES`]),
//!   appends to the replay ring and emits `pty://data`; and
//! - a **waiter** that blocks on the child, then closes the pty and emits `pty://exit` once.
//!
//! The ring keeps the last [`RING_BYTES`] of raw output for `pty_snapshot`, so a reloaded
//! webview can repaint a terminal it has lost.
//!
//! The host knows nothing about Tauri: output and exit go to a [`PtyEvents`] sink, which is the
//! app handle in production and a channel in the tests.

pub mod resolve;

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const DATA_EVENT: &str = "pty://data";
pub const EXIT_EVENT: &str = "pty://exit";
/// The window whose webview hosts the terminals. Events are addressed to it rather than
/// broadcast, so no other webview is ever a recipient of terminal output.
const UI_WINDOW: &str = "main";

/// Output is flushed to the UI this long after its first unsent byte…
const FLUSH_INTERVAL: Duration = Duration::from_millis(12);
/// …or as soon as this much has gathered.
const FLUSH_BYTES: usize = 32 * 1024;
/// Raw output retained per pty for `pty_snapshot`.
const RING_BYTES: usize = 1024 * 1024;
const READ_CHUNK: usize = 16 * 1024;
/// Chunks the reader may queue ahead of the pump before it stops reading (backpressure).
const READ_QUEUE: usize = 64;
/// After the child exits: how long trailing output gets to arrive before the pty is closed…
const EXIT_SETTLE: Duration = Duration::from_millis(60);
/// …and how long the pump gets to drain after that, before `pty://exit` is sent regardless.
const EXIT_DRAIN: Duration = Duration::from_millis(1500);
/// How long a killed process tree gets to die before it is killed harder.
const KILL_GRACE: Duration = Duration::from_millis(800);
const SHUTTING_DOWN: &str = "Command Center is shutting down";

// ---------------------------------------------------------------------------------------------
// Contract types
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnRequest {
    pub pty_id: String,
    pub cwd: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    pub cols: f64,
    pub rows: f64,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PtyInfo {
    pub pty_id: String,
    pub cwd: String,
    pub program: String,
    pub args: Vec<String>,
    pub session_id: Option<String>,
    pub profile_id: Option<String>,
    pub title: Option<String>,
    pub started_at_ms: i64,
    pub alive: bool,
    pub exit_code: Option<i64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtySnapshot {
    /// Base64 of the retained output.
    data_b64: String,
    /// Where the retained output ends in the pty's output: `pty://data` bytes below this are
    /// covered by the snapshot.
    end_offset: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyDataEvent<'a> {
    pty_id: &'a str,
    /// Where the chunk starts in the pty's output: it covers `[offset, offset + byteLength)`.
    offset: u64,
    data_b64: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyExitEvent<'a> {
    pty_id: &'a str,
    exit_code: Option<i64>,
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

/// Where a pty's output and exit go.
pub trait PtyEvents: Send + Sync + 'static {
    /// A batch of raw terminal bytes, the first of them at `offset` in the pty's output. A batch
    /// may end inside a UTF-8 sequence.
    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]);
    /// The process ended. Called exactly once per pty, after its last `data`. For
    /// one that never had a process, only if [`PtyHost::list`] has shown it.
    fn exit(&self, pty_id: &str, exit_code: Option<i64>);
}

struct TauriEvents {
    app: AppHandle,
}

impl PtyEvents for TauriEvents {
    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
        let payload = PtyDataEvent {
            pty_id,
            offset,
            data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
        };
        let _ = self.app.emit_to(UI_WINDOW, DATA_EVENT, payload);
    }

    fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
        let _ = self
            .app
            .emit_to(UI_WINDOW, EXIT_EVENT, PtyExitEvent { pty_id, exit_code });
        // One fewer live session: the tray's "Quit (ends N…)" label is now stale.
        crate::tray::refresh(&self.app);
    }
}

// ---------------------------------------------------------------------------------------------
// Replay ring
// ---------------------------------------------------------------------------------------------

/// The last `cap` bytes pushed.
pub struct RingBuffer {
    cap: usize,
    buf: VecDeque<u8>,
    /// How many bytes have ever been pushed: the stream position just past the newest one.
    pushed: u64,
}

impl RingBuffer {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            buf: VecDeque::new(),
            pushed: 0,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.pushed += bytes.len() as u64;
        if bytes.len() >= self.cap {
            self.buf.clear();
            self.buf.extend(&bytes[bytes.len() - self.cap..]);
            return;
        }
        let overflow = (self.buf.len() + bytes.len()).saturating_sub(self.cap);
        self.buf.drain(..overflow);
        self.buf.extend(bytes);
    }

    pub fn to_vec(&self) -> Vec<u8> {
        self.buf.iter().copied().collect()
    }

    pub fn pushed(&self) -> u64 {
        self.pushed
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.buf.len()
    }
}

// ---------------------------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------------------------

struct ExitState {
    alive: bool,
    exit_code: Option<i64>,
    /// The process has exited, and something it started was still there when it did.
    left_behind: bool,
}

struct PtyRecord {
    pty_id: String,
    cwd: String,
    program: String,
    args: Vec<String>,
    session_id: Option<String>,
    profile_id: Option<String>,
    title: Option<String>,
    started_at_ms: i64,
    pid: Option<u32>,
    state: Mutex<ExitState>,
    /// `None` once the process has exited and the pty has been closed.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    ring: Mutex<RingBuffer>,
}

impl PtyRecord {
    fn info(&self) -> PtyInfo {
        let state = self.state.lock().unwrap();
        PtyInfo {
            pty_id: self.pty_id.clone(),
            cwd: self.cwd.clone(),
            program: self.program.clone(),
            args: self.args.clone(),
            session_id: self.session_id.clone(),
            profile_id: self.profile_id.clone(),
            title: self.title.clone(),
            started_at_ms: self.started_at_ms,
            alive: state.alive,
            exit_code: state.exit_code,
        }
    }

    fn is_alive(&self) -> bool {
        self.state.lock().unwrap().alive
    }

    /// Whether the process is over but something it started still is not.
    fn has_left_behind(&self) -> bool {
        self.state.lock().unwrap().left_behind && self.pid.is_some_and(platform::is_leaderless)
    }

    fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let master = self.master.lock().unwrap();
        master
            .as_ref()
            .ok_or_else(|| format!("pty has exited: {}", self.pty_id))?
            .resize(pty_size(cols, rows))
            .map_err(|e| format!("resize failed: {e:#}"))
    }
}

/// A pty that is being started, and what has been asked of it meanwhile.
struct Starting {
    /// What it will be, until there is a record to ask.
    info: PtyInfo,
    /// `pty_list` has shown it to someone.
    listed: bool,
    /// The latest size `pty_resize` has given it.
    resized: Option<(u16, u16)>,
    /// `pty_kill` has asked for it to be ended.
    kill_requested: bool,
    /// It has started, into a shutdown, and is being ended.
    ending: bool,
}

#[derive(Default)]
struct Registry {
    records: HashMap<String, Arc<PtyRecord>>,
    /// The ids being started: taken, but with no record yet.
    starting: HashMap<String, Starting>,
    /// Set by [`PtyHost::kill_all`] and never cleared: nothing may start, or stay, from then on.
    shutting_down: bool,
}

/// Tauri-managed: every pty the app has started and not yet forgotten.
#[derive(Default)]
pub struct PtyHost {
    /// Only ever held for a moment, never across a filesystem or process call: the main thread
    /// takes it too ([`PtyHost::live_count`], [`PtyHost::kill_all`]).
    ptys: Mutex<Registry>,
}

/// An id in [`Registry::starting`], given up again unless the start goes through.
struct Reservation<'a> {
    host: &'a PtyHost,
    pty_id: &'a str,
    events: &'a dyn PtyEvents,
    held: bool,
    /// There is a process, and its exit will be announced as any other.
    started: bool,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if !self.held {
            return;
        }
        let given_up = self.host.ptys.lock().unwrap().starting.remove(self.pty_id);
        // Whoever was shown it is not waiting for the spawn's answer, so tell them.
        if !self.started && given_up.is_some_and(|starting| starting.listed) {
            self.events.exit(self.pty_id, None);
        }
    }
}

impl PtyHost {
    /// Start `req.program` in a new pty. Fails — without leaving a record — when the `ptyId` is
    /// taken, the working directory does not exist, or the program cannot be found or started.
    pub fn spawn(
        &self,
        req: PtySpawnRequest,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        self.spawn_with(req, &*Arc::clone(&events), |req| start(req, events))
    }

    /// [`Self::spawn`], with the step that starts the process passed in.
    fn spawn_with(
        &self,
        req: PtySpawnRequest,
        events: &dyn PtyEvents,
        start: impl FnOnce(&PtySpawnRequest) -> Result<Arc<PtyRecord>, String>,
    ) -> Result<PtyInfo, String> {
        if req.pty_id.trim().is_empty() {
            return Err("ptyId must not be empty".to_owned());
        }
        // Reserve the id, so that two requests for it cannot both pass the check, and start the
        // process with the lock released: looking at a working directory on an unreachable
        // network share takes 20 s, and every other pty would have to wait for it.
        {
            let mut ptys = self.ptys.lock().unwrap();
            if ptys.shutting_down {
                return Err(SHUTTING_DOWN.to_owned());
            }
            if ptys.records.contains_key(&req.pty_id) || ptys.starting.contains_key(&req.pty_id) {
                return Err(format!("ptyId already in use: {}", req.pty_id));
            }
            let info = PtyInfo {
                pty_id: req.pty_id.clone(),
                cwd: req.cwd.clone(),
                program: req.program.clone(),
                args: req.args.clone(),
                session_id: req.session_id.clone(),
                profile_id: req.profile_id.clone(),
                title: req.title.clone(),
                started_at_ms: now_ms(),
                alive: true,
                exit_code: None,
            };
            let starting = Starting {
                info,
                listed: false,
                resized: None,
                kill_requested: false,
                ending: false,
            };
            ptys.starting.insert(req.pty_id.clone(), starting);
        }
        let mut reservation = Reservation {
            host: self,
            pty_id: &req.pty_id,
            events,
            held: true,
            started: false,
        };
        let record = start(&req)?;
        reservation.started = true;

        let kill_requested = loop {
            let mut ptys = self.ptys.lock().unwrap();
            if ptys.shutting_down {
                // `kill_all` collected its list before this process existed. The reservation is
                // still held: if `kill_all` has not given up on this start yet, it waits for this
                // to be done rather than let the app exit first.
                if let Some(starting) = ptys.starting.get_mut(&req.pty_id) {
                    starting.ending = true;
                }
                drop(ptys);
                kill_records(&[record]);
                return Err(SHUTTING_DOWN.to_owned());
            }
            let resized = ptys
                .starting
                .get_mut(&req.pty_id)
                .and_then(|starting| starting.resized.take());
            let Some((cols, rows)) = resized else {
                reservation.held = false;
                ptys.records.insert(req.pty_id.clone(), Arc::clone(&record));
                let starting = ptys.starting.remove(&req.pty_id);
                break starting.is_some_and(|starting| starting.kill_requested);
            };
            // With the lock released, and before the record can be found, so that this cannot
            // come after a later resize and undo it.
            drop(ptys);
            let _ = record.resize(cols, rows);
        };
        if kill_requested {
            kill_records(&[Arc::clone(&record)]);
        }
        // Read last: a process that is over by now may have been announced already.
        Ok(record.info())
    }

    pub fn info(&self, pty_id: &str) -> Result<PtyInfo, String> {
        Ok(self.get(pty_id)?.info())
    }

    fn get(&self, pty_id: &str) -> Result<Arc<PtyRecord>, String> {
        let ptys = self.ptys.lock().unwrap();
        ptys.records.get(pty_id).cloned().ok_or_else(|| {
            if ptys.starting.contains_key(pty_id) {
                format!("pty is still starting: {pty_id}")
            } else {
                format!("unknown pty: {pty_id}")
            }
        })
    }

    /// Send keystrokes (or pasted text) to the process.
    pub fn write(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
        let record = self.get(pty_id)?;
        let mut writer = record.writer.lock().unwrap();
        let writer = writer
            .as_mut()
            .ok_or_else(|| format!("pty has exited: {pty_id}"))?;
        writer
            .write_all(data)
            .and_then(|()| writer.flush())
            .map_err(|e| format!("write to pty failed: {e}"))
    }

    /// One that is still starting gets the size as soon as it has started: the UI does not say it
    /// again.
    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        if let Some(starting) = self.ptys.lock().unwrap().starting.get_mut(pty_id) {
            starting.resized = Some((cols, rows));
            return Ok(());
        }
        self.get(pty_id)?.resize(cols, rows)
    }

    /// End the process and everything it started. The record stays (`alive: false`) and
    /// `pty://exit` follows as for any exit. Killing an exited pty ends what it left behind, if
    /// anything, and announces nothing. One that is still starting is ended as soon as it has
    /// started.
    pub fn kill(&self, pty_id: &str) -> Result<(), String> {
        if let Some(starting) = self.ptys.lock().unwrap().starting.get_mut(pty_id) {
            starting.kill_requested = true;
            return Ok(());
        }
        let record = self.get(pty_id)?;
        kill_records(&[record]);
        Ok(())
    }

    /// Drop the record of an exited pty. Unknown ids are fine: forgetting is idempotent.
    pub fn forget(&self, pty_id: &str) -> Result<(), String> {
        let mut ptys = self.ptys.lock().unwrap();
        if ptys.starting.contains_key(pty_id) {
            return Err(format!("pty is still starting; kill it first: {pty_id}"));
        }
        match ptys.records.get(pty_id) {
            Some(record) if record.is_alive() => {
                Err(format!("pty is still running; kill it first: {pty_id}"))
            }
            _ => {
                ptys.records.remove(pty_id);
                Ok(())
            }
        }
    }

    /// Every pty, oldest first. One that is still starting is among them, as alive: a webview
    /// that is reloaded meanwhile asks only once. If that start then fails, `pty://exit` says so.
    pub fn list(&self) -> Vec<PtyInfo> {
        let mut ptys = self.ptys.lock().unwrap();
        let mut all: Vec<PtyInfo> = ptys.records.values().map(|r| r.info()).collect();
        for starting in ptys.starting.values_mut() {
            starting.listed = true;
            all.push(starting.info.clone());
        }
        drop(ptys);
        all.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.pty_id.cmp(&b.pty_id))
        });
        all
    }

    /// The retained tail of the pty's raw output (at most [`RING_BYTES`]), and how many bytes
    /// the pty had emitted in all when it was taken: the stream position the tail ends at.
    pub fn snapshot(&self, pty_id: &str) -> Result<(Vec<u8>, u64), String> {
        let record = self.get(pty_id)?;
        let ring = record.ring.lock().unwrap();
        Ok((ring.to_vec(), ring.pushed()))
    }

    /// How many sessions closing the app would end: those running, and those about to be.
    pub fn live_count(&self) -> usize {
        let ptys = self.ptys.lock().unwrap();
        ptys.starting.len() + ptys.records.values().filter(|r| r.is_alive()).count()
    }

    /// App exit: end every pty's process tree, and let no more start. Returns once they are gone
    /// or have been force-killed, within about [`KILL_GRACE`]. A start in flight gets as long
    /// again to finish, and once it has, as long as ending it takes: about three times
    /// [`KILL_GRACE`] in all. One that does not finish in time is not waited for; it is ended
    /// when it does finish, if the app is still there. Calling it again is harmless.
    pub fn kill_all(&self) {
        let (first, records) = {
            let mut ptys = self.ptys.lock().unwrap();
            let first = !std::mem::replace(&mut ptys.shutting_down, true);
            let records: Vec<Arc<PtyRecord>> = ptys.records.values().cloned().collect();
            (first, records)
        };
        kill_records(&records);
        if first {
            let deadline = Instant::now() + KILL_GRACE;
            loop {
                let in_time = Instant::now() < deadline;
                let ptys = self.ptys.lock().unwrap();
                if !ptys.starting.values().any(|s| s.ending || in_time) {
                    break;
                }
                drop(ptys);
                std::thread::sleep(Duration::from_millis(15));
            }
        }
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// A terminal dimension from the UI: a whole number of cells, at least one.
fn dimension(value: f64, fallback: u16) -> u16 {
    if !value.is_finite() || value < 1.0 {
        return fallback;
    }
    value.min(f64::from(u16::MAX)) as u16
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The directory to start in. `""` means the user's home directory; anything else must exist.
fn resolve_cwd(cwd: &str) -> Result<PathBuf, String> {
    if cwd.trim().is_empty() {
        let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        return std::env::var_os(home_var)
            .map(PathBuf::from)
            .filter(|home| home.is_dir())
            .ok_or_else(|| "no working directory was given and no home directory is set".into());
    }
    let dir = PathBuf::from(cwd);
    if !dir.is_dir() {
        return Err(format!("working directory does not exist: {cwd}"));
    }
    Ok(dir)
}

/// Open a pty, start the process in it and start its threads.
fn start(req: &PtySpawnRequest, events: Arc<dyn PtyEvents>) -> Result<Arc<PtyRecord>, String> {
    let cwd = resolve_cwd(&req.cwd)?;
    let request_env = req.env.clone().unwrap_or_default();

    // The environment the child will see: the request's variables over this process's.
    let lookup = |name: &str| -> Option<String> {
        request_env
            .iter()
            .find(|(key, _)| {
                if cfg!(windows) {
                    key.eq_ignore_ascii_case(name)
                } else {
                    key.as_str() == name
                }
            })
            .map(|(_, value)| value.clone())
            .or_else(|| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned()))
    };
    let (path, pathext, home, shell, comspec) = (
        lookup("PATH"),
        lookup("PATHEXT"),
        lookup(if cfg!(windows) { "USERPROFILE" } else { "HOME" }),
        lookup("SHELL"),
        lookup("ComSpec"),
    );
    let launch = resolve::plan_launch(
        &req.program,
        &req.args,
        &resolve::SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            cwd: &cwd,
            is_file: &resolve::is_launchable,
        },
        shell.as_deref(),
        comspec.as_deref(),
    )?;

    let mut command = CommandBuilder::new(&launch.program);
    command.args(&launch.args);
    command.cwd(&cwd);
    // What xterm.js is; the request may say otherwise.
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    for (key, value) in &request_env {
        command.env(key, value);
    }
    for (key, value) in &launch.env {
        command.env(key, value);
    }

    let size = pty_size(dimension(req.cols, 80), dimension(req.rows, 24));
    let pair = native_pty_system()
        .openpty(size)
        .map_err(|e| format!("cannot open a pty: {e:#}"))?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| format!("cannot start {}: {e:#}", launch.program.display()))?;
    // The child holds its own handle to the slave side; ours would keep the pty open after it.
    drop(pair.slave);

    let io = pair
        .master
        .try_clone_reader()
        .and_then(|reader| Ok((reader, pair.master.take_writer()?)));
    let (reader, writer) = match io {
        Ok(io) => io,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("cannot attach to the pty: {e:#}"));
        }
    };

    let record = Arc::new(PtyRecord {
        pty_id: req.pty_id.clone(),
        cwd: req.cwd.clone(),
        program: req.program.clone(),
        args: req.args.clone(),
        session_id: req.session_id.clone(),
        profile_id: req.profile_id.clone(),
        title: req.title.clone(),
        started_at_ms: now_ms(),
        pid: child.process_id(),
        state: Mutex::new(ExitState {
            alive: true,
            exit_code: None,
            left_behind: false,
        }),
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(Some(writer)),
        killer: Mutex::new(child.clone_killer()),
        ring: Mutex::new(RingBuffer::new(RING_BYTES)),
    });

    let (chunk_tx, chunk_rx) = mpsc::sync_channel::<Vec<u8>>(READ_QUEUE);
    let (drained_tx, drained_rx) = mpsc::channel::<()>();

    let spawned = (|| -> std::io::Result<()> {
        std::thread::Builder::new()
            .name(format!("pty-read-{}", req.pty_id))
            .spawn(move || read_loop(reader, chunk_tx))?;
        let (pump_record, pump_events) = (Arc::clone(&record), Arc::clone(&events));
        std::thread::Builder::new()
            .name(format!("pty-pump-{}", req.pty_id))
            .spawn(move || {
                pump_loop(chunk_rx, &pump_record, pump_events.as_ref());
                let _ = drained_tx.send(());
            })?;
        Ok(())
    })();
    if let Err(e) = spawned {
        let _ = child.kill();
        return Err(format!("cannot start the pty threads: {e}"));
    }

    let wait_record = Arc::clone(&record);
    let waiter = std::thread::Builder::new()
        .name(format!("pty-wait-{}", req.pty_id))
        .spawn(move || {
            let exit_code = child
                .wait()
                .ok()
                .map(|status| i64::from(status.exit_code()));
            finish(&wait_record, exit_code, &drained_rx, events.as_ref());
        });
    if let Err(e) = waiter {
        // Nothing can wait on the child now, so do not leave it running unobserved.
        let _ = record.killer.lock().unwrap().kill();
        return Err(format!("cannot start the pty threads: {e}"));
    }

    Ok(record)
}

/// Reader thread: block on the pty, hand every chunk to the pump, stop at EOF.
fn read_loop(mut reader: Box<dyn Read + Send>, chunks: mpsc::SyncSender<Vec<u8>>) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if chunks.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // A closed pty reads as an error on every platform (EIO, broken pipe).
            Err(_) => break,
        }
    }
}

/// A Windows pseudoconsole opens by asking the terminal where its cursor is, and holds the whole
/// session — the child's output, even its exit — until it is answered. Measured on Windows 11:
/// with no answer, a shell that should print one line and exit was still silent 20 s later.
///
/// Left to the terminal emulator, every session would depend on a webview being attached and
/// running at the instant it starts: a tab mounted late, a reload, a hidden window would each
/// stall it. So the host answers, and removes the question from the stream so the emulator does
/// not answer a second time (a stray reply arrives as typed input).
///
/// The answer is "at home", which is true of the fresh terminal a new pty must be shown in.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_AT_HOME: &[u8] = b"\x1b[1;1R";

/// Remove the opening cursor query from the first bytes of a pty's output, if it is there.
fn take_cursor_query(first_bytes: &mut Vec<u8>) -> bool {
    let found = first_bytes.starts_with(CURSOR_QUERY);
    if found {
        first_bytes.drain(..CURSOR_QUERY.len());
    }
    found
}

/// Pump thread: coalesce chunks into batches, remember them, emit them.
fn pump_loop(chunks: mpsc::Receiver<Vec<u8>>, record: &PtyRecord, events: &dyn PtyEvents) {
    let mut at_start = cfg!(windows);
    while let Ok(mut batch) = chunks.recv() {
        if std::mem::take(&mut at_start) && take_cursor_query(&mut batch) {
            if let Some(writer) = record.writer.lock().unwrap().as_mut() {
                let _ = writer
                    .write_all(CURSOR_AT_HOME)
                    .and_then(|()| writer.flush());
            }
        }
        let deadline = Instant::now() + FLUSH_INTERVAL;
        let mut closed = false;
        while batch.len() < FLUSH_BYTES {
            let Some(wait) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            match chunks.recv_timeout(wait) {
                Ok(more) => batch.extend_from_slice(&more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
        if !batch.is_empty() {
            // Held until the batch is out, so that a snapshot never covers output that has not
            // been emitted: what it holds and where it ends always match the events so far.
            let mut ring = record.ring.lock().unwrap();
            let offset = ring.pushed();
            ring.push(&batch);
            events.data(&record.pty_id, offset, &batch);
        }
        if closed {
            break;
        }
    }
}

/// Waiter thread, after the child has exited: record it, close the pty, announce it.
fn finish(
    record: &PtyRecord,
    exit_code: Option<i64>,
    drained: &mpsc::Receiver<()>,
    events: &dyn PtyEvents,
) {
    // Asked at once: from here on the number is free to be reused if nothing is left.
    let left_behind = record.pid.is_some_and(platform::tree_remains);
    {
        let mut state = record.state.lock().unwrap();
        state.alive = false;
        state.exit_code = exit_code;
        state.left_behind = left_behind;
    }
    // On Unix the reader sees EOF by itself once the last process on the pty is gone. A
    // Windows pseudoconsole keeps its output pipe open until it is closed, so wait a moment
    // for the final screen to be rendered into the pipe, then close it — that is the reader's
    // EOF. Either way the pump gets a bounded time to drain, so the exit is announced after
    // the last output but never held hostage by a grandchild that kept the pty open.
    let drained_already = drained.recv_timeout(EXIT_SETTLE).is_ok();
    drop(record.master.lock().unwrap().take());
    drop(record.writer.lock().unwrap().take());
    if !drained_already {
        let _ = drained.recv_timeout(EXIT_DRAIN);
    }
    events.exit(&record.pty_id, exit_code);
}

/// End the process trees of `records`, wait briefly for them to go, then force what is left.
fn kill_records(records: &[Arc<PtyRecord>]) {
    let doomed: Vec<&Arc<PtyRecord>> = records
        .iter()
        .filter(|r| r.is_alive() || r.has_left_behind())
        .collect();
    if doomed.is_empty() {
        return;
    }
    let pids: Vec<u32> = doomed.iter().filter_map(|r| r.pid).collect();
    platform::terminate_trees(&pids);

    let deadline = Instant::now() + KILL_GRACE;
    // The trees that have had something left in them every time they were looked at. Once one
    // has been seen empty its number may be given to a stranger, so it is never signalled again;
    // until then the system cannot reuse it.
    let mut remaining = pids;
    loop {
        remaining.retain(|pid| platform::tree_remains(*pid));
        let done = remaining.is_empty() && !doomed.iter().any(|r| r.is_alive());
        if done || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    for record in &doomed {
        let alive = record.is_alive();
        if let Some(pid) = record.pid {
            if alive || remaining.contains(&pid) {
                platform::force_kill_tree(pid);
            }
        }
        if alive {
            let _ = record.killer.lock().unwrap().kill();
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};

    /// Do not flash a console window for the helper process.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn taskkill() -> Command {
        // By full path: this runs during shutdown and must not depend on PATH.
        let exe = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32").join("taskkill.exe"))
            .filter(|path| path.is_file())
            .unwrap_or_else(|| PathBuf::from("taskkill.exe"));
        let mut command = Command::new(exe);
        command
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    /// `taskkill /T /F` walks each process's descendants, so the agent CLI behind a `.cmd`
    /// shim dies with the `cmd.exe` that is the pty's direct child. One call covers every pid.
    pub fn terminate_trees(pids: &[u32]) {
        if pids.is_empty() {
            return;
        }
        let mut command = taskkill();
        for pid in pids {
            command.args(["/PID", &pid.to_string()]);
        }
        let _ = command.args(["/T", "/F"]).status();
    }

    pub fn force_kill_tree(pid: u32) {
        terminate_trees(&[pid]);
    }

    /// `terminate_trees` has already killed every descendant outright, and once the root is gone
    /// there is nothing to find the rest by.
    pub fn tree_remains(_pid: u32) -> bool {
        false
    }

    pub fn is_leaderless(_pid: u32) -> bool {
        false
    }
}

#[cfg(unix)]
mod platform {
    /// The pty's child called `setsid`, so its pid is also its process group: signalling the
    /// group reaches everything it started that did not move itself elsewhere. SIGHUP is what
    /// closing a terminal sends, and lets an agent CLI flush its transcript.
    pub fn terminate_trees(pids: &[u32]) {
        for pid in pids {
            signal_group(*pid, libc::SIGHUP);
        }
    }

    pub fn force_kill_tree(pid: u32) {
        signal_group(pid, libc::SIGKILL);
    }

    /// Whether the process group still has anyone in it, its leader or not. While it has, its
    /// number is not given to another process or group.
    pub fn tree_remains(pid: u32) -> bool {
        signal_group(pid, 0)
    }

    /// Whether the process group has someone in it, but no longer the process it is named after.
    /// A number that has been given out again since belongs to a new process, so a stranger's
    /// group is not mistaken for this one for as long as its leader is there.
    pub fn is_leaderless(pid: u32) -> bool {
        tree_remains(pid) && !process_exists(pid)
    }

    fn process_exists(pid: u32) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 only asks whether the process is there.
        let found = unsafe { libc::kill(pid, 0) } == 0;
        found || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    /// False when there is no such group.
    fn signal_group(pid: u32, signal: libc::c_int) -> bool {
        let Ok(pgid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        if pgid <= 1 {
            return false;
        }
        // SAFETY: `killpg` takes plain integers and has no memory-safety preconditions.
        let sent = unsafe { libc::killpg(pgid, signal) } == 0;
        // Any other refusal (EPERM) is about processes that are there.
        sent || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

type Host<'a> = tauri::State<'a, Arc<PtyHost>>;

/// Run a blocking host call off the async workers.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("pty task failed: {e}"))?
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
    let spawned = blocking(move || spawner.spawn(req, events)).await;
    // Whatever came of it: a start that fails counted as live for as long as it lasted.
    crate::tray::refresh(&app);
    let info = spawned?;
    // The refresh may have had to wait for the main thread. Say how things stand now.
    Ok(host.info(&info.pty_id).unwrap_or(info))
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
    host.forget(&pty_id)
}

/// `pty_list {} -> PtyInfo[]`
#[tauri::command]
pub async fn pty_list(host: Host<'_>) -> Result<Vec<PtyInfo>, String> {
    Ok(host.list())
}

/// `pty_snapshot { ptyId } -> PtySnapshot`
#[tauri::command]
pub async fn pty_snapshot(host: Host<'_>, pty_id: String) -> Result<PtySnapshot, String> {
    let host = Arc::clone(host.inner());
    blocking(move || {
        let (bytes, end_offset) = host.snapshot(&pty_id)?;
        Ok(PtySnapshot {
            data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
            end_offset,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    enum Event {
        Data(u64, Vec<u8>),
        Exit(Option<i64>),
    }

    struct Channel(Mutex<mpsc::Sender<(String, Event)>>);

    impl PtyEvents for Channel {
        fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
            let _ = self
                .0
                .lock()
                .unwrap()
                .send((pty_id.to_owned(), Event::Data(offset, bytes.to_vec())));
        }
        fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
            let _ = self
                .0
                .lock()
                .unwrap()
                .send((pty_id.to_owned(), Event::Exit(exit_code)));
        }
    }

    /// One pty under test: its host, and everything it has emitted so far.
    struct Harness {
        host: Arc<PtyHost>,
        events: Arc<dyn PtyEvents>,
        rx: mpsc::Receiver<(String, Event)>,
        output: Vec<u8>,
        /// How many bytes each pty has emitted.
        emitted: HashMap<String, u64>,
        exits: Vec<Option<i64>>,
    }

    /// How long nothing at all may happen. Generous: a cold PowerShell start on a loaded CI
    /// machine takes seconds.
    const PATIENCE: Duration = Duration::from_secs(60);
    /// How long something may keep happening. A pty that goes quiet has hung; one that is still
    /// producing is only slow, and how slow is up to the machine's other work.
    const PATIENCE_IN_ALL: Duration = Duration::from_secs(600);

    impl Harness {
        fn new() -> Self {
            let (tx, rx) = mpsc::channel();
            Self {
                host: Arc::new(PtyHost::default()),
                events: Arc::new(Channel(Mutex::new(tx))),
                rx,
                output: Vec::new(),
                emitted: HashMap::new(),
                exits: Vec::new(),
            }
        }

        fn spawn(&self, req: PtySpawnRequest) -> Result<PtyInfo, String> {
            self.host.spawn(req, Arc::clone(&self.events))
        }

        fn text(&self) -> String {
            String::from_utf8_lossy(&self.output).into_owned()
        }

        /// Take events until `done` holds; panic with what was seen if it never does.
        fn pump_until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
            let deadline = Instant::now() + PATIENCE_IN_ALL;
            while !done(self) {
                let wait = deadline
                    .checked_duration_since(Instant::now())
                    .unwrap_or_else(|| {
                        panic!("timed out waiting for {what}; saw: {:?}", self.text())
                    });
                match self.rx.recv_timeout(wait.min(PATIENCE)) {
                    Ok((pty_id, Event::Data(offset, bytes))) => {
                        let emitted = self.emitted.entry(pty_id).or_default();
                        assert_eq!(offset, *emitted, "chunks must follow on without a gap");
                        *emitted += bytes.len() as u64;
                        self.output.extend_from_slice(&bytes);
                    }
                    Ok((_, Event::Exit(code))) => self.exits.push(code),
                    Err(_) => panic!("timed out waiting for {what}; saw: {:?}", self.text()),
                }
            }
        }

        fn wait_for_output(&mut self, marker: &str) {
            self.pump_until(&format!("output {marker:?}"), |h| h.text().contains(marker));
        }

        fn wait_for_exit(&mut self) -> Option<i64> {
            self.pump_until("the exit event", |h| !h.exits.is_empty());
            self.exits[0]
        }
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        // A space in the path on purpose: it is what breaks naive quoting.
        let dir = std::env::temp_dir().join(format!("cc pty {tag} {}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A request that runs `script` in the platform's default shell (`program: ""`).
    fn shell(pty_id: &str, windows_script: &str, unix_script: &str) -> PtySpawnRequest {
        let args: Vec<String> = if cfg!(windows) {
            vec![
                "-NoLogo".into(),
                "-NoProfile".into(),
                "-Command".into(),
                windows_script.into(),
            ]
        } else {
            vec!["-c".into(), unix_script.into()]
        };
        // The scripts are POSIX sh; a developer's `$SHELL` may be fish. The request's
        // environment is what the default shell is read from, so this still goes through it.
        let env = cfg!(unix).then(|| HashMap::from([("SHELL".to_owned(), "/bin/sh".to_owned())]));
        PtySpawnRequest {
            pty_id: pty_id.into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            program: String::new(),
            args,
            env,
            cols: 100.0,
            rows: 30.0,
            session_id: Some("session-1".into()),
            profile_id: Some("shell".into()),
            title: Some("a title".into()),
        }
    }

    #[test]
    fn the_platform_shell_runs_and_its_output_and_exit_code_arrive() {
        let mut h = Harness::new();
        // The marker is computed, so it can only come from the command having run.
        let info = h
            .spawn(shell(
                "p1",
                "[Console]::WriteLine('CCPTY' + (40 + 2)); exit 7",
                "echo CCPTY$((40 + 2)); exit 7",
            ))
            .unwrap();
        assert_eq!(info.pty_id, "p1");
        assert_eq!(info.program, "");
        assert_eq!(info.session_id.as_deref(), Some("session-1"));
        assert_eq!(info.profile_id.as_deref(), Some("shell"));
        assert_eq!(info.title.as_deref(), Some("a title"));
        assert!(info.alive);
        assert_eq!(info.exit_code, None);
        assert!(info.started_at_ms > 1_600_000_000_000);

        assert_eq!(h.wait_for_exit(), Some(7));
        assert!(h.text().contains("CCPTY42"), "output was {:?}", h.text());

        // The record outlives the process, with the exit code and the output for replay.
        let listed = h.host.list();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].alive);
        assert_eq!(listed[0].exit_code, Some(7));
        assert_eq!(h.host.live_count(), 0);
        let (snapshot, end_offset) = h.host.snapshot("p1").unwrap();
        assert_eq!(
            snapshot, h.output,
            "the snapshot is exactly what was emitted"
        );
        assert_eq!(end_offset, h.output.len() as u64);

        // Exactly one exit event, and no output after it.
        std::thread::sleep(Duration::from_millis(300));
        match h.rx.try_recv() {
            Ok((_, Event::Exit(_))) => panic!("a second exit event was emitted"),
            Ok((_, Event::Data(..))) => panic!("output was emitted after the exit event"),
            Err(_) => {}
        }

        h.host.forget("p1").unwrap();
        assert!(h.host.list().is_empty());
        assert!(h.host.snapshot("p1").is_err());
        h.host.forget("p1").unwrap();
    }

    #[test]
    fn writes_and_resizes_reach_a_running_process() {
        let mut h = Harness::new();
        // For every line of input, print the terminal's width; `q` ends it.
        h.spawn(shell(
            "p1",
            "[Console]::WriteLine('READY'); while ($true) { $l = [Console]::ReadLine(); \
             if ($l -eq 'q') { break }; \
             [Console]::WriteLine('W=' + [Console]::WindowWidth + ';') }",
            r#"echo READY; while read l; do [ "$l" = q ] && break; echo "W=$(stty size | cut -d' ' -f2);"; done"#,
        ))
        .unwrap();
        h.wait_for_output("READY");
        h.host.write("p1", b"\r").unwrap();
        h.wait_for_output("W=100;");

        // A resize is applied asynchronously by the console host, so ask until it shows —
        // every answer is a write that reached the process and a read that came back.
        h.host.resize("p1", 123, 41).unwrap();
        for _ in 0..100 {
            let answers = h.text().matches("W=").count();
            h.host.write("p1", b"\r").unwrap();
            h.pump_until("a width report", |h| {
                h.text().matches("W=").count() > answers
            });
            if h.text().contains("W=123;") {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(h.text().contains("W=123;"), "output was {:?}", h.text());

        h.host.write("p1", b"q\r").unwrap();
        assert_eq!(h.wait_for_exit(), Some(0));

        // Once it has exited there is nothing to write to or resize.
        assert!(h.host.write("p1", b"x").is_err());
        assert!(h.host.resize("p1", 80, 24).is_err());
        assert!(h.host.write("nope", b"x").is_err());
        assert!(h.host.resize("nope", 80, 24).is_err());
    }

    #[test]
    fn kill_ends_a_long_running_process_and_keeps_its_record() {
        let mut h = Harness::new();
        let request = || {
            shell(
                "p1",
                "[Console]::WriteLine('READY'); Start-Sleep -Seconds 600",
                "echo READY; sleep 600",
            )
        };
        h.spawn(request()).unwrap();
        h.wait_for_output("READY");
        assert_eq!(h.host.live_count(), 1);

        // The id is taken for as long as the record exists.
        let err = h.spawn(request()).unwrap_err();
        assert!(err.contains("already in use"), "{err}");
        // A live pty cannot be forgotten.
        assert!(h.host.forget("p1").is_err());
        assert_eq!(h.host.list().len(), 1);

        let started = Instant::now();
        h.host.kill("p1").unwrap();
        let code = h.wait_for_exit();
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "kill took {:?}",
            started.elapsed()
        );
        assert!(code.is_some());
        assert_ne!(code, Some(0), "a killed process does not exit cleanly");

        let listed = h.host.list();
        assert_eq!(listed.len(), 1, "the record stays until pty_forget");
        assert!(!listed[0].alive);
        assert_eq!(h.host.live_count(), 0);
        assert!(h.spawn(request()).is_err(), "still taken after exit");

        // Killing again is a no-op; an unknown id is an error.
        h.host.kill("p1").unwrap();
        assert!(h.host.kill("nope").is_err());

        h.host.forget("p1").unwrap();
        assert!(h.host.list().is_empty());
    }

    #[test]
    fn kill_all_ends_every_live_pty() {
        let mut h = Harness::new();
        for id in ["a", "b"] {
            h.spawn(shell(
                id,
                "[Console]::WriteLine('READY'); Start-Sleep -Seconds 600",
                "echo READY; sleep 600",
            ))
            .unwrap();
        }
        h.pump_until("both shells to start", |h| {
            h.text().matches("READY").count() >= 2
        });
        assert_eq!(h.host.live_count(), 2);

        h.host.kill_all();
        h.pump_until("both exit events", |h| h.exits.len() == 2);
        assert_eq!(h.host.live_count(), 0);
        assert_eq!(h.host.list().len(), 2);
    }

    /// Not every way out passes through `ExitRequested` first (macOS ending the app does not).
    #[test]
    fn the_exit_event_ends_every_live_pty_however_the_app_got_there() {
        let mut h = Harness::new();
        h.spawn(long_running("p1")).unwrap();
        h.wait_for_output("READY");
        crate::end_sessions_on_exit(&h.host, &tauri::RunEvent::Ready);
        assert_eq!(h.host.live_count(), 1);

        crate::end_sessions_on_exit(&h.host, &tauri::RunEvent::Exit);
        assert_eq!(h.host.live_count(), 0);
        h.wait_for_exit();
        // After the teardown that `ExitRequested` runs, it is one more call that does nothing.
        crate::end_sessions_on_exit(&h.host, &tauri::RunEvent::Exit);
    }

    #[test]
    fn a_missing_working_directory_is_an_error_not_a_panic() {
        let h = Harness::new();
        let mut req = shell("p1", "exit 0", "exit 0");
        req.cwd = tmp_dir("cwd")
            .join("does-not-exist")
            .to_string_lossy()
            .into_owned();
        let err = h.spawn(req).unwrap_err();
        assert!(err.contains("working directory does not exist"), "{err}");
        assert!(h.host.list().is_empty(), "a failed spawn leaves no record");

        // A file is not a directory either.
        let dir = tmp_dir("cwd-file");
        std::fs::write(dir.join("file.txt"), "x").unwrap();
        let mut req = shell("p1", "exit 0", "exit 0");
        req.cwd = dir.join("file.txt").to_string_lossy().into_owned();
        assert!(h.spawn(req).is_err());
    }

    #[test]
    fn an_unknown_program_and_an_empty_id_are_errors() {
        let h = Harness::new();
        let mut req = shell("p1", "exit 0", "exit 0");
        req.program = "cc-no-such-program-anywhere".into();
        let err = h.spawn(req).unwrap_err();
        assert!(err.contains("program not found"), "{err}");

        let mut req = shell("  ", "exit 0", "exit 0");
        req.pty_id = "  ".into();
        assert!(h.spawn(req).is_err());
        assert!(h.host.list().is_empty());
    }

    #[test]
    fn the_request_environment_reaches_the_process_over_the_defaults() {
        let mut h = Harness::new();
        let mut req = shell(
            "p1",
            "[Console]::WriteLine('E=' + $env:TERM + '|' + $env:COLORTERM + '|' + $env:CC_TEST_VAR + ';')",
            r#"echo "E=$TERM|$COLORTERM|$CC_TEST_VAR;""#,
        );
        req.env.get_or_insert_with(HashMap::new).extend([
            ("COLORTERM".to_owned(), "24bit".to_owned()),
            ("CC_TEST_VAR".to_owned(), "from request".to_owned()),
        ]);
        h.spawn(req).unwrap();
        assert_eq!(h.wait_for_exit(), Some(0));
        assert!(
            h.text().contains("E=xterm-256color|24bit|from request;"),
            "output was {:?}",
            h.text()
        );
    }

    /// The case that matters most on Windows: `claude` is `claude.cmd`, an npm shim. It must be
    /// found through `PATH` + `PATHEXT`, started through `cmd.exe`, and get its arguments intact
    /// even with spaces in the shim's path and in the arguments.
    #[cfg(windows)]
    #[test]
    fn a_cmd_shim_on_path_is_launched_with_its_arguments_intact() {
        let dir = tmp_dir("shim");
        std::fs::write(
            dir.join("cc-shim-test.cmd"),
            "@echo off\r\necho [%1][%2][%3]\r\nexit /b 5\r\n",
        )
        .unwrap();
        // The extensionless file npm leaves next to the shim must be ignored.
        std::fs::write(dir.join("cc-shim-test"), "#!/bin/sh\nexit 9\n").unwrap();

        let mut h = Harness::new();
        let mut req = shell("p1", "", "");
        req.program = "cc-shim-test".into();
        req.args = vec!["a b".into(), "c&d".into(), "50%PATH%".into()];
        req.cwd = dir.to_string_lossy().into_owned();
        let path = std::env::var("PATH").unwrap_or_default();
        req.env = Some(HashMap::from([(
            "Path".to_owned(),
            format!("{};{path}", dir.display()),
        )]));
        h.spawn(req).unwrap();

        assert_eq!(h.wait_for_exit(), Some(5));
        assert!(
            h.text().contains(r#"["a b"]["c&d"]["50%PATH%"]"#),
            "output was {:?}",
            h.text()
        );
    }

    /// Killing a pty whose direct child is `cmd.exe` running a shim must also end the program
    /// the shim started — otherwise every killed `claude` session leaks a process.
    #[cfg(windows)]
    #[test]
    fn kill_ends_the_process_tree_behind_a_cmd_shim() {
        let dir = tmp_dir("tree");
        let shim = dir.join("cc-tree-test.cmd");
        std::fs::write(
            &shim,
            "@echo off\r\npowershell.exe -NoLogo -NoProfile -Command \
             \"[Console]::WriteLine('PID=' + $PID + ';'); Start-Sleep -Seconds 600\"\r\n",
        )
        .unwrap();

        let mut h = Harness::new();
        let mut req = shell("p1", "", "");
        req.program = shim.to_string_lossy().into_owned();
        req.args = vec![];
        h.spawn(req).unwrap();
        h.pump_until("the grandchild's pid", |h| {
            h.text()
                .split("PID=")
                .nth(1)
                .is_some_and(|rest| rest.contains(';'))
        });
        let text = h.text();
        let pid: u32 = text
            .split("PID=")
            .nth(1)
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert!(process_exists(pid), "the grandchild should be running");

        h.host.kill("p1").unwrap();
        h.wait_for_exit();
        let deadline = Instant::now() + Duration::from_secs(10);
        while process_exists(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!process_exists(pid), "the grandchild survived the kill");
    }

    #[cfg(windows)]
    fn process_exists(pid: u32) -> bool {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }

    /// Launches the `claude` on this machine's PATH exactly as the default profile does, and
    /// prints how it was resolved. Not part of the normal run (it needs Claude Code installed):
    /// `cargo test real_claude -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs the Claude Code CLI on PATH"]
    fn real_claude_cli_launches_in_a_pty() {
        let cwd = std::env::temp_dir();
        let path = std::env::var("PATH").unwrap_or_default();
        let pathext = std::env::var("PATHEXT").ok();
        let launch = resolve::plan_launch(
            "claude",
            &["--version".to_owned()],
            &resolve::SearchEnv {
                windows: cfg!(windows),
                path: Some(&path),
                pathext: pathext.as_deref(),
                home: None,
                cwd: &cwd,
                is_file: &resolve::is_launchable,
            },
            None,
            std::env::var("ComSpec").ok().as_deref(),
        )
        .unwrap();
        println!("program  {}", launch.program.display());
        println!("args     {:?}", launch.args);
        println!("env      {:?}", launch.env);

        let mut h = Harness::new();
        let mut req = shell("p1", "", "");
        req.program = "claude".into();
        req.args = vec!["--version".into()];
        h.spawn(req).unwrap();
        let code = h.wait_for_exit();
        println!("exit     {code:?}");
        println!("output   {:?}", h.text());
        assert_eq!(code, Some(0));
        assert!(
            h.text().contains("Claude Code"),
            "output was {:?}",
            h.text()
        );
    }

    #[test]
    fn the_opening_cursor_query_is_taken_out_of_the_stream() {
        let mut first = b"\x1b[6n".to_vec();
        assert!(take_cursor_query(&mut first));
        assert!(first.is_empty());

        let mut first = b"\x1b[6n\x1b[?25hhello".to_vec();
        assert!(take_cursor_query(&mut first));
        assert_eq!(first, b"\x1b[?25hhello");

        // Only at the very start: a query later in the stream belongs to the application.
        for untouched in [&b"hello\x1b[6n"[..], b"\x1b[6", b"", b"\x1b[?25h"] {
            let mut bytes = untouched.to_vec();
            assert!(!take_cursor_query(&mut bytes));
            assert_eq!(bytes, untouched);
        }
    }

    /// Nothing in these tests plays the terminal emulator, so on Windows every one of them
    /// depends on the host answering the pseudoconsole's opening question. This one says so:
    /// the session runs to completion with no reply from outside, and the question never
    /// reaches the output.
    #[test]
    fn a_session_does_not_wait_for_a_terminal_to_be_attached() {
        let mut h = Harness::new();
        h.spawn(shell(
            "p1",
            "[Console]::WriteLine('UNATTENDED')",
            "echo UNATTENDED",
        ))
        .unwrap();
        let started = Instant::now();
        assert_eq!(h.wait_for_exit(), Some(0));
        assert!(started.elapsed() < Duration::from_secs(30));
        assert!(h.text().contains("UNATTENDED"));
        assert!(!h.output.windows(4).any(|w| w == CURSOR_QUERY));
    }

    #[test]
    fn the_ring_buffer_keeps_only_the_newest_bytes() {
        let mut ring = RingBuffer::new(8);
        ring.push(b"abc");
        assert_eq!(ring.to_vec(), b"abc");
        ring.push(b"defgh");
        assert_eq!(ring.to_vec(), b"abcdefgh");
        ring.push(b"ij");
        assert_eq!(ring.to_vec(), b"cdefghij", "the oldest bytes fall out");
        ring.push(b"0123456789ABCDEF");
        assert_eq!(
            ring.to_vec(),
            b"89ABCDEF",
            "a push larger than the ring keeps its tail"
        );
        ring.push(b"");
        assert_eq!(ring.len(), 8);

        // At the real size: 3 MiB in uneven chunks leaves exactly the last 1 MiB.
        let mut ring = RingBuffer::new(RING_BYTES);
        let stream: Vec<u8> = (0..3 * RING_BYTES).map(|i| (i % 251) as u8).collect();
        for chunk in stream.chunks(7001) {
            ring.push(chunk);
            assert!(ring.len() <= RING_BYTES);
        }
        assert_eq!(ring.len(), RING_BYTES);
        assert_eq!(ring.to_vec(), &stream[2 * RING_BYTES..]);
    }

    #[test]
    fn a_flood_of_output_arrives_whole_and_the_snapshot_stays_capped() {
        let mut h = Harness::new();
        // ~2.4 MiB of output: more than the ring holds, in far more than one batch.
        h.spawn(shell(
            "p1",
            "$line = 'x' * 120; 1..20000 | ForEach-Object { [Console]::WriteLine($line) }; \
             [Console]::WriteLine('FLOOD-' + 'END')",
            "i=0; line=$(printf 'x%.0s' $(seq 120)); while [ $i -lt 20000 ]; do echo $line; \
             i=$((i+1)); done; echo FLOOD-END",
        ))
        .unwrap();
        assert_eq!(h.wait_for_exit(), Some(0));
        assert!(
            h.text().contains("FLOOD-END"),
            "the end of the output was lost"
        );
        // A Windows pseudoconsole re-renders rather than relays, so the exact size is its
        // business; what matters is that it is more than the ring can hold.
        assert!(h.output.len() > RING_BYTES, "got {} bytes", h.output.len());

        let (snapshot, end_offset) = h.host.snapshot("p1").unwrap();
        assert_eq!(end_offset, h.output.len() as u64, "counts what fell out");
        assert_eq!(snapshot.len(), RING_BYTES);
        assert_eq!(snapshot, &h.output[h.output.len() - RING_BYTES..]);
    }

    /// A start that announces itself and then waits to be told to go on, as `is_dir` on an
    /// unreachable network folder does for twenty seconds.
    struct SlowStart {
        entered: mpsc::Receiver<()>,
        release: mpsc::Sender<()>,
        /// The record the start produced, once it has.
        started: mpsc::Receiver<Arc<PtyRecord>>,
        result: mpsc::Receiver<Result<PtyInfo, String>>,
    }

    impl SlowStart {
        /// Begin spawning `req` on another thread, and return once it is inside the start.
        fn begin(h: &Harness, req: PtySpawnRequest) -> Self {
            let (entered_tx, entered) = mpsc::channel();
            let (release, release_rx) = mpsc::channel();
            let (started_tx, started) = mpsc::channel();
            let (result_tx, result) = mpsc::channel();
            let (host, events) = (Arc::clone(&h.host), Arc::clone(&h.events));
            std::thread::spawn(move || {
                let info = host.spawn_with(req, &*Arc::clone(&events), |req| {
                    entered_tx.send(()).unwrap();
                    // An error here is the test having failed: let the thread go.
                    release_rx
                        .recv()
                        .map_err(|_| "start abandoned".to_owned())?;
                    let record = start(req, events)?;
                    let _ = started_tx.send(Arc::clone(&record));
                    Ok(record)
                });
                let _ = result_tx.send(info);
            });
            let slow = Self {
                entered,
                release,
                started,
                result,
            };
            slow.entered.recv_timeout(PATIENCE).unwrap();
            slow
        }

        fn finish(&self) -> Result<PtyInfo, String> {
            self.release.send(()).unwrap();
            self.result.recv_timeout(PATIENCE).unwrap()
        }
    }

    /// Run `work` on another thread; fail if it does not return promptly.
    fn promptly<T: Send + 'static>(what: &str, work: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || tx.send(work()));
        rx.recv_timeout(PATIENCE)
            .unwrap_or_else(|_| panic!("{what} was blocked"))
    }

    fn long_running(pty_id: &str) -> PtySpawnRequest {
        shell(
            pty_id,
            "[Console]::WriteLine('READY'); Start-Sleep -Seconds 600",
            "echo READY; sleep 600",
        )
    }

    #[test]
    fn a_start_that_hangs_blocks_no_other_pty() {
        let mut h = Harness::new();
        h.spawn(shell(
            "other",
            "[Console]::WriteLine('READY'); [Console]::ReadLine(); exit 0",
            "echo READY; read l; exit 0",
        ))
        .unwrap();
        h.wait_for_output("READY");
        let slow = SlowStart::begin(&h, shell("slow", "exit 3", "exit 3"));

        let host = Arc::clone(&h.host);
        let (listed, live) = promptly("the host", move || {
            host.resize("other", 90, 20).unwrap();
            host.snapshot("other").unwrap();
            host.forget("never-existed").unwrap();
            let seen = (host.list(), host.live_count());
            host.write("other", b"\r").unwrap();
            seen
        });
        // The write arrived: the other shell read its line and went away.
        assert_eq!(h.wait_for_exit(), Some(0));

        // What is only being started is listed: a webview that has just been reloaded, and has
        // lost the spawn's answer, hears of it in no other way. And it is something closing
        // would end.
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].pty_id, "other");
        assert_eq!(listed[1].pty_id, "slow");
        assert_eq!(listed[1].session_id.as_deref(), Some("session-1"));
        assert_eq!(listed[1].title.as_deref(), Some("a title"));
        assert!(listed[1].alive);
        assert_eq!(live, 2);

        // Its id is taken, and it is not there to be used or forgotten.
        let err = h.spawn(shell("slow", "exit 0", "exit 0")).unwrap_err();
        assert!(err.contains("already in use"), "{err}");
        for result in [
            h.host.write("slow", b"x"),
            h.host.snapshot("slow").map(drop),
            h.host.forget("slow"),
        ] {
            let err = result.unwrap_err();
            assert!(err.contains("still starting"), "{err}");
        }

        assert_eq!(slow.finish().unwrap().pty_id, "slow");
        assert_eq!(h.host.list().len(), 2);
        h.pump_until("the second exit", |h| h.exits.len() == 2);
        assert_eq!(h.exits[1], Some(3));
        assert_eq!(h.host.live_count(), 0);
    }

    /// A webview that was told of a pty has to be told that it came to nothing: it is not the one
    /// that asked for the start, or no longer waits for the answer.
    #[test]
    fn a_start_that_was_listed_and_then_fails_is_announced_as_over() {
        let mut h = Harness::new();
        let slow = SlowStart::begin(&h, shell("p1", "exit 0", "exit 0"));
        assert_eq!(h.host.list().len(), 1);
        drop(slow.release);
        assert!(slow.result.recv_timeout(PATIENCE).unwrap().is_err());
        assert_eq!(h.wait_for_exit(), None);
        assert!(h.host.list().is_empty());
        h.host.forget("p1").unwrap();

        // Whoever asked for one that nobody listed has the error, and that is all there is to it.
        let slow = SlowStart::begin(&h, shell("p2", "exit 0", "exit 0"));
        drop(slow.release);
        assert!(slow.result.recv_timeout(PATIENCE).unwrap().is_err());
        assert!(h.rx.recv_timeout(Duration::from_millis(200)).is_err());

        // One that does start is over when its process is, and only then.
        let slow = SlowStart::begin(&h, shell("p3", "exit 3", "exit 3"));
        assert_eq!(h.host.list().len(), 1);
        slow.finish().unwrap();
        h.pump_until("the exit", |h| h.exits.len() == 2);
        assert_eq!(h.exits[1], Some(3));
        assert!(h.rx.recv_timeout(Duration::from_millis(200)).is_err());
    }

    /// The UI says what size its terminal is once, and not again until that changes.
    #[test]
    fn a_resize_during_a_start_reaches_the_process() {
        let mut h = Harness::new();
        let slow = SlowStart::begin(
            &h,
            shell(
                "p1",
                "[Console]::WriteLine('READY'); while ($true) { $l = [Console]::ReadLine(); \
                 [Console]::WriteLine('W=' + [Console]::WindowWidth + ';') }",
                r#"echo READY; while read l; do echo "W=$(stty size | cut -d' ' -f2);"; done"#,
            ),
        );
        h.host.resize("p1", 111, 30).unwrap();
        h.host.resize("p1", 123, 41).unwrap();
        slow.finish().unwrap();
        h.wait_for_output("READY");
        // As in `writes_and_resizes_reach_a_running_process`: it may take a moment to show.
        for _ in 0..40 {
            let answers = h.text().matches("W=").count();
            h.host.write("p1", b"\r").unwrap();
            h.pump_until("a width report", |h| {
                h.text().matches("W=").count() > answers
            });
            if h.text().contains("W=123;") {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(h.text().contains("W=123;"), "output was {:?}", h.text());
        h.host.kill("p1").unwrap();
    }

    #[test]
    fn a_start_that_fails_or_panics_frees_its_id() {
        let h = Harness::new();
        let request = || shell("p1", "exit 0", "exit 0");
        let err = h
            .host
            .spawn_with(request(), &*h.events, |_| Err("no such luck".to_owned()))
            .unwrap_err();
        assert_eq!(err, "no such luck");
        assert_eq!(h.host.live_count(), 0);

        let (host, events) = (Arc::clone(&h.host), Arc::clone(&h.events));
        let req = request();
        let panicked =
            std::thread::spawn(move || host.spawn_with(req, &*events, |_| panic!("boom")));
        assert!(panicked.join().is_err());
        assert_eq!(h.host.live_count(), 0);
        assert!(h.host.list().is_empty());

        // Killing it is now as unknown as it ever was, and the id can be used.
        assert!(h.host.kill("p1").is_err());
        h.spawn(request()).unwrap();
    }

    #[test]
    fn a_pty_killed_while_it_is_starting_ends_as_soon_as_it_has_started() {
        let mut h = Harness::new();
        let slow = SlowStart::begin(&h, long_running("p1"));
        let host = Arc::clone(&h.host);
        promptly("kill", move || host.kill("p1")).unwrap();
        slow.finish().unwrap();

        // As for any kill: one exit event, and the record stays until it is forgotten.
        assert_ne!(h.wait_for_exit(), Some(0));
        assert_eq!(h.host.live_count(), 0);
        assert_eq!(h.host.list().len(), 1);
        h.host.forget("p1").unwrap();

        // The request died with that start: the next user of the id is not killed for it.
        h.spawn(long_running("p1")).unwrap();
        assert_eq!(h.host.live_count(), 1);
        h.host.kill("p1").unwrap();
    }

    #[test]
    fn a_process_that_finishes_starting_during_shutdown_is_killed() {
        let mut h = Harness::new();
        h.spawn(long_running("running")).unwrap();
        let slow = SlowStart::begin(&h, long_running("slow"));

        // It waits a little for the start, but not for as long as it takes.
        let host = Arc::clone(&h.host);
        promptly("kill_all", move || host.kill_all());
        h.wait_for_exit();

        let err = slow.finish().unwrap_err();
        assert!(err.contains("shutting down"), "{err}");
        assert!(slow.started.try_recv().is_ok(), "it did start");
        h.pump_until("both exits", |h| h.exits.len() == 2);
        assert_eq!(h.host.list().len(), 1, "it leaves no record");

        // Nothing starts from here on, and shutting down again does nothing.
        let err = h.spawn(long_running("late")).unwrap_err();
        assert!(err.contains("shutting down"), "{err}");
        h.host.kill_all();
        assert_eq!(h.host.list().len(), 1);
    }

    /// The process must be dead before the app goes away: after that nobody is left to kill it.
    #[test]
    fn shutdown_gives_a_start_in_flight_time_to_finish() {
        let h = Harness::new();
        let slow = SlowStart::begin(&h, long_running("slow"));
        // This one never does finish, so it gets all the time there is.
        let began = Instant::now();
        h.host.kill_all();
        assert!(began.elapsed() >= KILL_GRACE);
        assert!(slow.finish().is_err());
    }

    /// The wait is for the process to be gone, not only for it to have started.
    #[test]
    fn shutdown_waits_for_the_end_of_a_start_that_finishes_in_time() {
        let h = Harness::new();
        let (entered_tx, entered) = mpsc::channel();
        let (host, events) = (Arc::clone(&h.host), Arc::clone(&h.events));
        let spawning = std::thread::spawn(move || {
            host.spawn_with(long_running("slow"), &*events, |_| {
                entered_tx.send(()).unwrap();
                while !host.ptys.lock().unwrap().shutting_down {
                    std::thread::sleep(Duration::from_millis(5));
                }
                // Started well within the time it has, with a process that takes all of
                // `KILL_GRACE` to end: this one never reports its exit.
                std::thread::sleep(KILL_GRACE / 4);
                Ok(bare_record("slow"))
            })
        });
        entered.recv_timeout(PATIENCE).unwrap();
        h.host.kill_all();
        assert!(
            h.host.ptys.lock().unwrap().starting.is_empty(),
            "the app would exit with the process still being ended"
        );
        assert!(spawning.join().unwrap().is_err());
    }

    /// The process can be over before the spawn has been answered. The answer must say so, since
    /// the exit event may have gone out already.
    #[test]
    fn a_spawn_reports_a_process_that_has_already_exited() {
        let mut h = Harness::new();
        let slow = SlowStart::begin(&h, shell("p1", "exit 7", "exit 7"));
        // Hold the spawn up, between the start and its record appearing, until the process is
        // over and announced.
        let host = Arc::clone(&h.host);
        let ptys = host.ptys.try_lock().expect("held during a start");
        slow.release.send(()).unwrap();
        assert_eq!(h.wait_for_exit(), Some(7));
        drop(ptys);

        let info = slow.result.recv_timeout(PATIENCE).unwrap().unwrap();
        assert!(!info.alive);
        assert_eq!(info.exit_code, Some(7));
    }

    /// Remembers what it was sent, taking its time over it.
    #[derive(Default)]
    struct SlowSink {
        chunks: Mutex<Vec<(u64, Vec<u8>)>>,
    }

    impl SlowSink {
        fn stream(&self) -> Vec<u8> {
            let chunks = self.chunks.lock().unwrap();
            chunks.iter().flat_map(|(_, bytes)| bytes.clone()).collect()
        }
    }

    impl PtyEvents for SlowSink {
        fn data(&self, _: &str, offset: u64, bytes: &[u8]) {
            std::thread::sleep(Duration::from_millis(5));
            self.chunks.lock().unwrap().push((offset, bytes.to_vec()));
        }
        fn exit(&self, _: &str, _: Option<i64>) {}
    }

    #[derive(Debug)]
    struct NoProcess;

    impl ChildKiller for NoProcess {
        fn kill(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(NoProcess)
        }
    }

    /// A record with no process behind it, for feeding the pump by hand.
    fn bare_record(pty_id: &str) -> Arc<PtyRecord> {
        Arc::new(PtyRecord {
            pty_id: pty_id.into(),
            cwd: String::new(),
            program: String::new(),
            args: vec![],
            session_id: None,
            profile_id: None,
            title: None,
            started_at_ms: 0,
            pid: None,
            state: Mutex::new(ExitState {
                alive: true,
                exit_code: None,
                left_behind: false,
            }),
            master: Mutex::new(None),
            writer: Mutex::new(None),
            killer: Mutex::new(Box::new(NoProcess)),
            ring: Mutex::new(RingBuffer::new(RING_BYTES)),
        })
    }

    /// The contract behind `endOffset`: whenever a snapshot is taken, it ends exactly at a point
    /// of the emitted stream, so a client that writes it and then drops everything below that
    /// point from the events loses nothing and repeats nothing.
    #[test]
    fn a_snapshot_and_the_events_after_it_make_up_the_whole_stream() {
        let h = Harness::new();
        let record = bare_record("p1");
        h.host
            .spawn_with(shell("p1", "", ""), &*h.events, |_| Ok(Arc::clone(&record)))
            .unwrap();

        let sink = Arc::new(SlowSink::default());
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(READ_QUEUE);
        let pump = {
            let (record, sink) = (Arc::clone(&record), Arc::clone(&sink));
            std::thread::spawn(move || pump_loop(rx, &record, sink.as_ref()))
        };
        // Enough to overflow the ring, in chunks of awkward sizes.
        let stream: Vec<u8> = (0..RING_BYTES + RING_BYTES / 2)
            .map(|i| (i % 251) as u8)
            .collect();
        let feeder = {
            let stream = stream.clone();
            std::thread::spawn(move || {
                if cfg!(windows) {
                    // Taken out of the stream, so it has no place in the offsets either.
                    tx.send(CURSOR_QUERY.to_vec()).unwrap();
                }
                for chunk in stream.chunks(7001) {
                    tx.send(chunk.to_vec()).unwrap();
                    std::thread::sleep(Duration::from_millis(1));
                }
            })
        };

        let mut snapshots = Vec::new();
        while !pump.is_finished() {
            let (bytes, end) = h.host.snapshot("p1").unwrap();
            // Read after the snapshot was taken: everything in it must be there already.
            let emitted = sink.stream().len() as u64;
            assert!(
                end <= emitted,
                "the snapshot ends at {end} but only {emitted} bytes have been emitted"
            );
            snapshots.push((bytes, end));
            std::thread::sleep(Duration::from_millis(1));
        }
        feeder.join().unwrap();
        pump.join().unwrap();
        assert!(snapshots.len() > 5, "snapshots were taken along the way");
        assert_eq!(sink.stream(), stream);

        let chunks = sink.chunks.lock().unwrap();
        for (snapshot, end) in snapshots {
            let mut seen = snapshot;
            let mut at = end;
            for (offset, bytes) in chunks.iter() {
                let skip = end.saturating_sub(*offset).min(bytes.len() as u64) as usize;
                let fresh = &bytes[skip..];
                if !fresh.is_empty() {
                    assert_eq!(*offset + skip as u64, at, "a gap or an overlap");
                    at += fresh.len() as u64;
                    seen.extend_from_slice(fresh);
                }
            }
            assert_eq!(at, stream.len() as u64);
            assert_eq!(seen, &stream[stream.len() - seen.len()..]);
        }
    }

    /// `cmd.exe` cannot have a UNC working directory: it says so and carries on in `C:\Windows`.
    /// An agent must not be let loose there. A `\\?\` path is the one such path every machine has.
    #[cfg(windows)]
    #[test]
    fn a_cmd_shim_is_not_started_in_a_unc_folder() {
        let dir = tmp_dir("unc");
        let shim = dir.join("cc-unc-test.cmd");
        std::fs::write(&shim, "@echo off\r\necho IN=%CD%;\r\n").unwrap();
        let verbatim = format!(r"\\?\{}", dir.display());

        let mut h = Harness::new();
        let mut req = shell("p1", "", "");
        req.program = shim.to_string_lossy().into_owned();
        req.args = vec![];
        req.cwd.clone_from(&verbatim);
        match h.spawn(req) {
            Ok(_) => {
                h.wait_for_exit();
                panic!("it ran: {:?}", h.text());
            }
            Err(err) => {
                assert!(err.contains(&verbatim), "which folder: {err}");
                assert!(err.contains("drive letter"), "what to do: {err}");
            }
        }
        assert!(h.host.list().is_empty());
    }

    #[cfg(unix)]
    fn process_exists(pid: u32) -> bool {
        // SAFETY: signal 0 only asks whether the process is there.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    /// The leader dies of SIGHUP at once; something it started that ignores SIGHUP does not.
    #[cfg(unix)]
    #[test]
    fn kill_ends_a_group_member_that_ignores_sighup() {
        let mut h = Harness::new();
        h.spawn(shell(
            "p1",
            "",
            r#"sh -c 'trap "" HUP; echo "PID=$$;"; sleep 600; :' & exec sleep 600"#,
        ))
        .unwrap();
        let pid = announced_pid(&mut h);
        assert!(process_exists(pid));

        h.host.kill("p1").unwrap();
        h.wait_for_exit();
        assert!(gone_soon(pid), "the group member survived the kill");
    }

    /// The pid that the process prints as `PID=…;`.
    #[cfg(unix)]
    fn announced_pid(h: &mut Harness) -> u32 {
        h.wait_for_output(";");
        let text = h.text();
        let rest = text.split("PID=").nth(1).unwrap();
        rest.split(';').next().unwrap().parse().unwrap()
    }

    #[cfg(unix)]
    fn gone_soon(pid: u32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_exists(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        !process_exists(pid)
    }

    /// A pty whose process has ended by itself, leaving behind something that ignores SIGHUP.
    #[cfg(unix)]
    fn with_a_member_left_behind() -> (Harness, u32) {
        let mut h = Harness::new();
        h.spawn(shell(
            "p1",
            "",
            r#"sh -c 'trap "" HUP; echo "PID=$$;"; sleep 600; :' & read l; exit 5"#,
        ))
        .unwrap();
        let pid = announced_pid(&mut h);
        h.host.write("p1", b"\r").unwrap();
        assert_eq!(h.wait_for_exit(), Some(5));
        assert!(process_exists(pid), "it is left behind");
        assert_eq!(h.host.live_count(), 0);
        (h, pid)
    }

    #[cfg(unix)]
    #[test]
    fn kill_ends_what_an_exited_process_left_in_its_group() {
        let (h, pid) = with_a_member_left_behind();
        h.host.kill("p1").unwrap();
        assert!(gone_soon(pid), "it survived the kill");
        // The process itself had been announced as over, and that stands.
        assert!(h.rx.recv_timeout(Duration::from_millis(200)).is_err());
        assert_eq!(h.host.list()[0].exit_code, Some(5));
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_ends_what_an_exited_process_left_in_its_group() {
        let (h, pid) = with_a_member_left_behind();
        h.host.kill_all();
        assert!(gone_soon(pid), "it survived the app");
    }

    #[test]
    fn terminal_dimensions_are_clamped() {
        assert_eq!(dimension(120.0, 80), 120);
        assert_eq!(dimension(120.9, 80), 120);
        assert_eq!(dimension(0.0, 80), 80);
        assert_eq!(dimension(-5.0, 80), 80);
        assert_eq!(dimension(f64::NAN, 24), 24);
        assert_eq!(dimension(1e9, 80), u16::MAX);
        assert_eq!(pty_size(0, 0).cols, 1);
        assert_eq!(pty_size(0, 0).rows, 1);
    }

    #[test]
    fn events_serialise_to_the_contract_shape() {
        let data = PtyDataEvent {
            pty_id: "p1",
            offset: 4096,
            data_b64: base64::engine::general_purpose::STANDARD.encode(b"hi"),
        };
        assert_eq!(
            serde_json::to_value(data).unwrap(),
            serde_json::json!({ "ptyId": "p1", "offset": 4096, "dataB64": "aGk=" })
        );
        let snapshot = PtySnapshot {
            data_b64: "aGk=".into(),
            end_offset: 4098,
        };
        assert_eq!(
            serde_json::to_value(snapshot).unwrap(),
            serde_json::json!({ "dataB64": "aGk=", "endOffset": 4098 })
        );
        let exit = PtyExitEvent {
            pty_id: "p1",
            exit_code: None,
        };
        assert_eq!(
            serde_json::to_value(exit).unwrap(),
            serde_json::json!({ "ptyId": "p1", "exitCode": null })
        );

        let req: PtySpawnRequest = serde_json::from_value(serde_json::json!({
            "ptyId": "p1", "cwd": "D:/x", "program": "claude",
            "args": ["--resume", "abc"], "cols": 120, "rows": 40,
        }))
        .unwrap();
        assert_eq!(req.env, None);
        assert_eq!(req.session_id, None);
        let req: PtySpawnRequest = serde_json::from_value(serde_json::json!({
            "ptyId": "p1", "cwd": "D:/x", "program": "", "args": [], "cols": 80, "rows": 24,
            "env": { "A": "b" }, "sessionId": null, "profileId": "claude", "title": null,
        }))
        .unwrap();
        assert_eq!(req.env.unwrap()["A"], "b");
        assert_eq!(req.profile_id.as_deref(), Some("claude"));

        let info = PtyInfo {
            pty_id: "p1".into(),
            cwd: "D:/x".into(),
            program: "claude".into(),
            args: vec![],
            session_id: None,
            profile_id: None,
            title: None,
            started_at_ms: 5,
            alive: true,
            exit_code: None,
        };
        let json = serde_json::to_value(info).unwrap();
        for key in [
            "ptyId",
            "cwd",
            "program",
            "args",
            "sessionId",
            "profileId",
            "title",
            "startedAtMs",
            "alive",
            "exitCode",
        ] {
            assert!(json.get(key).is_some(), "missing {key}");
        }
        assert_eq!(json.as_object().unwrap().len(), 10);
    }
}
