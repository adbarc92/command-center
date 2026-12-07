//! The app's end of the connection to the daemon.
//!
//! Connecting checks the daemon before anything is sent: it must run as this user (and on Windows
//! in this login session), from the expected executable. Then `hello` with the token. Output and
//! exits go to a [`PtyEvents`] sink, as they do from an in-process host; a `resync` is answered by
//! attaching again and handing on the retained output, which the page trims to what it lacks.

use std::collections::HashMap;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::access::{self, Identity, Stream};
use crate::layout::Layout;
use crate::proto::{self, Attached, Call, EndpointInfo, FromDaemon, Hello, Range, Request};
use crate::pty::{PtyEvents, PtyInfo, PtySpawnRequest};
use crate::secrets::LaunchSecrets;

/// How long a call may take. A start in a folder on an unreachable network share takes 20 s.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub const DISCONNECTED: &str = "the session host is not connected";

#[derive(Debug)]
pub enum ConnectError {
    /// No daemon is running.
    NoDaemon,
    /// One is running and said no, or failed a check: do not start another beside it.
    Refused(String),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConnectError::NoDaemon => write!(f, "no session host is running"),
            ConnectError::Refused(reason) => write!(f, "{reason}"),
        }
    }
}

/// What the daemon said about itself.
#[derive(Clone, Debug)]
pub struct Welcome {
    pub protocol: u32,
    pub build_id: String,
    pub pid: u32,
    pub capabilities: Vec<String>,
}

pub struct Client {
    stream: Stream,
    writer: Mutex<Stream>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
    /// The `attach` calls of catch-ups under way, and their terminals.
    catching_up: Mutex<HashMap<u64, String>>,
    next_id: AtomicU64,
    connected: AtomicBool,
    welcome: Mutex<Option<Welcome>>,
    /// Every terminal this client has heard of, and whether it runs.
    known: Mutex<HashMap<String, bool>>,
    events: Arc<dyn PtyEvents>,
    on_close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// The endpoint `endpoint.json` names, if a daemon has written one.
pub fn read_endpoint(layout: &Layout) -> Option<EndpointInfo> {
    let bytes = std::fs::read(layout.endpoint_file()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Connect to the daemon of `layout`. `expected_exe` says which program the daemon must be, given
/// what `endpoint.json` says of it. `on_close` runs once, when the connection ends.
pub fn connect(
    layout: &Layout,
    expected_exe: &dyn Fn(&EndpointInfo) -> PathBuf,
    build_id: &str,
    events: Arc<dyn PtyEvents>,
    on_close: Box<dyn FnOnce() + Send>,
) -> Result<Arc<Client>, ConnectError> {
    let info = read_endpoint(layout).ok_or(ConnectError::NoDaemon)?;
    // A hash, so that where the daemon must run from stays under `builds/`.
    if info.build_id.len() != 64 || !info.build_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ConnectError::Refused(
            "endpoint.json names no build of the session host".to_owned(),
        ));
    }
    let stream = access::connect(&info.endpoint).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
            ConnectError::NoDaemon
        }
        _ => ConnectError::Refused(format!("cannot reach the session host: {e}")),
    })?;
    let refuse = |reason: String| {
        stream.shutdown();
        ConnectError::Refused(reason)
    };
    let me = Identity::current().map_err(|e| refuse(format!("who am I: {e}")))?;
    let server = stream
        .server_process()
        .map_err(|e| refuse(format!("cannot tell who the session host is: {e}")))?;
    access::check_server(&me, &server, &expected_exe(&info)).map_err(&refuse)?;
    if server.pid != info.pid {
        return Err(refuse(
            "the session host is not the one endpoint.json names".into(),
        ));
    }
    let token = access::read_token(layout).map_err(|e| refuse(format!("token: {e}")))?;
    handshake(stream, build_id, &token, events, on_close)
}

