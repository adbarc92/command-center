//! The chat view's side of the Agent SDK: the helper process that runs it (`agent-host/`), what
//! that helper says, and that turned into what the UI draws.
//!
//! The helper starts `claude` (or an ACP agent), which starts MCP servers and shells, which start
//! whatever they run. On Windows all of it lives in one kill-on-close `job::Job`; on Unix it
//! runs in its own process group ended on drop by `UnixProcessGroup`, so everything ends with
//! the app.
//!
//! - [`channels`]: the chats, what they are doing, and the helper they run in.
//! - [`requests`]: the cards a chat puts to the operator, and what became of each.
//! - [`commands`]: the Tauri commands the UI calls.
//! - [`usage`]: one reading of the Claude plan's usage windows, by a short-lived helper (C7b).

pub mod channels;
pub mod commands;
pub mod convert;
// Only platforms with `AgentHost::spawn` read the helper's stdout and write its stdin.
#[cfg_attr(not(any(windows, unix)), allow(dead_code))]
pub mod framing;
#[cfg(windows)]
pub(crate) mod job;
pub mod protocol;
pub mod requests;
pub mod usage;

pub use channels::Channels;

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Condvar, Mutex};
use std::time::Duration;

use protocol::{HostCommand, HostEvent};

/// Starts the agent helper.
pub struct AgentHost;

/// What a running helper says, and when it has stopped.
// Nearly every one is an `Event`: boxing it would only add an allocation to each.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, PartialEq)]
pub enum HelperEvent {
    Event(HostEvent),
    /// The helper process has exited, or a command could not be written to it. Its stdout may
    /// still be open (a process it started can hold it), so this does not wait for that.
    Exited,
}

/// A running helper. Dropping it ends the helper and every process under it at once.
pub struct HelperProcess {
    /// To the thread that writes the helper's stdin. Dropping it closes the stdin.
    commands: mpsc::Sender<HostCommand>,
    exit: std::sync::Arc<ExitFlag>,
    pid: u32,
    /// Declared last, so dropped last: closing it kills the tree.
    #[cfg(windows)]
    _job: job::Job,
    /// Declared last, so dropped last: dropping it signals `-pgid` to end the tree.
    #[cfg(unix)]
    _pgroup: UnixProcessGroup,
}

/// Owns a Unix process group (`pgid == child.id()` created with `CommandExt::process_group(0)`).
/// Dropping it sends `SIGTERM` to `-pgid`, waits briefly, then escalates to `SIGKILL`.
#[cfg(unix)]
struct UnixProcessGroup {
    pgid: libc::pid_t,
}

#[cfg(unix)]
impl UnixProcessGroup {
    fn new(pid: u32) -> io::Result<Self> {
        let pgid = libc::pid_t::try_from(pid).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, format!("invalid pid: {pid}"))
        })?;
        if pgid <= 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("refusing to target process group {pgid}"),
            ));
        }
        Ok(Self { pgid })
    }

    fn group_exists(&self) -> bool {
        // SAFETY: `kill` with signal 0 only probes whether any process remains in `-pgid`.
        let sent = unsafe { libc::kill(-self.pgid, 0) } == 0;
        sent || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    /// Sends `signal` to every process in the group. For an owner that ends the group itself, in
    /// its own order (`usage::end_group`), instead of by dropping this.
    fn signal(&self, signal: libc::c_int) {
        // SAFETY: `self.pgid > 1` was verified in `UnixProcessGroup::new`; `-pgid` targets only
        // the helper's process group created via `process_group(0)`.
        unsafe {
            let _ = libc::kill(-self.pgid, signal);
        }
    }
}

#[cfg(unix)]
impl Drop for UnixProcessGroup {
    fn drop(&mut self) {
        /// Brief window for processes in the group to exit cleanly on SIGTERM before SIGKILL.
        const TERM_GRACE: Duration = Duration::from_millis(200);
        const POLL: Duration = Duration::from_millis(10);

        // SAFETY: `self.pgid > 1` was verified in `UnixProcessGroup::new`; `-pgid` targets only
        // the helper's process group created via `process_group(0)`.
        unsafe {
            let _ = libc::kill(-self.pgid, libc::SIGTERM);
        }
        let deadline = std::time::Instant::now() + TERM_GRACE;
        while std::time::Instant::now() < deadline {
            if !self.group_exists() {
                return;
            }
            std::thread::sleep(POLL);
        }
        // SAFETY: as above; force-kill anything still left in the process group.
        unsafe {
            let _ = libc::kill(-self.pgid, libc::SIGKILL);
        }
    }
}

