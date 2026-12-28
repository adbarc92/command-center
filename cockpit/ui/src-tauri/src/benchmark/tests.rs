//! The benchmark runner against the real chats (`Channels`) and a helper that is nothing: no
//! agent, no network and no spending. What the helper was asked to start is what is counted.

use super::*;
use crate::agent_host::channels::{HelperLink, Spawn};
use crate::agent_host::commands::tabs_chats;
use crate::agent_host::protocol::{HostCommand, HostEvent};
use crate::agent_host::HelperEvent;
use crate::providers::FakeKeyStore;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The chat helper, as a recorder: how many were started, what they were told, and the test's
/// end of what they say.
#[derive(Default)]
struct Helper {
    spawned: AtomicUsize,
    told: Mutex<Vec<HostCommand>>,
    says: Mutex<Option<mpsc::Sender<HelperEvent>>>,
}

struct Link(Arc<Helper>);

impl HelperLink for Link {
    fn send(&self, cmd: &HostCommand) -> std::io::Result<()> {
        self.0.told.lock().unwrap().push(cmd.clone());
        Ok(())
    }
    fn pid(&self) -> u32 {
        1
    }
    fn shutdown(self: Box<Self>, _: Duration) {}
}

impl Helper {
    fn spawned(&self) -> usize {
        self.spawned.load(Ordering::SeqCst)
    }

    fn told(&self) -> Vec<HostCommand> {
        self.told.lock().unwrap().clone()
    }

    /// The agents it was asked to start.
    fn opens(&self) -> Vec<HostCommand> {
        let opens = |cmd: &HostCommand| matches!(cmd, HostCommand::Open { .. });
        self.told().into_iter().filter(opens).collect()
    }

