//! Reading the helper's stdout: one [`HostEvent`] per line. A line that is not one (a stray
//! `console.log` from a dependency, a type this build does not know) is logged and skipped,
//! never fatal. Writing its stdin: one [`HostCommand`] per line, from a queue, so that nobody
//! who sends one ever waits on the pipe.

use std::io::{BufRead, Write};
use std::sync::mpsc;

use super::protocol::{HostCommand, HostEvent};

/// How much of a skipped line the log keeps.
const LOGGED_LINE_MAX: usize = 500;

/// Call `on` with each event read from `r` until it ends, `log` with each line that is not one.
pub fn read_events(mut r: impl BufRead, mut on: impl FnMut(HostEvent), mut log: impl FnMut(&str)) {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf) {
            Ok(0) => return,
            Ok(_) => {}
            Err(err) => {
                log(&format!("reading the helper's stdout failed: {err}"));
                return;
            }
        }
        let text = String::from_utf8_lossy(&buf);
        let line = text.trim();
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<HostEvent>(line) {
            Ok(event) => on(event),
            Err(err) => {
                let shown: String = line.chars().take(LOGGED_LINE_MAX).collect();
                log(&format!(
                    "skipped a stdout line that is not an event ({err}): {shown}"
                ));
            }
        }
    }
}

/// Write each command queued on `queue` to `w`, one line each, until the queue closes. A write
/// that fails means the helper is gone: `failed` is called and nothing more is written.
pub fn write_commands(
    mut w: impl Write,
    queue: mpsc::Receiver<HostCommand>,
    failed: impl FnOnce(),
) {
    for cmd in queue {
        // An `open` line may hold a key: overwritten once it is written.
        let Ok(line) = serde_json::to_vec(&cmd) else {
            continue;
        };
        // Not grown in place: a reallocation would leave the old copy behind unwiped.
        let line = zeroize::Zeroizing::new(line);
        if w.write_all(&line)
            .and_then(|()| w.write_all(b"\n"))
            .and_then(|()| w.flush())
            .is_err()
        {
            failed();
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Read};

    fn run(r: impl BufRead) -> (Vec<HostEvent>, Vec<String>) {
        let (mut events, mut logs) = (Vec::new(), Vec::new());
        read_events(r, |e| events.push(e), |l| logs.push(l.to_owned()));
        (events, logs)
    }

    const READY: &str = r#"{"type":"ready","sdkVersion":"0.3.336","claudeVersion":"2.1.336"}"#;

    fn ready() -> HostEvent {
        HostEvent::Ready {
            sdk_version: "0.3.336".into(),
            claude_version: Some("2.1.336".into()),
        }
    }

    #[test]
    fn framing_skips_non_json_lines_and_logs_them() {
        let input = format!("hello\n{READY}\n");
        let (events, logs) = run(input.as_bytes());
        assert_eq!(events, vec![ready()]);
        assert_eq!(logs.len(), 1, "{logs:?}");
        assert!(logs[0].contains("hello"), "{logs:?}");
    }

    #[test]
    fn framing_logs_json_that_is_not_a_host_event() {
        let input = format!("{{\"type\":\"nope\"}}\n\n{READY}\r\n");
        let (events, logs) = run(input.as_bytes());
        assert_eq!(events, vec![ready()]);
        assert_eq!(logs.len(), 1, "{logs:?}");
    }

    /// Hands out its bytes a few at a time, as a pipe does.
    struct Trickle<'a>(&'a [u8], usize);

    impl Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.1.min(buf.len()).min(self.0.len());
            buf[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }

    #[test]
    fn framing_survives_a_line_split_across_reads() {
        let input = format!("{READY}\n{READY}");
        let reader = BufReader::with_capacity(4, Trickle(input.as_bytes(), 3));
        let (events, logs) = run(reader);
        // The last line has no newline: the helper died mid-write or ended without one.
        assert_eq!(events, vec![ready(), ready()]);
        assert!(logs.is_empty(), "{logs:?}");
    }

    #[test]
    fn commands_are_written_one_line_each_until_the_queue_closes() {
        let (tx, queue) = mpsc::channel();
        tx.send(HostCommand::Go).unwrap();
        tx.send(HostCommand::Close {
            channel_id: "c".into(),
        })
        .unwrap();
        drop(tx);
        let mut out = Vec::new();
        let mut failed = false;
        write_commands(&mut out, queue, || failed = true);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "{\"type\":\"go\"}\n{\"type\":\"close\",\"channelId\":\"c\"}\n"
        );
        assert!(!failed);
    }

    /// A pipe whose reader has gone.
    struct Broken;

    impl Write for Broken {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            Err(std::io::ErrorKind::BrokenPipe.into())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_failed_write_is_reported_once_and_nothing_more_is_written() {
        let (tx, queue) = mpsc::channel();
        tx.send(HostCommand::Go).unwrap();
        tx.send(HostCommand::Go).unwrap();
        let mut failures = 0;
        // Returns without waiting for the queue to close.
        write_commands(Broken, queue, || failures += 1);
        assert_eq!(failures, 1);
        drop(tx);
    }
}