/// Set once the helper process has exited.
#[cfg_attr(not(any(windows, unix)), allow(dead_code))]
#[derive(Default)]
struct ExitFlag {
    exited: Mutex<bool>,
    changed: Condvar,
}

#[cfg_attr(not(any(windows, unix)), allow(dead_code))]
impl ExitFlag {
    fn set(&self) {
        *self.exited.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.changed.notify_all();
    }

    /// Whether it exited within `timeout`.
    fn wait(&self, timeout: Duration) -> bool {
        let exited = self.exited.lock().unwrap_or_else(|e| e.into_inner());
        let (exited, _) = self
            .changed
            .wait_timeout_while(exited, timeout, |exited| !*exited)
            .unwrap_or_else(|e| e.into_inner());
        *exited
    }
}

impl AgentHost {
    /// Start `node <helper_dir>/dist/main.js` inside a kill-on-close job (Windows) or dedicated
    /// process group (Unix), then tell it to go. Its stderr, and any stdout line that is not an
    /// event, is appended to `log_path` (rotated to `.1` above 5 MiB on open).
    ///
    /// What it says comes on the receiver, then [`HelperEvent::Exited`] once its process has
    /// ended, however its stdout fares.
    #[cfg(any(windows, unix))]
    pub fn spawn(
        helper_dir: &Path,
        node: &Path,
        log_path: &Path,
    ) -> io::Result<(HelperProcess, mpsc::Receiver<HelperEvent>)> {
        use std::io::BufReader;
        use std::process::{Command, Stdio};
        use std::sync::Arc;

        let script = helper_dir.join("dist").join("main.js");
        if !script.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("the agent helper is not built: {}", script.display()),
            ));
        }

        #[cfg(windows)]
        let (mut child, job) = {
            use std::os::windows::process::CommandExt;

            /// Do not flash a console window for the helper process.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let job = job::Job::new()?;
            let mut child = Command::new(node)
                .arg(&script)
                .current_dir(helper_dir)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?;
            // The helper starts nothing before `go`, so nothing it starts can be outside the job.
            if let Err(err) = job.assign(&child) {
                // Never run a helper the job does not hold.
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
            (child, job)
        };

        #[cfg(unix)]
        let (mut child, pgroup) = {
            use std::os::unix::process::CommandExt;

            let mut child = Command::new(node)
                .arg(&script)
                .current_dir(helper_dir)
                .process_group(0)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?;
            let pgroup = match UnixProcessGroup::new(child.id()) {
                Ok(pgroup) => pgroup,
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(err);
                }
            };
            (child, pgroup)
        };

        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            unreachable!("all three were piped");
        };
        let pid = child.id();
        let mut log = open_log(log_path);
        if let Some(log) = log.as_mut() {
            log_line(log, &format!("--- helper started, pid {pid}"));
        }
        let mut stray_log = log.as_ref().and_then(|file| file.try_clone().ok());

        let (tx, events) = mpsc::channel();
        let read_tx = tx.clone();
        std::thread::Builder::new()
            .name("agent-host-stdout".into())
            .spawn(move || {
                framing::read_events(
                    BufReader::new(stdout),
                    |event| {
                        let _ = read_tx.send(HelperEvent::Event(event));
                    },
                    |line| {
                        if let Some(log) = stray_log.as_mut() {
                            log_line(log, &format!("[stdout] {line}"));
                        }
                    },
                );
            })?;
        std::thread::Builder::new()
            .name("agent-host-stderr".into())
            .spawn(move || copy_stderr(stderr, log))?;
        // Commands are queued, so a helper that does not read its stdin blocks only this thread.
        let (commands, queue) = mpsc::channel();
        let write_tx = tx.clone();
        std::thread::Builder::new()
            .name("agent-host-stdin".into())
            .spawn(move || {
                framing::write_commands(stdin, queue, || {
                    let _ = write_tx.send(HelperEvent::Exited);
                });
            })?;
        // Its exit is watched on the process itself: a child it started may hold its stdout open
        // after it has gone.
        let exit = Arc::new(ExitFlag::default());
        let exit_set = Arc::clone(&exit);
        std::thread::Builder::new()
            .name("agent-host-wait".into())
            .spawn(move || {
                let _ = child.wait();
                exit_set.set();
                let _ = tx.send(HelperEvent::Exited);
            })?;

        let helper = HelperProcess {
            commands,
            exit,
            pid,
            #[cfg(windows)]
            _job: job,
            #[cfg(unix)]
            _pgroup: pgroup,
        };
        helper.send(&HostCommand::Go)?;
        Ok((helper, events))
    }

    #[cfg(not(any(windows, unix)))]
    pub fn spawn(
        helper_dir: &Path,
        node: &Path,
        log_path: &Path,
    ) -> io::Result<(HelperProcess, mpsc::Receiver<HelperEvent>)> {
        let _ = (helper_dir, node, log_path);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Chat is not supported on this platform",
        ))
    }
}