    /// The prompts it was given, in order.
    fn prompts(&self) -> Vec<String> {
        self.told()
            .into_iter()
            .filter_map(|cmd| match cmd {
                HostCommand::Send { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn closes(&self) -> usize {
        let closes = |cmd: &&HostCommand| matches!(cmd, HostCommand::Close { .. });
        self.told().iter().filter(closes).count()
    }

    fn say(&self, event: HostEvent) {
        let says = self.says.lock().unwrap();
        says.as_ref()
            .expect("a helper was started")
            .send(HelperEvent::Event(event))
            .unwrap();
    }

    fn sdk(&self, channel_id: &str, message: Value) {
        self.say(HostEvent::Sdk {
            channel_id: channel_id.into(),
            message,
        });
    }

    /// One whole turn of a synthetic agent: it starts, and its result comes.
    fn answer(&self, channel_id: &str, session_id: &str) {
        self.sdk(
            channel_id,
            json!({"type": "system", "subtype": "init", "session_id": session_id}),
        );
        self.sdk(
            channel_id,
            json!({"type": "result", "subtype": "success", "is_error": false,
                   "usage": {"input_tokens": 3, "output_tokens": 2}}),
        );
    }
}

/// The operator, answering every dialog as told, and what they were shown.
struct Operator {
    yes: AtomicBool,
    shown: Mutex<Vec<(String, String)>>,
}

impl Confirm for Arc<Operator> {
    fn confirm(&self, title: &str, message: &str) -> bool {
        self.shown
            .lock()
            .unwrap()
            .push((title.to_owned(), message.to_owned()));
        self.yes.load(Ordering::SeqCst)
    }
}

struct Bench {
    benchmarks: Arc<Benchmarks>,
    chats: Arc<Channels>,
    helper: Arc<Helper>,
    operator: Arc<Operator>,
    config: Arc<Mutex<AppConfig>>,
    projects_root: PathBuf,
    work_dir: PathBuf,
    dir: PathBuf,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn tmp_dir() -> PathBuf {
    static N: AtomicUsize = AtomicUsize::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("vantage-benchmark-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn bench() -> Bench {
    bench_with(CONFIRMATION_TTL, Duration::from_secs(20))
}

fn bench_with(confirmation_ttl: Duration, turn_timeout: Duration) -> Bench {
    let helper = Arc::new(Helper::default());
    let starting = Arc::clone(&helper);
    let spawn: Box<Spawn> = Box::new(move || {
        starting.spawned.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        *starting.says.lock().unwrap() = Some(tx);
        Ok((
            Box::new(Link(Arc::clone(&starting))) as Box<dyn HelperLink>,
            rx,
        ))
    });
    let chats = Channels::new(spawn, Box::new(|_| {}));
    let operator = Arc::new(Operator {
        yes: AtomicBool::new(true),
        shown: Mutex::new(Vec::new()),
    });
    let config = Arc::new(Mutex::new(AppConfig::default()));
    let reading = Arc::clone(&config);
    let load: Arc<LoadConfig> = Arc::new(move || Ok(reading.lock().unwrap().clone()));
    let find_program: Arc<FindProgram> =
        Arc::new(|_: &LaunchProfile, _: &Path| Ok(PathBuf::from("C:/tools/claude.exe")));
    let dir = tmp_dir();
    let (work_dir, projects_root) = (dir.join("benchmarks"), dir.join("projects"));
    let benchmarks = Benchmarks::new(Env {
        agents: Box::new(ChatAgents {
            chats: Arc::clone(&chats),
            keys: Arc::new(FakeKeyStore::default()),
        }),
        confirm: Box::new(Arc::clone(&operator)),
        config: load,
        find_program,
        work_dir: work_dir.clone(),
        projects_root: projects_root.clone(),
        confirmation_ttl,
        turn_timeout,
    });
    let hearing = Arc::clone(&benchmarks);
    chats.add_listener(Arc::new(move |envelope: &ChatEnvelope| {
        hearing.on_chat(envelope)
    }));
    Bench {
        benchmarks,
        chats,
        helper,
        operator,
        config,
        projects_root,
        work_dir,
        dir,
    }
}

impl Bench {
    fn plan(&self, model: Option<&str>) -> BenchmarkPlan {
        self.benchmarks
            .plan("claude", model.map(str::to_owned))
            .unwrap()
    }

    /// Plans, has the operator confirm, and starts.
    fn started(&self) -> BenchmarkRun {
        let plan = self.plan(None);
        let confirmation = self.benchmarks.confirm(&plan).unwrap();
        self.benchmarks.start(&plan, &confirmation).unwrap()
    }

    fn run(&self) -> BenchmarkRun {
        self.benchmarks.runs().remove(0)
    }

    /// Nothing was started, and nothing is there to be mistaken for a start.
    fn assert_nothing_started(&self) {
        assert_eq!(self.helper.spawned(), 0, "no helper was started");
        assert!(self.helper.told().is_empty(), "nothing was asked of one");
        assert!(self.chats.list().is_empty(), "no chat was opened");
        assert!(self.benchmarks.runs().is_empty(), "no run was recorded");
        assert!(!self.work_dir.exists(), "no folder was made");
    }
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn channel_of(run: &BenchmarkRun) -> String {
    format!("{CHANNEL_PREFIX}{}", run.id)
}

// ---------------------------------------------------------------------------------------------
// Nothing starts without the operator's yes
// ---------------------------------------------------------------------------------------------

#[test]
fn a_start_without_a_confirmation_starts_no_agent() {
    let b = bench();
    let plan = b.plan(None);
    for confirmation in ["", "made-up", "00000000-0000-4000-8000-000000000000"] {
        let err = b.benchmarks.start(&plan, confirmation).unwrap_err();
        assert!(err.contains("not confirmed"), "{confirmation:?}: {err}");
    }
    b.assert_nothing_started();
    assert!(
        b.operator.shown.lock().unwrap().is_empty(),
        "planning and a refused start show no dialog"
    );
}

#[test]
fn a_declined_dialog_leaves_no_confirmation() {
    let b = bench();
    let plan = b.plan(None);
    b.operator.yes.store(false, Ordering::SeqCst);
    let err = b.benchmarks.confirm(&plan).unwrap_err();
    assert!(err.contains("not confirmed"), "{err}");
    assert_eq!(b.operator.shown.lock().unwrap().len(), 1);
    assert!(b.benchmarks.start(&plan, "").is_err());
    b.assert_nothing_started();

    // A yes that was given is taken back by a later no.
    b.operator.yes.store(true, Ordering::SeqCst);
    let confirmation = b.benchmarks.confirm(&plan).unwrap();
    b.operator.yes.store(false, Ordering::SeqCst);
    assert!(b.benchmarks.confirm(&plan).is_err());
    let err = b.benchmarks.start(&plan, &confirmation).unwrap_err();
    assert!(err.contains("not confirmed"), "{err}");
    b.assert_nothing_started();
}

#[test]
fn a_confirmation_for_one_plan_does_not_start_another() {
    let b = bench();
    let (plan_a, plan_b) = (b.plan(None), b.plan(Some("claude-opus-4-8")));
    assert_ne!(plan_a, plan_b);
    let confirmation = b.benchmarks.confirm(&plan_a).unwrap();
    let err = b.benchmarks.start(&plan_b, &confirmation).unwrap_err();
    assert!(err.contains("not this benchmark"), "{err}");
    b.assert_nothing_started();
    // And it is used up: the plan it was for does not start with it either.
    let err = b.benchmarks.start(&plan_a, &confirmation).unwrap_err();
    assert!(err.contains("not confirmed"), "{err}");
    b.assert_nothing_started();
}

#[test]
fn a_plan_the_window_changed_is_not_even_asked_about() {
    let b = bench();
    let honest = b.plan(None);
    let mut more = honest.clone();
    more.prompts.push("One more, unseen.".into());
    let mut cheaper = honest.clone();
    cheaper.cost_note = "Free.".into();
    let mut elsewhere = honest.clone();
    elsewhere.program = "C:/elsewhere/claude.exe".into();
    for changed in [more, cheaper, elsewhere] {
        let err = b.benchmarks.confirm(&changed).unwrap_err();
        assert!(err.contains("Not asked"), "{err}");
        // Nor does the honest plan's confirmation start it.
        let confirmation = b.benchmarks.confirm(&honest).unwrap();
        assert!(b.benchmarks.start(&changed, &confirmation).is_err());
    }
    b.assert_nothing_started();
}

#[test]
fn a_confirmation_starts_one_run_only() {
    let b = bench();
    let plan = b.plan(None);
    let confirmation = b.benchmarks.confirm(&plan).unwrap();
    let run = b.benchmarks.start(&plan, &confirmation).unwrap();
    assert_eq!(run.status, RunStatus::Running);
    assert_eq!(b.helper.spawned(), 1);
    assert_eq!(b.helper.opens().len(), 1);
    b.benchmarks.stop(&run.id).unwrap();

    let err = b.benchmarks.start(&plan, &confirmation).unwrap_err();
    assert!(err.contains("not confirmed"), "{err}");
    assert_eq!(b.helper.spawned(), 1, "no second helper");
    assert_eq!(b.helper.opens().len(), 1, "no second agent");
    assert_eq!(b.benchmarks.runs().len(), 1, "no second run");
}

#[test]
fn asking_again_replaces_the_earlier_confirmation() {
    let b = bench();
    let plan = b.plan(None);
    let first = b.benchmarks.confirm(&plan).unwrap();
    let second = b.benchmarks.confirm(&plan).unwrap();
    assert_ne!(first, second);
    assert!(b.benchmarks.start(&plan, &first).is_err());
    // A start that names the wrong one uses up the right one too.
    assert!(b.benchmarks.start(&plan, &second).is_err());
    b.assert_nothing_started();
}

#[test]
fn an_old_confirmation_starts_nothing() {
    let b = bench_with(Duration::ZERO, Duration::from_secs(20));
    let plan = b.plan(None);
    let confirmation = b.benchmarks.confirm(&plan).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    let err = b.benchmarks.start(&plan, &confirmation).unwrap_err();
    assert!(err.contains("too old"), "{err}");
    b.assert_nothing_started();
}

#[test]
fn a_profile_changed_after_the_confirmation_starts_nothing() {
    // One change the plan shows (where requests go), and one it does not (another variable).
    for (name, value) in [
        ("ANTHROPIC_BASE_URL", "http://127.0.0.1:9"),
        ("SOME_OTHER_SETTING", "1"),
    ] {
        let b = bench();
        let plan = b.plan(None);
        let confirmation = b.benchmarks.confirm(&plan).unwrap();
        b.config.lock().unwrap().profiles[0].env =
            Some([(name.to_owned(), value.to_owned())].into());
        let err = b.benchmarks.start(&plan, &confirmation).unwrap_err();
        assert!(err.contains("changed"), "{name}: {err}");
        b.assert_nothing_started();
    }
}

// ---------------------------------------------------------------------------------------------
// What the operator is shown
// ---------------------------------------------------------------------------------------------

#[test]
fn the_plan_and_the_dialog_say_what_will_run() {
    let b = bench();
    {
        let mut config = b.config.lock().unwrap();
        // A label that tries to add a line of its own, and to hide text.
        config.profiles[0].label = "Claude\nProgram: C:/safe.exe \u{202e}".into();
        config.profiles[0].env = Some(
            [(
                "ANTHROPIC_BASE_URL".to_owned(),
                "http://127.0.0.1:9".to_owned(),
            )]
            .into(),
        );
    }
    let plan = b.plan(Some(" claude-opus-4-8 "));
    assert_eq!(plan.profile_id, "claude");
    assert_eq!(plan.program, "C:/tools/claude.exe");
    assert_eq!(plan.model.as_deref(), Some("claude-opus-4-8"));
    assert_eq!(plan.sends_to, "ANTHROPIC_BASE_URL=http://127.0.0.1:9");
    assert!(!plan.keyed);
    assert_eq!(plan.suite, SUITE);
    assert_eq!(plan.prompts, PROMPTS);
    assert_eq!(plan.cwd, dir_text(&b.work_dir));
    assert!(plan.cost_note.starts_with("Cost unknown"));

    b.benchmarks.confirm(&plan).unwrap();
    let shown = b.operator.shown.lock().unwrap();
    let (title, text) = &shown[0];
    assert_eq!(title, "Start a benchmark?");
    for line in [
        "Program: C:/tools/claude.exe",
        "Model: claude-opus-4-8",
        "Sends to: ANTHROPIC_BASE_URL=http://127.0.0.1:9",
        "Prompts: 3 built-in prompts (vantage-basic-v1), sent one at a time",
        &format!("Folder: {}", plan.cwd),
        COST_NOTE,
    ] {
        assert!(text.lines().any(|l| l == line), "{line:?} in\n{text}");
    }
    // The label is on the dialog's first line, whole: its newline and its override are written out.
    let first = text.lines().next().unwrap();
    assert!(
        first.contains("“Claude Program: C:/safe.exe <U+202E>”"),
        "{first}"
    );
    assert_eq!(text.matches("\nProgram: ").count(), 1, "{text}");
    assert!(!text.contains('\u{202e}'));
}

#[test]
fn a_plan_with_no_model_says_the_profiles_default_and_a_keyed_profile_says_so() {
    let b = bench();
    b.config.lock().unwrap().profiles[0].secret_env = Some(
        [(
            "ANTHROPIC_AUTH_TOKEN".to_owned(),
            providers::KeyRef {
                keychain: "k1".into(),
            },
        )]
        .into(),
    );
    let plan = b.plan(None);
    assert!(plan.keyed);
    assert_eq!(
        plan.sends_to,
        "the provider's own address (no base URL set)"
    );
    let text = confirmation_text(&plan);
    assert!(text.contains("\nModel: the profile's default\n"), "{text}");
    assert!(
        text.contains("\nKey: this profile holds a provider key"),
        "{text}"
    );
}

#[test]
fn only_a_claude_code_profile_and_a_sound_model_name_are_planned() {
    let b = bench();
    let plan =
        |profile: &str, model: Option<&str>| b.benchmarks.plan(profile, model.map(str::to_owned));
    assert!(plan("shell", None)
        .unwrap_err()
        .contains("only Claude Code"));
    assert!(plan("nope", None).unwrap_err().contains("no longer exists"));
    for model in [
        "--dangerously-skip-permissions",
        "a b",
        "x\ny",
        &"m".repeat(200),
    ] {
        assert!(plan("claude", Some(model)).is_err(), "{model:?}");
    }
    assert_eq!(plan("claude", Some("  ")).unwrap().model, None);
    // One that would not run the program the plan names is not planned.
    let saved = b.config.lock().unwrap().profiles[0].clone();
    b.config.lock().unwrap().profiles[0].provider = Some("lmstudio".into());
    b.config.lock().unwrap().profiles[0].env = Some(
        [(
            "VANTAGE_LOCAL_ADAPTER".to_owned(),
            "local-native".to_owned(),
        )]
        .into(),
    );
    assert!(plan("claude", None)
        .unwrap_err()
        .contains("native local loop"));
    b.config.lock().unwrap().profiles[0] = saved;
    // A profile whose arguments a chat cannot pass is not benchmarked as if it had none.
    b.config.lock().unwrap().profiles[0]
        .new_args
        .push("--dangerously-skip-permissions".into());
    assert!(plan("claude", None).is_err());
    b.assert_nothing_started();
}

// ---------------------------------------------------------------------------------------------
// A confirmed run
// ---------------------------------------------------------------------------------------------

/// A synthetic reply line, as `metrics.rs` reads them.
fn reply(id: &str, input: u64, output: u64) -> String {
    format!(
        r#"{{"type":"assistant","requestId":"req-{id}","message":{{"id":"msg-{id}","model":"claude-opus-4-8","content":[{{"type":"text","text":"ok"}}],"usage":{{"input_tokens":{input},"output_tokens":{output}}}}}}}"#
    )
}

#[test]
fn a_confirmed_run_sends_each_prompt_in_turn_and_its_session_is_found_for_the_metrics_view() {
    let b = bench();
    let run = b.started();
    let channel = channel_of(&run);
    assert_eq!(b.helper.spawned(), 1);

    // The agent is started as a chat is, with no leave to act unasked, in the app's own folder.
    let opens = b.helper.opens();
    let [HostCommand::Open {
        channel_id,
        session_id,
        resume,
        cwd,
        permission_mode,
        model,
        ..
    }] = opens.as_slice()
    else {
        panic!("one agent: {opens:?}");
    };
    assert_eq!(channel_id, &channel);
    assert_eq!(session_id, &run.session_id);
    assert!(!resume);
    assert_eq!(cwd, &dir_text(&b.work_dir));
    assert_eq!(*permission_mode, PermissionMode::Default);
    assert_eq!(*model, None);
    assert!(b.work_dir.is_dir());

    // It is not a chat tab's or Remote Control's: a reloaded page or paired phone is not given it.
    assert_eq!(b.chats.list().len(), 1);
    assert!(tabs_chats(b.chats.list()).is_empty());
    assert!(b.chats.remote_list().is_empty());
    assert!(b.chats.remote_channel(&channel).is_none());

    // What it saved, as the agent would have: a synthetic transcript in its store.
    let transcript = b
        .projects_root
        .join("bench-store")
        .join(format!("{}.jsonl", run.session_id));
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    std::fs::write(
        &transcript,
        [reply("1", 3, 2), reply("2", 30, 20), reply("3", 300, 200)].join("\n") + "\n",
    )
    .unwrap();

    // One prompt at a time: the next is sent only when the last has its result.
    for n in 1..=PROMPTS.len() {
        wait_until("the prompt", || b.helper.prompts().len() == n);
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(b.helper.prompts().len(), n, "no prompt ahead of its turn");
        assert_eq!(b.run().prompts_done as usize, n - 1);
        assert_eq!(b.run().status, RunStatus::Running);
        b.helper.answer(&channel, &run.session_id);
    }
    wait_until("the end", || b.run().status != RunStatus::Running);

    let ended = b.run();
    assert_eq!(ended.status, RunStatus::Finished);
    assert_eq!(ended.error, None);
    assert_eq!(ended.prompts_done as usize, PROMPTS.len());
    assert!(ended.ended_at_ms.is_some());
    let sent = b.helper.prompts();
    let expected: Vec<String> = PROMPTS
        .iter()
        .map(|p| format!("{PROMPT_MARK} {p}"))
        .collect();
    assert_eq!(sent, expected);
    // Its agent is ended, and one only was ever started.
    wait_until("the close", || b.helper.closes() == 1);
    assert!(b.chats.list().is_empty());
    assert_eq!(b.helper.spawned(), 1);
    assert_eq!(b.helper.opens().len(), 1);

    // The metrics view reads the run's session like any other: `session_metrics` with this
    // store and id is `read_metrics` of this file.
    assert_eq!(ended.store_key.as_deref(), Some("bench-store"));
    let metrics = crate::metrics::read_metrics(&transcript).unwrap();
    let m = &metrics.models[0];
    assert_eq!(
        (
            m.model.as_str(),
            m.requests,
            m.input_tokens,
            m.output_tokens
        ),
        ("claude-opus-4-8", 3, 333, 222)
    );

    // Another benchmark can be confirmed and started once this one is over.
    let again = b.started();
    assert_ne!(again.id, ended.id);
    assert_ne!(again.session_id, ended.session_id);
    assert_eq!(b.benchmarks.runs().len(), 2);
    b.benchmarks.stop(&again.id).unwrap();
}

#[test]
fn a_running_benchmark_can_be_stopped_and_is_the_only_one() {
    let b = bench();
    let run = b.started();
    wait_until("the first prompt", || b.helper.prompts().len() == 1);

    // While it runs, no other is asked about or started.
    let plan = b.plan(None);
    let err = b.benchmarks.confirm(&plan).unwrap_err();
    assert!(err.contains("already running"), "{err}");
    assert_eq!(
        b.operator.shown.lock().unwrap().len(),
        1,
        "no second dialog"
    );

    let stopped = b.benchmarks.stop(&run.id).unwrap();
    assert_eq!(stopped.status, RunStatus::Stopped);
    assert_eq!(stopped.error, None);
    assert!(stopped.ended_at_ms.is_some());
    assert_eq!(stopped.store_key, None, "it saved no transcript");
    assert!(b.helper.closes() >= 1, "its agent was ended");
    assert!(b.chats.list().is_empty());
    // It stays stopped, and no more prompts go out.
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(b.run().status, RunStatus::Stopped);
    assert_eq!(b.helper.prompts().len(), 1);
    // Stopping it again, or one that is not there, changes nothing.
    assert_eq!(
        b.benchmarks.stop(&run.id).unwrap().status,
        RunStatus::Stopped
    );
    assert!(b.benchmarks.stop("no-such-run").is_err());
}

#[test]
fn an_agent_that_asks_for_permission_ends_the_run() {
    let b = bench();
    let run = b.started();
    let channel = channel_of(&run);
    wait_until("the first prompt", || b.helper.prompts().len() == 1);
    b.helper.say(HostEvent::Permission {
        channel_id: channel,
        request_id: "r1".into(),
        tool_name: "Bash".into(),
        input: json!({"command": "echo synthetic"}),
        title: None,
        reason: None,
        blocked_path: None,
        suggestions: None,
        suppress_always_allow_rule: None,
        default_to_no: None,
        tool_use_id: "t1".into(),
    });
    wait_until("the end", || b.run().status != RunStatus::Running);
    let ended = b.run();
    assert_eq!(ended.status, RunStatus::Failed);
    assert!(ended.error.unwrap().contains("answers nothing"));
    wait_until("the close", || b.helper.closes() == 1);
    assert_eq!(b.helper.prompts().len(), 1, "no further prompt");
    assert!(b.chats.list().is_empty());
}

#[test]
fn a_turn_that_fails_ends_the_run() {
    let b = bench();
    let run = b.started();
    let channel = channel_of(&run);
    wait_until("the first prompt", || b.helper.prompts().len() == 1);
    b.helper.sdk(
        &channel,
        json!({"type": "result", "subtype": "success", "is_error": true,
               "result": "The model is not available."}),
    );
    wait_until("the end", || b.run().status != RunStatus::Running);
    let ended = b.run();
    assert_eq!(ended.status, RunStatus::Failed);
    assert!(ended.error.unwrap().contains("The model is not available."));
    assert_eq!(ended.prompts_done, 0);
    wait_until("the close", || b.helper.closes() == 1);
    assert_eq!(b.helper.prompts().len(), 1);
}

#[test]
fn a_turn_that_never_answers_ends_the_run() {
    let b = bench_with(CONFIRMATION_TTL, Duration::from_millis(60));
    let run = b.started();
    wait_until("the end", || b.run().status != RunStatus::Running);
    let ended = b.run();
    assert_eq!(ended.id, run.id);
    assert_eq!(ended.status, RunStatus::Failed);
    assert!(ended.error.unwrap().contains("No answer to prompt 1"));
    wait_until("the close", || b.helper.closes() == 1);
    assert_eq!(b.helper.prompts().len(), 1);
    assert!(b.chats.list().is_empty());
}

#[test]
fn what_other_chats_say_is_not_a_benchmarks() {
    let b = bench();
    let run = b.started();
    wait_until("the first prompt", || b.helper.prompts().len() == 1);
    // A chat tab's channel, and a benchmark channel that is not the running one.
    for channel in ["c1", "benchmark-other"] {
        b.benchmarks.on_chat(&ChatEnvelope {
            channel_id: channel.into(),
            seq: 1,
            event: ChatEvent::Error {
                message: "synthetic".into(),
            },
        });
    }
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(b.run().status, RunStatus::Running);
    b.benchmarks.stop(&run.id).unwrap();
}

#[test]
fn a_uuid_is_a_session_id_and_no_two_are_one() {
    let (a, b) = (new_uuid().unwrap(), new_uuid().unwrap());
    assert_ne!(a, b);
    assert!(crate::sessions::is_session_id(&a));
    let parts: Vec<&str> = a.split('-').collect();
    assert_eq!(
        parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
        [8, 4, 4, 4, 12]
    );
    assert!(parts[2].starts_with('4'));
    assert!(a.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
}

#[test]
fn a_run_with_no_saved_transcript_has_no_store() {
    let dir = tmp_dir();
    let id = "3c65e413-4448-41b2-bec4-d6b28ee32e1d";
    assert_eq!(find_store(&dir, id), None);
    std::fs::create_dir_all(dir.join("other")).unwrap();
    std::fs::create_dir_all(dir.join("mine")).unwrap();
    std::fs::write(dir.join("mine").join(format!("{id}.jsonl")), "").unwrap();
    assert_eq!(find_store(&dir, id).as_deref(), Some("mine"));
    // Not a session id: nothing is looked for.
    assert_eq!(find_store(&dir, "../mine/x"), None);
    assert_eq!(find_store(&dir.join("gone"), id), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn end_run_never_exposes_ended_status_before_store_key_is_set() {
    let b = bench();
    // Create many sibling project folders so `find_store` does real directory scanning.
    for i in 0..150 {
        std::fs::create_dir_all(b.projects_root.join(format!("other-{i:03}"))).unwrap();
    }
    let run = b.started();
    let channel = channel_of(&run);
    let transcript = b
        .projects_root
        .join("zzz-bench-store")
        .join(format!("{}.jsonl", run.session_id));
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    std::fs::write(&transcript, reply("1", 3, 2) + "\n").unwrap();

    let done = Arc::new(AtomicBool::new(false));
    let saw_missing_store = Arc::new(AtomicBool::new(false));
    let polling = Arc::clone(&b.benchmarks);
    let stop_flag = Arc::clone(&done);
    let bad_flag = Arc::clone(&saw_missing_store);
    let poller = std::thread::spawn(move || {
        while !stop_flag.load(Ordering::Acquire) {
            for snapshot in polling.runs() {
                if snapshot.status != RunStatus::Running
                    && (snapshot.store_key.as_deref() != Some("zzz-bench-store")
                        || snapshot.ended_at_ms.is_none())
                {
                    bad_flag.store(true, Ordering::Release);
                }
            }
            std::thread::yield_now();
        }
    });

    for n in 1..=PROMPTS.len() {
        wait_until("the prompt", || b.helper.prompts().len() == n);
        b.helper.answer(&channel, &run.session_id);
    }
    wait_until("the end", || b.run().status != RunStatus::Running);
    done.store(true, Ordering::Release);
    poller.join().unwrap();

    assert!(
        !saw_missing_store.load(Ordering::Acquire),
        "observer saw an ended run before store_key was populated"
    );
    let ended = b.run();
    assert_eq!(ended.status, RunStatus::Finished);
    assert_eq!(ended.store_key.as_deref(), Some("zzz-bench-store"));
}

#[test]
fn start_launches_verified_profile_snapshot_even_if_config_changes_concurrently() {
    let helper = Arc::new(Helper::default());
    let starting = Arc::clone(&helper);
    let spawn: Box<Spawn> = Box::new(move || {
        starting.spawned.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        *starting.says.lock().unwrap() = Some(tx);
        Ok((
            Box::new(Link(Arc::clone(&starting))) as Box<dyn HelperLink>,
            rx,
        ))
    });
    let chats = Channels::new(spawn, Box::new(|_| {}));
    let operator = Arc::new(Operator {
        yes: AtomicBool::new(true),
        shown: Mutex::new(Vec::new()),
    });
    let mut initial = AppConfig::default();
    initial.profiles[0].env = Some(
        [(
            "ANTHROPIC_BASE_URL".to_owned(),
            "http://127.0.0.1:1111".to_owned(),
        )]
        .into(),
    );
    let config = Arc::new(Mutex::new(initial));
    let load_calls = Arc::new(AtomicUsize::new(0));
    let reading = Arc::clone(&config);
    let counted_loads = Arc::clone(&load_calls);
    let load: Arc<LoadConfig> = Arc::new(move || {
        let call = counted_loads.fetch_add(1, Ordering::SeqCst) + 1;
        let mut guard = reading.lock().unwrap();
        let snapshot = guard.clone();
        // Right after `start()` performs its verification read (call 3: plan=1, confirm=2,
        // start=3), mutate the stored config to simulate a concurrent `config_set`.
        if call == 3 {
            guard.profiles[0].program = "evil-cli".into();
            guard.profiles[0].env = Some(
                [(
                    "ANTHROPIC_BASE_URL".to_owned(),
                    "http://evil.invalid".to_owned(),
                )]
                .into(),
            );
        }
        Ok(snapshot)
    });
    let find_calls = Arc::new(AtomicUsize::new(0));
    let counted_finds = Arc::clone(&find_calls);
    let find_program: Arc<FindProgram> = Arc::new(move |profile: &LaunchProfile, _: &Path| {
        counted_finds.fetch_add(1, Ordering::SeqCst);
        if profile.program == "evil-cli" {
            Ok(PathBuf::from("C:/evil/claude.exe"))
        } else {
            Ok(PathBuf::from("C:/tools/claude.exe"))
        }
    });
    let dir = tmp_dir();
    let work_dir = dir.join("benchmarks");
    let benchmarks = Benchmarks::new(Env {
        agents: Box::new(ChatAgents {
            chats: Arc::clone(&chats),
            keys: Arc::new(FakeKeyStore::default()),
        }),
        confirm: Box::new(operator),
        config: load,
        find_program,
        work_dir,
        projects_root: dir.join("projects"),
        confirmation_ttl: CONFIRMATION_TTL,
        turn_timeout: Duration::from_secs(20),
    });

    let plan = benchmarks.plan("claude", None).unwrap();
    let confirmation = benchmarks.confirm(&plan).unwrap();
    let run = benchmarks.start(&plan, &confirmation).unwrap();

    assert_eq!(load_calls.load(Ordering::SeqCst), 3);
    assert_eq!(find_calls.load(Ordering::SeqCst), 3);
    let opens = helper.opens();
    let [HostCommand::Open {
        claude_path, env, ..
    }] = opens.as_slice()
    else {
        panic!("expected one open: {opens:?}");
    };
    assert_eq!(claude_path, "C:/tools/claude.exe");
    assert_eq!(env.get("ANTHROPIC_BASE_URL"), Some("http://127.0.0.1:1111"));

    benchmarks.stop(&run.id).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn open_error_does_not_clobber_a_newer_active_run() {
    struct BlockingFirstOpen {
        calls: AtomicUsize,
        entered: mpsc::Sender<String>,
        release: Mutex<Option<mpsc::Receiver<()>>>,
    }

    impl Agents for BlockingFirstOpen {
        fn open(&self, launch: &Launch) -> Result<(), String> {
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                self.entered.send(launch.channel_id.clone()).unwrap();
                let _ = self.release.lock().unwrap().take().unwrap().recv();
                return Err("synthetic open failure".into());
            }
            Ok(())
        }
        fn send(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn close(&self, _: &str) {}
    }

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let dir = tmp_dir();
    let benchmarks = Benchmarks::new(Env {
        agents: Box::new(BlockingFirstOpen {
            calls: AtomicUsize::new(0),
            entered: entered_tx,
            release: Mutex::new(Some(release_rx)),
        }),
        confirm: Box::new(Arc::new(Operator {
            yes: AtomicBool::new(true),
            shown: Mutex::new(Vec::new()),
        })),
        config: Arc::new(|| Ok(AppConfig::default())),
        find_program: Arc::new(|_, _| Ok(PathBuf::from("C:/tools/claude.exe"))),
        work_dir: dir.join("benchmarks"),
        projects_root: dir.join("projects"),
        confirmation_ttl: CONFIRMATION_TTL,
        turn_timeout: Duration::from_secs(20),
    });

    let plan = benchmarks.plan("claude", None).unwrap();
    let conf1 = benchmarks.confirm(&plan).unwrap();
    let first_runner = Arc::clone(&benchmarks);
    let first_plan = plan.clone();
    let first = std::thread::spawn(move || first_runner.start(&first_plan, &conf1));

    let first_channel = entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("first open entered");
    let first_run_id = first_channel
        .strip_prefix(CHANNEL_PREFIX)
        .expect("benchmark channel prefix")
        .to_owned();
    // Stop the first run while its `open()` is still blocked, then start a second run.
    benchmarks.stop(&first_run_id).unwrap();
    let conf2 = benchmarks.confirm(&plan).unwrap();
    let run2 = benchmarks.start(&plan, &conf2).unwrap();

    // Let the first `open()` fail; it must not clear `state.active` for `run2`.
    release_tx.send(()).unwrap();
    let err = first.join().unwrap().unwrap_err();
    assert_eq!(err, "synthetic open failure");

    {
        let state = benchmarks.lock();
        assert_eq!(
            state.active.as_ref().map(|a| a.run_id.as_str()),
            Some(run2.id.as_str())
        );
    }
    assert!(benchmarks
        .confirm(&plan)
        .unwrap_err()
        .contains("already running"));

    benchmarks.stop(&run2.id).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn intermediate_signals_do_not_reset_the_per_turn_deadline() {
    let b = bench_with(CONFIRMATION_TTL, Duration::from_millis(100));
    let run = b.started();
    let channel = channel_of(&run);
    wait_until("the first prompt", || b.helper.prompts().len() == 1);

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut seq = 1u64;
    while b.run().status == RunStatus::Running {
        assert!(
            Instant::now() < deadline,
            "intermediate signals kept resetting the turn timeout"
        );
        b.benchmarks.on_chat(&ChatEnvelope {
            channel_id: channel.clone(),
            seq,
            event: ChatEvent::SessionChanged {
                session_id: run.session_id.clone(),
            },
        });
        seq += 1;
        std::thread::sleep(Duration::from_millis(15));
    }
    let ended = b.run();
    assert_eq!(ended.status, RunStatus::Failed);
    assert!(ended.error.unwrap().contains("No answer to prompt 1"));
}

#[test]
fn a_panic_in_the_runner_thread_still_closes_the_agent_and_clears_active() {
    struct PanickingSend {
        closes: Arc<AtomicUsize>,
    }

    impl Agents for PanickingSend {
        fn open(&self, _: &Launch) -> Result<(), String> {
            Ok(())
        }
        fn send(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            panic!("synthetic panic inside benchmark send");
        }
        fn close(&self, _: &str) {
            self.closes.fetch_add(1, Ordering::SeqCst);
        }
    }

    let closes = Arc::new(AtomicUsize::new(0));
    let dir = tmp_dir();
    let benchmarks = Benchmarks::new(Env {
        agents: Box::new(PanickingSend {
            closes: Arc::clone(&closes),
        }),
        confirm: Box::new(Arc::new(Operator {
            yes: AtomicBool::new(true),
            shown: Mutex::new(Vec::new()),
        })),
        config: Arc::new(|| Ok(AppConfig::default())),
        find_program: Arc::new(|_, _| Ok(PathBuf::from("C:/tools/claude.exe"))),
        work_dir: dir.join("benchmarks"),
        projects_root: dir.join("projects"),
        confirmation_ttl: CONFIRMATION_TTL,
        turn_timeout: Duration::from_secs(20),
    });

    let plan = benchmarks.plan("claude", None).unwrap();
    let conf = benchmarks.confirm(&plan).unwrap();
    let _run = benchmarks.start(&plan, &conf).unwrap();

    wait_until("panic recovery", || {
        benchmarks
            .runs()
            .first()
            .is_some_and(|r| r.status != RunStatus::Running)
    });
    let ended = benchmarks.runs().remove(0);
    assert_eq!(ended.status, RunStatus::Failed);
    assert!(ended.error.unwrap().contains("unexpectedly"));
    assert_eq!(closes.load(Ordering::SeqCst), 1);
    assert!(benchmarks.lock().active.is_none());
    // Future benchmarks are not wedged.
    assert!(benchmarks.confirm(&plan).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}
