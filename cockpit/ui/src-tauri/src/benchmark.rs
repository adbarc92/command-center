//! The benchmark runner (O8b): a small fixed set of synthetic prompts, sent one at a time to an
//! agent started with one launch profile, so the metrics view can show what they used.
//!
//! A benchmark starts an agent, and an agent can cost money, so it asks first:
//!
//! 1. [`Benchmarks::plan`] says exactly what would run. It starts nothing.
//! 2. [`Benchmarks::confirm`] shows that plan in a native dialog, drawn by Rust, which a script in
//!    the window cannot answer. Only the operator's "Start benchmark" makes a confirmation.
//! 3. [`Benchmarks::start`] starts the agent only when handed that confirmation with the same
//!    plan. A confirmation is used up by the first start that names any, whatever comes of it;
//!    it is for one plan and one saved profile, as they were when the operator was asked; it
//!    lasts [`CONFIRMATION_TTL`]; and it is kept in memory only, so a restart leaves none.
//!
//! Anything else (no confirmation, another plan, a profile changed since, an old confirmation,
//! an error, a cancel) is a refusal, and a refusal starts no process.
//!
//! The agent is started the way a chat is ([`crate::agent_host::commands::open_chat`]), in a
//! folder of the app's own, and its prompts all begin with [`PROMPT_MARK`], so its session reads
//! as a benchmark wherever sessions are listed. It runs in the `default` permission mode and no
//! one answers it: if it asks for permission or asks a question, the run stops. What it used is
//! read by the metrics view from its saved transcript ([`crate::metrics`]), like any session's.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::agent_host::channels::{Channels, ChatEnvelope, ChatEvent, ChatStatus};
use crate::agent_host::commands::{chat_args, find_claude, open_chat, OpenArgs};
use crate::agent_host::protocol::{Delivery, PermissionMode};
use crate::config::{self, AppConfig, ConfigStore, LaunchProfile};
use crate::providers::{self, one_line, one_line_middle, Confirm, KeyStore};

/// The built-in prompt set's name.
pub const SUITE: &str = "vantage-basic-v1";
/// The built-in prompts: synthetic, and answerable without a tool.
pub const PROMPTS: [&str; 3] = [
    "Reply with exactly one word: ready",
    "What is 17 multiplied by 23? Reply with the number only.",
    "In one sentence, say what a prompt cache is.",
];
/// What every prompt of a benchmark begins with: its session's title says what it is.
pub const PROMPT_MARK: &str = "[Vantage benchmark]";
/// What the id of a benchmark's chat channel begins with. No chat tab has such a channel.
pub const CHANNEL_PREFIX: &str = "benchmark-";
/// What a benchmark may cost, as far as anyone can say before it runs.
pub const COST_NOTE: &str = "Cost unknown. Each prompt starts a full agent turn: the agent's own \
instructions and tools are sent with it, and Vantage sets no spending limit. It is billed to \
whatever account, plan or key this profile uses.";
/// How long after the operator's yes a confirmation can start a run.
pub const CONFIRMATION_TTL: Duration = Duration::from_secs(120);
/// How long one prompt may take before the run is stopped.
pub const TURN_TIMEOUT: Duration = Duration::from_secs(300);
/// The runs remembered, newest first. They are kept in memory only.
const RUNS_KEPT: usize = 5;
const MODEL_MAX_CHARS: usize = 128;

const NOT_CONFIRMED: &str = "Not started: the benchmark was not confirmed.";
const ASKED: &str =
    "The agent asked for permission or asked a question. A benchmark answers nothing, so the run was stopped.";

/// Whether `channel_id` is a benchmark's, not a chat tab's.
pub fn is_benchmark_channel(channel_id: &str) -> bool {
    channel_id.starts_with(CHANNEL_PREFIX)
}

// ---------------------------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------------------------

/// Exactly what a benchmark would run. The operator sees it, confirms it, and it is what starts.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkPlan {
    pub profile_id: String,
    pub profile_label: String,
    /// The program the profile runs, found now: its full path, which a label cannot fake.
    pub program: String,
    /// None: whatever model the profile's agent uses by default.
    #[serde(default)]
    pub model: Option<String>,
    /// The profile holds a provider key, which the run is billed to.
    pub keyed: bool,
    /// Where the profile sends requests: its base URL variables, or the provider's own address.
    pub sends_to: String,
    pub suite: String,
    /// The prompts, in the order sent. Each is sent after [`PROMPT_MARK`].
    pub prompts: Vec<String>,
    /// The app's own folder the agent works in.
    pub cwd: String,
    pub cost_note: String,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    Running,
    Finished,
    Stopped,
    Failed,
}