impl HelperProcess {
    /// Queue one command line for the helper. Never waits on the helper; fails only once the
    /// helper is known to be gone.
    pub fn send(&self, cmd: &HostCommand) -> io::Result<()> {
        self.commands
            .send(cmd.clone())
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "the agent helper has stopped"))
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Close the helper's stdin, which tells it to close its channels and exit, and give it up to
    /// `grace` to do so. Whatever is still running then is killed with the job.
    pub fn shutdown(self, grace: Duration) {
        let exit = std::sync::Arc::clone(&self.exit);
        drop(self.commands);
        exit.wait(grace);
        // The rest of `self` drops here, the job last.
    }
}

impl channels::HelperLink for HelperProcess {
    fn send(&self, cmd: &HostCommand) -> io::Result<()> {
        HelperProcess::send(self, cmd)
    }

    fn pid(&self) -> u32 {
        HelperProcess::pid(self)
    }

    fn shutdown(self: Box<Self>, grace: Duration) {
        HelperProcess::shutdown(*self, grace);
    }
}

/// Starts the real helper in `helper_dir`, with `node`, or the `node` on `PATH` at the time.
pub fn helper_spawner(
    helper_dir: PathBuf,
    log_path: PathBuf,
    node: Option<PathBuf>,
) -> Box<channels::Spawn> {
    Box::new(move || {
        let node = match &node {
            Some(node) => node.clone(),
            None => find_node().ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "Node.js was not found on PATH")
            })?,
        };
        let (helper, events) = AgentHost::spawn(&helper_dir, &node, &log_path)?;
        Ok((Box::new(helper) as Box<dyn channels::HelperLink>, events))
    })
}

/// Rotate `agent-host.log` to `agent-host.log.1` when it grows beyond this size.
#[cfg(any(windows, unix, test))]
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

#[cfg(any(windows, unix, test))]
fn rotated_log_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".1");
    PathBuf::from(os)
}

#[cfg(any(windows, unix, test))]
fn rotate_log_if_needed(path: &Path, max_bytes: u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() <= max_bytes {
        return;
    }
    let backup = rotated_log_path(path);
    // On Windows `rename` fails if the destination exists; remove any older `.1` first.
    let _ = std::fs::remove_file(&backup);
    if let Err(err) = std::fs::rename(path, &backup) {
        log::warn!(
            "cannot rotate the agent helper's log {} -> {}: {err}",
            path.display(),
            backup.display()
        );
    }
}

/// The log file, rotated if larger than [`LOG_MAX_BYTES`] and then opened in append mode; `None`
/// (and a warning) if it cannot be opened.
#[cfg(any(windows, unix, test))]
fn open_log(path: &Path) -> Option<std::fs::File> {
    let opened = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| {
            rotate_log_if_needed(path, LOG_MAX_BYTES);
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
        });
    match opened {
        Ok(file) => Some(file),
        Err(err) => {
            log::warn!(
                "cannot open the agent helper's log {}: {err}",
                path.display()
            );
            None
        }
    }
}

#[cfg(any(windows, unix))]
fn log_line(log: &mut std::fs::File, line: &str) {
    use std::io::Write;
    let _ = writeln!(log, "{line}");
}

