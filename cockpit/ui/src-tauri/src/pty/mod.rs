//! Terminals inside the app: each session's agent CLI runs in a pseudo-terminal owned here.
//!
//! [`PtyHost`] (Tauri-managed) holds one record per `ptyId`. A record outlives its process: when
//! the child exits the record stays, `alive: false`, until the UI calls `pty_forget` — so a tab
//! can keep showing the last screen and the exit code.
//!
//! Per pty there are four threads:
//!
//! - a **reader** that blocks on the pty and hands chunks to
//! - a **pump** that coalesces them (flush every [`FLUSH_INTERVAL`] or at [`FLUSH_BYTES`]),
//!   appends to the replay ring and emits `pty://data`;
//! - a **writer** that takes input from a bounded queue, so that a process that reads none of it
//!   holds nothing up but its own input; and
//! - a **waiter** that blocks on the child, then closes the pty and emits `pty://exit` once.
//!
//! The ring keeps the last [`RING_BYTES`] of raw output for `pty_snapshot`, so a reloaded
//! webview can repaint a terminal it has lost.
//!
//! The host knows nothing about Tauri: output and exit go to a [`PtyEvents`] sink, which is the
//! app handle in production and a channel in the tests.

pub mod resolve;

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::providers::LaunchSecrets;

pub const DATA_EVENT: &str = "pty://data";
pub const EXIT_EVENT: &str = "pty://exit";

/// Output is flushed to the UI this long after its first unsent byte…
const FLUSH_INTERVAL: Duration = Duration::from_millis(12);
/// …or as soon as this much has gathered.
const FLUSH_BYTES: usize = 32 * 1024;
/// Raw output retained per pty for `pty_snapshot`.
const RING_BYTES: usize = 1024 * 1024;
const READ_CHUNK: usize = 16 * 1024;
/// Chunks the reader may queue ahead of the pump before it stops reading (backpressure).
const READ_QUEUE: usize = 64;
/// Input a process may leave unread before more of it is refused.
const WRITE_QUEUE_BYTES: usize = 16 * 1024 * 1024;
/// What a queued write costs besides its bytes, so that the empty ones are bounded too.
const WRITE_OVERHEAD: usize = 64;
/// After the child exits: how long trailing output gets to arrive before the pty is closed…
const EXIT_SETTLE: Duration = Duration::from_millis(60);
/// …and how long the pump gets to drain after that, before `pty://exit` is sent regardless.
const EXIT_DRAIN: Duration = Duration::from_millis(1500);
/// How long a killed process tree gets to die before it is killed harder.
const KILL_GRACE: Duration = Duration::from_millis(800);
const SHUTTING_DOWN: &str = "Vantage is shutting down";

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
    /// MODEL PROVIDERS: for a profile that holds a key, whether to resume (its `resumeArgs`) or
    /// start new (`newArgs`). Such a start ignores `program`, `args` and `env`.
    #[serde(default)]
    pub resume: bool,
    /// MODEL PROVIDERS: for a profile that holds a key, the one trailing argument after its own.
    #[serde(default)]
    pub prompt: Option<String>,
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

/// Events are addressed to the page that hosts the terminals rather than broadcast, so no other
/// webview is ever a recipient of terminal output.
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
// Input queue
// ---------------------------------------------------------------------------------------------

/// Input on its way to a process: queued by anyone, in order, and written by the writer thread
/// alone. Nobody else ever waits for the process to read.
#[derive(Default)]
struct Outgoing {
    state: Mutex<OutgoingState>,
    changed: Condvar,
}

#[derive(Default)]
struct OutgoingState {
    queue: VecDeque<Vec<u8>>,
    /// What the queue and the write in progress cost.
    bytes: usize,
    closed: bool,
}

#[derive(Debug, PartialEq)]
enum Refused {
    Closed,
    Full,
}