/// `hello`, and the daemon's answer. Public for the tests, which present wrong tokens.
pub fn handshake(
    stream: Stream,
    build_id: &str,
    token: &str,
    events: Arc<dyn PtyEvents>,
    on_close: Box<dyn FnOnce() + Send>,
) -> Result<Arc<Client>, ConnectError> {
    let refuse = |reason: String| {
        stream.shutdown();
        ConnectError::Refused(reason)
    };
    let read_half = stream
        .try_clone()
        .map_err(|e| refuse(format!("connection: {e}")))?;
    let writer = stream
        .try_clone()
        .map_err(|e| refuse(format!("connection: {e}")))?;
    let client = Arc::new(Client {
        stream: stream.try_clone().map_err(|e| refuse(format!("{e}")))?,
        writer: Mutex::new(writer),
        pending: Mutex::new(HashMap::new()),
        catching_up: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
        connected: AtomicBool::new(true),
        welcome: Mutex::new(None),
        known: Mutex::new(HashMap::new()),
        events,
        on_close: Mutex::new(Some(on_close)),
    });
    let hello = Hello {
        protocol: Range::OURS,
        build_id: build_id.to_owned(),
        token: token.to_owned(),
    };
    client
        .writer
        .lock()
        .unwrap()
        .write_all(&proto::line(&hello))
        .map_err(|e| refuse(format!("hello: {e}")))?;
    let (answered, answer) = mpsc::channel();
    let reading = Arc::clone(&client);
    std::thread::spawn(move || reading.read_loop(BufReader::new(read_half), answered));
    match answer.recv_timeout(HANDSHAKE_TIMEOUT) {
        Ok(Ok(welcome)) => {
            *client.welcome.lock().unwrap() = Some(welcome);
            Ok(client)
        }
        Ok(Err(reason)) => Err(refuse(reason)),
        Err(_) => Err(refuse("the session host did not answer".to_owned())),
    }
}