/// One benchmark run. Its figures are its session's, read by the metrics view.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkRun {
    pub id: String,
    pub plan: BenchmarkPlan,
    pub status: RunStatus,
    /// Prompts answered so far.
    pub prompts_done: u32,
    /// The agent's session, whose saved transcript holds what the run used.
    pub session_id: String,
    /// The transcript store the session was found in, once the run has ended. None when no
    /// transcript was found there.
    pub store_key: Option<String>,
    /// Why it failed.
    pub error: Option<String>,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
}

// ---------------------------------------------------------------------------------------------
// What the runner needs of the app
// ---------------------------------------------------------------------------------------------

/// The agent a run talks to.
#[derive(Debug, Clone, PartialEq)]
pub struct Launch {
    pub channel_id: String,
    pub session_id: String,
    pub cwd: String,
    pub profile_id: String,
    /// The verified profile snapshot checked at start, so launching never re-reads config from disk.
    pub profile: LaunchProfile,
    /// The verified program path resolved at start.
    pub program: PathBuf,
    pub model: Option<String>,
}

/// Starting, prompting and ending a benchmark's agent. A trait, so tests start none.
pub trait Agents: Send + Sync {
    /// Starts the agent. Nothing else in this module starts a process.
    fn open(&self, launch: &Launch) -> Result<(), String>;
    fn send(&self, channel_id: &str, uuid: &str, text: &str) -> Result<(), String>;
    /// Ends the agent. Ending one that is not there does nothing.
    fn close(&self, channel_id: &str);
}

/// Finds the program a profile runs, as [`find_claude`] does.
pub type FindProgram = dyn Fn(&LaunchProfile, &Path) -> Result<PathBuf, String> + Send + Sync;
/// Reads the saved config.
pub type LoadConfig = dyn Fn() -> Result<AppConfig, String> + Send + Sync;

/// The app's agents: a benchmark's agent is a chat, opened the way `chat_open` opens one.
pub struct ChatAgents {
    pub chats: Arc<Channels>,
    pub keys: Arc<dyn KeyStore>,
}

impl Agents for ChatAgents {
    fn open(&self, launch: &Launch) -> Result<(), String> {
        let config = AppConfig {
            profiles: vec![launch.profile.clone()],
            ..AppConfig::default()
        };
        let args = OpenArgs {
            channel_id: launch.channel_id.clone(),
            session_id: launch.session_id.clone(),
            resume: false,
            cwd: launch.cwd.clone(),
            profile_id: launch.profile_id.clone(),
            // No one answers a benchmark's agent, so it is given no leave to act unasked.
            permission_mode: PermissionMode::Default,
            model: launch.model.clone(),
        };
        open_chat(
            &self.chats,
            &config,
            args,
            &|_, _| Ok(launch.program.clone()),
            &*self.keys,
        )
    }

    fn send(&self, channel_id: &str, uuid: &str, text: &str) -> Result<(), String> {
        self.chats.send(channel_id, uuid, text, Delivery::Queue)
    }

    fn close(&self, channel_id: &str) {
        self.chats.close(channel_id);
    }
}

/// Everything outside the runner that it uses. Tests supply their own.
pub struct Env {
    pub agents: Box<dyn Agents>,
    /// The native confirmation.
    pub confirm: Box<dyn Confirm>,
    pub config: Arc<LoadConfig>,
    pub find_program: Arc<FindProgram>,
    /// The folder benchmark agents work in.
    pub work_dir: PathBuf,
    /// Where the agent keeps its transcripts, a folder per project.
    pub projects_root: PathBuf,
    pub confirmation_ttl: Duration,
    pub turn_timeout: Duration,
}

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

/// A model name as it may be given to the agent: nothing that could read as an option.
fn checked_model(model: Option<String>) -> Result<Option<String>, String> {
    let Some(model) = model.map(|m| m.trim().to_owned()).filter(|m| !m.is_empty()) else {
        return Ok(None);
    };
    let sound = model.chars().count() <= MODEL_MAX_CHARS
        && !model.starts_with('-')
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:/@[]-".contains(c));
    if sound {
        Ok(Some(model))
    } else {
        Err("That is not a model name.".into())
    }
}

