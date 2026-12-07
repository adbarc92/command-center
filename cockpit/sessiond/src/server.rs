//! The daemon: one client at a time, the terminals, and its own exit once nothing needs it.
//!
//! Two lanes to the client, so that nothing that matters is dropped: replies and `resync` go in a
//! control lane that is never dropped and is written first; terminal output and exits in a data
//! lane, in order, where each terminal may have [`DATA_BUDGET`] queued. A terminal over its budget
//! loses what is queued, gets `resync`, and no more output until the client attaches it again;
//! its exit is never dropped. If the control lane itself backs up past [`CONTROL_BUDGET`], the
//! connection is closed, and the client reconnects and catches up. No terminal ever waits on a
//! client.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufReader, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::Value;

use crate::access::{self, Identity, Listener, Stream};
use crate::layout::Layout;
use crate::lock::DaemonLock;
use crate::proto::{self, Attached, Call, EndpointInfo, FromDaemon, Hello, Range, Request};
use crate::pty::{PtyEvents, PtyHost};

/// Terminal output queued for one client per terminal before it is resynced.
pub const DATA_BUDGET: usize = 1024 * 1024;
/// Replies and events queued before the connection is closed instead.
pub const CONTROL_BUDGET: usize = 8 * 1024 * 1024;
/// How long the daemon stays with no client and no running terminal.
pub const IDLE_EXIT: Duration = Duration::from_secs(60);

/// Who the client is. The operating system's answer in production; injected in tests.
pub type Identify = dyn Fn(&Stream) -> std::io::Result<Identity> + Send + Sync;

pub struct Options {
    pub layout: Layout,
    pub build_id: String,
    pub idle_exit: Duration,
    /// Terminal output queued per terminal before it is resynced: [`DATA_BUDGET`].
    pub data_budget: usize,
    /// Who may connect: this process's own identity in production.
    pub me: Identity,
    pub identify: Box<Identify>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Options {
    pub fn new(layout: Layout, build_id: String) -> std::io::Result<Options> {
        Ok(Options {
            layout,
            build_id,
            idle_exit: IDLE_EXIT,
            data_budget: DATA_BUDGET,
            me: Identity::current()?,
            identify: Box::new(|stream| stream.peer_identity()),
            log: Arc::new(|_| {}),
        })
    }
}

// ---------------------------------------------------------------------------------------------
// The client's lanes
// ---------------------------------------------------------------------------------------------

enum DataItem {
    Data {
        pty_id: String,
        line: Vec<u8>,
        bytes: usize,
    },
    Exit(Vec<u8>),
}

#[derive(Default)]
struct Outbox {
    control: VecDeque<Vec<u8>>,
    control_bytes: usize,
    data: VecDeque<DataItem>,
    queued: HashMap<String, usize>,
    attached: HashSet<String>,
    closed: bool,
}

/// The connected client: what is waiting to be written to it.
struct Link {
    out: Mutex<Outbox>,
    ready: Condvar,
    budget: usize,
    /// Shut down when the link closes, so that a writer stuck on a client that does not read,
    /// and the reader, both end.
    stream: Stream,
}

impl Link {
    fn new(budget: usize, stream: Stream) -> Arc<Link> {
        Arc::new(Link {
            out: Mutex::new(Outbox::default()),
            ready: Condvar::new(),
            budget,
            stream,
        })
    }

    fn control(&self, message: &FromDaemon) {
        let line = proto::line(message);
        let mut out = self.out.lock().unwrap();
        self.push_control(&mut out, line);
    }

    fn push_control(&self, out: &mut Outbox, line: Vec<u8>) {
        if out.closed {
            return;
        }
        out.control_bytes += line.len();
        if out.control_bytes > CONTROL_BUDGET {
            // The client is not reading. It reconnects and catches up.
            out.closed = true;
            self.stream.shutdown();
        } else {
            out.control.push_back(line);
        }
        self.ready.notify_all();
    }

