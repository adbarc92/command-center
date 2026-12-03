//! The chat view's side of the Agent SDK: the helper process that runs it (`agent-host/`), what
//! that helper says, and that turned into what the UI draws.
//!
//! The helper starts `claude`, which starts MCP servers and shells, which start whatever they
//! run. All of it lives in one kill-on-close [`job::Job`] owned by the [`HelperProcess`], so all of
//! it ends with the app, a hard kill included. Windows only for now.

// Nothing outside the tests uses it until the bridge does.
#[allow(dead_code)]
pub mod convert;
// Only the Windows `spawn` reads the helper's stdout.
#[cfg_attr(not(windows), allow(dead_code))]
pub mod framing;
#[cfg(windows)]
mod job;
pub mod protocol;

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin};
use std::sync::{mpsc, Mutex};

use protocol::{HostCommand, HostEvent};

/// Starts the agent helper.
pub struct AgentHost;

/// A running helper. Dropping it ends the helper and every process under it.
pub struct HelperProcess {
    /// What the helper says, in order. Disconnects when its stdout closes: it has exited.
    pub events: mpsc::Receiver<HostEvent>,
    stdin: Mutex<ChildStdin>,
    child: Child,
    /// Declared last, so dropped last: closing it kills the tree.
    #[cfg(windows)]
    _job: job::Job,
}

impl AgentHost {
    /// Start `node <helper_dir>/dist/main.js` inside a kill-on-close job, then tell it to go.
    /// Its stderr, and any stdout line that is not an event, is appended to `log_path`.
    #[cfg(windows)]
    pub fn spawn(helper_dir: &Path, node: &Path, log_path: &Path) -> io::Result<HelperProcess> {
        use std::io::BufReader;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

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
        let mut log = open_log(log_path);
        if let Some(log) = log.as_mut() {
            log_line(log, &format!("--- helper started, pid {}", child.id()));
        }
        let mut stray_log = log.as_ref().and_then(|file| file.try_clone().ok());

        let (tx, events) = mpsc::channel();
        std::thread::Builder::new()
            .name("agent-host-stdout".into())
            .spawn(move || {
                framing::read_events(
                    BufReader::new(stdout),
                    |event| {
                        let _ = tx.send(event);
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

        let helper = HelperProcess {
            events,
            stdin: Mutex::new(stdin),
            child,
            _job: job,
        };
        helper.send(&HostCommand::Go)?;
        Ok(helper)
    }

    #[cfg(not(windows))]
    pub fn spawn(helper_dir: &Path, node: &Path, log_path: &Path) -> io::Result<HelperProcess> {
        let _ = (helper_dir, node, log_path);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Chat runs on Windows only for now",
        ))
    }
}

impl HelperProcess {
    /// Write one command line to the helper.
    pub fn send(&self, cmd: &HostCommand) -> io::Result<()> {
        use std::io::Write;
        let mut line = serde_json::to_vec(cmd)?;
        line.push(b'\n');
        // A writer that panicked left at most a partial line, which the helper reports and skips.
        let mut stdin = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        stdin.write_all(&line)?;
        stdin.flush()
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }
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

/// The `agent-host` folder: beside the executable once installed, the source tree's in a debug
/// build run from it.
pub fn helper_dir() -> PathBuf {
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("agent-host")))
        .unwrap_or_else(|| PathBuf::from("agent-host"));
    if !beside.is_dir() && cfg!(debug_assertions) {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("agent-host");
        if source.is_dir() {
            return source;
        }
    }
    beside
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
    fn fake_helper(tag: &str, script: &str) -> PathBuf {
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

    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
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
        let helper = AgentHost::spawn(&dir, &node, &dir.join("agent-host.log")).unwrap();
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
        let helper = AgentHost::spawn(&dir, &node, &log).unwrap();
        let event = helper.events.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(
            event,
            HostEvent::Closed {
                channel_id: "c".into(),
                reason: ClosedReason::Ended,
                error: None
            }
        );
        // The helper has exited: its stdout closed, so the receiver disconnects.
        assert!(matches!(
            helper.events.recv_timeout(Duration::from_secs(10)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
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
}