fn dir_text(dir: &Path) -> String {
    dir.to_string_lossy().replace('\\', "/")
}

fn find_profile<'a>(config: &'a AppConfig, profile_id: &str) -> Result<&'a LaunchProfile, String> {
    config
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or_else(|| "That launch profile no longer exists.".to_owned())
}

/// Where the profile's requests go, by its own variables.
fn sends_to(profile: &LaunchProfile) -> String {
    let mut urls: Vec<String> = profile
        .env
        .iter()
        .flatten()
        .filter(|(k, _)| k.to_ascii_uppercase().ends_with("_BASE_URL"))
        .map(|(k, v)| one_line_middle(&format!("{k}={v}"), 300))
        .collect();
    urls.sort();
    if urls.is_empty() {
        "the provider's own address (no base URL set)".into()
    } else {
        urls.join(", ")
    }
}

fn resolve_plan(
    config: &AppConfig,
    profile_id: &str,
    model: Option<String>,
    find_program: &FindProgram,
    work_dir: &Path,
) -> Result<(BenchmarkPlan, PathBuf), String> {
    let profile = find_profile(config, profile_id)?;
    if profile.source.as_deref() != Some(crate::sessions::CLAUDE_CODE) {
        return Err(format!(
            "{} cannot be benchmarked yet: only Claude Code profiles can.",
            one_line(&profile.label, 80)
        ));
    }
    // It would not run the program the plan names, and leaves no transcript to read its use from.
    if providers::uses_local_native(profile) {
        return Err(format!(
            "{} cannot be benchmarked while it uses the native local loop. Turn that off in Settings first.",
            one_line(&profile.label, 80)
        ));
    }
    chat_args(profile)?;
    let program = find_program(profile, work_dir)?;
    let plan = BenchmarkPlan {
        profile_id: profile.id.clone(),
        profile_label: profile.label.clone(),
        program: program.to_string_lossy().into_owned(),
        model: checked_model(model)?,
        keyed: providers::is_keyed(profile),
        sends_to: sends_to(profile),
        suite: SUITE.into(),
        prompts: PROMPTS.iter().map(|p| (*p).to_owned()).collect(),
        cwd: dir_text(work_dir),
        cost_note: COST_NOTE.into(),
    };
    Ok((plan, program))
}

/// What a benchmark of `profile_id` with `model` would run, from the saved config now. Starts
/// nothing and writes nothing.
pub fn build_plan(
    config: &AppConfig,
    profile_id: &str,
    model: Option<String>,
    find_program: &FindProgram,
    work_dir: &Path,
) -> Result<BenchmarkPlan, String> {
    resolve_plan(config, profile_id, model, find_program, work_dir).map(|(plan, _)| plan)
}

/// The native dialog's text. Whatever the window or the config wrote is put on one line, so it
/// cannot add lines that look like the dialog's own.
pub fn confirmation_text(plan: &BenchmarkPlan) -> String {
    let model = match &plan.model {
        Some(model) => one_line(model, MODEL_MAX_CHARS),
        None => "the profile's default".to_owned(),
    };
    let count = plan.prompts.len();
    let mut text = format!(
        "Run a benchmark with the profile “{}”. It starts an agent, which can cost money.\n\n\
         Program: {}\nModel: {model}\nSends to: {}\n",
        one_line(&plan.profile_label, 80),
        one_line_middle(&plan.program, 300),
        one_line_middle(&plan.sends_to, 600),
    );
    if plan.keyed {
        text.push_str("Key: this profile holds a provider key, which the run is billed to.\n");
    }
    text.push_str(&format!(
        "Prompts: {count} built-in {} ({}), sent one at a time\nFolder: {}\n\n{}\n\n\
         Nothing starts unless you choose Start benchmark.",
        if count == 1 { "prompt" } else { "prompts" },
        one_line(&plan.suite, 80),
        one_line_middle(&plan.cwd, 300),
        plan.cost_note
    ));
    text
}

// ---------------------------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------------------------

/// The operator's yes to one plan.
struct Confirmed {
    id: String,
    plan: BenchmarkPlan,
    /// The saved profile as it was when the operator was asked.
    profile: LaunchProfile,
    at: Instant,
}