    /// The reply to `attach`, queued, and the terminal attached, in one step under the outbox's
    /// lock. Called with the terminal's ring locked, which its output is sent under too: so the
    /// reply carries every byte before `end_offset`, and every later chunk is queued after it.
    fn attached(&self, id: u64, pty_id: &str, reply: Value) {
        let mut out = self.out.lock().unwrap();
        let line = proto::line(&FromDaemon::Reply {
            id,
            ok: Some(reply),
            err: None,
        });
        self.push_control(&mut out, line);
        out.queued.remove(pty_id);
        out.attached.insert(pty_id.to_owned());
    }

    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
        let mut out = self.out.lock().unwrap();
        if out.closed || !out.attached.contains(pty_id) {
            return;
        }
        let queued = out.queued.get(pty_id).copied().unwrap_or(0);
        if queued + bytes.len() > self.budget {
            out.data
                .retain(|item| !matches!(item, DataItem::Data { pty_id: id, .. } if id == pty_id));
            out.queued.remove(pty_id);
            out.attached.remove(pty_id);
            let line = proto::line(&FromDaemon::Resync {
                pty_id: pty_id.to_owned(),
            });
            self.push_control(&mut out, line);
            return;
        }
        let line = proto::line(&FromDaemon::Data {
            pty_id: pty_id.to_owned(),
            offset,
            data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
        });
        *out.queued.entry(pty_id.to_owned()).or_default() += bytes.len();
        out.data.push_back(DataItem::Data {
            pty_id: pty_id.to_owned(),
            line,
            bytes: bytes.len(),
        });
        self.ready.notify_all();
    }

    fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
        let line = proto::line(&FromDaemon::Exit {
            pty_id: pty_id.to_owned(),
            exit_code,
        });
        let mut out = self.out.lock().unwrap();
        if out.closed {
            return;
        }
        out.data.push_back(DataItem::Exit(line));
        self.ready.notify_all();
    }

    /// Attach `pty_id`; whether it was attached already.
    fn attach(&self, pty_id: &str) -> bool {
        let mut out = self.out.lock().unwrap();
        !out.attached.insert(pty_id.to_owned())
    }

    fn detach(&self, pty_id: &str) {
        let mut out = self.out.lock().unwrap();
        out.attached.remove(pty_id);
    }

    fn close(&self) {
        self.out.lock().unwrap().closed = true;
        self.ready.notify_all();
        self.stream.shutdown();
    }

    /// Give the writer up to `timeout` to send the replies queued, such as `shutdown`'s.
    fn drain(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let out = self.out.lock().unwrap();
            if out.closed || out.control.is_empty() {
                return;
            }
            drop(out);
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// The writer: control first, then data, until the link closes or a write fails.
    fn write_loop(&self, mut stream: Stream) {
        loop {
            let line = {
                let mut out = self.out.lock().unwrap();
                loop {
                    if out.closed {
                        break None;
                    }
                    if let Some(line) = out.control.pop_front() {
                        out.control_bytes -= line.len();
                        break Some(line);
                    }
                    match out.data.pop_front() {
                        Some(DataItem::Data {
                            pty_id,
                            line,
                            bytes,
                        }) => {
                            if let Some(queued) = out.queued.get_mut(&pty_id) {
                                *queued = queued.saturating_sub(bytes);
                            }
                            break Some(line);
                        }
                        Some(DataItem::Exit(line)) => break Some(line),
                        None => out = self.ready.wait(out).unwrap(),
                    }
                }
            };
            let Some(line) = line else { break };
            if stream.write_all(&line).is_err() {
                self.close();
                break;
            }
        }
        stream.shutdown();
    }
}

/// Where every terminal's output goes: to the client, if one is connected.
#[derive(Default)]
struct Router {
    client: Mutex<Option<Arc<Link>>>,
}

impl Router {
    fn link(&self) -> Option<Arc<Link>> {
        self.client.lock().unwrap().clone()
    }
}