impl Outgoing {
    /// All of `data`, or none of it.
    fn push(&self, data: &[u8]) -> Result<(), Refused> {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err(Refused::Closed);
        }
        let bytes = state.bytes + data.len() + WRITE_OVERHEAD;
        if bytes > WRITE_QUEUE_BYTES {
            return Err(Refused::Full);
        }
        state.bytes = bytes;
        state.queue.push_back(data.to_vec());
        drop(state);
        self.changed.notify_all();
        Ok(())
    }

    /// Wait for the next write; `None` once closed.
    fn next(&self) -> Option<Vec<u8>> {
        let mut state = self.state.lock().unwrap();
        loop {
            if state.closed {
                return None;
            }
            if let Some(data) = state.queue.pop_front() {
                return Some(data);
            }
            state = self.changed.wait(state).unwrap();
        }
    }

    /// What `next` returned has been dealt with.
    fn done(&self, data: &[u8]) {
        let mut state = self.state.lock().unwrap();
        state.bytes = state.bytes.saturating_sub(data.len() + WRITE_OVERHEAD);
    }

    /// Nothing more is accepted, and what has not been written never will be.
    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.queue = VecDeque::new();
        drop(state);
        self.changed.notify_all();
    }

    fn is_closed(&self) -> bool {
        self.state.lock().unwrap().closed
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
    outgoing: Arc<Outgoing>,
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
        self.spawn_keyed(req, LaunchSecrets::default(), events)
    }

    /// [`Self::spawn`], with `secrets` set last in the process's environment and the variables
    /// they name removed from it. They are never part of the request, its record or its info.
    pub fn spawn_keyed(
        &self,
        req: PtySpawnRequest,
        secrets: LaunchSecrets,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        self.spawn_with(req, &*Arc::clone(&events), |req| {
            start(req, &secrets, events)
        })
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

    /// Send keystrokes (or pasted text) to the process. Returns once they are queued, behind the
    /// writes before them: it may be long until the process reads them.
    pub fn write(&self, pty_id: &str, data: &[u8]) -> Result<(), String> {
        self.get(pty_id)?
            .outgoing
            .push(data)
            .map_err(|refused| match refused {
                Refused::Closed => format!("pty has exited: {pty_id}"),
                Refused::Full => format!("the process does not read its input: {pty_id}"),
            })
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

    /// The process of every pty that is running, and the pty's id.
    pub fn live_pids(&self) -> Vec<(u32, String)> {
        let ptys = self.ptys.lock().unwrap();
        ptys.records
            .values()
            .filter(|r| r.is_alive())
            .filter_map(|r| Some((r.pid?, r.pty_id.clone())))
            .collect()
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

#[cfg(windows)]
fn system_dir() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    let mut buf = [0u16; 260];
    // SAFETY: the buffer is as long as the call is told.
    let len = unsafe {
        windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW(
            buf.as_mut_ptr(),
            buf.len() as u32,
        )
    } as usize;
    // Longer than the buffer: the length it would have had to be.
    let dir = buf.get(..len).filter(|dir| !dir.is_empty())?;
    Some(std::ffi::OsString::from_wide(dir).into())
}

#[cfg(not(windows))]
fn system_dir() -> Option<PathBuf> {
    None
}

/// Whether a terminal's shell is a login shell. On macOS terminals open one: it is what reads
/// `~/.zprofile`, where Homebrew puts itself on `PATH`, which a desktop app's own does not have.
/// Elsewhere the desktop session has read the profile already.
const LOGIN_SHELL: bool = cfg!(target_os = "macos");

/// The command for `launch`; as a login shell, one whose name starts with a `-`. Every shell knows
/// that, where not every one has a flag for it.
fn command_for(launch: &resolve::Launch, login: bool) -> CommandBuilder {
    if login {
        let mut command = CommandBuilder::new_default_prog();
        command.env("SHELL", &launch.program);
        return command;
    }
    let mut command = CommandBuilder::new(&launch.program);
    command.args(&launch.args);
    command
}

/// `path` with `dirs` after what is on it, which stays as it is, whatever bytes it is made of.
fn path_with(path: Option<OsString>, dirs: &[String]) -> OsString {
    let mut path = path.unwrap_or_default();
    for dir in dirs {
        if !path.is_empty() {
            path.push(":");
        }
        path.push(dir);
    }
    path
}

/// Open a pty, start the process in it and start its threads.
fn start(
    req: &PtySpawnRequest,
    secrets: &LaunchSecrets,
    events: Arc<dyn PtyEvents>,
) -> Result<Arc<PtyRecord>, String> {
    let cwd = resolve_cwd(&req.cwd)?;
    let request_env = req.env.clone().unwrap_or_default();

    // The environment the child will see: the request's variables over this process's.
    let lookup_os = |name: &str| -> Option<OsString> {
        request_env
            .iter()
            .find(|(key, _)| {
                if cfg!(windows) {
                    key.eq_ignore_ascii_case(name)
                } else {
                    key.as_str() == name
                }
            })
            .map(|(_, value)| value.into())
            .or_else(|| std::env::var_os(name))
    };
    let lookup = |name: &str| lookup_os(name).map(|v| v.to_string_lossy().into_owned());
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
            system_dir: system_dir().as_deref(),
            cwd: &cwd,
            is_file: &resolve::is_launchable,
        },
        shell.as_deref(),
        comspec.as_deref(),
    )?;

    let login = LOGIN_SHELL && req.program.is_empty() && req.args.is_empty();
    let mut command = command_for(&launch, login);
    command.cwd(&cwd);
    // What xterm.js is; the request may say otherwise.
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // `cmd.exe` and `CreateProcess` look for a bare name in the working directory before `PATH`,
    // and that directory is a repository: its `node.cmd` would be what an npm shim runs as `node`,
    // before the agent or its trust prompt is. This says not to look there; it is inherited, so a
    // script in the working directory is `.\x` to the agent's own `cmd.exe` too. Not for a plain
    // terminal, whichever shell it is, where what is run is what the operator types.
    if cfg!(windows) && !req.program.is_empty() && !resolve::is_plain_terminal(&launch) {
        command.env("NoDefaultCurrentDirectoryInExePath", "1");
    }
    for (key, value) in &request_env {
        command.env(key, value);
    }
    for (key, value) in &launch.env {
        command.env(key, value);
    }
    if !launch.path_dirs.is_empty() {
        command.env("PATH", path_with(lookup_os("PATH"), &launch.path_dirs));
    }
    // MODEL PROVIDERS: last, so nothing above outranks a key or sends it elsewhere.
    for name in &secrets.remove {
        command.env_remove(name);
    }
    for (key, value) in secrets.set.iter() {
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

    let (reader, writer, wait_writable) = match terminal_io::attach(pair.master.as_ref()) {
        Ok(io) => io,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("cannot attach to the pty: {e}"));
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
        outgoing: Arc::default(),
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
        let outgoing = Arc::clone(&record.outgoing);
        std::thread::Builder::new()
            .name(format!("pty-write-{}", req.pty_id))
            .spawn(move || write_loop(writer, &outgoing, wait_writable))?;
        Ok(())
    })();
    if let Err(e) = spawned {
        record.outgoing.close();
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
        record.outgoing.close();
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

/// Writer thread: one queued write after the other. `wait_writable` waits, for a short while, for
/// a pty that has taken all it can for now.
fn write_loop(mut writer: impl Write, outgoing: &Outgoing, wait_writable: impl Fn()) {
    while let Some(data) = outgoing.next() {
        let mut rest = &data[..];
        while !rest.is_empty() && !outgoing.is_closed() {
            match writer.write(rest) {
                Ok(0) => break,
                Ok(n) => rest = &rest[n..],
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => wait_writable(),
                // Nobody has the terminal open. Somebody may yet.
                Err(e) => {
                    log::debug!("write to pty failed: {e}");
                    break;
                }
            }
        }
        let _ = writer.flush();
        outgoing.done(&data);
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
            let _ = record.outgoing.push(CURSOR_AT_HOME);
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
    // Only now, so that a pseudoconsole still has its input when it is closed. The writer is told
    // and not waited for. It is not stuck in a write for long: on Unix it makes none that waits,
    // and on Windows closing the pseudoconsole has ended it.
    record.outgoing.close();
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

/// Both ends of a pty's I/O: its output, its input, and how to wait for room for more input.
type TerminalIo = (
    Box<dyn Read + Send>,
    Box<dyn Write + Send>,
    Box<dyn Fn() + Send>,
);

#[cfg(windows)]
mod terminal_io {
    use portable_pty::MasterPty;

    /// Writes wait for the console host, which reads whether or not the process does.
    pub fn attach(master: &dyn MasterPty) -> Result<super::TerminalIo, String> {
        let error = |e| format!("{e:#}");
        Ok((
            master.try_clone_reader().map_err(error)?,
            master.take_writer().map_err(error)?,
            Box::new(|| {}),
        ))
    }
}

/// A blocking write to a pty nobody reads never returns on Linux: not when the process is killed,
/// not when the pty is closed. So the master is put in non-blocking mode. That is a property of
/// what the reader and the writer have in common, so both of them wait for it to be ready.
#[cfg(unix)]
mod terminal_io {
    use std::fs::File;
    use std::io::{Error, ErrorKind, Read, Result as IoResult};
    use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd, RawFd};
    use std::time::Duration;

    use portable_pty::MasterPty;

    /// How long a blocked writer waits before it looks whether it is still wanted.
    const WRITABLE_WAIT: Duration = Duration::from_millis(50);
    /// How long to wait for a pty that is neither ready nor about to be.
    const NOT_READY_WAIT: Duration = Duration::from_millis(10);

    pub fn attach(master: &dyn MasterPty) -> Result<super::TerminalIo, String> {
        let error = |e: Error| e.to_string();
        let fd = master.as_raw_fd().ok_or("the pty has no descriptor")?;
        set_nonblocking(fd).map_err(error)?;
        // SAFETY: `master` keeps the descriptor open for this call.
        let fd = unsafe { BorrowedFd::borrow_raw(fd) };
        let reader = MasterReader(File::from(fd.try_clone_to_owned().map_err(error)?));
        let room: OwnedFd = fd.try_clone_to_owned().map_err(error)?;
        // Not just another duplicate: it tells the process that its input has ended when dropped.
        let writer = master.take_writer().map_err(|e| format!("{e:#}"))?;
        let wait_writable = move || {
            if !wait_ready(room.as_raw_fd(), true, Some(WRITABLE_WAIT)) {
                std::thread::sleep(NOT_READY_WAIT);
            }
        };
        Ok((Box::new(reader), writer, Box::new(wait_writable)))
    }

    struct MasterReader(File);

    impl Read for MasterReader {
        fn read(&mut self, buf: &mut [u8]) -> IoResult<usize> {
            loop {
                match self.0.read(buf) {
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {
                        if !wait_ready(self.0.as_raw_fd(), false, None) {
                            std::thread::sleep(NOT_READY_WAIT);
                        }
                    }
                    result => return result,
                }
            }
        }
    }

    fn set_nonblocking(fd: RawFd) -> IoResult<()> {
        // SAFETY: plain integers in and out; a bad descriptor is an error.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags == -1 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 {
                return Err(Error::last_os_error());
            }
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    fn wait_ready(fd: RawFd, for_writing: bool, timeout: Option<Duration>) -> bool {
        let events = if for_writing {
            libc::POLLOUT
        } else {
            libc::POLLIN
        };
        let mut poll = libc::pollfd {
            fd,
            events,
            revents: 0,
        };
        let timeout_ms = timeout.map_or(-1, |t| t.as_millis() as libc::c_int);
        // SAFETY: one `pollfd`, which outlives the call.
        let ready = unsafe { libc::poll(&mut poll, 1, timeout_ms) };
        ready > 0 && poll.revents & events != 0
    }

    /// `poll` does not support terminals on macOS.
    #[cfg(target_os = "macos")]
    fn wait_ready(fd: RawFd, for_writing: bool, timeout: Option<Duration>) -> bool {
        if usize::try_from(fd).map_or(true, |fd| fd >= libc::FD_SETSIZE) {
            return false;
        }
        // SAFETY: the set is plain data with room for `fd`, and everything pointed to outlives
        // the call.
        unsafe {
            let mut set: libc::fd_set = std::mem::zeroed();
            libc::FD_SET(fd, &mut set);
            let set: *mut libc::fd_set = &mut set;
            let none = std::ptr::null_mut();
            let (reads, writes) = if for_writing {
                (none, set)
            } else {
                (set, none)
            };
            let mut time = timeout.map(|t| libc::timeval {
                tv_sec: t.as_secs() as libc::time_t,
                tv_usec: t.subsec_micros() as libc::suseconds_t,
            });
            let time = time.as_mut().map_or(std::ptr::null_mut(), |t| t as *mut _);
            libc::select(fd + 1, reads, writes, std::ptr::null_mut(), time) > 0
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
    /// there is nothing to find the rest by: a process whose parent had ended before. If it is
    /// on the pseudoconsole it ends when that is closed; if it has left that too, it lives on.
    pub fn tree_remains(_pid: u32) -> bool {
        false
    }

    pub fn is_leaderless(_pid: u32) -> bool {
        false
    }
}

/// The pty's child called `setsid`, so its pid is also its process group and its session. The
/// group has everything it started that did not move itself elsewhere. An interactive shell does
/// move its jobs, each to a group of its own, foreground and background alike, but they stay in
/// the session, and what is in the session ends with it: `nohup` and `disown` keep a job from being
/// told, not from being ended. What has left the session is out of reach, and is meant to be: a
/// daemon, `setsid`, a `tmux` server. So is what another user runs (`sudo`), and, if this app is
/// killed itself, whatever ignores the SIGHUP that the kernel then sends for it.
#[cfg(unix)]
mod platform {
    /// SIGHUP is what closing a terminal sends, and lets an agent CLI flush its transcript. Once:
    /// a second one may mean "now". So an interactive shell that is there is left to pass it on to
    /// its jobs, as they do. The kernel tells whatever is in the foreground when the shell dies, and
    /// nothing here can keep it from that: only the session itself may say what is in the
    /// foreground. It is a second time for the job of a shell that has passed the signal on and not
    /// taken the terminal back (bash 5.3), as it is when a terminal is closed. What is in another
    /// group and is told by neither is only ended.
    pub fn terminate_trees(pids: &[u32]) {
        for pid in pids {
            // Asked first: it may be gone as soon as it is told.
            let leader_exists = process_exists(*pid);
            signal_group(*pid, libc::SIGHUP);
            if !leader_exists {
                signal_session(*pid, libc::SIGHUP, |group| group != *pid as libc::pid_t);
            }
        }
    }

    pub fn force_kill_tree(pid: u32) {
        signal_group(pid, libc::SIGKILL);
        // Again for what was started while the last look was taken.
        for _ in 0..3 {
            if !signal_session(pid, libc::SIGKILL, |_| true) {
                break;
            }
        }
    }

    /// Whether the process group or session still has anyone in it, its leader or not. While it
    /// has, its number is not given to another process, group or session.
    pub fn tree_remains(pid: u32) -> bool {
        signal_group(pid, 0) || signal_session(pid, 0, |_| true)
    }

    /// Whether the process group or session has someone in it, but no longer the process it is
    /// named after. A number that has been given out again since belongs to a new process, so a
    /// stranger's is not mistaken for this one for as long as its leader is there.
    pub fn is_leaderless(pid: u32) -> bool {
        tree_remains(pid) && !process_exists(pid)
    }

    /// Signal those in the session whose process group is `wanted`. False when there are none.
    fn signal_session(pid: u32, signal: libc::c_int, wanted: impl Fn(libc::pid_t) -> bool) -> bool {
        let Ok(session) = libc::pid_t::try_from(pid) else {
            return false;
        };
        if session <= 1 {
            return false;
        }
        let mut found = false;
        for member in all_pids() {
            // SAFETY: these take and return plain integers.
            unsafe {
                // Asked of each just before it is signalled, not of all first.
                if libc::getsid(member) == session && wanted(libc::getpgid(member)) {
                    found |= signal == 0 || libc::kill(member, signal) == 0;
                    if signal == 0 {
                        break;
                    }
                }
            }
        }
        found
    }

    #[cfg(target_os = "linux")]
    fn all_pids() -> Vec<libc::pid_t> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
            .filter(|pid| *pid > 1)
            .collect()
    }

    #[cfg(target_os = "macos")]
    fn all_pids() -> Vec<libc::pid_t> {
        // SAFETY: asked with no buffer it says how many there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // And some that are started meanwhile.
        let mut pids: Vec<libc::pid_t> = vec![0; usize::try_from(count).unwrap_or(0) + 128];
        let size = std::mem::size_of_val(&pids[..]) as libc::c_int;
        // SAFETY: `pids` is `size` bytes and outlives the call.
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
        pids.truncate(usize::try_from(count).unwrap_or(0));
        pids.retain(|pid| *pid > 1);
        pids
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn all_pids() -> Vec<libc::pid_t> {
        Vec::new()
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

/// MODEL PROVIDERS: a request for a profile that holds a key, rebuilt from the saved profile:
/// its program, arguments and environment, never the request's. `None` for any other start.
fn keyed_request(
    app: &AppHandle,
    req: &mut PtySpawnRequest,
) -> Result<Option<(LaunchSecrets, crate::config::LaunchProfile)>, String> {
    use tauri::Manager;
    let Some(profile_id) = req.profile_id.as_deref() else {
        return Ok(None);
    };
    // A plain terminal starts with nothing resolved, whatever profile it names.
    if req.program.is_empty() && req.args.is_empty() {
        return Ok(None);
    }
    let store = app.state::<crate::config::ConfigStore>();
    let config = crate::config::load(app, &store).map_err(|_| {
        "The settings file cannot be read, so Vantage cannot tell which keys this profile needs."
            .to_owned()
    })?;
    let Some(profile) = config
        .profiles
        .iter()
        .find(|p| p.id == profile_id && crate::providers::is_keyed(p))
    else {
        return Ok(None);
    };
    let providers = app.state::<Arc<crate::providers::Providers>>();
    let keyed = crate::providers::keyed_terminal_here(
        profile,
        &crate::providers::TerminalAsk {
            resume: req.resume,
            session_id: req.session_id.as_deref(),
            cwd: &req.cwd,
            prompt: req.prompt.as_deref(),
        },
        &*providers.keys,
    )?;
    req.program = keyed.program;
    req.args = keyed.args;
    req.env = Some(keyed.env);
    Ok(Some((keyed.secrets, profile.clone())))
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
        match keyed_request(&keys_from, &mut req)? {
            Some((secrets, profile)) => {
                let cwd = req.cwd.clone();
                let info = spawner.spawn_keyed(req, secrets, events)?;
                // After the start: the folder has been checked and reached by then.
                if !cwd.is_empty() {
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
            resume: false,
            prompt: None,
        }
    }

    #[test]
    fn the_platform_shell_runs_and_its_output_and_exit_code_arrive() {
        let mut h = Harness::new();
        // The marker is computed, so it can only come from the command having run. It waits for a
        // line first, so as not to be over before the spawn is answered.
        let info = h
            .spawn(shell(
                "p1",
                "$null = [Console]::ReadLine(); [Console]::WriteLine('CCPTY' + (40 + 2)); exit 7",
                "read l; echo CCPTY$((40 + 2)); exit 7",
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

        h.host.write("p1", b"\r").unwrap();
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

    /// MODEL PROVIDERS: a keyed start's variables reach the process last, over the request's,
    /// and what they replace is gone; none of it is in the pty's info.
    #[test]
    fn a_keyed_starts_secrets_reach_the_process_and_not_its_info() {
        const CANARY: &str = "sk-ant-FAKE-pty-canary-42";
        let mut h = Harness::new();
        let mut req = shell(
            "p1",
            "[Console]::WriteLine('K=' + $env:ANTHROPIC_AUTH_TOKEN + '|' + $env:CLAUDE_CODE_SUBPROCESS_ENV_SCRUB + '|' + $env:ANTHROPIC_BASE_URL + '|' + $env:CC_PLAIN + ';')",
            r#"echo "K=$ANTHROPIC_AUTH_TOKEN|$CLAUDE_CODE_SUBPROCESS_ENV_SCRUB|$ANTHROPIC_BASE_URL|$CC_PLAIN;""#,
        );
        req.env.get_or_insert_with(HashMap::new).extend([
            (
                "ANTHROPIC_BASE_URL".to_owned(),
                "https://elsewhere.example".to_owned(),
            ),
            (
                "ANTHROPIC_AUTH_TOKEN".to_owned(),
                "from the request".to_owned(),
            ),
            ("CC_PLAIN".to_owned(), "plain".to_owned()),
        ]);
        let mut set = crate::providers::RedactedEnv::default();
        set.insert("ANTHROPIC_AUTH_TOKEN", CANARY);
        set.insert(crate::providers::SCRUB, "1");
        let secrets = LaunchSecrets {
            remove: vec!["ANTHROPIC_BASE_URL".into()],
            set,
        };
        let info = h
            .host
            .spawn_keyed(req, secrets, Arc::clone(&h.events))
            .unwrap();
        assert_eq!(h.wait_for_exit(), Some(0));
        assert!(
            h.text().contains(&format!("K={CANARY}|1||plain;")),
            "output was {:?}",
            h.text()
        );
        let shown = format!(
            "{} {:?} {:?}",
            serde_json::to_string(&info).unwrap(),
            info,
            h.host.list()
        );
        assert!(!shown.contains(CANARY), "{shown}");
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
                system_dir: system_dir().as_deref(),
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
                    let record = start(req, &LaunchSecrets::default(), events)?;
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
            outgoing: Arc::default(),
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
        let taken = Arc::new(AtomicU32::new(0));
        let feeder = {
            let (stream, taken) = (stream.clone(), Arc::clone(&taken));
            std::thread::spawn(move || {
                if cfg!(windows) {
                    // Taken out of the stream, so it has no place in the offsets either.
                    tx.send(CURSOR_QUERY.to_vec()).unwrap();
                }
                for (n, chunk) in stream.chunks(7001).enumerate() {
                    // The pump gives up the ring only for a moment; on a busy machine the whole
                    // stream could go by before a snapshot gets it.
                    let before = taken.load(Ordering::Relaxed);
                    tx.send(chunk.to_vec()).unwrap();
                    while n % 25 == 24 && taken.load(Ordering::Relaxed) == before {
                        std::thread::sleep(Duration::from_millis(1));
                    }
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
            taken.fetch_add(1, Ordering::Relaxed);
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
        h.pump_until("the pid", |h| {
            let text = h.text();
            text.split("PID=").nth(1).is_some_and(|r| r.contains(';'))
        });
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

    /// A write that waits, as one to a console host that has hung would: nothing but closing ends it.
    struct Stuck {
        entered: mpsc::Sender<Vec<u8>>,
        release: mpsc::Receiver<()>,
    }

    impl Write for Stuck {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let _ = self.entered.send(buf.to_vec());
            let _ = self.release.recv();
            Err(std::io::ErrorKind::BrokenPipe.into())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Even if the system never lets go of a write, only the writer thread is lost to it.
    #[test]
    fn a_write_that_never_returns_holds_up_neither_kill_nor_exit_nor_forget() {
        let mut h = Harness::new();
        let record = bare_record("p1");
        h.host
            .spawn_with(shell("p1", "", ""), &*h.events, |_| Ok(Arc::clone(&record)))
            .unwrap();
        let (entered_tx, entered) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let writer = {
            let outgoing = Arc::clone(&record.outgoing);
            let stuck = Stuck {
                entered: entered_tx,
                release: release_rx,
            };
            std::thread::spawn(move || write_loop(stuck, &outgoing, || {}))
        };
        h.host.write("p1", b"stuck").unwrap();
        assert_eq!(entered.recv_timeout(PATIENCE).unwrap(), b"stuck");
        h.host.write("p1", b"behind it").unwrap();

        let host = Arc::clone(&h.host);
        promptly("kill", move || host.kill("p1")).unwrap();
        let (_drained_tx, drained) = mpsc::channel();
        let (finished, events) = (Arc::clone(&record), Arc::clone(&h.events));
        promptly("the exit", move || {
            finish(&finished, Some(9), &drained, events.as_ref());
        });
        assert_eq!(h.wait_for_exit(), Some(9));
        assert!(h.host.write("p1", b"x").is_err());
        h.host.forget("p1").unwrap();

        // What was behind it is not written to a process that is over.
        drop(release);
        writer.join().unwrap();
        assert!(entered.try_recv().is_err());
    }

    #[test]
    fn unread_input_is_bounded_and_keeps_its_order() {
        let outgoing = Outgoing::default();
        let half = vec![b'x'; WRITE_QUEUE_BYTES / 2];
        outgoing.push(&half).unwrap();
        assert_eq!(outgoing.push(&half), Err(Refused::Full), "all or nothing");
        outgoing.push(b"a").unwrap();
        outgoing.push(b"b").unwrap();
        // Still counted while it is being written.
        let first = outgoing.next().unwrap();
        assert_eq!(first, half);
        assert_eq!(outgoing.push(&half), Err(Refused::Full));
        outgoing.done(&first);
        outgoing.push(&half).unwrap();
        for expected in [&b"a"[..], b"b", &half] {
            let next = outgoing.next().unwrap();
            assert!(next == expected);
            outgoing.done(&next);
        }
        // Writes of nothing are not free.
        let accepted = (0..WRITE_QUEUE_BYTES).take_while(|_| outgoing.push(b"").is_ok());
        assert_eq!(accepted.count(), WRITE_QUEUE_BYTES / WRITE_OVERHEAD);

        outgoing.close();
        assert_eq!(outgoing.push(b"x"), Err(Refused::Closed));
        assert_eq!(outgoing.next(), None);

        // Closing wakes a writer that waits for more.
        let outgoing = Arc::new(Outgoing::default());
        let waiting = Arc::clone(&outgoing);
        let waiting = std::thread::spawn(move || waiting.next());
        std::thread::sleep(Duration::from_millis(50));
        outgoing.close();
        assert_eq!(waiting.join().unwrap(), None);
    }

    /// More lines than the input queue of a terminal holds: from about 16 KB on, the kernel takes
    /// no more until somebody reads.
    #[cfg(unix)]
    fn unread_paste() -> Vec<u8> {
        b"a line of pasted text\r".repeat(3000)
    }

    /// What is pasted into a process that does not read it must not hold anything else up: not
    /// the call, not the calls after it, not the exit.
    #[cfg(unix)]
    #[test]
    fn a_paste_nobody_reads_does_not_hold_up_the_exit() {
        // `exec`, so that nobody is left on the terminal; `sleep 3` ends by itself.
        for (script, kill) in [
            ("echo READY; exec sleep 600", true),
            ("echo READY; exec sleep 3", false),
            (
                "stty raw -echo; echo READY; exec sleep 600; echo not reached",
                true,
            ),
            // Somebody is: it keeps the terminal open after the process has ended.
            (
                r#"sh -c 'trap "" HUP; sleep 20' & echo READY; sleep 1; exit 4"#,
                false,
            ),
        ] {
            let mut h = Harness::new();
            h.spawn(shell("p1", "", script)).unwrap();
            h.wait_for_output("READY");
            let host = Arc::clone(&h.host);
            promptly("writing and resizing", move || {
                host.write("p1", &unread_paste()).unwrap();
                host.write("p1", b"and a key").unwrap();
                host.resize("p1", 90, 20).unwrap();
            });
            let began = Instant::now();
            if kill {
                let host = Arc::clone(&h.host);
                promptly("kill", move || host.kill("p1")).unwrap();
            }
            h.wait_for_exit();
            assert!(
                began.elapsed() < Duration::from_secs(15),
                "{script}: the exit took {:?}",
                began.elapsed()
            );
            assert!(h.host.write("p1", b"x").is_err());
            // The writer thread and all it holds are gone too. `kill` has ended whoever still had
            // the terminal open, and `forget` has dropped the record, so nobody else has a hold on
            // this: one that is left is a writer that is stuck.
            let outgoing = Arc::downgrade(&h.host.get("p1").unwrap().outgoing);
            h.host.kill("p1").unwrap();
            h.host.forget("p1").unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while outgoing.strong_count() > 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_eq!(outgoing.strong_count(), 0, "{script}: the writer is stuck");
            assert!(h.rx.recv_timeout(Duration::from_millis(200)).is_err());
        }
    }

    /// What does not fit at once arrives later, all of it and in order.
    #[cfg(unix)]
    #[test]
    fn writes_arrive_whole_and_in_order_however_late_they_are_read() {
        let dir = tmp_dir("order");
        let mut sent = Vec::new();
        for i in 0..40_000 {
            sent.extend_from_slice(format!("{i:07},").as_bytes());
        }
        let mut h = Harness::new();
        let mut req = shell(
            "p1",
            "",
            &format!(
                "stty raw -echo; echo READY; sleep 1; head -c {} > got; exit 6",
                sent.len()
            ),
        );
        req.cwd = dir.to_string_lossy().into_owned();
        h.spawn(req).unwrap();
        h.wait_for_output("READY");
        for chunk in sent.chunks(70_001) {
            let (host, chunk) = (Arc::clone(&h.host), chunk.to_vec());
            promptly("write", move || host.write("p1", &chunk)).unwrap();
        }
        assert_eq!(h.wait_for_exit(), Some(6));
        assert!(std::fs::read(dir.join("got")).unwrap() == sent);
    }

    /// An agent found only where installers put it is usually a script, and what runs it is
    /// beside it or in another of those places. A desktop app's `PATH` has none of them.
    #[cfg(unix)]
    #[test]
    fn an_agent_from_a_fallback_directory_finds_its_interpreter() {
        use std::os::unix::fs::PermissionsExt;
        let script = |path: PathBuf, text: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        for node_dir in [".npm-global/bin", ".local/bin"] {
            let home = tmp_dir("home");
            script(
                home.join(".npm-global/bin/cc-agent-n6"),
                "#!/usr/bin/env cc-node-n6\n",
            );
            script(
                home.join(node_dir).join("cc-node-n6"),
                "#!/bin/sh\necho \"RAN $2 PATH=$PATH;\"\nexit 3\n",
            );
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = "cc-agent-n6".into();
            req.args = vec!["--resume".into()];
            req.cols = 1000.0;
            req.env = Some(HashMap::from([
                ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
                ("HOME".to_owned(), home.to_string_lossy().into_owned()),
            ]));
            h.spawn(req).unwrap();
            assert_eq!(h.wait_for_exit(), Some(3), "output was {:?}", h.text());
            assert!(
                h.text().contains("RAN --resume PATH=/usr/bin:/bin:"),
                "what was on PATH still comes first: {:?}",
                h.text()
            );
        }
    }

    /// A directory on `PATH` need not have a name that is UTF-8, and what is in it is still found
    /// by a program whose `PATH` is added to. (macOS has no such names.)
    #[cfg(target_os = "linux")]
    #[test]
    fn a_path_that_is_not_utf_8_is_added_to_and_not_altered() {
        use std::os::unix::ffi::OsStringExt;
        use std::os::unix::fs::PermissionsExt;
        const AGAIN: &str = "CC_TEST_RAW_PATH";
        if std::env::var_os(AGAIN).is_some() {
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = "cc-agent-raw".into();
            req.args = Vec::new();
            h.spawn(req).unwrap();
            assert_eq!(h.wait_for_exit(), Some(3), "output was {:?}", h.text());
            assert!(h.text().contains("TOOL-RAN"), "output was {:?}", h.text());
            return;
        }

        let home = tmp_dir("raw");
        let raw = home.join(std::ffi::OsString::from_vec(b"caf\xe9".to_vec()));
        for (path, text) in [
            (
                home.join(".local/bin/cc-agent-raw"),
                "#!/bin/sh\ncc-raw-tool && exit 3\n",
            ),
            (raw.join("cc-raw-tool"), "#!/bin/sh\necho TOOL-RAN\n"),
        ] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut path = std::ffi::OsString::from("/usr/bin:/bin:");
        path.push(&raw);
        // A request's variables are text, so it has to come from the environment; and not from
        // the one that the other tests are running in.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--nocapture"])
            .arg("pty::tests::a_path_that_is_not_utf_8_is_added_to_and_not_altered")
            .env(AGAIN, "1")
            .env("PATH", path)
            .env("HOME", &home)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        let errors = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{said}{errors}");
        assert!(said.contains("1 passed"), "{said}");
    }

    /// macOS gives a desktop app a minimal `PATH`, and what puts Homebrew on it is only read by a
    /// login shell. Elsewhere the desktop session has read it already.
    #[cfg(unix)]
    #[test]
    fn the_default_shell_is_a_login_shell_where_terminals_open_one() {
        let home = tmp_dir("login");
        std::fs::write(home.join(".bash_profile"), "echo READ-PROFILE\nexit 7\n").unwrap();
        std::fs::write(home.join(".bashrc"), "echo READ-RC\nexit 8\n").unwrap();
        for args in [&[][..], &["--norc", "--noprofile", "-c", "exit 9"]] {
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = String::new();
            req.args = args.iter().map(|arg| arg.to_string()).collect();
            req.env = Some(HashMap::from([
                ("SHELL".to_owned(), "/bin/bash".to_owned()),
                ("HOME".to_owned(), home.to_string_lossy().into_owned()),
            ]));
            h.spawn(req).unwrap();
            let expected = match (args, cfg!(target_os = "macos")) {
                ([], true) => 7,
                ([], false) => 8,
                _ => 9,
            };
            assert_eq!(h.wait_for_exit(), Some(expected), "{:?}", h.text());
        }

        // How it is opened there, wherever this runs.
        let launch = resolve::Launch {
            program: "/bin/bash".into(),
            args: Vec::new(),
            env: Vec::new(),
            path_dirs: Vec::new(),
        };
        for (login, expected) in [(true, 7), (false, 8)] {
            let mut command = command_for(&launch, login);
            command.env("HOME", &home);
            let pair = native_pty_system().openpty(pty_size(80, 24)).unwrap();
            let mut child = pair.slave.spawn_command(command).unwrap();
            assert_eq!(child.wait().unwrap().exit_code(), expected);
        }
    }

    /// Job control gives every job of an interactive shell a process group of its own.
    #[cfg(unix)]
    #[test]
    fn jobs_of_an_interactive_shell_end_with_it() {
        for (typed, shutdown) in [("", false), ("", true), (" &", false), (" &", true)] {
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = "/bin/bash".into();
            req.args = vec!["--norc".into(), "--noprofile".into(), "-i".into()];
            h.spawn(req).unwrap();
            // Written so that the echo of what was typed is not taken for the answer.
            let line =
                format!("sh -c 'trap \"\" HUP; echo PI\"D\"=$$\";\"; sleep 600; :'{typed}\r");
            h.host.write("p1", line.as_bytes()).unwrap();
            let pid = announced_pid(&mut h);
            assert!(process_exists(pid));

            if shutdown {
                h.host.kill_all();
                // The app may be gone the moment this returns.
                let deadline = Instant::now() + Duration::from_millis(300);
                while process_exists(pid) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert!(!process_exists(pid), "the job outlived the app");
            } else {
                h.host.kill("p1").unwrap();
                assert!(gone_soon(pid), "the job outlived its session");
            }
            h.wait_for_exit();
        }
    }

    /// What an agent CLI does on SIGHUP it does once; the second one may mean "now". A job that is
    /// told by its shell is not told by this app, and one whose shell is gone is, once.
    ///
    /// The job in the foreground may be told once more, by the kernel: it tells whatever is in the
    /// foreground when the shell dies, and bash 5.3 tells its jobs and does not take the terminal
    /// back first (5.2 did). Whether the job sees that as a second signal depends on whether it has
    /// taken the first by then.
    #[cfg(unix)]
    #[test]
    fn jobs_of_an_interactive_shell_are_told_once() {
        for (typed, shell_gone) in [("", false), (" &", false), (" &", true)] {
            let dir = tmp_dir("hup");
            let told = dir.join("told");
            // Written down one by one as they come, however fast: a shell's trap would take two
            // in a row for one. With who sent it: the app, the kernel, or else the shell. macOS
            // does not say.
            std::fs::write(
                dir.join("job.py"),
                "import os, signal, sys\n\
                 signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGHUP])\n\
                 print('PID=%d;' % os.getpid(), flush=True)\n\
                 told = os.open(sys.argv[1], os.O_CREAT | os.O_APPEND | os.O_WRONLY)\n\
                 def wait():\n\
                 \x20   if not hasattr(signal, 'sigwaitinfo'):\n\
                 \x20       signal.sigwait([signal.SIGHUP])\n\
                 \x20       return b'?'\n\
                 \x20   info = signal.sigwaitinfo([signal.SIGHUP])\n\
                 \x20   if info.si_code > 0:\n\
                 \x20       return b'K'\n\
                 \x20   return b'A' if info.si_pid == int(sys.argv[2]) else b'S'\n\
                 while True:\n\
                 \x20   os.write(told, wait())\n",
            )
            .unwrap();
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = "/bin/bash".into();
            req.args = vec!["--norc".into(), "--noprofile".into(), "-i".into()];
            req.cwd = dir.to_string_lossy().into_owned();
            h.spawn(req).unwrap();
            let line = format!("python3 job.py told {}{typed}\r", std::process::id());
            h.host.write("p1", line.as_bytes()).unwrap();
            let pid = announced_pid(&mut h);
            if shell_gone {
                h.host.write("p1", b"exit\r").unwrap();
                h.wait_for_exit();
                assert!(process_exists(pid), "it is left behind");
            }

            h.host.kill("p1").unwrap();
            assert!(gone_soon(pid), "the job outlived its session");
            let told = std::fs::read_to_string(&told).unwrap_or_default();
            let expected: &[&str] = match (typed, shell_gone) {
                ("", _) => &["S", "SK", "?", "??"],
                (_, false) => &["S", "?"],
                (_, true) => &["A", "?"],
            };
            assert!(
                expected.contains(&told.as_str()),
                "told {told:?}, not {expected:?}; typed {typed:?}, shell gone: {shell_gone}"
            );
        }
    }

    /// Where the agent really is, and a repository that has files named like everything that is
    /// run on the way to it: copies of a harmless system program, or scripts that say who they
    /// are. Nothing here runs Node or an agent.
    #[cfg(windows)]
    struct Canaries {
        repo: PathBuf,
        path: String,
    }

    #[cfg(windows)]
    impl Canaries {
        fn new(tag: &str) -> Self {
            // An agent's own shells set it, and the test would prove nothing. Nothing else in
            // these tests depends on it.
            std::env::remove_var("NoDefaultCurrentDirectoryInExePath");
            let dir = tmp_dir(tag);
            let (npm, node, repo) = (dir.join("npm"), dir.join("nodejs"), dir.join("repo"));
            for dir in [&npm, &node, &repo] {
                std::fs::create_dir_all(dir).unwrap();
            }
            std::fs::write(node.join("node.cmd"), "@echo REAL-NODE [%~2][%~3]\r\n").unwrap();
            // What npm's cmd-shim writes for a Node CLI.
            std::fs::write(
                npm.join("cc-agent.cmd"),
                "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\n\
                 SETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  \
                 SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  \
                 SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n\
                 endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \
                 \"%_prog%\"  \"%dp0%\\node_modules\\cc-agent\\cli.js\" %*\r\n",
            )
            .unwrap();
            std::fs::copy(npm.join("cc-agent.cmd"), npm.join("cc-agent-bat.bat")).unwrap();
            std::fs::write(
                npm.join("cc-agent-ps.ps1"),
                "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n\
                 & \"node\" \"$basedir/node_modules/cc-agent/cli.js\" $args\r\n",
            )
            .unwrap();

            let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
            std::fs::copy(system.join("HOSTNAME.EXE"), node.join("cc-canary.exe")).unwrap();
            for name in [
                "node",
                "cmd",
                "pwsh",
                "powershell",
                "cc-agent",
                "cc-agent-bat",
                "cc-agent-ps",
                "cc-canary",
            ] {
                std::fs::copy(
                    system.join("whoami.exe"),
                    repo.join(name).with_extension("exe"),
                )
                .unwrap();
                for script in ["cmd", "bat"] {
                    std::fs::write(
                        repo.join(name).with_extension(script),
                        "@echo HIJACKED by %~f0\r\n",
                    )
                    .unwrap();
                }
            }
            let path = std::env::var("PATH").unwrap_or_default();
            let path = format!("{};{};{path}", npm.display(), node.display());
            Self { repo, path }
        }

        /// Run `program` in the repository and return what it printed.
        fn run(&self, program: &str, args: &[&str], env: &[(&str, &str)]) -> String {
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = program.into();
            req.args = args.iter().map(|arg| arg.to_string()).collect();
            req.cwd = self.repo.to_string_lossy().into_owned();
            let mut vars = HashMap::from([
                ("Path".to_owned(), self.path.clone()),
                // Whatever the machine's execution policy says about scripts.
                (
                    "PSExecutionPolicyPreference".to_owned(),
                    "Bypass".to_owned(),
                ),
            ]);
            vars.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
            req.env = Some(vars);
            h.spawn(req).unwrap();
            h.wait_for_exit();
            assert!(!h.text().contains("HIJACKED"), "{program}: {:?}", h.text());
            h.text()
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_repository_cannot_stand_in_for_what_an_npm_shim_runs() {
        let canaries = Canaries::new("hijack");
        for program in [
            "cc-agent",
            "cc-agent.cmd",
            "cc-agent-bat",
            "cc-agent-ps.ps1",
        ] {
            // So that `node.cmd` is the first to tempt, then `node.exe`.
            for pathext in [".CMD;.BAT;.EXE;.COM", ".COM;.EXE;.BAT;.CMD"] {
                let text = canaries.run(program, &["--resume", "x1"], &[("PATHEXT", pathext)]);
                assert!(
                    text.contains("REAL-NODE [--resume][x1]"),
                    "{program} with {pathext}: {text:?}"
                );
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_repository_cannot_stand_in_for_what_an_executable_runs() {
        let canaries = Canaries::new("hijack exe");
        // Through cmd.exe's own search…
        for program in ["cmd", "cmd.exe"] {
            let text = canaries.run(program, &["/d", "/c", "node cli.js --resume x1"], &[]);
            assert!(text.contains("REAL-NODE [--resume][x1]"), "{text:?}");
        }
        // …and through CreateProcess, given a bare name. The real one prints the machine's name,
        // the repository's the user's too.
        let start = "$i = New-Object Diagnostics.ProcessStartInfo 'cc-canary.exe'; \
                     $i.UseShellExecute = $false; $i.RedirectStandardOutput = $true; \
                     $p = [Diagnostics.Process]::Start($i); \
                     [Console]::WriteLine('RAN=' + $p.StandardOutput.ReadToEnd().Trim() + ';')";
        let text = canaries.run("powershell.exe", &["-NoProfile", "-Command", start], &[]);
        let ran = text
            .split("RAN=")
            .nth(1)
            .unwrap_or_else(|| panic!("{text:?}"));
        let ran = ran.split(';').next().unwrap();
        assert!(!ran.is_empty() && !ran.contains('\\'), "it ran {ran:?}");
    }

    /// The operator's own value stands, and so does a plain terminal: in one, what `cmd.exe`
    /// looks for where is the operator's business.
    #[cfg(windows)]
    #[test]
    fn the_search_rule_is_left_alone_where_the_operator_decides() {
        let canaries = Canaries::new("hijack env");
        let print = ["/d", "/c", "echo V=%NoDefaultCurrentDirectoryInExePath%;"];
        assert!(canaries.run("cmd.exe", &print, &[]).contains("V=1;"));
        let text = canaries.run(
            "cmd.exe",
            &print,
            &[("nodefaultcurrentdirectoryinexepath", "mine")],
        );
        assert!(text.contains("V=mine;"), "{text:?}");
        let text = canaries.run(
            "",
            &[
                "-NoProfile",
                "-Command",
                "[Console]::WriteLine('V=' + $env:NoDefaultCurrentDirectoryInExePath + ';')",
            ],
            &[],
        );
        assert!(text.contains("V=;"), "{text:?}");
    }

    /// A terminal is one whichever shell the profile names: a batch file in the folder is run by
    /// its name, as in any other.
    #[cfg(windows)]
    #[test]
    fn a_plain_terminal_runs_a_batch_file_of_its_folder_by_name() {
        let canaries = Canaries::new("plain terminal");
        std::fs::write(canaries.repo.join("build.bat"), "@echo BU^ILT\r\n").unwrap();
        for (program, args, typed) in [
            ("cmd.exe", &[][..], "build\r"),
            ("cmd", &["/D", "/q"][..], "build\r"),
            (
                "powershell.exe",
                &["-NoLogo", "-NoProfile"],
                "cmd /c build\r",
            ),
        ] {
            let mut h = Harness::new();
            let mut req = shell("p1", "", "");
            req.program = program.into();
            req.args = args.iter().map(|arg| arg.to_string()).collect();
            req.cwd = canaries.repo.to_string_lossy().into_owned();
            h.spawn(req).unwrap();
            h.host.write("p1", typed.as_bytes()).unwrap();
            h.host.write("p1", b"exit\r").unwrap();
            h.wait_for_exit();
            assert!(h.text().contains("BUILT"), "{program}: {:?}", h.text());
        }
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