/// What a run's thread is told of its agent.
enum Signal {
    /// The turn has its result.
    TurnDone,
    /// The agent is waiting for the next message.
    Idle,
    /// The agent's session is another one now.
    Session(String),
    /// The run cannot go on.
    Failed(String),
    Stop,
}

/// The run in progress: at most one.
struct Active {
    run_id: String,
    channel_id: String,
    signals: mpsc::Sender<Signal>,
}

#[derive(Default)]
struct State {
    /// The one confirmation that can still start a run. Asking again replaces it.
    confirmation: Option<Confirmed>,
    active: Option<Active>,
    /// Newest first.
    runs: Vec<BenchmarkRun>,
}

/// The app's benchmarks, managed by Tauri.
pub struct Benchmarks {
    env: Env,
    state: Mutex<State>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// A random version-4 UUID: a session id, and the id the agent's SDK wants on a message.
fn new_uuid() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers: {e}"))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

/// The store, a folder of `root`, that holds the transcript of `session_id`.
fn find_store(root: &Path, session_id: &str) -> Option<String> {
    if !crate::sessions::is_session_id(session_id) {
        return None;
    }
    let file = format!("{session_id}.jsonl");
    std::fs::read_dir(root).ok()?.flatten().find_map(|entry| {
        let name = entry.file_name().to_str()?.to_owned();
        entry.path().join(&file).is_file().then_some(name)
    })
}

impl Benchmarks {
    pub fn new(env: Env) -> Arc<Self> {
        Arc::new(Benchmarks {
            env,
            state: Mutex::new(State::default()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// What a benchmark of `profile_id` with `model` would run. Starts nothing.
    pub fn plan(&self, profile_id: &str, model: Option<String>) -> Result<BenchmarkPlan, String> {
        let config = (self.env.config)()?;
        build_plan(
            &config,
            profile_id,
            model,
            &*self.env.find_program,
            &self.env.work_dir,
        )
    }

    /// Asks the operator, in a native dialog, whether to run `plan`. Their yes is the
    /// confirmation returned: for this plan only, once, for [`Env::confirmation_ttl`]. Anything
    /// else is an error, and leaves no confirmation.
    pub fn confirm(&self, plan: &BenchmarkPlan) -> Result<String, String> {
        // An earlier yes does not outlive a new question.
        self.lock().confirmation = None;
        let config = (self.env.config)()?;
        let now = build_plan(
            &config,
            &plan.profile_id,
            plan.model.clone(),
            &*self.env.find_program,
            &self.env.work_dir,
        )?;
        // What the dialog says is worked out here; the window's copy only has to agree with it.
        if now != *plan {
            return Err(
                "Not asked: the profile changed since this benchmark was shown. Review it again."
                    .into(),
            );
        }
        if self.lock().active.is_some() {
            return Err("A benchmark is already running. Stop it or let it finish first.".into());
        }
        let profile = find_profile(&config, &plan.profile_id)?.clone();
        if !self
            .env
            .confirm
            .confirm("Start a benchmark?", &confirmation_text(&now))
        {
            return Err(NOT_CONFIRMED.into());
        }
        let id = new_uuid()?;
        self.lock().confirmation = Some(Confirmed {
            id: id.clone(),
            plan: now,
            profile,
            at: Instant::now(),
        });
        Ok(id)
    }

    /// Starts `plan`, if `confirmation` is the operator's yes to exactly it. The confirmation is
    /// used up by this call whatever it returns. A refusal starts nothing.
    pub fn start(
        self: &Arc<Self>,
        plan: &BenchmarkPlan,
        confirmation: &str,
    ) -> Result<BenchmarkRun, String> {
        let confirmed = self.lock().confirmation.take();
        let Some(confirmed) =
            confirmed.filter(|c| !confirmation.is_empty() && c.id == confirmation)
        else {
            return Err(NOT_CONFIRMED.into());
        };
        if confirmed.at.elapsed() > self.env.confirmation_ttl {
            return Err(
                "Not started: the confirmation is too old. Review the benchmark again.".into(),
            );
        }
        if confirmed.plan != *plan {
            return Err("Not started: what was confirmed is not this benchmark.".into());
        }
        // The saved profile, and what it resolves to, must still be what the operator agreed to.
        let config = (self.env.config)()?;
        let (now, program) = resolve_plan(
            &config,
            &plan.profile_id,
            plan.model.clone(),
            &*self.env.find_program,
            &self.env.work_dir,
        )?;
        if now != confirmed.plan || *find_profile(&config, &plan.profile_id)? != confirmed.profile {
            return Err(
                "Not started: the profile changed after you confirmed. Review the benchmark again."
                    .into(),
            );
        }

        let run_id = new_uuid()?;
        let launch = Launch {
            channel_id: format!("{CHANNEL_PREFIX}{run_id}"),
            session_id: new_uuid()?,
            cwd: now.cwd.clone(),
            profile_id: now.profile_id.clone(),
            profile: confirmed.profile,
            program,
            model: now.model.clone(),
        };
        let run = BenchmarkRun {
            id: run_id.clone(),
            plan: now,
            status: RunStatus::Running,
            prompts_done: 0,
            session_id: launch.session_id.clone(),
            store_key: None,
            error: None,
            started_at_ms: now_ms(),
            ended_at_ms: None,
        };
        let (signals, heard) = mpsc::channel();
        {
            let mut state = self.lock();
            if state.active.is_some() {
                return Err(
                    "A benchmark is already running. Stop it or let it finish first.".into(),
                );
            }
            // Before the agent starts, so nothing it says is missed.
            state.active = Some(Active {
                run_id: run_id.clone(),
                channel_id: launch.channel_id.clone(),
                signals,
            });
            state.runs.insert(0, run.clone());
            state.runs.truncate(RUNS_KEPT);
        }
        let opened = std::fs::create_dir_all(&self.env.work_dir)
            .map_err(|e| format!("cannot make the benchmark folder: {e}"))
            .and_then(|()| self.env.agents.open(&launch));
        if let Err(error) = opened {
            let mut state = self.lock();
            if state.active.as_ref().is_some_and(|a| a.run_id == run_id) {
                state.active = None;
            }
            state.runs.retain(|r| r.id != run_id);
            return Err(error);
        }
        let runner = Arc::clone(self);
        let (thread_run, thread_channel) = (run_id.clone(), launch.channel_id.clone());
        let prompts = run.plan.prompts.clone();
        let started = std::thread::Builder::new()
            .name("benchmark-run".into())
            .spawn(move || runner.drive(&thread_run, &thread_channel, &prompts, &heard));
        if let Err(error) = started {
            self.env.agents.close(&launch.channel_id);
            self.end_run(
                &run_id,
                RunStatus::Failed,
                Some(format!("The run could not start: {error}")),
            );
        }
        self.run(&run_id)
    }

    /// Sends the prompts one at a time, each after the last was answered, then ends the agent.
    fn drive(
        &self,
        run_id: &str,
        channel_id: &str,
        prompts: &[String],
        heard: &mpsc::Receiver<Signal>,
    ) {
        struct DriveGuard<'a> {
            benchmarks: &'a Benchmarks,
            run_id: &'a str,
            channel_id: &'a str,
            closed: bool,
            ended: bool,
        }

        impl Drop for DriveGuard<'_> {
            fn drop(&mut self) {
                if !self.closed {
                    self.closed = true;
                    self.benchmarks.env.agents.close(self.channel_id);
                }
                if !self.ended {
                    self.ended = true;
                    self.benchmarks.end_run(
                        self.run_id,
                        RunStatus::Failed,
                        Some("The benchmark runner stopped unexpectedly.".into()),
                    );
                }
            }
        }

        let mut guard = DriveGuard {
            benchmarks: self,
            run_id,
            channel_id,
            closed: false,
            ended: false,
        };
        let mut end = (RunStatus::Finished, None);
        'prompts: for (i, prompt) in prompts.iter().enumerate() {
            // What was said between turns: a stop, or the agent ending.
            while let Ok(signal) = heard.try_recv() {
                match signal {
                    Signal::Stop => {
                        end = (RunStatus::Stopped, None);
                        break 'prompts;
                    }
                    Signal::Failed(why) => {
                        end = (RunStatus::Failed, Some(why));
                        break 'prompts;
                    }
                    Signal::Session(id) => self.update(run_id, |run| run.session_id = id),
                    Signal::TurnDone | Signal::Idle => {}
                }
            }
            let sent = new_uuid().and_then(|uuid| {
                self.env
                    .agents
                    .send(channel_id, &uuid, &format!("{PROMPT_MARK} {prompt}"))
            });
            if let Err(error) = sent {
                end = (RunStatus::Failed, Some(error));
                break;
            }
            let mut answered = false;
            let deadline = Instant::now() + self.env.turn_timeout;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let next = if remaining.is_zero() {
                    Err(RecvTimeoutError::Timeout)
                } else {
                    heard.recv_timeout(remaining)
                };
                match next {
                    Ok(Signal::TurnDone) => answered = true,
                    Ok(Signal::Idle) if answered => break,
                    Ok(Signal::Idle) => {}
                    Ok(Signal::Session(id)) => self.update(run_id, |run| run.session_id = id),
                    Ok(Signal::Failed(why)) => {
                        end = (RunStatus::Failed, Some(why));
                        break 'prompts;
                    }
                    Ok(Signal::Stop) => {
                        end = (RunStatus::Stopped, None);
                        break 'prompts;
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        let why = format!(
                            "No answer to prompt {} within {} seconds, so the run was stopped.",
                            i + 1,
                            self.env.turn_timeout.as_secs()
                        );
                        end = (RunStatus::Failed, Some(why));
                        break 'prompts;
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        end = (RunStatus::Stopped, None);
                        break 'prompts;
                    }
                }
            }
            self.update(run_id, |run| run.prompts_done = i as u32 + 1);
        }
        guard.closed = true;
        self.env.agents.close(channel_id);
        guard.ended = true;
        self.end_run(run_id, end.0, end.1);
    }

