//! The chat view's side of the Agent SDK: the helper process that runs it (`agent-host/`), what
//! that helper says, and that turned into what the UI draws.
//!
//! The helper starts `claude`, which starts MCP servers and shells, which start whatever they
//! run. All of it lives in one kill-on-close [`job::Job`] owned by the [`HelperProcess`], so all of
//! it ends with the app, a hard kill included. Windows only for now.
//!
//! - [`channels`]: the chats, what they are doing, and the helper they run in.
//! - [`requests`]: the cards a chat puts to the operator, and what became of each.
//! - [`commands`]: the Tauri commands the UI calls.

pub mod channels;
pub mod commands;
pub mod convert;
// Only the Windows `spawn` reads the helper's stdout and writes its stdin.
#[cfg_attr(not(windows), allow(dead_code))]
pub mod framing;
#[cfg(windows)]
mod job;
pub mod protocol;
pub mod requests;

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
}

/// Set once the helper process has exited.
// Only the Windows `spawn` makes one.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Default)]
struct ExitFlag {
    exited: Mutex<bool>,
    changed: Condvar,
}

#[cfg_attr(not(windows), allow(dead_code))]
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
    /// Start `node <helper_dir>/dist/main.js` inside a kill-on-close job, then tell it to go.
    /// Its stderr, and any stdout line that is not an event, is appended to `log_path`.
    ///
    /// What it says comes on the receiver, then [`HelperEvent::Exited`] once its process has
    /// ended, however its stdout fares.
    #[cfg(windows)]
    pub fn spawn(
        helper_dir: &Path,
        node: &Path,
        log_path: &Path,
    ) -> io::Result<(HelperProcess, mpsc::Receiver<HelperEvent>)> {
        use std::io::BufReader;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::sync::Arc;

        /// Do not flash a console window for the helper process.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let script = helper_dir.join("dist").join("main.js");
        if !script.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("the agent helper is not built: {}", script.display()),
            ));
        }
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
            _job: job,
        };
        helper.send(&HostCommand::Go)?;
        Ok((helper, events))
    }

    #[cfg(not(windows))]
    pub fn spawn(
        helper_dir: &Path,
        node: &Path,
        log_path: &Path,
    ) -> io::Result<(HelperProcess, mpsc::Receiver<HelperEvent>)> {
        let _ = (helper_dir, node, log_path);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Chat runs on Windows only for now",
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

/// The log file, appended to; `None` (and a warning) if it cannot be opened.
#[cfg(windows)]
fn open_log(path: &Path) -> Option<std::fs::File> {
    let opened = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| {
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

#[cfg(windows)]
fn log_line(log: &mut std::fs::File, line: &str) {
    use std::io::Write;
    let _ = writeln!(log, "{line}");
}

/// Read the helper's stderr to its end, into the log if there is one. It is read either way: a
/// full pipe would block the helper.
#[cfg(windows)]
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