impl Client {
    /// Whether the daemon said, in `welcome`, that it takes `capability`.
    fn takes(&self, capability: &str) -> bool {
        self.welcome
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|w| w.capabilities.iter().any(|c| c == capability))
    }

    pub fn welcome(&self) -> Option<Welcome> {
        self.welcome.lock().unwrap().clone()
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    /// End the connection. The daemon and its terminals carry on.
    pub fn close(&self) {
        self.stream.shutdown();
    }

    fn read_loop(
        self: Arc<Self>,
        mut reader: BufReader<Stream>,
        answered: mpsc::Sender<Result<Welcome, String>>,
    ) {
        let mut answered = Some(answered);
        let mut welcomed = false;
        while let Ok(Some(line)) = proto::read_line(&mut reader, proto::MAX_LINE) {
            let Ok(message) = serde_json::from_slice::<FromDaemon>(&line) else {
                continue;
            };
            match message {
                FromDaemon::Welcome {
                    protocol,
                    build_id,
                    pid,
                    capabilities,
                    ..
                } => {
                    if let Some(answered) = answered.take() {
                        // Not if the handshake has given up waiting meanwhile.
                        welcomed = answered
                            .send(Ok(Welcome {
                                protocol,
                                build_id,
                                pid,
                                capabilities,
                            }))
                            .is_ok();
                    }
                }
                FromDaemon::Refused { reason } => {
                    if let Some(answered) = answered.take() {
                        let _ = answered.send(Err(format!("the session host refused: {reason}")));
                    }
                    break;
                }
                FromDaemon::Reply { id, ok, err } => {
                    // A catch-up's snapshot is handed on here, before any output that follows
                    // it, so the page never sees later output first.
                    let catching_up = self.catching_up.lock().unwrap().remove(&id);
                    if let Some(pty_id) = catching_up {
                        if let Some(attached) =
                            ok.and_then(|ok| serde_json::from_value::<Attached>(ok).ok())
                        {
                            self.hand_on(&pty_id, &attached);
                        }
                        continue;
                    }
                    let waiting = self.pending.lock().unwrap().remove(&id);
                    if let Some(waiting) = waiting {
                        let _ = waiting.send(match err {
                            Some(err) => Err(err),
                            None => Ok(ok.unwrap_or(Value::Null)),
                        });
                    }
                }
                FromDaemon::Data {
                    pty_id,
                    offset,
                    data_b64,
                } => {
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) {
                        self.events.data(&pty_id, offset, &bytes);
                    }
                }
                FromDaemon::Exit { pty_id, exit_code } => {
                    self.known.lock().unwrap().insert(pty_id.clone(), false);
                    self.events.exit(&pty_id, exit_code);
                }
                FromDaemon::Resync { pty_id } => self.catch_up(&pty_id),
            }
        }
        self.connected.store(false, Ordering::SeqCst);
        self.stream.shutdown();
        for (_, waiting) in self.pending.lock().unwrap().drain() {
            let _ = waiting.send(Err(DISCONNECTED.to_owned()));
        }
        if welcomed {
            if let Some(on_close) = self.on_close.lock().unwrap().take() {
                on_close();
            }
        }
    }

    /// Attach a terminal again and hand on what the daemon retains of it, when the answer comes.
    /// The page keeps what it lacks of that and drops the rest. Does not wait.
    pub fn catch_up(&self, pty_id: &str) {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.catching_up
            .lock()
            .unwrap()
            .insert(id, pty_id.to_owned());
        let request = Request {
            id,
            call: Call::Attach {
                pty_id: pty_id.to_owned(),
            },
        };
        if self
            .writer
            .lock()
            .unwrap()
            .write_all(&proto::line(&request))
            .is_err()
        {
            self.catching_up.lock().unwrap().remove(&id);
            self.stream.shutdown();
        }
    }

    fn hand_on(&self, pty_id: &str, attached: &Attached) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&attached.data_b64) {
            let start = attached.end_offset.saturating_sub(bytes.len() as u64);
            if !bytes.is_empty() {
                self.events.data(pty_id, start, &bytes);
            }
        }
    }

    pub fn call(&self, call: Call) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if !self.is_connected() {
            self.pending.lock().unwrap().remove(&id);
            return Err(DISCONNECTED.to_owned());
        }
        let sent = self
            .writer
            .lock()
            .unwrap()
            .write_all(&proto::line(&Request { id, call }));
        if sent.is_err() {
            self.pending.lock().unwrap().remove(&id);
            self.stream.shutdown();
            return Err(DISCONNECTED.to_owned());
        }
        match rx.recv_timeout(CALL_TIMEOUT) {
            Ok(result) => result,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err("the session host did not answer".to_owned())
            }
        }
    }

    fn typed<T: DeserializeOwned>(&self, call: Call) -> Result<T, String> {
        serde_json::from_value(self.call(call)?).map_err(|e| format!("unexpected answer: {e}"))
    }

    pub fn ping(&self) -> Result<(), String> {
        self.call(Call::Ping).map(drop)
    }

    pub fn list(&self) -> Result<Vec<PtyInfo>, String> {
        let list: Vec<PtyInfo> = self.typed(Call::List)?;
        let mut known = self.known.lock().unwrap();
        for info in &list {
            // An exit heard already stands.
            let alive = known.get(&info.pty_id).copied().unwrap_or(true) && info.alive;
            known.insert(info.pty_id.clone(), alive);
        }
        Ok(list)
    }

    pub fn pids(&self) -> Result<Vec<(u32, String)>, String> {
        self.typed(Call::Pids)
    }

    pub fn spawn(&self, req: PtySpawnRequest) -> Result<PtyInfo, String> {
        self.spawn_keyed(req, None)
    }

    /// [`Self::spawn`], with `secrets` set last in the process's environment. Refused, before
    /// anything is sent, by a daemon that does not say it takes them.
    pub fn spawn_keyed(
        &self,
        req: PtySpawnRequest,
        secrets: Option<LaunchSecrets>,
    ) -> Result<PtyInfo, String> {
        if secrets.is_some() && !self.takes(proto::KEYED_SPAWN) {
            return Err("The session host running is too old to start a profile that holds a key.                  End its sessions and quit Vantage, then start it again."
                .to_owned());
        }
        let info: PtyInfo = self.typed(Call::Spawn { req, secrets })?;
        self.known
            .lock()
            .unwrap()
            .entry(info.pty_id.clone())
            .or_insert(info.alive);
        Ok(info)
    }

    pub fn write(&self, pty_id: &str, bytes: &[u8]) -> Result<(), String> {
        self.call(Call::Write {
            pty_id: pty_id.to_owned(),
            data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
        })
        .map(drop)
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.call(Call::Resize {
            pty_id: pty_id.to_owned(),
            cols,
            rows,
        })
        .map(drop)
    }

    pub fn kill(&self, pty_id: &str) -> Result<(), String> {
        self.call(Call::Kill {
            pty_id: pty_id.to_owned(),
        })
        .map(drop)
    }

    pub fn forget(&self, pty_id: &str) -> Result<(), String> {
        self.call(Call::Forget {
            pty_id: pty_id.to_owned(),
        })?;
        self.known.lock().unwrap().remove(pty_id);
        Ok(())
    }

    pub fn attach(&self, pty_id: &str) -> Result<Attached, String> {
        self.typed(Call::Attach {
            pty_id: pty_id.to_owned(),
        })
    }

    /// End every session and the daemon.
    pub fn shutdown(&self) -> Result<(), String> {
        self.call(Call::Shutdown { end_sessions: true }).map(drop)
    }

    /// Terminals running, as last heard.
    pub fn live_count(&self) -> usize {
        self.known.lock().unwrap().values().filter(|a| **a).count()
    }

    /// The terminals last heard of as running.
    pub fn live_ids(&self) -> Vec<String> {
        let known = self.known.lock().unwrap();
        known
            .iter()
            .filter(|(_, alive)| **alive)
            .map(|(id, _)| id.clone())
            .collect()
    }
}

/// Where `info`'s daemon must run from: its copy under `builds/`.
pub fn copy_for(layout: &Layout, info: &EndpointInfo) -> PathBuf {
    crate::launch::installed_path(layout, &info.build_id)
}