    fn update(&self, run_id: &str, change: impl FnOnce(&mut BenchmarkRun)) {
        if let Some(run) = self.lock().runs.iter_mut().find(|r| r.id == run_id) {
            change(run);
        }
    }

    /// The run is over. The first ending said of a run is the one kept.
    fn end_run(&self, run_id: &str, status: RunStatus, error: Option<String>) {
        let session_id = {
            let state = self.lock();
            let Some(run) = state.runs.iter().find(|r| r.id == run_id) else {
                return;
            };
            if run.status != RunStatus::Running {
                return;
            }
            run.session_id.clone()
        };
        // Looks at the disk, so not under the lock, before the run transitions out of Running.
        let store_key = find_store(&self.env.projects_root, &session_id);
        let mut state = self.lock();
        if state.active.as_ref().is_some_and(|a| a.run_id == run_id) {
            state.active = None;
        }
        let Some(run) = state.runs.iter_mut().find(|r| r.id == run_id) else {
            return;
        };
        if run.status != RunStatus::Running {
            return;
        }
        run.status = status;
        run.error = error;
        run.ended_at_ms = Some(now_ms());
        run.store_key = store_key;
    }

    /// Stops a running benchmark: its agent is ended now.
    pub fn stop(&self, run_id: &str) -> Result<BenchmarkRun, String> {
        let channel_id = {
            let state = self.lock();
            match state.active.as_ref().filter(|a| a.run_id == run_id) {
                Some(active) => {
                    let _ = active.signals.send(Signal::Stop);
                    Some(active.channel_id.clone())
                }
                None => None,
            }
        };
        if let Some(channel_id) = channel_id {
            self.env.agents.close(&channel_id);
            self.end_run(run_id, RunStatus::Stopped, None);
        }
        self.run(run_id)
    }

