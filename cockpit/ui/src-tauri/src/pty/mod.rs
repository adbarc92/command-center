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
/// broadcast, so an embedded app-plugin webview is never a recipient of terminal output.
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
struct PtyDataEvent<'a> {
    pty_id: &'a str,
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
    /// A batch of raw terminal bytes. A batch may end inside a UTF-8 sequence.
    fn data(&self, pty_id: &str, bytes: &[u8]);
    /// The process ended. Called exactly once per pty, after its last `data`.
    fn exit(&self, pty_id: &str, exit_code: Option<i64>);
}

struct TauriEvents {
    app: AppHandle,
}

impl PtyEvents for TauriEvents {
    fn data(&self, pty_id: &str, bytes: &[u8]) {
        let payload = PtyDataEvent {
            pty_id,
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
}

impl RingBuffer {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            buf: VecDeque::new(),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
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
}

/// Tauri-managed: every pty the app has started and not yet forgotten.
#[derive(Default)]
pub struct PtyHost {
    ptys: Mutex<HashMap<String, Arc<PtyRecord>>>,
}

impl PtyHost {
    /// Start `req.program` in a new pty. Fails — without leaving a record — when the `ptyId` is
    /// taken, the working directory does not exist, or the program cannot be found or started.
    pub fn spawn(
        &self,
        req: PtySpawnRequest,
        events: Arc<dyn PtyEvents>,
    ) -> Result<PtyInfo, String> {
        if req.pty_id.trim().is_empty() {
            return Err("ptyId must not be empty".to_owned());
        }
        // Held across the spawn so two requests for one id cannot both pass the check, and so
        // `pty_forget` cannot run between the child's start and its record appearing.
        let mut ptys = self.ptys.lock().unwrap();
        if ptys.contains_key(&req.pty_id) {
            return Err(format!("ptyId already in use: {}", req.pty_id));
        }
        let record = start(&req, events)?;
        let info = record.info();
        ptys.insert(req.pty_id, record);
        Ok(info)
    }

    fn get(&self, pty_id: &str) -> Result<Arc<PtyRecord>, String> {
        self.ptys
            .lock()
            .unwrap()
            .get(pty_id)
            .cloned()
            .ok_or_else(|| format!("unknown pty: {pty_id}"))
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

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let record = self.get(pty_id)?;
        let master = record.master.lock().unwrap();
        master
            .as_ref()
            .ok_or_else(|| format!("pty has exited: {pty_id}"))?
            .resize(pty_size(cols, rows))
            .map_err(|e| format!("resize failed: {e:#}"))
    }

    /// End the process and everything it started. The record stays (`alive: false`) and
    /// `pty://exit` follows as for any exit. Killing an exited pty does nothing.
    pub fn kill(&self, pty_id: &str) -> Result<(), String> {
        let record = self.get(pty_id)?;
        kill_records(&[record]);
        Ok(())
    }

    /// Drop the record of an exited pty. Unknown ids are fine: forgetting is idempotent.
    pub fn forget(&self, pty_id: &str) -> Result<(), String> {
        let mut ptys = self.ptys.lock().unwrap();
        match ptys.get(pty_id) {
            Some(record) if record.is_alive() => {
                Err(format!("pty is still running; kill it first: {pty_id}"))
            }
            _ => {
                ptys.remove(pty_id);
                Ok(())
            }
        }
    }

    /// Every record, oldest first.
    pub fn list(&self) -> Vec<PtyInfo> {
        let mut all: Vec<PtyInfo> = self
            .ptys
            .lock()
            .unwrap()
            .values()
            .map(|r| r.info())
            .collect();
        all.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.pty_id.cmp(&b.pty_id))
        });
        all
    }

    /// The retained tail of the pty's raw output (at most [`RING_BYTES`]).
    pub fn snapshot(&self, pty_id: &str) -> Result<Vec<u8>, String> {
        Ok(self.get(pty_id)?.ring.lock().unwrap().to_vec())
    }

    pub fn live_count(&self) -> usize {
        self.ptys
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.is_alive())
            .count()
    }

    /// App exit: end every live pty's process tree. Returns once they are gone or have been
    /// force-killed, within about [`KILL_GRACE`].
    pub fn kill_all(&self) {
        let live: Vec<Arc<PtyRecord>> = self
            .ptys
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.is_alive())
            .cloned()
            .collect();
        kill_records(&live);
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
            record.ring.lock().unwrap().push(&batch);
            events.data(&record.pty_id, &batch);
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
    {
        let mut state = record.state.lock().unwrap();
        state.alive = false;
        state.exit_code = exit_code;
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
    let live: Vec<&Arc<PtyRecord>> = records.iter().filter(|r| r.is_alive()).collect();
    if live.is_empty() {
        return;
    }
    let pids: Vec<u32> = live.iter().filter_map(|r| r.pid).collect();
    platform::terminate_trees(&pids);

    let deadline = Instant::now() + KILL_GRACE;
    while live.iter().any(|r| r.is_alive()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(15));
    }
    for record in live.iter().filter(|r| r.is_alive()) {
        if let Some(pid) = record.pid {
            platform::force_kill_tree(pid);
        }
        let _ = record.killer.lock().unwrap().kill();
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

    fn signal_group(pid: u32, signal: libc::c_int) {
        let Ok(pgid) = libc::pid_t::try_from(pid) else {
            return;
        };
        if pgid <= 1 {
            return;
        }
        // SAFETY: `killpg` takes plain integers and has no memory-safety preconditions.
        unsafe {
            libc::killpg(pgid, signal);
        }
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
    let host = Arc::clone(host.inner());
    let events: Arc<dyn PtyEvents> = Arc::new(TauriEvents { app: app.clone() });
    let info = blocking(move || host.spawn(req, events)).await?;
    crate::tray::refresh(&app);
    Ok(info)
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

/// `pty_snapshot { ptyId } -> string` — base64 of the retained output.
#[tauri::command]
pub async fn pty_snapshot(host: Host<'_>, pty_id: String) -> Result<String, String> {
    let host = Arc::clone(host.inner());
    blocking(move || {
        host.snapshot(&pty_id)
            .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    enum Event {
        Data(Vec<u8>),
        Exit(Option<i64>),
    }

    struct Channel(Mutex<mpsc::Sender<(String, Event)>>);

    impl PtyEvents for Channel {
        fn data(&self, pty_id: &str, bytes: &[u8]) {
            let _ = self
                .0
                .lock()
                .unwrap()
                .send((pty_id.to_owned(), Event::Data(bytes.to_vec())));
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
        host: PtyHost,
        events: Arc<dyn PtyEvents>,
        rx: mpsc::Receiver<(String, Event)>,
        output: Vec<u8>,
        exits: Vec<Option<i64>>,
    }

    /// Generous: a cold PowerShell start on a loaded CI machine takes seconds.
    const PATIENCE: Duration = Duration::from_secs(60);

    impl Harness {
        fn new() -> Self {
            let (tx, rx) = mpsc::channel();
            Self {
                host: PtyHost::default(),
                events: Arc::new(Channel(Mutex::new(tx))),
                rx,
                output: Vec::new(),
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
            let deadline = Instant::now() + PATIENCE;
            while !done(self) {
                let wait = deadline
                    .checked_duration_since(Instant::now())
                    .unwrap_or_else(|| {
                        panic!("timed out waiting for {what}; saw: {:?}", self.text())
                    });
                match self.rx.recv_timeout(wait) {
                    Ok((_, Event::Data(bytes))) => self.output.extend_from_slice(&bytes),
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
        let snapshot = h.host.snapshot("p1").unwrap();
        assert_eq!(
            snapshot, h.output,
            "the snapshot is exactly what was emitted"
        );

        // Exactly one exit event, and no output after it.
        std::thread::sleep(Duration::from_millis(300));
        match h.rx.try_recv() {
            Ok((_, Event::Exit(_))) => panic!("a second exit event was emitted"),
            Ok((_, Event::Data(_))) => panic!("output was emitted after the exit event"),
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

        let snapshot = h.host.snapshot("p1").unwrap();
        assert_eq!(snapshot.len(), RING_BYTES);
        assert_eq!(snapshot, &h.output[h.output.len() - RING_BYTES..]);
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
            data_b64: base64::engine::general_purpose::STANDARD.encode(b"hi"),
        };
        assert_eq!(
            serde_json::to_value(data).unwrap(),
            serde_json::json!({ "ptyId": "p1", "dataB64": "aGk=" })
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
