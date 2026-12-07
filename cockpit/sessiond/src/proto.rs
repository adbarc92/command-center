//! The messages between the app and the daemon: NDJSON, one object per line, terminal bytes in
//! base64, as the page's `pty://data` is.
//!
//! The frozen core (spec, "Protocol versions") is what any app must always be able to use with
//! any daemon: the framing, `hello`/`welcome`/`refused`, `ping`, `shutdown`, `list`, `attach`,
//! `data`, `exit`, `resync`, `write`, `resize`, `kill`, `forget`. Changes within a protocol
//! number only add.

use std::io::{self, BufRead};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::pty::{PtyInfo, PtySpawnRequest};
use crate::secrets::LaunchSecrets;

/// The protocol this build speaks.
pub const PROTOCOL: u32 = 1;
/// The oldest protocol this build still speaks.
pub const PROTOCOL_MIN: u32 = 1;
/// In `welcome`: this daemon takes `spawn` with `secrets`. A daemon without it would start the
/// terminal without them, so a keyed start is never sent to one.
pub const KEYED_SPAWN: &str = "keyedSpawn";

/// The longest line either end accepts. A paste of the largest input a pty queues, in base64.
pub const MAX_LINE: usize = 24 * 1024 * 1024;
/// The longest `hello`: a client that has not shown its token gets no more than this.
pub const MAX_HELLO: usize = 4096;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Range {
    pub min: u32,
    pub max: u32,
}

impl Range {
    pub const OURS: Range = Range {
        min: PROTOCOL_MIN,
        max: PROTOCOL,
    };

    /// The highest protocol both ranges hold.
    pub fn common(self, other: Range) -> Option<u32> {
        let top = self.max.min(other.max);
        (top >= self.min.max(other.min)).then_some(top)
    }
}

/// The first line a client sends.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub protocol: Range,
    pub build_id: String,
    pub token: String,
}

/// What a client may ask, after `hello`. Each carries an id its reply repeats.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Request {
    pub id: u64,
    pub call: Call,
}

// A call lives only while it is read or written, so `spawn` being the largest costs nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "cmd", rename_all = "camelCase")]
pub enum Call {
    Ping,
    /// Every terminal, oldest first.
    List,
    /// The process of every running terminal, and the terminal's id.
    Pids,
    Spawn {
        req: PtySpawnRequest,
        /// MODEL PROVIDERS: set last in the process's environment, never kept (`keyedSpawn`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        secrets: Option<LaunchSecrets>,
    },
    #[serde(rename_all = "camelCase")]
    Write {
        pty_id: String,
        data_b64: String,
    },
    #[serde(rename_all = "camelCase")]
    Resize {
        pty_id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    Kill {
        pty_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Forget {
        pty_id: String,
    },
    /// The retained output and where it ends, and from then on the terminal's `data`.
    #[serde(rename_all = "camelCase")]
    Attach {
        pty_id: String,
    },
    /// End every session, as the app's quit did before the daemon, then the daemon.
    #[serde(rename_all = "camelCase")]
    Shutdown {
        end_sessions: bool,
    },
}

/// The answer to `attach`.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub data_b64: String,
    pub end_offset: u64,
    pub alive: bool,
    pub exit_code: Option<i64>,
}

/// Everything the daemon sends.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FromDaemon {
    #[serde(rename_all = "camelCase")]
    Welcome {
        protocol: u32,
        build_id: String,
        pid: u32,
        started_at_ms: i64,
        capabilities: Vec<String>,
    },
    Refused {
        reason: String,
    },
    Reply {
        id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        err: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Data {
        pty_id: String,
        offset: u64,
        data_b64: String,
    },
    #[serde(rename_all = "camelCase")]
    Exit {
        pty_id: String,
        exit_code: Option<i64>,
    },
    /// The client fell behind on this terminal's output: no more of it until it attaches again.
    #[serde(rename_all = "camelCase")]
    Resync {
        pty_id: String,
    },
}

/// What `endpoint.json` holds: where a running daemon listens, and what it is.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointInfo {
    pub pid: u32,
    pub build_id: String,
    pub protocol: Range,
    /// The pipe's name on Windows, the socket's path elsewhere.
    pub endpoint: String,
}

/// The reply types, for the client's typed calls.
pub type ListReply = Vec<PtyInfo>;
pub type PidsReply = Vec<(u32, String)>;

/// One object and its newline.
pub fn line<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(value).expect("protocol messages serialize");
    bytes.push(b'\n');
    bytes
}

/// The next line, without its newline; `None` at the end of the stream. A line longer than `max`
/// is an error: the other end is not one of ours.
pub fn read_line(reader: &mut impl BufRead, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "the stream ended inside a line",
                ))
            };
        }
        let (taken, done) = match available.iter().position(|b| *b == b'\n') {
            Some(at) => (at + 1, true),
            None => (available.len(), false),
        };
        line.extend_from_slice(&available[..taken]);
        reader.consume(taken);
        if line.len() > max + 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "a line is longer than allowed",
            ));
        }
        if done {
            line.pop();
            return Ok(Some(line));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_ranges_meet_at_their_highest_common_number() {
        let r = |min, max| Range { min, max };
        assert_eq!(r(1, 3).common(r(2, 5)), Some(3));
        assert_eq!(r(1, 1).common(r(1, 1)), Some(1));
        assert_eq!(r(1, 1).common(r(2, 3)), None, "a newer app");
        assert_eq!(r(4, 5).common(r(1, 3)), None, "an older app");
    }

    #[test]
    fn lines_are_read_whole_and_bounded() {
        let mut input = io::Cursor::new(b"{\"a\":1}\n{\"b\":2}\npartial".to_vec());
        assert_eq!(read_line(&mut input, 100).unwrap().unwrap(), b"{\"a\":1}");
        assert_eq!(read_line(&mut input, 100).unwrap().unwrap(), b"{\"b\":2}");
        assert!(read_line(&mut input, 100).is_err(), "a line cut off");

        let mut long = io::Cursor::new(vec![b'x'; 200]);
        assert!(read_line(&mut long, 100).is_err());
        let mut empty = io::Cursor::new(Vec::new());
        assert!(read_line(&mut empty, 100).unwrap().is_none());
    }

    #[test]
    fn messages_have_the_shapes_the_spec_names() {
        let hello = Hello {
            protocol: Range::OURS,
            build_id: "b".into(),
            token: "t".into(),
        };
        let text = String::from_utf8(line(&hello)).unwrap();
        assert_eq!(
            text,
            "{\"protocol\":{\"min\":1,\"max\":1},\"buildId\":\"b\",\"token\":\"t\"}\n"
        );
        let request = Request {
            id: 7,
            call: Call::Attach { pty_id: "p".into() },
        };
        let text = String::from_utf8(line(&request)).unwrap();
        assert_eq!(
            text,
            "{\"id\":7,\"call\":{\"cmd\":\"attach\",\"ptyId\":\"p\"}}\n"
        );
        let resync: FromDaemon =
            serde_json::from_str("{\"type\":\"resync\",\"ptyId\":\"p\"}").unwrap();
        assert!(matches!(resync, FromDaemon::Resync { pty_id } if pty_id == "p"));
    }
}