/// Read the helper's stderr to its end, into the log if there is one. It is read either way: a
/// full pipe would block the helper.
#[cfg(any(windows, unix))]
fn copy_stderr(stderr: std::process::ChildStderr, mut log: Option<std::fs::File>) {
    use std::io::BufRead;
    let mut reader = std::io::BufReader::new(stderr);
    let mut buf = Vec::new();
    while matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
        if let Some(log) = log.as_mut() {
            let text = String::from_utf8_lossy(&buf);
            log_line(log, text.trim_end());
        }
        buf.clear();
    }
}

/// The `agent-host` folder. A debug build uses the source tree's while it is built. Otherwise it
/// is the one in `resource_dir`, where the installer puts it (`bundle.resources` in
/// `tauri.conf.json`; beside the exe on Windows), or else the one beside the exe.
///
/// Never a `\\?\` path, which Tauri's resource folder is on Windows: the helper runs only when
/// its script path matches its own module URL (`agent-host/src/main.ts`), which never has one.
pub fn helper_dir(resource_dir: Option<&Path>) -> PathBuf {
    if cfg!(debug_assertions) {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("agent-host");
        if source.join("dist").join("main.js").is_file() {
            return source;
        }
    }
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("agent-host")))
        .unwrap_or_else(|| PathBuf::from("agent-host"));
    match resource_dir.map(|dir| crate::editor::simplify(dir.join("agent-host"))) {
        Some(bundled) if bundled.is_dir() || !beside.is_dir() => bundled,
        _ => beside,
    }
}