    fn run(&self, run_id: &str) -> Result<BenchmarkRun, String> {
        self.lock()
            .runs
            .iter()
            .find(|r| r.id == run_id)
            .cloned()
            .ok_or_else(|| "There is no such benchmark run.".to_owned())
    }

    /// The runs since the app started, newest first.
    pub fn runs(&self) -> Vec<BenchmarkRun> {
        self.lock().runs.clone()
    }

    /// One thing a chat said. What the running benchmark's agent says goes to its run.
    pub fn on_chat(&self, envelope: &ChatEnvelope) {
        if !is_benchmark_channel(&envelope.channel_id) {
            return;
        }
        let signal = match &envelope.event {
            ChatEvent::Usage { .. } => Signal::TurnDone,
            ChatEvent::Status {
                status: ChatStatus::Idle,
                ..
            } => Signal::Idle,
            ChatEvent::SessionChanged { session_id } => Signal::Session(session_id.clone()),
            ChatEvent::TurnFailed { text, .. } => {
                Signal::Failed(format!("The agent's turn failed: {}", one_line(text, 300)))
            }
            ChatEvent::Permission { .. } | ChatEvent::Question { .. } => {
                Signal::Failed(ASKED.into())
            }
            ChatEvent::Closed { reason } => Signal::Failed(format!(
                "The agent ended before the benchmark did ({}).",
                one_line(reason, 40)
            )),
            ChatEvent::Error { message } => Signal::Failed(one_line(message, 300)),
            _ => return,
        };
        let state = self.lock();
        if let Some(active) = state
            .active
            .as_ref()
            .filter(|a| a.channel_id == envelope.channel_id)
        {
            let _ = active.signals.send(signal);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The app's
// ---------------------------------------------------------------------------------------------

/// The app's benchmarks: the chats' agents, the saved config and a native dialog. It starts
/// nothing. After the chats and the providers, which it uses.
pub fn manage(app: &AppHandle) -> Arc<Benchmarks> {
    let chats = Arc::clone(app.state::<Arc<Channels>>().inner());
    let keys = Arc::clone(&app.state::<Arc<providers::Providers>>().keys);
    let reader = app.clone();
    let config: Arc<LoadConfig> =
        Arc::new(move || config::load(&reader, &reader.state::<ConfigStore>()));
    let find_program: Arc<FindProgram> = Arc::new(find_claude);
    let work_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("vantage"))
        .join("benchmarks");
    let benchmarks = Benchmarks::new(Env {
        agents: Box::new(ChatAgents {
            chats: Arc::clone(&chats),
            keys,
        }),
        confirm: Box::new(providers::DialogConfirm {
            app: app.clone(),
            ok_label: "Start benchmark",
        }),
        config,
        find_program,
        work_dir,
        projects_root: crate::sessions::default_claude_projects_dir(),
        confirmation_ttl: CONFIRMATION_TTL,
        turn_timeout: TURN_TIMEOUT,
    });
    // Weak: the chats outlive nothing here, but the two would otherwise hold each other.
    let hearing = Arc::downgrade(&benchmarks);
    chats.add_listener(Arc::new(move |envelope: &ChatEnvelope| {
        if let Some(benchmarks) = hearing.upgrade() {
            benchmarks.on_chat(envelope);
        }
    }));
    benchmarks
}

type BenchmarksState<'a> = tauri::State<'a, Arc<Benchmarks>>;

/// Runs a command that looks at the disk, shows a dialog or starts a process off the async
/// workers.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("the benchmark command failed: {e}"))?
}

/// `benchmark_plan { profileId, model? } -> BenchmarkPlan`. Starts nothing.
#[tauri::command]
pub async fn benchmark_plan(
    benchmarks: BenchmarksState<'_>,
    profile_id: String,
    model: Option<String>,
) -> Result<BenchmarkPlan, String> {
    let benchmarks = Arc::clone(benchmarks.inner());
    blocking(move || benchmarks.plan(&profile_id, model)).await
}

/// `benchmark_confirm { plan } -> confirmation`. Shows the native dialog; rejects unless the
/// operator chooses to start.
#[tauri::command]
pub async fn benchmark_confirm(
    benchmarks: BenchmarksState<'_>,
    plan: BenchmarkPlan,
) -> Result<String, String> {
    let benchmarks = Arc::clone(benchmarks.inner());
    blocking(move || benchmarks.confirm(&plan)).await
}

/// `benchmark_start { plan, confirmation } -> BenchmarkRun`. Rejects, and starts nothing, unless
/// `confirmation` is the operator's unused yes to exactly `plan`.
#[tauri::command]
pub async fn benchmark_start(
    benchmarks: BenchmarksState<'_>,
    plan: BenchmarkPlan,
    confirmation: String,
) -> Result<BenchmarkRun, String> {
    let benchmarks = Arc::clone(benchmarks.inner());
    blocking(move || benchmarks.start(&plan, &confirmation)).await
}

/// `benchmark_stop { runId } -> BenchmarkRun`.
#[tauri::command]
pub async fn benchmark_stop(
    benchmarks: BenchmarksState<'_>,
    run_id: String,
) -> Result<BenchmarkRun, String> {
    let benchmarks = Arc::clone(benchmarks.inner());
    blocking(move || benchmarks.stop(&run_id)).await
}

/// `benchmark_runs -> BenchmarkRun[]`, newest first: the runs since the app started.
#[tauri::command]
pub async fn benchmark_runs(benchmarks: BenchmarksState<'_>) -> Result<Vec<BenchmarkRun>, String> {
    Ok(benchmarks.runs())
}

#[cfg(test)]
mod tests;
