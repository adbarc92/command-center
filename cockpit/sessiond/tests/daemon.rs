//! The daemon and its client, end to end over the real endpoint: the reattach the work graph asks
//! for, and the access checks that keep every other client out.

use std::collections::HashMap;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sessiond::access::{self, Identity};
use sessiond::client::{self, Client, ConnectError};
use sessiond::layout::Layout;
use sessiond::lock::DaemonLock;
use sessiond::proto::{self, FromDaemon, Hello, Range};
use sessiond::pty::{PtyEvents, PtySpawnRequest};
use sessiond::secrets::{LaunchSecrets, RedactedEnv};
use sessiond::server::{self, Options, Running};

const PATIENCE: Duration = Duration::from_secs(90);

static NEXT: AtomicU32 = AtomicU32::new(0);

fn layout() -> Layout {
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    let data = std::env::temp_dir().join(format!("sessiond-it-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data);
    let run = if cfg!(windows) {
        data.join("sessiond").join("test")
    } else {
        data.join("run")
    };
    Layout::at(&data, "test", run)
}

fn options(layout: &Layout) -> Options {
    let mut options = Options::new(layout.clone(), "ab".repeat(32)).unwrap();
    options.log = Arc::new(|line| eprintln!("daemon: {line}"));
    options
}

/// A daemon in this process, waited for on a thread of its own.
fn start(options: Options) -> (Arc<Running>, std::thread::JoinHandle<()>) {
    let running = Arc::new(server::start(options).unwrap().expect("the lock"));
    let waiting = Arc::clone(&running);
    let handle = std::thread::spawn(move || waiting.wait());
    (running, handle)
}

#[derive(Default)]
struct Seen {
    output: HashMap<String, Vec<(u64, Vec<u8>)>>,
    exits: Vec<(String, Option<i64>)>,
}

#[derive(Default, Clone)]
struct Events(Arc<Mutex<Seen>>);

impl PtyEvents for Events {
    fn data(&self, pty_id: &str, offset: u64, bytes: &[u8]) {
        let mut seen = self.0.lock().unwrap();
        seen.output
            .entry(pty_id.to_owned())
            .or_default()
            .push((offset, bytes.to_vec()));
    }
    fn exit(&self, pty_id: &str, exit_code: Option<i64>) {
        self.0
            .lock()
            .unwrap()
            .exits
            .push((pty_id.to_owned(), exit_code));
    }
}

impl Events {
    fn text(&self, pty_id: &str) -> String {
        let seen = self.0.lock().unwrap();
        let bytes: Vec<u8> = seen
            .output
            .get(pty_id)
            .map(|chunks| chunks.iter().flat_map(|(_, b)| b.clone()).collect())
            .unwrap_or_default();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn wait_for(&self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + PATIENCE;
        while !done(self) {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

fn connect(layout: &Layout, events: &Events) -> Result<Arc<Client>, ConnectError> {
    let exe = std::env::current_exe().unwrap();
    client::connect(
        layout,
        &move |_| exe.clone(),
        "test-build",
        Arc::new(events.clone()),
        Box::new(|| {}),
    )
}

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

fn long_running(pty_id: &str) -> PtySpawnRequest {
    shell(
        pty_id,
        "[Console]::WriteLine('READY'); Start-Sleep -Seconds 600",
        "echo READY; sleep 600",
    )
}

fn token(layout: &Layout) -> String {
    access::read_token(layout).unwrap()
}

fn endpoint(layout: &Layout) -> String {
    client::read_endpoint(layout).unwrap().endpoint
}

/// `hello` sent by hand, and the first line that comes back.
fn raw_hello(layout: &Layout, hello: &Hello) -> FromDaemon {
    let mut stream = access::connect(&endpoint(layout)).unwrap();
    stream.write_all(&proto::line(hello)).unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let line = proto::read_line(&mut reader, proto::MAX_LINE)
        .unwrap()
        .expect("an answer");
    stream.shutdown();
    serde_json::from_slice(&line).unwrap()
}

fn refused_because(answer: FromDaemon) -> String {
    match answer {
        FromDaemon::Refused { reason } => reason,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn end(client: &Client, handle: std::thread::JoinHandle<()>) {
    client.shutdown().unwrap();
    handle.join().unwrap();
}

#[test]
fn a_terminal_outlives_its_client_and_reattaches_with_its_output_and_no_gap() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let first = Events::default();
    let client = connect(&layout, &first).unwrap();
    client
        .spawn(shell(
            "p1",
            "[Console]::WriteLine('BEFORE'); Start-Sleep -Milliseconds 1500; \
             [Console]::WriteLine('DURING'); $l = [Console]::ReadLine(); \
             [Console]::WriteLine('GOT-' + $l); Start-Sleep -Seconds 600",
            "echo BEFORE; sleep 1.5; echo DURING; read l; echo GOT-$l; sleep 600",
        ))
        .unwrap();
    first.wait_for("BEFORE", |e| e.text("p1").contains("BEFORE"));

    // The app goes away; the terminal goes on, and prints while nobody is connected.
    client.close();
    first.wait_for("the disconnect", |_| !client.is_connected());
    std::thread::sleep(Duration::from_millis(2500));
    assert!(!first.text("p1").contains("DURING"));

    let second = Events::default();
    let client = connect(&layout, &second).unwrap();
    let list = client.list().unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].alive);
    assert_eq!(list[0].session_id.as_deref(), Some("session-1"));
    assert_eq!(client.live_count(), 1);

    let attached = client.attach("p1").unwrap();
    assert!(attached.alive);
    let ring = base64_decode(&attached.data_b64);
    let ring = String::from_utf8_lossy(&ring);
    assert!(
        ring.contains("BEFORE") && ring.contains("DURING"),
        "{ring:?}"
    );

    client.write("p1", b"x\r").unwrap();
    second.wait_for("GOT-x", |e| e.text("p1").contains("GOT-x"));
    let seen = second.0.lock().unwrap();
    let chunks = &seen.output["p1"];
    // The first chunk after the attach starts no later than where the snapshot ended, and every
    // later one where the one before it ended.
    assert!(
        chunks[0].0 <= attached.end_offset,
        "a gap after the snapshot"
    );
    for pair in chunks.windows(2) {
        assert_eq!(pair[1].0, pair[0].0 + pair[0].1.len() as u64, "a gap");
    }
    drop(seen);

    end(&client, handle);
}

/// MODEL PROVIDERS: a keyed start through the daemon: its variables reach the process last, what
/// they replace is gone, and none of it is in the terminal's info.
#[test]
fn a_keyed_starts_secrets_reach_the_process_through_the_daemon_and_not_its_info() {
    const CANARY: &str = "sk-ant-FAKE-daemon-canary-42";
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let events = Events::default();
    let client = connect(&layout, &events).unwrap();
    let mut req = shell(
        "k1",
        "[Console]::WriteLine('K=' + $env:ANTHROPIC_AUTH_TOKEN + '|' + $env:ANTHROPIC_BASE_URL + '|' + $env:CC_PLAIN + ';')",
        r#"echo "K=$ANTHROPIC_AUTH_TOKEN|$ANTHROPIC_BASE_URL|$CC_PLAIN;""#,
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
    let mut set = RedactedEnv::default();
    set.insert("ANTHROPIC_AUTH_TOKEN", CANARY);
    let secrets = LaunchSecrets {
        remove: vec!["ANTHROPIC_BASE_URL".into()],
        set,
    };
    let info = client.spawn_keyed(req, Some(secrets)).unwrap();
    let expected = format!("K={CANARY}||plain;");
    events.wait_for(&expected, |e| e.text("k1").contains(&expected));
    let shown = format!(
        "{} {:?} {:?}",
        serde_json::to_string(&info).unwrap(),
        info,
        client.list().unwrap()
    );
    assert!(!shown.contains(CANARY), "{shown}");

    end(&client, handle);
}

#[test]
fn shutdown_ends_every_session_removes_the_endpoint_and_lets_go_of_the_lock() {
    let layout = layout();
    let (running, handle) = start(options(&layout));
    let events = Events::default();
    let client = connect(&layout, &events).unwrap();
    client.spawn(long_running("a")).unwrap();
    client.spawn(long_running("b")).unwrap();
    events.wait_for("both to start", |e| {
        e.text("a").contains("READY") && e.text("b").contains("READY")
    });
    assert!(DaemonLock::is_held(&layout.lock()));

    end(&client, handle);
    assert_eq!(running.live_count(), 0);
    assert!(!layout.endpoint_file().exists());
    assert!(!layout.token().exists());
    assert!(!DaemonLock::is_held(&layout.lock()));
}

#[test]
fn a_second_daemon_does_not_start_beside_the_first() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    assert!(server::start(options(&layout)).unwrap().is_none());
    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}

#[test]
fn idle_exit_waits_for_running_terminals_and_a_client() {
    let layout = layout();
    let mut opts = options(&layout);
    opts.idle_exit = Duration::from_millis(300);
    let (running, handle) = start(opts);
    let events = Events::default();
    let client = connect(&layout, &events).unwrap();
    client.spawn(long_running("p1")).unwrap();
    events.wait_for("READY", |e| e.text("p1").contains("READY"));
    client.close();
    std::thread::sleep(Duration::from_millis(1500));
    assert!(!handle.is_finished(), "a terminal still runs");
    assert_eq!(running.live_count(), 1);

    let client = connect(&layout, &events).unwrap();
    client.kill("p1").unwrap();
    events.wait_for("the exit", |e| !e.0.lock().unwrap().exits.is_empty());
    std::thread::sleep(Duration::from_millis(1000));
    assert!(!handle.is_finished(), "a client is connected");
    client.close();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !handle.is_finished() {
        assert!(
            Instant::now() < deadline,
            "the daemon did not exit when idle"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!DaemonLock::is_held(&layout.lock()));
}

// ---------------------------------------------------------------------------------------------
// Who may connect
// ---------------------------------------------------------------------------------------------

#[test]
fn a_client_without_the_token_is_refused() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    for wrong in ["", "00", &"0".repeat(64)] {
        let reason = refused_because(raw_hello(
            &layout,
            &Hello {
                protocol: Range::OURS,
                build_id: "x".into(),
                token: wrong.to_owned(),
            },
        ));
        assert_eq!(reason, "wrong token");
    }
    // Through the client too: it says so, and nothing is connected.
    let stream = access::connect(&endpoint(&layout)).unwrap();
    let err = client::handshake(
        stream,
        "x",
        &"f".repeat(64),
        Arc::new(Events::default()),
        Box::new(|| {}),
    )
    .err()
    .expect("refused");
    assert!(err.to_string().contains("wrong token"), "{err}");
    // A line that is not a hello.
    let mut stream = access::connect(&endpoint(&layout)).unwrap();
    stream.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let line = proto::read_line(&mut reader, proto::MAX_LINE)
        .unwrap()
        .unwrap();
    let answer: FromDaemon = serde_json::from_slice(&line).unwrap();
    assert_eq!(refused_because(answer), "no hello");

    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}

#[test]
fn a_client_of_another_user_level_or_login_is_refused_even_with_the_token() {
    let me = Identity::current().unwrap();
    let others = [
        Identity {
            user: "S-1-5-21-0-0-0-4242".into(),
            ..me.clone()
        },
        Identity {
            integrity: Some(4096),
            ..me.clone()
        },
        Identity {
            login: Some(4242),
            ..me.clone()
        },
    ];
    for other in others {
        // Levels and logins are Windows's; elsewhere only the user is compared.
        if other.user == me.user && cfg!(unix) {
            continue;
        }
        let layout = layout();
        let mut opts = options(&layout);
        // Who the system says the client is: `other`, until the test ends the daemon as itself.
        let pretend = Arc::new(Mutex::new(Some(other.clone())));
        let pretending = Arc::clone(&pretend);
        opts.identify = Box::new(move |stream| match pretending.lock().unwrap().clone() {
            Some(other) => Ok(other),
            None => stream.peer_identity(),
        });
        let (_running, handle) = start(opts);
        let reason = refused_because(raw_hello(
            &layout,
            &Hello {
                protocol: Range::OURS,
                build_id: "x".into(),
                token: token(&layout),
            },
        ));
        assert!(
            reason.contains("another user")
                || reason.contains("integrity")
                || reason.contains("login"),
            "{other:?}: {reason}"
        );
        pretend.lock().unwrap().take();
        let client = connect(&layout, &Events::default()).unwrap();
        end(&client, handle);
    }
}

#[test]
fn a_second_client_is_refused_while_one_is_connected() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let first = connect(&layout, &Events::default()).unwrap();
    let err = connect(&layout, &Events::default()).err().expect("refused");
    assert!(err.to_string().contains("another client"), "{err}");
    first.close();
    let deadline = Instant::now() + Duration::from_secs(10);
    let second = loop {
        match connect(&layout, &Events::default()) {
            Ok(client) => break client,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => panic!("{e}"),
        }
    };
    end(&second, handle);
}

#[test]
fn a_client_with_no_protocol_in_common_is_refused() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    for protocol in [Range { min: 99, max: 99 }, Range { min: 0, max: 0 }] {
        let reason = refused_because(raw_hello(
            &layout,
            &Hello {
                protocol,
                build_id: "x".into(),
                token: token(&layout),
            },
        ));
        assert_eq!(reason, "no protocol in common");
    }
    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}

#[test]
fn the_client_refuses_a_daemon_that_is_not_the_expected_program() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let elsewhere = PathBuf::from(if cfg!(windows) {
        r"C:\elsewhere\vantage-sessiond.exe"
    } else {
        "/elsewhere/vantage-sessiond"
    });
    let err = client::connect(
        &layout,
        &move |_| elsewhere.clone(),
        "x",
        Arc::new(Events::default()),
        Box::new(|| {}),
    )
    .err()
    .expect("refused");
    assert!(
        err.to_string().contains("not the expected program"),
        "{err}"
    );
    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}

#[test]
fn with_no_daemon_the_client_says_so() {
    let layout = layout();
    assert!(matches!(
        connect(&layout, &Events::default()),
        Err(ConnectError::NoDaemon)
    ));
}

#[cfg(windows)]
#[test]
fn the_pipe_denies_the_network_admits_only_this_user_and_keeps_lower_levels_out() {
    use sessiond::access::test_support;
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let me = Identity::current().unwrap();
    let stream = access::connect(&endpoint(&layout)).unwrap();
    let sddl = test_support::pipe_security(&stream).unwrap();
    stream.shutdown();
    // Protected, the network denied first, then this user alone.
    assert!(sddl.contains("D:P(D;;FA;;;NU)"), "{sddl}");
    assert_eq!(sddl.matches("(A;").count(), 1, "{sddl}");
    // The one allowed is this user, however the system writes it (`LA` for the Administrator).
    let allowed = &sddl[sddl.find("(A;;FA;;;").expect("an allow ACE") + 9..];
    let allowed = &allowed[..allowed.find(')').unwrap()];
    assert_eq!(
        test_support::resolve_sid(allowed).unwrap(),
        me.user,
        "{sddl}"
    );
    assert_eq!(sddl.matches("(D;").count(), 1, "{sddl}");
    // Lower integrity levels may neither write nor read.
    assert!(sddl.contains("(ML;;NWNR;;;"), "{sddl}");

    // A program of the same user at low integrity cannot open it at all.
    let err = test_support::connect_at_low_integrity(&endpoint(&layout))
        .expect_err("a low-integrity client must not open the pipe");
    assert_eq!(err.raw_os_error(), Some(5), "{err}");

    // A pipe name that is not one of ours is never opened, so a changed endpoint.json cannot
    // send the client to another computer.
    assert!(access::connect(r"\\otherhost\pipe\vantage-sessiond-00").is_err());
    assert!(access::connect(r"\\.\pipe\something-else").is_err());

    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}

#[test]
fn a_client_that_stops_reading_is_resynced_and_never_holds_a_terminal_up() {
    let layout = layout();
    let mut opts = options(&layout);
    opts.data_budget = 16 * 1024;
    let (running, handle) = start(opts);
    // By hand, so that nothing reads.
    let mut stream = access::connect(&endpoint(&layout)).unwrap();
    stream
        .write_all(&proto::line(&Hello {
            protocol: Range::OURS,
            build_id: "x".into(),
            token: token(&layout),
        }))
        .unwrap();
    let request = proto::Request {
        id: 1,
        call: proto::Call::Spawn {
            req: shell(
                "loud",
                "$s = 'y' * 90; for ($i = 0; $i -lt 6000; $i++) { [Console]::WriteLine(\"$i $s\") }",
                "i=0; while [ $i -lt 6000 ]; do echo \"$i yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\"; i=$((i+1)); done",
            ),
            secrets: None,
        },
    };
    stream.write_all(&proto::line(&request)).unwrap();
    // The terminal finishes although nobody reads what it printed.
    let deadline = Instant::now() + PATIENCE;
    loop {
        std::thread::sleep(Duration::from_millis(100));
        if started(&running) && running.live_count() == 0 {
            break;
        }
        assert!(Instant::now() < deadline, "the terminal was held up");
    }
    // Now read it all: a resync, and the exit, which is never dropped.
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let (mut resynced, mut exited) = (false, false);
    while !(resynced && exited) {
        let Some(line) = proto::read_line(&mut reader, proto::MAX_LINE).unwrap() else {
            break;
        };
        match serde_json::from_slice::<FromDaemon>(&line).unwrap() {
            FromDaemon::Resync { pty_id } => resynced |= pty_id == "loud",
            FromDaemon::Exit { pty_id, .. } => exited |= pty_id == "loud",
            _ => {}
        }
    }
    assert!(resynced, "no resync");
    assert!(exited, "no exit");
    stream.shutdown();
    let client = {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match connect(&layout, &Events::default()) {
                Ok(client) => break client,
                Err(_) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(e) => panic!("{e}"),
            }
        }
    };
    end(&client, handle);
}

/// Whether the daemon has started a terminal yet.
fn started(running: &Running) -> bool {
    running.started_count() > 0
}

fn base64_decode(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .unwrap()
}

#[test]
fn an_endpoint_file_whose_build_is_not_a_hash_is_not_followed() {
    let layout = layout();
    let (_running, handle) = start(options(&layout));
    let good = std::fs::read(layout.endpoint_file()).unwrap();
    let mut info = client::read_endpoint(&layout).unwrap();
    for bad in ["../../elsewhere", "/tmp/x", ""] {
        info.build_id = bad.to_owned();
        std::fs::write(layout.endpoint_file(), serde_json::to_vec(&info).unwrap()).unwrap();
        let err = connect(&layout, &Events::default()).err().expect("refused");
        assert!(err.to_string().contains("no build"), "{bad}: {err}");
    }
    std::fs::write(layout.endpoint_file(), good).unwrap();
    let client = connect(&layout, &Events::default()).unwrap();
    end(&client, handle);
}