impl PtyEvents for Router {
    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
        if let Some(link) = self.link() {
            link.data(pty_id, offset, bytes);
        }
    }

    fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
        if let Some(link) = self.link() {
            link.exit(pty_id, exit_code);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The daemon
// ---------------------------------------------------------------------------------------------

struct Daemon {
    host: PtyHost,
    router: Arc<Router>,
    token: String,
    build_id: String,
    started_at_ms: i64,
    data_budget: usize,
    me: Identity,
    identify: Box<Identify>,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    /// When the last client left, or the daemon started.
    idle_since: Mutex<Option<Instant>>,
    stopping: AtomicBool,
}

/// A daemon that is running. [`Running::wait`] returns once it has exited.
pub struct Running {
    daemon: Arc<Daemon>,
    endpoint: String,
    idle_exit: Duration,
    layout: Layout,
    lock: Mutex<Option<DaemonLock>>,
}

/// Start a daemon: take the lock, write the token, listen, and say where in `endpoint.json`.
/// `Ok(None)` when another daemon holds the lock.
pub fn start(options: Options) -> Result<Option<Running>, String> {
    let layout = options.layout.clone();
    access::prepare_run_dir(&layout).map_err(|e| format!("the session host's folder: {e}"))?;
    let Some(lock) = DaemonLock::try_acquire(&layout.lock()).map_err(|e| format!("lock: {e}"))?
    else {
        return Ok(None);
    };
    // A dead daemon's, which a client must not take for this one's.
    let _ = std::fs::remove_file(layout.endpoint_file());
    let token = access::write_token(&layout).map_err(|e| format!("token: {e}"))?;
    let listener = Listener::bind(&layout).map_err(|e| format!("endpoint: {e}"))?;
    let endpoint = listener.endpoint();
    let daemon = Arc::new(Daemon {
        host: PtyHost::default(),
        router: Arc::new(Router::default()),
        token,
        build_id: options.build_id.clone(),
        started_at_ms: crate::now_ms(),
        data_budget: options.data_budget,
        me: options.me,
        identify: options.identify,
        log: options.log,
        idle_since: Mutex::new(Some(Instant::now())),
        stopping: AtomicBool::new(false),
    });
    let accepting = Arc::clone(&daemon);
    std::thread::spawn(move || loop {
        let stream = match listener.accept() {
            Ok(stream) => stream,
            Err(e) => {
                (accepting.log)(&format!("accept failed: {e}"));
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        if accepting.stopping.load(Ordering::SeqCst) {
            stream.shutdown();
            return;
        }
        let daemon = Arc::clone(&accepting);
        std::thread::spawn(move || daemon.serve(stream));
    });
    let info = EndpointInfo {
        pid: std::process::id(),
        build_id: options.build_id,
        protocol: Range::OURS,
        endpoint: endpoint.clone(),
    };
    write_atomically(
        &layout.endpoint_file(),
        &serde_json::to_vec_pretty(&info).unwrap(),
    )
    .map_err(|e| format!("endpoint.json: {e}"))?;
    (daemon.log)(&format!(
        "started: pid {}, build {}",
        std::process::id(),
        daemon.build_id
    ));
    Ok(Some(Running {
        daemon,
        endpoint,
        idle_exit: options.idle_exit,
        layout,
        lock: Mutex::new(Some(lock)),
    }))
}

fn write_atomically(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    std::fs::rename(tmp, path)
}

impl Running {
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// Until `shutdown`, or until the daemon has had no client and nothing running for
    /// `idle_exit`. Then the files go, and the lock is let go.
    pub fn wait(&self) {
        loop {
            std::thread::sleep(Duration::from_millis(100));
            if self.daemon.stopping.load(Ordering::SeqCst) {
                break;
            }
            // Decided with the client slot held, so no client can arrive meanwhile.
            let client = self.daemon.router.client.lock().unwrap();
            if client.is_some() {
                continue;
            }
            let mut idle = self.daemon.idle_since.lock().unwrap();
            if self.daemon.host.live_count() > 0 {
                // Something runs: the clock starts again when it ends.
                *idle = Some(Instant::now());
            } else if idle.get_or_insert_with(Instant::now).elapsed() >= self.idle_exit {
                (self.daemon.log)("idle: no client and nothing running");
                self.daemon.stopping.store(true, Ordering::SeqCst);
                break;
            }
        }
        self.daemon.stopping.store(true, Ordering::SeqCst);
        self.daemon.host.kill_all();
        if let Some(link) = self.daemon.router.link() {
            link.drain(Duration::from_secs(1));
            link.close();
        }
        // Wake the accepting thread, which then ends.
        let _ = access::connect(&self.endpoint);
        let _ = std::fs::remove_file(self.layout.endpoint_file());
        let _ = std::fs::remove_file(self.layout.token());
        #[cfg(unix)]
        let _ = std::fs::remove_file(self.layout.socket());
        self.lock.lock().unwrap().take();
        (self.daemon.log)("exited");
    }

    /// For the tests: what the daemon's host has.
    pub fn live_count(&self) -> usize {
        self.daemon.host.live_count()
    }

    /// For the tests: how many terminals the daemon has, running or not.
    pub fn started_count(&self) -> usize {
        self.daemon.host.list().len()
    }
}

impl Daemon {
    fn refuse(&self, mut stream: Stream, who: &str, reason: &str) {
        (self.log)(&format!("refused {who}: {reason}"));
        let _ = stream.write_all(&proto::line(&FromDaemon::Refused {
            reason: reason.to_owned(),
        }));
        stream.shutdown();
    }

    /// One connection, from its `hello` to its end.
    fn serve(self: Arc<Self>, stream: Stream) {
        let Ok(read_half) = stream.try_clone() else {
            return;
        };
        let mut reader = BufReader::new(read_half);
        let hello = match proto::read_line(&mut reader, proto::MAX_HELLO) {
            Ok(Some(line)) => serde_json::from_slice::<Hello>(&line).ok(),
            _ => None,
        };
        // Asked after the client has written: Windows says who it is only then.
        let peer = (self.identify)(&stream);
        let who = match &peer {
            Ok(peer) => format!("user {} login {:?}", peer.user, peer.login),
            Err(_) => "an unknown client".to_owned(),
        };
        let Some(hello) = hello else {
            return self.refuse(stream, &who, "no hello");
        };
        let peer = match peer {
            Ok(peer) => peer,
            Err(e) => return self.refuse(stream, &who, &format!("cannot tell who it is: {e}")),
        };
        if let Err(reason) = access::check_client(&self.me, &peer) {
            return self.refuse(stream, &who, &reason);
        }
        if !access::tokens_match(&hello.token, &self.token) {
            return self.refuse(stream, &who, "wrong token");
        }
        let Some(protocol) = Range::OURS.common(hello.protocol) else {
            return self.refuse(stream, &who, "no protocol in common");
        };
        let (Ok(writer_half), Ok(link_half)) = (stream.try_clone(), stream.try_clone()) else {
            return self.refuse(stream, &who, "out of resources");
        };
        let link = Link::new(self.data_budget, link_half);
        {
            let mut client = self.router.client.lock().unwrap();
            if self.stopping.load(Ordering::SeqCst) {
                drop(client);
                return self.refuse(stream, &who, "the session host is stopping");
            }
            if client.is_some() {
                drop(client);
                return self.refuse(stream, &who, "another client is connected");
            }
            *client = Some(Arc::clone(&link));
            *self.idle_since.lock().unwrap() = None;
        }
        (self.log)(&format!("connected: {who}, build {}", hello.build_id));
        link.control(&FromDaemon::Welcome {
            protocol,
            build_id: self.build_id.clone(),
            pid: std::process::id(),
            started_at_ms: self.started_at_ms,
            capabilities: vec![proto::KEYED_SPAWN.to_owned()],
        });
        let writer = {
            let link = Arc::clone(&link);
            std::thread::spawn(move || link.write_loop(writer_half))
        };

        while let Ok(Some(line)) = proto::read_line(&mut reader, proto::MAX_LINE) {
            let Ok(request) = serde_json::from_slice::<Request>(&line) else {
                (self.log)("a line that is not a request; closing");
                break;
            };
            let daemon = Arc::clone(&self);
            let link_for_call = Arc::clone(&link);
            // Starting and ending may take seconds (a network folder, a process tree); the rest
            // is quick and keeps its order.
            let slow = matches!(
                request.call,
                Call::Spawn { .. } | Call::Kill { .. } | Call::Shutdown { .. }
            );
            let run = move || {
                let id = request.id;
                if let Call::Attach { pty_id } = &request.call {
                    if let Err(err) = daemon.attach(&link_for_call, id, pty_id) {
                        link_for_call.control(&FromDaemon::Reply {
                            id,
                            ok: None,
                            err: Some(err),
                        });
                    }
                    return;
                }
                let shutting_down = matches!(request.call, Call::Shutdown { .. });
                let reply = match daemon.call(&link_for_call, request.call) {
                    Ok(ok) => FromDaemon::Reply {
                        id,
                        ok: Some(ok),
                        err: None,
                    },
                    Err(err) => FromDaemon::Reply {
                        id,
                        ok: None,
                        err: Some(err),
                    },
                };
                let ended = shutting_down && matches!(reply, FromDaemon::Reply { err: None, .. });
                link_for_call.control(&reply);
                if ended {
                    // After the reply is queued: `wait` sends it before it closes the link.
                    daemon.stopping.store(true, Ordering::SeqCst);
                }
            };
            if slow {
                std::thread::spawn(run);
            } else {
                run();
            }
        }

        link.close();
        stream.shutdown();
        let _ = writer.join();
        let mut client = self.router.client.lock().unwrap();
        if client.as_ref().is_some_and(|c| Arc::ptr_eq(c, &link)) {
            *client = None;
            *self.idle_since.lock().unwrap() = Some(Instant::now());
        }
        drop(client);
        (self.log)(&format!("disconnected: {who}"));
    }

    /// The snapshot and the attach in one step (see [`Link::attached`]).
    fn attach(&self, link: &Link, id: u64, pty_id: &str) -> Result<(), String> {
        let info = self.host.info(pty_id)?;
        self.host.snapshot_then(pty_id, |bytes, end_offset| {
            let reply = json(&Attached {
                data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
                end_offset,
                alive: info.alive,
                exit_code: info.exit_code,
            });
            link.attached(id, pty_id, reply);
        })
    }

    fn call(&self, link: &Link, call: Call) -> Result<Value, String> {
        match call {
            Call::Ping => Ok(Value::Null),
            Call::List => Ok(json(&self.host.list())),
            Call::Pids => Ok(json(&self.host.live_pids())),
            Call::Spawn { req, secrets } => {
                let pty_id = req.pty_id.clone();
                // Output from its first byte goes to the client that started it.
                let was_attached = link.attach(&pty_id);
                let events: Arc<dyn PtyEvents> = self.router.clone();
                self.host
                    .spawn_keyed(req, secrets.unwrap_or_default(), events)
                    .map(|info| json(&info))
                    .inspect_err(|_| {
                        // Not a terminal that is there already under that id.
                        if !was_attached {
                            link.detach(&pty_id)
                        }
                    })
            }
            Call::Write { pty_id, data_b64 } => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data_b64)
                    .map_err(|e| format!("not base64: {e}"))?;
                self.host.write(&pty_id, &bytes).map(|()| Value::Null)
            }
            Call::Resize { pty_id, cols, rows } => {
                self.host.resize(&pty_id, cols, rows).map(|()| Value::Null)
            }
            Call::Kill { pty_id } => self.host.kill(&pty_id).map(|()| Value::Null),
            Call::Forget { pty_id } => {
                self.host.forget(&pty_id)?;
                link.detach(&pty_id);
                Ok(Value::Null)
            }
            // Answered by `attach`, which queues its own reply.
            Call::Attach { .. } => Err("attach is answered elsewhere".to_owned()),
            Call::Shutdown { end_sessions } => {
                if !end_sessions && self.host.live_count() > 0 {
                    return Err("sessions are running; shutting down ends them".to_owned());
                }
                (self.log)("shutdown asked for: ending every session");
                self.host.kill_all();
                Ok(Value::Null)
            }
        }
    }
}

fn json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("replies serialize")
}
