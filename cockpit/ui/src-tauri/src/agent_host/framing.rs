//! Reading the helper's stdout: one [`HostEvent`] per line. A line that is not one (a stray
//! `console.log` from a dependency, a type this build does not know) is logged and skipped,
//! never fatal.

use std::io::BufRead;

use super::protocol::HostEvent;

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
}