/// `node` on the app's own `PATH`, found as the terminal path finds programs.
pub fn find_node() -> Option<PathBuf> {
    use crate::pty::resolve::{find_program, is_launchable, SearchEnv};
    let var = |name: &str| std::env::var(name).ok();
    let (path, pathext) = (var("PATH"), var("PATHEXT"));
    let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let cwd = std::env::current_dir().unwrap_or_default();
    find_program(
        "node",
        &SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            // Only `plan_launch` uses it, for interpreters; `find_program` does not.
            system_dir: None,
            cwd: &cwd,
            is_file: &is_launchable,
        },
    )
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use protocol::ClosedReason;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{Duration, Instant};

    /// A helper folder whose `dist/main.js` is `script`.
    pub(super) fn fake_helper(tag: &str, script: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-agent-host-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::write(dir.join("package.json"), r#"{"type":"commonjs"}"#).unwrap();
        std::fs::write(dir.join("dist").join("main.js"), script).unwrap();
        dir
    }

    pub(super) fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn go_is_the_first_line_written() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        // Every byte the helper is sent, appended to a file as it arrives.
        let dir = fake_helper(
            "go",
            r#"
            const fs = require('fs'), path = require('path');
            const file = path.join(__dirname, '..', 'stdin.txt');
            process.stdin.on('data', (d) => fs.appendFileSync(file, d));
            "#,
        );
        let (helper, _events) = AgentHost::spawn(&dir, &node, &dir.join("agent-host.log")).unwrap();
        helper
            .send(&HostCommand::Close {
                channel_id: "c1".into(),
            })
            .unwrap();
        let got = || std::fs::read_to_string(dir.join("stdin.txt")).unwrap_or_default();
        wait_until("two lines", || got().lines().count() >= 2);
        let lines: Vec<String> = got().lines().map(str::to_owned).collect();
        assert_eq!(
            lines,
            [r#"{"type":"go"}"#, r#"{"type":"close","channelId":"c1"}"#]
        );
        drop(helper);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn events_arrive_and_stderr_and_stray_stdout_go_to_the_log() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper(
            "events",
            r#"
            process.stderr.write('fake helper says hi\n');
            process.stdin.once('data', () => {
              process.stdout.write('not json\n');
              process.stdout.write(JSON.stringify({ type: 'closed', channelId: 'c', reason: 'ended' }) + '\n');
              process.stdin.destroy();
            });
            "#,
        );
        let log = dir.join("logs").join("agent-host.log");
        let (helper, events) = AgentHost::spawn(&dir, &node, &log).unwrap();
        let event = events.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(
            event,
            HelperEvent::Event(HostEvent::Closed {
                channel_id: "c".into(),
                reason: ClosedReason::Ended,
                error: None
            })
        );
        // Then it exits.
        assert_eq!(
            events.recv_timeout(Duration::from_secs(10)),
            Ok(HelperEvent::Exited)
        );
        let read = || std::fs::read_to_string(&log).unwrap_or_default();
        wait_until("the log", || {
            read().contains("fake helper says hi") && read().contains("not json")
        });
        drop(helper);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_helper_build_is_not_found() {
        let dir = std::env::temp_dir().join("vantage-agent-host-surely-missing");
        let err = match AgentHost::spawn(&dir, Path::new("node.exe"), &dir.join("x.log")) {
            Err(err) => err,
            Ok(_) => panic!("spawned a helper that is not there"),
        };
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }

    /// A handle that can wait for, and end, process `pid`.
    pub(super) fn process(pid: u32) -> Process {
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        };
        // SAFETY: a plain open; the handle is closed when `Process` drops.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
        assert!(!handle.is_null(), "{}", io::Error::last_os_error());
        Process(handle)
    }

    pub(super) struct Process(windows_sys::Win32::Foundation::HANDLE);

    impl Process {
        /// Whether it ends within `ms`.
        pub(super) fn ends_within(&self, ms: u32) -> bool {
            use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;
            // SAFETY: the handle is open.
            unsafe { WaitForSingleObject(self.0, ms) == WAIT_OBJECT_0 }
        }

        pub(super) fn kill(&self) {
            // SAFETY: the handle is open, with PROCESS_TERMINATE.
            unsafe { windows_sys::Win32::System::Threading::TerminateProcess(self.0, 1) };
        }
    }

    impl Drop for Process {
        /// Ends it too, so a failing test leaves nothing behind.
        fn drop(&mut self) {
            self.kill();
            // SAFETY: the handle is open, and closed only here.
            unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
        }
    }

    #[test]
    fn shutdown_closes_stdin_and_waits_for_the_helper_to_exit() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        // As the real helper does: it ends its channels when its stdin ends, then exits.
        let dir = fake_helper(
            "shutdown",
            r#"
            process.stdin.on('data', () => {});
            process.stdin.on('end', () => setTimeout(() => process.exit(0), 200));
            setInterval(() => {}, 1000);
            "#,
        );
        let (helper, events) = AgentHost::spawn(&dir, &node, &dir.join("x.log")).unwrap();
        let node_process = process(helper.pid());
        let began = Instant::now();
        helper.shutdown(Duration::from_millis(2500));
        let took = began.elapsed();
        assert!(node_process.ends_within(0), "the helper is still running");
        assert!(
            took >= Duration::from_millis(150),
            "it was not given its time: {took:?}"
        );
        assert!(
            took < Duration::from_millis(2000),
            "it was waited on too long: {took:?}"
        );
        assert_eq!(
            events.recv_timeout(Duration::from_secs(5)),
            Ok(HelperEvent::Exited)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shutdown_kills_a_helper_that_does_not_exit_in_time() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper(
            "stubborn",
            r#"
            process.stdin.on('data', () => {});
            process.stdin.on('end', () => {});
            setInterval(() => {}, 1000);
            "#,
        );
        let (helper, _events) = AgentHost::spawn(&dir, &node, &dir.join("x.log")).unwrap();
        let node_process = process(helper.pid());
        let began = Instant::now();
        helper.shutdown(Duration::from_millis(300));
        let took = began.elapsed();
        assert!(took < Duration::from_millis(1500), "{took:?}");
        assert!(node_process.ends_within(2000), "the job did not end it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn exit_is_reported_while_a_process_it_started_holds_its_stdout() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        // `ping` inherits the helper's stdout and keeps it open after the helper has gone.
        let dir = fake_helper(
            "holder",
            r#"
            const { spawn } = require('child_process');
            process.stdin.once('data', () => {
              const ping = spawn('ping', ['-n', '100', '127.0.0.1'], { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true, detached: true });
              process.stdout.write(JSON.stringify({ type: 'pid', channelId: 'c', pid: ping.pid }) + '\n');
            });
            setInterval(() => {}, 1000);
            "#,
        );
        let (helper, events) = AgentHost::spawn(&dir, &node, &dir.join("x.log")).unwrap();
        let ping = match events.recv_timeout(Duration::from_secs(10)) {
            Ok(HelperEvent::Event(HostEvent::Pid { pid, .. })) => process(pid),
            other => panic!("no pid: {other:?}"),
        };
        process(helper.pid()).kill();
        let exited = loop {
            match events.recv_timeout(Duration::from_secs(10)) {
                Ok(HelperEvent::Exited) => break true,
                Ok(HelperEvent::Event(_)) => continue,
                Err(_) => break false,
            }
        };
        assert!(exited, "the helper's exit was not reported");
        assert!(!ping.ends_within(0), "ping should still hold the pipe");
        drop(helper);
        assert!(ping.ends_within(2000), "ping outlived the job");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod bundle_tests {
    use super::*;

    /// The installed app runs the helper the installer ships. GAP-132: only the dev path ran it.
    #[test]
    fn the_installer_ships_the_staged_helper() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert_eq!(
            conf["bundle"]["resources"]["../agent-host/stage/"], "agent-host/",
            "bundle.resources must ship the staged helper as `agent-host/`"
        );
        let before = conf["build"]["beforeBuildCommand"].as_str().unwrap();
        assert!(
            before.contains("npm run build:agent-host"),
            "`tauri build` must stage the helper first: {before}"
        );
        let package: serde_json::Value =
            serde_json::from_str(include_str!("../../../package.json")).unwrap();
        assert_eq!(
            package["scripts"]["build:agent-host"],
            "node agent-host/scripts/stage.mjs"
        );
        let stage = include_str!("../../../agent-host/scripts/stage.mjs");
        assert!(stage.contains("path.join(root, 'stage')"));
    }

    #[test]
    fn the_helper_is_found_in_the_resource_folder() {
        let dir = std::env::temp_dir().join(format!("vantage-helper-dir-{}", std::process::id()));
        let bundled = dir.join("agent-host");
        std::fs::create_dir_all(&bundled).unwrap();
        // As Tauri gives it: canonical, so `\\?\C:\...` on Windows.
        let found = helper_dir(Some(&dir.canonicalize().unwrap()));
        let bundled = bundled.canonicalize().map(crate::editor::simplify).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!found.to_string_lossy().starts_with(r"\\?\"), "{found:?}");
        // A debug build prefers the source tree's helper when that one is built.
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("agent-host");
        if cfg!(debug_assertions) && source.join("dist").join("main.js").is_file() {
            assert_eq!(found, source);
        } else {
            assert_eq!(found, bundled);
        }
    }
}

#[cfg(test)]
mod log_and_canary_tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-agent-log-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn open_log_rotates_past_five_mib_and_overwrites_previous_backup() {
        let dir = tmp_dir("rotate");
        let log = dir.join("agent-host.log");
        let backup = rotated_log_path(&log);

        // At or below 5 MiB: appends without rotating.
        std::fs::write(&log, b"small-initial\n").unwrap();
        {
            let mut file = open_log(&log).expect("open small log");
            writeln!(file, "second-line").unwrap();
        }
        assert!(!backup.exists(), "small log must not rotate");
        assert!(std::fs::read_to_string(&log)
            .unwrap()
            .contains("small-initial"));

        // Exceeds 5 MiB: rotates to `.1` and starts a fresh log.
        let big = vec![b'A'; (LOG_MAX_BYTES + 1) as usize];
        std::fs::write(&log, &big).unwrap();
        {
            let mut file = open_log(&log).expect("open rotated log");
            writeln!(file, "fresh-after-first-rotation").unwrap();
        }
        assert_eq!(std::fs::metadata(&backup).unwrap().len(), LOG_MAX_BYTES + 1);
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "fresh-after-first-rotation\n"
        );

        // Exceeds 5 MiB again: overwrites the older `.1`.
        let big2 = vec![b'B'; (LOG_MAX_BYTES + 128) as usize];
        std::fs::write(&log, &big2).unwrap();
        {
            let mut file = open_log(&log).expect("open second rotated log");
            writeln!(file, "fresh-after-second-rotation").unwrap();
        }
        let backup_bytes = std::fs::read(&backup).unwrap();
        assert_eq!(backup_bytes.len() as u64, LOG_MAX_BYTES + 128);
        assert!(backup_bytes.iter().all(|&b| b == b'B'));
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "fresh-after-second-rotation\n"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// O9c canary test: a secret API key passed through `HostCommand::Open` must never appear in
    /// `Debug` formatting, serialized `HostEvent` JSON, or `agent-host.log` helper output.
    #[test]
    fn secret_canary_never_appears_in_debug_events_or_helper_log() {
        const CANARY: &str = "sk-ant-CANARY-9876543210-never-leak";
        let mut env = crate::providers::RedactedEnv::default();
        env.insert("ANTHROPIC_AUTH_TOKEN", CANARY);
        env.insert(crate::providers::SCRUB, "1");

        let open = HostCommand::Open {
            channel_id: "canary-ch".into(),
            session_id: "3c65e413-4448-41b2-bec4-d6b28ee32e1d".into(),
            resume: false,
            cwd: "C:/work/alpha".into(),
            permission_mode: protocol::PermissionMode::Auto,
            claude_path: "C:/tools/claude.exe".into(),
            env,
            remove_env: vec!["ANTHROPIC_API_KEY".into()],
            model: None,
            adapter: protocol::AdapterKind::Claude,
            args: Vec::new(),
            disable_remote_control: true,
            lean_context: false,
            checkpoints: false,
        };

        // 1. Debug output never reveals the secret value.
        let debug_compact = format!("{open:?}");
        let debug_pretty = format!("{open:#?}");
        assert!(
            !debug_compact.contains(CANARY) && !debug_pretty.contains(CANARY),
            "canary leaked into HostCommand Debug output"
        );
        assert!(debug_compact.contains("ANTHROPIC_AUTH_TOKEN"));
        assert!(debug_compact.contains("<redacted>"));

        // 2. End-to-end helper spawn (when node is present): stdin carries the secret to the
        //    helper, while agent-host.log and all serialized HostEvent JSON stay canary-free.
        #[cfg(any(windows, unix))]
        if let Some(node) = find_node() {
            let dir = tmp_dir("canary-helper");
            std::fs::create_dir_all(dir.join("dist")).unwrap();
            std::fs::write(dir.join("package.json"), r#"{"type":"commonjs"}"#).unwrap();
            std::fs::write(
                dir.join("dist").join("main.js"),
                r#"
                const fs = require('fs'), path = require('path');
                const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
                require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
                  const cmd = JSON.parse(line);
                  if (cmd.type === 'go') {
                    process.stderr.write('helper booting\n');
                    emit({ type: 'ready', sdkVersion: '0.3.336', claudeVersion: null });
                  } else if (cmd.type === 'open') {
                    // Record only booleans to prove the secret and removeEnv arrived without logging values.
                    const ok = Boolean(cmd.env && cmd.env.ANTHROPIC_AUTH_TOKEN && Array.isArray(cmd.removeEnv) && cmd.removeEnv.includes('ANTHROPIC_API_KEY'));
                    fs.writeFileSync(path.join(__dirname, '..', 'verified.txt'), String(ok));
                    process.stdout.write('stray startup line\n');
                    process.stderr.write('channel opened: ' + cmd.channelId + '\n');
                    emit({ type: 'pid', channelId: cmd.channelId, pid: process.pid });
                    emit({ type: 'closed', channelId: cmd.channelId, reason: 'ended' });
                    process.stdin.destroy();
                  }
                });
                "#,
            )
            .unwrap();
            let log_path = dir.join("agent-host.log");
            let (helper, events) = AgentHost::spawn(&dir, &node, &log_path).unwrap();
            helper.send(&open).unwrap();

            let mut serialized_events = Vec::new();
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            loop {
                let wait = deadline.saturating_duration_since(std::time::Instant::now());
                match events.recv_timeout(wait) {
                    Ok(HelperEvent::Event(ev)) => {
                        serialized_events.push(serde_json::to_string(&ev).unwrap());
                    }
                    Ok(HelperEvent::Exited) => break,
                    Err(_) => panic!("timed out waiting for canary helper exit"),
                }
            }
            drop(helper);
            assert_eq!(
                std::fs::read_to_string(dir.join("verified.txt"))
                    .unwrap_or_default()
                    .trim(),
                "true",
                "helper must have received env + removeEnv over stdin"
            );
            assert!(
                !serialized_events.is_empty(),
                "expected at least one HostEvent"
            );
            for ev_json in &serialized_events {
                assert!(
                    !ev_json.contains(CANARY),
                    "canary leaked into HostEvent JSON: {ev_json}"
                );
            }
            let log_text = std::fs::read_to_string(&log_path).unwrap_or_default();
            assert!(
                !log_text.contains(CANARY),
                "canary leaked into agent-host.log: {log_text}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::io::BufRead;
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{Duration, Instant};

    fn fake_helper(tag: &str, script: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-agent-host-unix-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::write(dir.join("package.json"), r#"{"type":"commonjs"}"#).unwrap();
        std::fs::write(dir.join("dist").join("main.js"), script).unwrap();
        dir
    }

    fn pid_alive(pid: u32) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 only probes whether the process exists.
        let exists = unsafe { libc::kill(pid, 0) } == 0;
        exists || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    fn ends_within(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !pid_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        !pid_alive(pid)
    }

    #[test]
    fn unix_process_group_kills_orphaned_grandchild() {
        let mut child = Command::new("sh")
            .args(["-c", "sleep 60 </dev/null >/dev/null 2>&1 & echo $!"])
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let guard = UnixProcessGroup::new(child.id()).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let grandchild: u32 = line.trim().parse().expect("grandchild pid");
        let _ = child.wait();
        assert!(
            pid_alive(grandchild),
            "grandchild {grandchild} should still run after parent exited"
        );

        drop(guard);
        assert!(
            ends_within(grandchild, Duration::from_secs(3)),
            "grandchild {grandchild} outlived UnixProcessGroup"
        );
    }

    #[test]
    fn unix_process_group_escalates_to_sigkill_when_sigterm_is_ignored() {
        let mut child = Command::new("sh")
            .args([
                "-c",
                "trap '' TERM; echo ready; while true; do sleep 1; done",
            ])
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line.trim(), "ready");

        let guard = UnixProcessGroup::new(child.id()).unwrap();
        drop(guard);
        let status = child.wait().unwrap();
        assert_eq!(
            status.signal(),
            Some(libc::SIGKILL),
            "expected SIGKILL after ignoring SIGTERM, got {status}"
        );
    }

    #[test]
    fn dropping_the_helper_kills_its_unix_process_group_and_grandchildren() {
        let Some(node) = find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper(
            "pgroup",
            r#"
            const { spawn } = require('child_process');
            process.stdin.once('data', () => {
              const sleeper = spawn('sh', ['-c', 'sleep 60 </dev/null >/dev/null 2>&1 & echo $!; wait'], {
                stdio: ['ignore', 'pipe', 'ignore'],
              });
              let buf = '';
              sleeper.stdout.on('data', (d) => {
                buf += d.toString();
                const nl = buf.indexOf('\n');
                if (nl >= 0) {
                  const pid = parseInt(buf.slice(0, nl).trim(), 10);
                  if (!Number.isNaN(pid)) {
                    process.stdout.write(JSON.stringify({ type: 'pid', channelId: 'c', pid }) + '\n');
                  }
                }
              });
            });
            setInterval(() => {}, 1000);
            "#,
        );
        let (helper, events) = AgentHost::spawn(&dir, &node, &dir.join("agent-host.log")).unwrap();
        let helper_pid = helper.pid();
        let grandchild_pid = match events.recv_timeout(Duration::from_secs(10)) {
            Ok(HelperEvent::Event(HostEvent::Pid { pid, .. })) => pid,
            other => panic!("expected grandchild pid event, got {other:?}"),
        };
        assert!(pid_alive(helper_pid), "helper should be running");
        assert!(pid_alive(grandchild_pid), "grandchild should be running");

        drop(helper);

        assert!(
            ends_within(helper_pid, Duration::from_secs(3)),
            "helper {helper_pid} outlived its process group"
        );
        assert!(
            ends_within(grandchild_pid, Duration::from_secs(3)),
            "grandchild {grandchild_pid} outlived its process group"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
