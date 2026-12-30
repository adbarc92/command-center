//! PLAN USAGE (C7b): how much of the Claude plan's 5-hour and weekly windows is used, and when
//! each resets. Spec: `docs/research/2026-12-06-c7a-plan-usage-source.md`.
//!
//! - **Off unless asked for.** `plan_usage_read` starts nothing while the "Show plan usage"
//!   setting is off, which is how it ships: a reading makes the `claude` CLI contact claude.ai on
//!   the operator's account.
//! - **One reading, one short-lived helper.** A reading starts the agent helper in its `--usage`
//!   mode (`agent-host/src/usage.ts`), which opens an idle SDK query that loads no settings, hooks,
//!   plugins, MCP servers or tools and saves no session, asks it for the usage once, prints one
//!   line and exits. Between readings no process runs. The query works in a folder of the app's
//!   own data, never one of the operator's projects.
//! - **No credentials here.** The CLI uses its own login. This module reads no token and no
//!   credential file, and takes nothing from a launch profile but where its `claude` is.
//! - **Fail soft.** The helper checks the shape of the SDK's experimental answer; this checks the
//!   helper's line again. Anything that does not fit is [`PlanUsageReading::Unavailable`], never a
//!   guessed number.
//! - **`rate_limit_event`** (seen by an open chat) is passed on as a nudge to read again, and marks
//!   a window that refuses requests. It carries no figures.
//! - **One at a time, and never past its welcome.** [`PlanUsageGate`] lets one reading run; a
//!   second asked for meanwhile is given the first's answer. A reading under way is stopped, and
//!   its helper ended, when the setting goes off and when the app closes.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::config::{self, AppConfig, ConfigStore, LaunchProfile};
use crate::providers::is_local_or_custom_endpoint;
use crate::runtime_bus::{RuntimeBus, RuntimeEvent};

/// The Tauri event that carries a [`RateLimitNudge`] to the page.
pub const RATE_LIMIT_EVENT: &str = "plan-usage://rate-limit";
/// Where the setting is kept: `config.ui.workbench.planUsage` (see `preferences.svelte.ts`).
const SETTING_GROUP: &str = "workbench";
const SETTING: &str = "planUsage";
/// The folder, in the app's data folder, that the usage query works in.
const DATA_FOLDER: &str = "plan-usage";

/// How long the helper gives the CLI to answer.
const HELPER_ANSWER_MS: u64 = 45_000;
/// How long the helper is given to print its line; past it, it is ended.
const READ_DEADLINE: Duration = Duration::from_secs(60);
/// How long the helper is given to exit by itself once it has answered.
#[cfg(any(windows, unix))]
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// How often a reading under way looks at whether it has been told to stop.
#[cfg(any(windows, unix))]
const STOP_POLL: Duration = Duration::from_millis(100);
/// How often a reading under way looks at whether the setting is still on.
const SETTING_POLL: Duration = Duration::from_secs(1);
/// How long a second reading waits for the answer of the one under way: a little longer than
/// that one can take.
const SHARE_DEADLINE: Duration = Duration::from_secs(75);
/// How long the app, closing, waits for a reading under way to end its helper.
pub const QUIT_GRACE: Duration = Duration::from_millis(1500);
/// The helper's line is a few hundred bytes.
#[cfg(any(windows, unix))]
const MAX_LINE_BYTES: u64 = 64 * 1024;
/// A utilization is a percentage; allow for one over the limit, and nothing wilder.
const MAX_PERCENT: f64 = 200.0;
const MAX_WINDOWS: usize = 32;
const LABEL_MAX_CHARS: usize = 40;
const REASON_MAX_CHARS: usize = 200;

const NOT_UNDERSTOOD: &str = "The agent helper's answer was not understood.";
const NO_PROFILE: &str = "There is no Claude Code launch profile to ask.";
const STOPPED: &str = "The reading was stopped.";
const CLOSING: &str = "Vantage is closing.";

/// Which window a row is for.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WindowKind {
    FiveHour,
    SevenDay,
    SevenDayOpus,
    SevenDaySonnet,
    /// A per-model weekly window the server names itself.
    Model,
}

/// One plan window, as the helper prints it and as the page is given it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanWindow {
    pub kind: WindowKind,
    /// The server's name for a [`WindowKind::Model`] window; none for the others.
    pub label: Option<String>,
    /// Percent used, 0 to 100 (over 100 when past the limit). Thresholds use this.
    pub utilization: f64,
    /// The same to one decimal, for the label, when the CLI gives it.
    pub utilization_precise: Option<f64>,
    /// When the window resets, in Unix milliseconds.
    pub resets_at_ms: Option<f64>,
}

impl PlanWindow {
    fn is_sound(&self) -> bool {
        let percent = |p: f64| p.is_finite() && (0.0..=MAX_PERCENT).contains(&p);
        let label_fits = match (&self.kind, &self.label) {
            (WindowKind::Model, Some(label)) => {
                !label.trim().is_empty()
                    && label.chars().count() <= LABEL_MAX_CHARS
                    && !label.chars().any(char::is_control)
            }
            (WindowKind::Model, None) => false,
            (_, label) => label.is_none(),
        };
        label_fits
            && percent(self.utilization)
            && self.utilization_precise.map_or(true, percent)
            && self
                .resets_at_ms
                .map_or(true, |at| at.is_finite() && at >= 0.0)
    }
}

/// `plan_usage_read {} -> PlanUsageReading`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PlanUsageReading {
    /// The setting is off: nothing was started and nothing was asked.
    Off,
    /// The login has no plan limits (an API key, Bedrock, Vertex), or no profile uses a login (a
    /// local or custom endpoint).
    NoPlanLimits { read_at_ms: u64 },
    /// The windows in use now. One that is not in use has no row.
    Windows {
        windows: Vec<PlanWindow>,
        read_at_ms: u64,
    },
    /// The usage could not be read, or its shape was not the one this version knows.
    Unavailable { reason: String },
}

impl PlanUsageReading {
    fn unavailable(reason: impl AsRef<str>) -> Self {
        let reason: String = reason
            .as_ref()
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .take(REASON_MAX_CHARS)
            .collect();
        let reason = reason.trim();
        PlanUsageReading::Unavailable {
            reason: if reason.is_empty() {
                NOT_UNDERSTOOD.to_owned()
            } else {
                reason.to_owned()
            },
        }
    }
}

/// The helper's one line (`PlanUsageLine` in `agent-host/src/usage.ts`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HelperLine {
    #[serde(rename = "type")]
    kind: String,
    ok: bool,
    #[serde(default)]
    available: Option<bool>,
    #[serde(default)]
    windows: Option<Vec<PlanWindow>>,
    #[serde(default)]
    error: Option<String>,
}

/// Whether the operator has turned "Show plan usage" on. Anything but `true` is off.
pub fn plan_usage_enabled(config: &AppConfig) -> bool {
    config
        .ui
        .get(SETTING_GROUP)
        .and_then(|group| group.get(SETTING))
        .and_then(serde_json::Value::as_bool)
        == Some(true)
}

/// The reading in the helper's line. A line that is not exactly what the helper prints is
/// unavailable, whatever numbers are in it.
pub fn reading_from_line(line: &str, now_ms: u64) -> PlanUsageReading {
    let Ok(parsed) = serde_json::from_str::<HelperLine>(line.trim()) else {
        return PlanUsageReading::unavailable(NOT_UNDERSTOOD);
    };
    if parsed.kind != "planUsage" {
        return PlanUsageReading::unavailable(NOT_UNDERSTOOD);
    }
    match (parsed.ok, parsed.available, parsed.windows, parsed.error) {
        (false, None, None, Some(error)) => PlanUsageReading::unavailable(error),
        (true, Some(false), None, None) => PlanUsageReading::NoPlanLimits { read_at_ms: now_ms },
        (true, Some(true), Some(windows), None)
            if windows.len() <= MAX_WINDOWS && windows.iter().all(PlanWindow::is_sound) =>
        {
            PlanUsageReading::Windows {
                windows,
                read_at_ms: now_ms,
            }
        }
        _ => PlanUsageReading::unavailable(NOT_UNDERSTOOD),
    }
}

fn is_claude(profile: &LaunchProfile) -> bool {
    profile.source.as_deref() == Some(crate::sessions::CLAUDE_CODE)
}

/// A local default has no plan. Never fall back to a hosted account for it, even when the
/// operator previously enabled plan usage. A shell default can still use a hosted profile.
pub(crate) fn usage_profile(config: &AppConfig) -> Option<&LaunchProfile> {
    let default = config
        .profiles
        .iter()
        .find(|p| p.id == config.default_profile_id);
    if default.is_some_and(is_local_or_custom_endpoint) {
        return None;
    }
    default.filter(|p| is_claude(p)).or_else(|| {
        config
            .profiles
            .iter()
            .find(|p| is_claude(p) && !is_local_or_custom_endpoint(p))
    })
}

/// The profile id a plan-usage reading may run for under `config`, or `None` when disabled or
/// ineligible (local/custom endpoint or no Claude Code profile).
pub(crate) fn eligible_profile_key(config: &AppConfig) -> Option<String> {
    if !plan_usage_enabled(config) {
        return None;
    }
    usage_profile(config).map(|p| p.id.clone())
}

fn no_eligible_reading(config: &AppConfig, now_ms: u64) -> PlanUsageReading {
    if !plan_usage_enabled(config) {
        return PlanUsageReading::Off;
    }
    if config.profiles.iter().any(is_claude) {
        PlanUsageReading::NoPlanLimits { read_at_ms: now_ms }
    } else {
        PlanUsageReading::unavailable(NO_PROFILE)
    }
}

/// Ensures a reading returned after waiting or sharing still matches the currently saved config.
fn settle_for_config(
    after: &AppConfig,
    expected_key: &str,
    answer: PlanUsageReading,
    now_ms: u64,
) -> PlanUsageReading {
    match eligible_profile_key(after) {
        None => no_eligible_reading(after, now_ms),
        Some(key) if key == expected_key => answer,
        Some(_) => {
            PlanUsageReading::unavailable("Plan usage profile changed while reading; try again.")
        }
    }
}

/// One reading. With the setting off, or every Claude Code profile on a local or custom endpoint,
/// `start` is never called: no process, no network. Otherwise `start` runs the helper for the
/// profile's `claude` and returns its line, or why it could not.
/// `now_ms` is asked once the line is in: a reading is as old as its answer, not as its question.
pub fn read_plan_usage(
    config: &AppConfig,
    start: impl FnOnce(&LaunchProfile) -> Result<String, String>,
    now_ms: impl FnOnce() -> u64,
) -> PlanUsageReading {
    if !plan_usage_enabled(config) {
        return PlanUsageReading::Off;
    }
    let Some(profile) = usage_profile(config) else {
        if config.profiles.iter().any(is_claude) {
            return PlanUsageReading::NoPlanLimits {
                read_at_ms: now_ms(),
            };
        }
        return PlanUsageReading::unavailable(NO_PROFILE);
    };
    match start(profile) {
        Ok(line) => reading_from_line(&line, now_ms()),
        Err(reason) => PlanUsageReading::unavailable(reason),
    }
}

/// Ends what is left of the helper's process group, and reaps the helper.
///
/// The group is signalled while the helper is not yet reaped: until then its id, which is the
/// group's, cannot have been given to another process. After that the helper is reaped as soon as
/// it has exited, so that it does not count, as a zombie, among the processes still to end.
#[cfg(unix)]
fn end_group(group: super::UnixProcessGroup, child: &mut std::process::Child) {
    /// What the group is given to exit on SIGTERM before SIGKILL.
    const TERM_GRACE: Duration = Duration::from_millis(200);
    const POLL: Duration = Duration::from_millis(10);

    group.signal(libc::SIGTERM);
    let deadline = Instant::now() + TERM_GRACE;
    let mut reaped = false;
    loop {
        reaped = reaped || !matches!(child.try_wait(), Ok(None));
        if reaped && !group.group_exists() {
            break;
        }
        if Instant::now() >= deadline {
            // Still held by the helper, unreaped, or by a process that was there a moment ago.
            group.signal(libc::SIGKILL);
            break;
        }
        std::thread::sleep(POLL);
    }
    if !reaped {
        let _ = child.kill();
        let _ = child.wait();
    }
    // Ended above: its drop would signal the group's id once more, when it may no longer be ours.
    std::mem::forget(group);
}

/// Starts `node <helper_dir>/dist/main.js --usage`, hands it the request, and returns the one line
/// it prints. The helper and everything under it are ended before this returns, whatever happened.
/// While it waits, for the line and then for the helper to exit, it asks `stopped` every
/// [`STOP_POLL`], and waits no longer when that says so. Nothing is started if it already does.
#[cfg(any(windows, unix))]
pub fn run_helper(
    helper_dir: &Path,
    node: &Path,
    claude: &Path,
    cwd: &Path,
    deadline: Duration,
    stopped: &dyn Fn() -> bool,
) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    let script = helper_dir.join("dist").join("main.js");
    if !script.is_file() {
        return Err("The agent helper is not built.".into());
    }
    let mut command = Command::new(node);
    command
        .arg(&script)
        .arg("--usage")
        .current_dir(helper_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Nothing the CLI says about the account is kept.
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// Do not flash a console window for the helper.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    if stopped() {
        return Err(STOPPED.into());
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("The agent helper could not be started: {e}"))?;
    let end = |mut child: std::process::Child| {
        let _ = child.kill();
        let _ = child.wait();
    };

    // The helper starts nothing before its request line, so nothing it starts is outside these.
    #[cfg(windows)]
    let tree = match super::job::Job::new().and_then(|job| job.assign(&child).map(|()| job)) {
        Ok(job) => job,
        Err(e) => {
            end(child);
            return Err(format!("The agent helper could not be contained: {e}"));
        }
    };
    #[cfg(unix)]
    let tree = match super::UnixProcessGroup::new(child.id()) {
        Ok(group) => group,
        Err(e) => {
            end(child);
            return Err(format!("The agent helper could not be contained: {e}"));
        }
    };

    let request = serde_json::json!({
        "type": "usage",
        "claudePath": claude.to_string_lossy(),
        "cwd": cwd.to_string_lossy(),
        "timeoutMs": HELPER_ANSWER_MS,
    });
    let sent = child
        .stdin
        .take()
        .ok_or_else(|| "no stdin".to_owned())
        .and_then(|mut stdin| writeln!(stdin, "{request}").map_err(|e| e.to_string()));
    let stdout = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let mut out = stdout.map(|out| BufReader::new(out.take(MAX_LINE_BYTES)));
        let read = out.as_mut().map(|out| out.read_line(&mut line));
        let _ = tx.send(matches!(read, Some(Ok(n)) if n > 0).then_some(line));
        // Then to the end of what it prints, which is when it exits: `tx` is dropped there.
        if let Some(mut out) = out {
            let _ = std::io::copy(&mut out, &mut std::io::sink());
        }
    });
    let asked = Instant::now();
    let answer = match sent {
        Err(e) => Err(format!("The agent helper could not be asked: {e}")),
        Ok(()) => loop {
            let left = deadline.saturating_sub(asked.elapsed());
            match rx.recv_timeout(left.min(STOP_POLL)) {
                Ok(Some(line)) if !line.trim().is_empty() => break Ok(line),
                Ok(_) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err("The agent helper ended without an answer.".to_owned())
                }
                Err(mpsc::RecvTimeoutError::Timeout) if stopped() => break Err(STOPPED.to_owned()),
                Err(mpsc::RecvTimeoutError::Timeout) if left.is_zero() => {
                    break Err(format!(
                        "Claude Code did not answer within {} s.",
                        deadline.as_secs()
                    ))
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        },
    };
    // It has closed its query and is on its way out: let it go by itself, briefly. That it has
    // gone is seen by its output ending, not by waiting on it: it is not reaped before its group
    // has been signalled (see `end_group`). Told to stop, it is let go no longer: the app, closing,
    // waits less than this ([`QUIT_GRACE`]).
    if answer.is_ok() {
        let answered = Instant::now();
        while !stopped() {
            let left = EXIT_GRACE.saturating_sub(answered.elapsed());
            let still_there = matches!(
                rx.recv_timeout(left.min(STOP_POLL)),
                Err(mpsc::RecvTimeoutError::Timeout)
            );
            if !still_there || left.is_zero() {
                break;
            }
        }
    }
    // Whatever is left of the helper's tree ends here.
    #[cfg(windows)]
    {
        drop(tree);
        end(child);
    }
    #[cfg(unix)]
    end_group(tree, &mut child);
    answer
}

#[cfg(not(any(windows, unix)))]
pub fn run_helper(
    helper_dir: &Path,
    node: &Path,
    claude: &Path,
    cwd: &Path,
    deadline: Duration,
    stopped: &dyn Fn() -> bool,
) -> Result<String, String> {
    let _ = (helper_dir, node, claude, cwd, deadline, stopped);
    Err("Plan usage is not supported on this platform.".into())
}

/// A reading asked of the real helper, in `data_dir`. It is given up once `stopped` says so.
fn read_with_helper(
    config: &AppConfig,
    data_dir: Result<PathBuf, String>,
    helper_dir: &Path,
    stopped: &dyn Fn() -> bool,
) -> PlanUsageReading {
    let start = |profile: &LaunchProfile| {
        let dir = data_dir?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("The plan usage folder could not be made: {e}"))?;
        let claude = super::commands::find_claude(profile, &dir)?;
        let node = super::find_node().ok_or("Node.js was not found on PATH.")?;
        run_helper(helper_dir, &node, &claude, &dir, READ_DEADLINE, stopped)
    };
    read_plan_usage(config, start, now_ms)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Whether a reading under way is to stop: `stop` is set, or the setting has gone off since it
/// began. `setting_on` is asked no more often than `every`; once it says off, `stop` is set.
fn stop_watch<'a>(
    stop: &'a AtomicBool,
    every: Duration,
    setting_on: impl Fn() -> bool + 'a,
) -> impl Fn() -> bool + 'a {
    let looked = Cell::new(Instant::now());
    move || {
        if !stop.load(Ordering::SeqCst) && looked.get().elapsed() >= every {
            looked.set(Instant::now());
            if !setting_on() {
                stop.store(true, Ordering::SeqCst);
            }
        }
        stop.load(Ordering::SeqCst)
    }
}

/// One reading whose turn has come in the gate, made by `read` with the config as `saved` gives it
/// now. It may have waited its turn for as long as another reading took, and the setting may have
/// gone off meanwhile: what was saved when it was asked for does not count. `read` is also handed
/// what says that it is to stop ([`stop_watch`]).
#[cfg(test)]
fn read_as_saved(
    saved: &dyn Fn() -> Result<AppConfig, String>,
    stop: &AtomicBool,
    read: impl FnOnce(&AppConfig, &dyn Fn() -> bool) -> PlanUsageReading,
) -> PlanUsageReading {
    read_as_saved_for(saved, None, stop, read)
}

fn read_as_saved_for(
    saved: &dyn Fn() -> Result<AppConfig, String>,
    expected_key: Option<&str>,
    stop: &AtomicBool,
    read: impl FnOnce(&AppConfig, &dyn Fn() -> bool) -> PlanUsageReading,
) -> PlanUsageReading {
    let config = match saved() {
        Ok(config) => config,
        Err(reason) => return PlanUsageReading::unavailable(reason),
    };
    if !plan_usage_enabled(&config) {
        return PlanUsageReading::Off;
    }
    let current_key = eligible_profile_key(&config);
    if let Some(expected) = expected_key {
        if current_key.as_deref() != Some(expected) {
            return settle_for_config(
                &config,
                expected,
                PlanUsageReading::unavailable(
                    "Plan usage profile changed while reading; try again.",
                ),
                now_ms(),
            );
        }
    }
    // Turned off or switched profile while it runs: nothing more is asked on the operator's account.
    let setting_on = || {
        saved().is_ok_and(|latest| {
            eligible_profile_key(&latest).is_some() && eligible_profile_key(&latest) == current_key
        })
    };
    let answer = read(&config, &stop_watch(stop, SETTING_POLL, setting_on));
    answer
}

/// One reading at a time. A second asked for while the first runs waits for the first and is
/// given its answer: the helper is not run twice, and nobody is refused. The reading under way
/// can be told to stop, and once the gate is closed (the app is closing) none is started.
#[derive(Default)]
pub struct PlanUsageGate {
    state: Mutex<GateState>,
    /// The reading under way has ended.
    ended: Condvar,
}

#[derive(Default)]
struct GateState {
    under_way: Option<Arc<Flight>>,
    closed: bool,
    /// Incremented on every `stop()` so a rapid off→on transition never shares a pre-disable flight.
    generation: u64,
}

/// One reading under way.
#[derive(Default)]
struct Flight {
    /// It has been told to stop. Its answer is then nobody else's.
    stop: AtomicBool,
    /// Eligible profile id this flight reads for.
    key: String,
    /// Gate generation when this flight began.
    generation: u64,
    /// Its answer, from when it has one.
    answer: Mutex<Option<PlanUsageReading>>,
}

/// Takes the reading out of the gate when it is over, however it ended.
struct Landing<'a>(&'a PlanUsageGate, &'a Arc<Flight>);

impl Drop for Landing<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock();
        if state
            .under_way
            .as_ref()
            .is_some_and(|flight| Arc::ptr_eq(flight, self.1))
        {
            state.under_way = None;
        }
        drop(state);
        self.0.ended.notify_all();
    }
}

impl PlanUsageGate {
    fn lock(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// One reading, made by `read`, unless one is under way: then the answer of that one, once it
    /// has it. `read` is handed the flag that tells it to stop. This waits; call it off the
    /// event loop.
    #[cfg(test)]
    pub fn read(&self, read: impl FnOnce(&AtomicBool) -> PlanUsageReading) -> PlanUsageReading {
        self.read_for("", read)
    }

    /// Like [`read`](Self::read), but shares an in-flight reading only when its profile `key` and
    /// stop `generation` still match.
    pub fn read_for(
        &self,
        key: &str,
        read: impl FnOnce(&AtomicBool) -> PlanUsageReading,
    ) -> PlanUsageReading {
        let mut state = self.lock();
        let flight = loop {
            if state.closed {
                return PlanUsageReading::unavailable(CLOSING);
            }
            let Some(first) = state.under_way.clone() else {
                let flight = Arc::new(Flight {
                    stop: AtomicBool::new(false),
                    key: key.to_owned(),
                    generation: state.generation,
                    answer: Mutex::new(None),
                });
                state.under_way = Some(Arc::clone(&flight));
                break flight;
            };
            let (next, wait) = self
                .ended
                .wait_timeout_while(state, SHARE_DEADLINE, |state| {
                    state
                        .under_way
                        .as_ref()
                        .is_some_and(|flight| Arc::ptr_eq(flight, &first))
                })
                .unwrap_or_else(|e| e.into_inner());
            state = next;
            if wait.timed_out() {
                return PlanUsageReading::unavailable(format!(
                    "Claude Code did not answer within {} s.",
                    SHARE_DEADLINE.as_secs()
                ));
            }
            // Share only when un-stopped, from the current generation, and for the same profile.
            if !first.stop.load(Ordering::SeqCst)
                && first.generation == state.generation
                && first.key == key
            {
                let answer = first.answer.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(answer) = answer.clone() {
                    return answer;
                }
            }
        };
        drop(state);
        let landing = Landing(self, &flight);
        let answer = read(&flight.stop);
        *flight.answer.lock().unwrap_or_else(|e| e.into_inner()) = Some(answer.clone());
        drop(landing);
        answer
    }

    /// Tells the reading under way, if there is one, to stop, and advances the generation so no
    /// caller can share its answer even if settings toggle rapidly back on. Does not wait for it.
    pub fn stop(&self) {
        let mut state = self.lock();
        state.generation = state.generation.wrapping_add(1);
        if let Some(flight) = &state.under_way {
            flight.stop.store(true, Ordering::SeqCst);
        }
    }

    /// The app is closing: the reading under way is told to stop, and none is started after it.
    pub fn close(&self) {
        self.lock().closed = true;
        self.stop();
    }

    /// Waits up to `grace` for the reading under way to end, its helper with it. Says whether
    /// there is none left.
    pub fn idle_within(&self, grace: Duration) -> bool {
        let (state, _) = self
            .ended
            .wait_timeout_while(self.lock(), grace, |state| state.under_way.is_some())
            .unwrap_or_else(|e| e.into_inner());
        state.under_way.is_none()
    }
}

/// `plan_usage_read {} -> PlanUsageReading`. With the setting off it answers `off` and starts
/// nothing. A failed reading is an answer (`unavailable`), not an error.
#[tauri::command]
pub async fn plan_usage_read(
    app: AppHandle,
    store: tauri::State<'_, ConfigStore>,
    gate: tauri::State<'_, Arc<PlanUsageGate>>,
) -> Result<PlanUsageReading, String> {
    let initial = config::load(&app, &store)?;
    let Some(key) = eligible_profile_key(&initial) else {
        return Ok(no_eligible_reading(&initial, now_ms()));
    };
    let gate = Arc::clone(gate.inner());
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join(DATA_FOLDER))
        .map_err(|e| format!("The app's data folder could not be found: {e}"));
    let helper_dir = super::helper_dir(app.path().resource_dir().ok().as_deref());
    let expected_key = key.clone();
    let app_for_read = app.clone();
    // It starts a process and waits for it, or waits for the reading that is under way.
    let read = tauri::async_runtime::spawn_blocking(move || {
        let saved = || config::load(&app_for_read, &app_for_read.state::<ConfigStore>());
        gate.read_for(&key, |stop| {
            read_as_saved_for(&saved, Some(&key), stop, |config, stopped| {
                read_with_helper(config, data_dir, &helper_dir, stopped)
            })
        })
    })
    .await;
    let answer =
        read.unwrap_or_else(|e| PlanUsageReading::unavailable(format!("The reading failed: {e}")));
    let after = config::load(&app, &store)?;
    Ok(settle_for_config(&after, &expected_key, answer, now_ms()))
}

/// What the page is told when a chat's `rate_limit_event` arrives: read again, and whether the
/// window now refuses requests.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitNudge {
    /// `five_hour`, `seven_day` and so on, as the SDK names it.
    pub window: Option<String>,
    pub rejected: bool,
    pub resets_at_ms: Option<u64>,
}

/// The nudge in a bus event, if it is one.
pub fn nudge_of(event: &RuntimeEvent) -> Option<RateLimitNudge> {
    match event {
        RuntimeEvent::PlanRateLimit {
            window,
            rejected,
            resets_at_s,
        } => Some(RateLimitNudge {
            window: window.clone(),
            rejected: *rejected,
            resets_at_ms: resets_at_s.map(|s| s.saturating_mul(1000)),
        }),
        _ => None,
    }
}

/// Passes each `rate_limit_event` on to the page as [`RATE_LIMIT_EVENT`]. The page listens only
/// while the setting is on.
pub fn forward_rate_limits(app: &AppHandle, bus: &RuntimeBus) {
    let app = app.clone();
    bus.subscribe(move |event| {
        if let Some(nudge) = nudge_of(event) {
            let _ = app.emit_to(crate::recovery::page(&app), RATE_LIMIT_EVENT, &nudge);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;
    use std::sync::atomic::AtomicU32;

    // Every figure below is made up.
    const RESETS_5H_MS: f64 = 1_893_474_000_000.0;
    const RESETS_WEEK_MS: f64 = 1_893_888_000_000.0;
    const NOW_MS: u64 = 1_893_470_000_000;

    fn config(setting: serde_json::Value) -> AppConfig {
        let mut config = AppConfig::default();
        config.ui.insert("workbench".into(), setting);
        config
    }

    fn on() -> AppConfig {
        config(json!({ "planUsage": true }))
    }

    fn line(body: serde_json::Value) -> String {
        format!("{body}\n")
    }

    fn windows_line() -> String {
        line(json!({
            "type": "planUsage", "ok": true, "available": true,
            "windows": [
                {"kind": "fiveHour", "label": null, "utilization": 79, "utilizationPrecise": 79.4, "resetsAtMs": RESETS_5H_MS},
                {"kind": "sevenDay", "label": null, "utilization": 80, "utilizationPrecise": null, "resetsAtMs": RESETS_WEEK_MS},
                {"kind": "model", "label": "Fable", "utilization": 100, "utilizationPrecise": 99.9, "resetsAtMs": null},
            ],
        }))
    }

    #[test]
    fn the_setting_is_off_unless_it_is_exactly_true() {
        assert!(!plan_usage_enabled(&AppConfig::default()));
        for off in [
            json!({}),
            json!({ "planUsage": false }),
            json!({ "planUsage": "true" }),
            json!({ "planUsage": 1 }),
            json!({ "planUsage": null }),
            json!("planUsage"),
        ] {
            assert!(!plan_usage_enabled(&config(off.clone())), "{off}");
        }
        assert!(plan_usage_enabled(&on()));
    }

    #[test]
    fn with_the_setting_off_nothing_is_started() {
        let started = Cell::new(0);
        let start = |_: &LaunchProfile| {
            started.set(started.get() + 1);
            Ok(windows_line())
        };
        let reading = read_plan_usage(&config(json!({ "planUsage": false })), start, || NOW_MS);
        assert_eq!(reading, PlanUsageReading::Off);
        assert_eq!(started.get(), 0);
        let reading = read_plan_usage(&AppConfig::default(), start, || NOW_MS);
        assert_eq!(reading, PlanUsageReading::Off);
        assert_eq!(started.get(), 0);
        // On, it is started once.
        let reading = read_plan_usage(&on(), start, || NOW_MS);
        assert!(matches!(reading, PlanUsageReading::Windows { .. }));
        assert_eq!(started.get(), 1);
    }

    #[test]
    fn a_reading_keeps_the_windows_and_is_written_in_camel_case() {
        let reading = reading_from_line(&windows_line(), NOW_MS);
        let PlanUsageReading::Windows {
            windows,
            read_at_ms,
        } = &reading
        else {
            panic!("{reading:?}");
        };
        assert_eq!(*read_at_ms, NOW_MS);
        assert_eq!(
            windows
                .iter()
                .map(|w| (w.kind, w.utilization))
                .collect::<Vec<_>>(),
            [
                (WindowKind::FiveHour, 79.0),
                (WindowKind::SevenDay, 80.0),
                (WindowKind::Model, 100.0)
            ]
        );
        let wire = serde_json::to_value(&reading).unwrap();
        assert_eq!(wire["state"], "windows");
        assert_eq!(wire["readAtMs"], NOW_MS);
        assert_eq!(wire["windows"][0]["kind"], "fiveHour");
        assert_eq!(wire["windows"][0]["utilizationPrecise"], 79.4);
        assert_eq!(wire["windows"][0]["resetsAtMs"], RESETS_5H_MS);
        assert_eq!(wire["windows"][2]["label"], "Fable");
        assert_eq!(
            serde_json::to_value(PlanUsageReading::Off).unwrap(),
            json!({"state": "off"})
        );
    }

    #[test]
    fn no_plan_limits_and_a_failed_reading_are_answers() {
        let none = line(json!({"type": "planUsage", "ok": true, "available": false}));
        assert_eq!(
            reading_from_line(&none, NOW_MS),
            PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS }
        );
        let failed = line(json!({"type": "planUsage", "ok": false, "error": "not\nlogged in"}));
        assert_eq!(
            reading_from_line(&failed, NOW_MS),
            PlanUsageReading::Unavailable {
                reason: "not logged in".into()
            }
        );
        let wire = serde_json::to_value(reading_from_line(&none, NOW_MS)).unwrap();
        assert_eq!(wire, json!({"state": "noPlanLimits", "readAtMs": NOW_MS}));
    }

    #[test]
    fn a_line_that_does_not_fit_is_unavailable_whatever_numbers_it_holds() {
        let window = |over: serde_json::Value| {
            let mut w = json!({"kind": "fiveHour", "label": null, "utilization": 42, "utilizationPrecise": null, "resetsAtMs": RESETS_5H_MS});
            for (k, v) in over.as_object().unwrap() {
                w[k] = v.clone();
            }
            line(json!({"type": "planUsage", "ok": true, "available": true, "windows": [w]}))
        };
        let odd = [
            String::new(),
            "not json".to_owned(),
            "[]".to_owned(),
            line(json!({"type": "ready", "ok": true, "available": false})),
            line(json!({"type": "planUsage", "ok": true})),
            line(json!({"type": "planUsage", "ok": true, "available": true})),
            line(json!({"type": "planUsage", "ok": true, "available": false, "windows": []})),
            line(json!({"type": "planUsage", "ok": false})),
            line(json!({"type": "planUsage", "ok": true, "available": false, "extra": 1})),
            window(json!({"utilization": -1})),
            window(json!({"utilization": 4200})),
            window(json!({"utilization": "42"})),
            window(json!({"utilizationPrecise": 4200})),
            window(json!({"resetsAtMs": -5})),
            window(json!({"resetsAtMs": "soon"})),
            window(json!({"kind": "daily"})),
            window(json!({"label": "a name on a window that has none"})),
            window(json!({"kind": "model"})),
            window(json!({"kind": "model", "label": " "})),
            window(json!({"kind": "model", "label": "x".repeat(41)})),
            window(json!({"surprise": true})),
        ];
        for text in odd {
            assert!(
                matches!(
                    reading_from_line(&text, NOW_MS),
                    PlanUsageReading::Unavailable { .. }
                ),
                "{text}"
            );
        }
        // And the same line, sound, is read.
        assert!(matches!(
            reading_from_line(&window(json!({})), NOW_MS),
            PlanUsageReading::Windows { .. }
        ));
    }

    #[test]
    fn only_a_claude_code_profile_is_asked_and_a_failure_to_start_is_unavailable() {
        let mut config = on();
        // The default profile is the terminal: the Claude Code one is asked.
        config.default_profile_id = "shell".into();
        let asked = Cell::new(String::new());
        let reading = read_plan_usage(
            &config,
            |profile| {
                asked.set(profile.id.clone());
                Err("Node.js was not found on PATH.".into())
            },
            || NOW_MS,
        );
        assert_eq!(asked.take(), "claude");
        assert_eq!(
            reading,
            PlanUsageReading::Unavailable {
                reason: "Node.js was not found on PATH.".into()
            }
        );
        config.profiles.retain(|p| p.id == "shell");
        let reading = read_plan_usage(&config, |_| unreachable!("nothing to ask"), || NOW_MS);
        assert_eq!(
            reading,
            PlanUsageReading::Unavailable {
                reason: NO_PROFILE.into()
            }
        );
    }

    /// A local or custom default has no plan and must never trigger a call to claude.ai.
    #[test]
    fn a_local_profile_is_never_asked_for_plan_usage() {
        let mut config = on();
        let hosted = config.profiles[0].clone();
        let mut local = hosted.clone();
        local.id = "lmstudio".into();
        local.provider = Some("lmstudio".into());
        let mut gateway = hosted.clone();
        gateway.id = "gateway".into();
        gateway.env = Some(
            [(
                "ANTHROPIC_BASE_URL".to_owned(),
                "https://gateway.example".to_owned(),
            )]
            .into(),
        );
        config.profiles = vec![local.clone(), gateway.clone(), hosted];
        for default in ["missing", "claude"] {
            config.default_profile_id = default.into();
            let asked = Cell::new(String::new());
            let start = |profile: &LaunchProfile| {
                asked.set(profile.id.clone());
                Ok(windows_line())
            };
            let reading = read_plan_usage(&config, start, || NOW_MS);
            assert!(matches!(reading, PlanUsageReading::Windows { .. }));
            assert_eq!(asked.take(), "claude");
        }

        // A local default must suppress the reading even when a hosted profile is available.
        for default in [&local, &gateway] {
            config.default_profile_id = default.id.clone();
            assert_eq!(
                read_plan_usage(&config, |_| unreachable!("hosted fallback"), || NOW_MS),
                PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS }
            );
        }

        for only in [local, gateway] {
            config.default_profile_id = only.id.clone();
            config.profiles = vec![only];
            assert_eq!(
                read_plan_usage(&config, |_| unreachable!("a local profile"), || NOW_MS),
                PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS }
            );
        }
    }

    #[test]
    fn a_reading_is_stamped_when_its_answer_comes_not_when_it_was_asked_for() {
        // A clock the helper's run moves on: it takes its time to answer.
        let clock = Cell::new(NOW_MS);
        let start = |_: &LaunchProfile| {
            clock.set(clock.get() + 9_000);
            Ok(windows_line())
        };
        let reading = read_plan_usage(&on(), start, || clock.get());
        let PlanUsageReading::Windows { read_at_ms, .. } = reading else {
            panic!("{reading:?}");
        };
        assert_eq!(read_at_ms, NOW_MS + 9_000);
    }

    fn windows_reading() -> PlanUsageReading {
        reading_from_line(&windows_line(), NOW_MS)
    }

    const NO_LIMITS: PlanUsageReading = PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS };

    #[test]
    fn a_second_reading_waits_for_the_one_under_way_and_is_given_its_answer() {
        use std::sync::mpsc;
        let gate = Arc::new(PlanUsageGate::default());
        let (began_tx, began) = mpsc::channel();
        let (release, held) = mpsc::channel::<()>();
        let first_gate = Arc::clone(&gate);
        let first = std::thread::spawn(move || {
            first_gate.read(|_| {
                began_tx.send(()).unwrap();
                held.recv().unwrap();
                windows_reading()
            })
        });
        began.recv().unwrap();
        // The first is let go well after the second has begun to wait for it.
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            release.send(()).unwrap();
        });
        // The second starts no helper of its own, and is refused nothing.
        let runs = Cell::new(0);
        let second = gate.read(|_| {
            runs.set(runs.get() + 1);
            NO_LIMITS
        });
        assert_eq!(runs.get(), 0, "the second reading was made on its own");
        assert_eq!(second, windows_reading());
        assert_eq!(first.join().unwrap(), windows_reading());
        releaser.join().unwrap();
        // With none under way, the next is made.
        assert!(gate.idle_within(Duration::ZERO));
        assert_eq!(gate.read(|_| NO_LIMITS), NO_LIMITS);
    }

    /// A reading that runs until it is told to stop, as one waiting on its helper does.
    fn until_stopped(stop: &AtomicBool) -> PlanUsageReading {
        let began = Instant::now();
        while !stop.load(Ordering::SeqCst) {
            assert!(began.elapsed() < Duration::from_secs(20), "never stopped");
            std::thread::sleep(Duration::from_millis(5));
        }
        PlanUsageReading::unavailable(STOPPED)
    }

    #[test]
    fn a_reading_that_was_stopped_is_not_shared_the_next_is_made_anew() {
        let gate = Arc::new(PlanUsageGate::default());
        let (began_tx, began) = std::sync::mpsc::channel();
        let first_gate = Arc::clone(&gate);
        let first = std::thread::spawn(move || {
            first_gate.read(|stop| {
                began_tx.send(()).unwrap();
                until_stopped(stop)
            })
        });
        began.recv().unwrap();
        // The setting went off, and is on again before the first has ended.
        gate.stop();
        assert_eq!(gate.read(|_| windows_reading()), windows_reading());
        assert_eq!(
            first.join().unwrap(),
            PlanUsageReading::Unavailable {
                reason: STOPPED.into()
            }
        );
    }

    /// The setting was on when the second reading was asked for, and went off while it waited its
    /// turn: the first is stopped by that, and the second must not be made in its place.
    #[test]
    fn a_reading_that_waited_its_turn_starts_nothing_once_the_setting_is_off() {
        let gate = Arc::new(PlanUsageGate::default());
        let saved = Arc::new(Mutex::new(on()));
        let starts = Arc::new(AtomicU32::new(0));
        let reader = || {
            let (gate, saved, starts) = (gate.clone(), saved.clone(), starts.clone());
            std::thread::spawn(move || {
                let load = || Ok(saved.lock().unwrap().clone());
                gate.read(|stop| {
                    read_as_saved(&load, stop, |config, stopped| {
                        let start = |_: &LaunchProfile| {
                            starts.fetch_add(1, Ordering::SeqCst);
                            let began = Instant::now();
                            while !stopped() {
                                assert!(began.elapsed() < Duration::from_secs(20));
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(STOPPED.to_owned())
                        };
                        read_plan_usage(config, start, || NOW_MS)
                    })
                })
            })
        };
        let wait_until = |what: &str, done: &dyn Fn() -> bool| {
            let began = Instant::now();
            while !done() {
                assert!(began.elapsed() < Duration::from_secs(20), "never {what}");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let first = reader();
        wait_until("started", &|| starts.load(Ordering::SeqCst) == 1);
        let second = reader();
        // The gate and the first reading each hold the flight; one who waits for it is the third.
        wait_until("waited", &|| {
            gate.lock()
                .under_way
                .as_ref()
                .is_some_and(|flight| Arc::strong_count(flight) == 3)
        });
        *saved.lock().unwrap() = config(json!({ "planUsage": false }));

        assert_eq!(
            first.join().unwrap(),
            PlanUsageReading::Unavailable {
                reason: STOPPED.into()
            }
        );
        assert_eq!(second.join().unwrap(), PlanUsageReading::Off);
        assert_eq!(starts.load(Ordering::SeqCst), 1, "a helper was started");
    }

    #[test]
    fn a_reading_whose_config_cannot_be_read_starts_nothing() {
        let reading = read_as_saved(
            &|| Err("no config".into()),
            &AtomicBool::new(false),
            |_, _| unreachable!("nothing says the setting is on"),
        );
        assert_eq!(
            reading,
            PlanUsageReading::Unavailable {
                reason: "no config".into()
            }
        );
    }

    #[test]
    fn closing_stops_the_reading_under_way_waits_for_it_and_starts_no_other() {
        let gate = Arc::new(PlanUsageGate::default());
        // With nothing under way there is nothing to wait for.
        assert!(gate.idle_within(Duration::ZERO));
        let (began_tx, began) = std::sync::mpsc::channel();
        let first_gate = Arc::clone(&gate);
        let first = std::thread::spawn(move || {
            first_gate.read(|stop| {
                began_tx.send(()).unwrap();
                let answer = until_stopped(stop);
                // Ending the helper takes a moment: the app waits for that too.
                std::thread::sleep(Duration::from_millis(100));
                answer
            })
        });
        began.recv().unwrap();
        assert!(!gate.idle_within(Duration::from_millis(50)));
        gate.close();
        assert!(gate.idle_within(Duration::from_secs(10)));
        assert!(first.is_finished() || gate.idle_within(Duration::ZERO));
        first.join().unwrap();
        assert_eq!(
            gate.read(|_| unreachable!("the app is closing")),
            PlanUsageReading::Unavailable {
                reason: CLOSING.into()
            }
        );
    }

    #[test]
    fn a_reading_stops_when_told_to_and_when_the_setting_goes_off() {
        let stop = AtomicBool::new(false);
        let on = Cell::new(true);
        let asked = Cell::new(0);
        let stopped = stop_watch(&stop, Duration::ZERO, || {
            asked.set(asked.get() + 1);
            on.get()
        });
        assert!(!stopped());
        assert!(!stopped());
        assert_eq!(asked.get(), 2);
        // The setting is turned off while the reading runs: it stops, and stays stopped.
        on.set(false);
        assert!(stopped());
        assert!(stop.load(Ordering::SeqCst));
        on.set(true);
        assert!(stopped());
        assert_eq!(
            asked.get(),
            3,
            "once stopped, the setting is not asked again"
        );

        // Told to stop (the app is closing): at once, whatever the setting says.
        let stop = AtomicBool::new(false);
        let stopped = stop_watch(&stop, Duration::from_secs(3600), || {
            unreachable!("not asked so soon")
        });
        assert!(!stopped());
        stop.store(true, Ordering::SeqCst);
        assert!(stopped());
    }

    #[test]
    fn a_rate_limit_event_becomes_a_nudge_without_figures() {
        let nudge = nudge_of(&RuntimeEvent::PlanRateLimit {
            window: Some("five_hour".into()),
            rejected: true,
            resets_at_s: Some(1_893_474_000),
        })
        .expect("a nudge");
        assert_eq!(
            serde_json::to_value(&nudge).unwrap(),
            json!({"window": "five_hour", "rejected": true, "resetsAtMs": 1_893_474_000_000u64})
        );
        assert_eq!(
            nudge_of(&RuntimeEvent::TurnCompleted {
                channel_id: "c".into(),
                session_id: "s".into()
            }),
            None
        );
    }

    /// A stand-in for the helper: `dist/main.js` holding `script`.
    fn fake_helper(tag: &str, script: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "vantage-plan-usage-{tag}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::write(dir.join("dist").join("main.js"), script).unwrap();
        // The real helper is an ES module; this one is plain CommonJS.
        std::fs::write(dir.join("package.json"), r#"{"type":"commonjs"}"#).unwrap();
        dir
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn the_helper_is_given_the_request_and_its_one_line_is_returned() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        // Echoes what it was started with and asked, in a `planUsage` line's `error`.
        let dir = fake_helper(
            "echo",
            r#"
            require('readline').createInterface({ input: process.stdin }).once('line', (line) => {
              const req = JSON.parse(line);
              const error = [process.argv[2], req.type, req.claudePath, req.cwd, req.timeoutMs].join('|');
              process.stdout.write(JSON.stringify({ type: 'planUsage', ok: false, error }) + '\n');
              process.exit(0);
            });
            "#,
        );
        let answer = run_helper(
            &dir,
            &node,
            Path::new("claude-here"),
            Path::new("data-here"),
            Duration::from_secs(30),
            &|| false,
        )
        .expect("an answer");
        assert_eq!(
            reading_from_line(&answer, NOW_MS),
            PlanUsageReading::Unavailable {
                reason: format!("--usage|usage|claude-here|data-here|{HELPER_ANSWER_MS}")
            }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A helper that never answers. From when it is asked, it and a process it starts each add to
    /// a file of their own, many times a second, for as long as they live. Added to, not written
    /// anew: one ended between emptying its file and writing it would seem never to have run.
    #[cfg(any(windows, unix))]
    const BEATING: &str = r#"
        const fs = require('fs'), path = require('path');
        const { spawn } = require('child_process');
        const file = (name) => path.join(__dirname, '..', name);
        const under = "setInterval(() => require('fs').appendFileSync(process.argv[1], '.'), 25);";
        require('readline').createInterface({ input: process.stdin }).once('line', () => {
          spawn(process.execPath, ['-e', under, file('under.beat')], { stdio: 'ignore', windowsHide: true });
          setInterval(() => fs.appendFileSync(file('helper.beat'), '.'), 25);
        });
    "#;

    /// What the helper and the process it started have written so far; empty before the first.
    #[cfg(any(windows, unix))]
    fn beats(dir: &Path) -> [String; 2] {
        ["helper.beat", "under.beat"]
            .map(|name| std::fs::read_to_string(dir.join(name)).unwrap_or_default())
    }

    /// The helper in `dir` ran, with what it started, and neither is running any more.
    #[cfg(any(windows, unix))]
    fn assert_ended(dir: &Path) {
        let last = beats(dir);
        assert!(
            last.iter().all(|count| !count.is_empty()),
            "the helper and what it started should have run first: {last:?}"
        );
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(
            beats(dir),
            last,
            "the helper, or what it started, outlived the reading"
        );
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn a_helper_that_never_answers_or_ends_silent_is_ended_and_said_so() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let silent = fake_helper("silent", BEATING);
        let started = std::time::Instant::now();
        let err = run_helper(
            &silent,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(3),
            &|| false,
        )
        .unwrap_err();
        assert!(err.contains("did not answer"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(20));
        // Not only said: the helper and the process it started are gone.
        assert_ended(&silent);
        let _ = std::fs::remove_dir_all(&silent);

        let gone = fake_helper("gone", "process.exit(3);");
        let err = run_helper(
            &gone,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(30),
            &|| false,
        )
        .unwrap_err();
        // Which of these depends on how far it got before it was gone.
        assert!(
            [
                "without an answer",
                "could not be asked",
                "could not be contained"
            ]
            .iter()
            .any(|said| err.contains(said)),
            "{err}"
        );
        let _ = std::fs::remove_dir_all(&gone);

        let unbuilt = std::env::temp_dir().join("vantage-plan-usage-no-helper");
        let err = run_helper(
            &unbuilt,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(1),
            &|| false,
        )
        .unwrap_err();
        assert!(err.contains("not built"), "{err}");
    }

    /// What ends a reading when the setting goes off or the app closes (on macOS and Linux no
    /// job object would end the helper with the app).
    #[cfg(any(windows, unix))]
    #[test]
    fn a_reading_told_to_stop_ends_its_helper_and_what_that_started_at_once() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper("stopped", BEATING);
        let started = std::time::Instant::now();
        // Told to stop once the helper and the process it started are both seen to run.
        let running = || beats(&dir).iter().all(|count| !count.is_empty());
        let err = run_helper(
            &dir,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(60),
            &running,
        )
        .unwrap_err();
        assert_eq!(err, STOPPED);
        // Long before the minute it would have been given to answer.
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "{:?}",
            started.elapsed()
        );
        assert_ended(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Added to [`BEATING`]: once both are seen to run it answers, and does not exit. A moment
    /// later, when its answer has been taken, it says so in a file.
    #[cfg(any(windows, unix))]
    const THEN_ANSWERS: &str = r#"
        const answering = setInterval(() => {
          if (!['helper.beat', 'under.beat'].every((name) => fs.existsSync(file(name)))) return;
          clearInterval(answering);
          const line = JSON.stringify({ type: 'planUsage', ok: true, available: false });
          process.stdout.write(line + '\n', () => setTimeout(() => fs.writeFileSync(file('answered'), ''), 250));
        }, 25);
    "#;

    /// The app closes while a helper that has answered is given its time to exit, and does not:
    /// it and what it started are gone within the time the app waits.
    #[cfg(any(windows, unix))]
    #[test]
    fn a_helper_that_answers_and_hangs_is_ended_within_the_time_the_app_waits_to_close() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper("answered", &format!("{BEATING}{THEN_ANSWERS}"));
        let gate = Arc::new(PlanUsageGate::default());
        let (reader_gate, reader_dir) = (Arc::clone(&gate), dir.clone());
        let reader = std::thread::spawn(move || {
            reader_gate.read(|stop| {
                let line = run_helper(
                    &reader_dir,
                    &node,
                    Path::new("c"),
                    Path::new("d"),
                    Duration::from_secs(60),
                    &|| stop.load(Ordering::SeqCst),
                );
                reading_from_line(&line.expect("its answer"), NOW_MS)
            })
        });
        let began = Instant::now();
        while !dir.join("answered").exists() {
            assert!(began.elapsed() < Duration::from_secs(30), "never answered");
            std::thread::sleep(Duration::from_millis(5));
        }
        // As `end_plan_usage_on_exit` does.
        gate.close();
        assert!(
            gate.idle_within(QUIT_GRACE),
            "the reading outlived the time the app waits to close"
        );
        assert_ended(&dir);
        // What it answered before that still counts.
        assert_eq!(reader.join().unwrap(), NO_LIMITS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn a_reading_told_to_stop_before_it_begins_starts_no_helper() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let dir = fake_helper(
            "unstarted",
            "require('fs').writeFileSync(require('path').join(__dirname, '..', 'started'), '');",
        );
        let answer = run_helper(
            &dir,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(30),
            &|| true,
        );
        assert_eq!(answer, Err(STOPPED.to_owned()));
        assert!(!dir.join("started").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_flight_is_not_shared_across_different_profiles_or_stop_generations() {
        use std::sync::mpsc;

        // Different profile key starts its own flight after the first lands.
        let gate = PlanUsageGate::default();
        let gate_ref = &gate;
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        std::thread::scope(|s| {
            let first = s.spawn(move || {
                gate_ref.read_for("hosted-a", |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    PlanUsageReading::Windows {
                        windows: vec![],
                        read_at_ms: NOW_MS,
                    }
                })
            });
            started_rx.recv().unwrap();
            let second = s.spawn(move || {
                gate_ref.read_for("hosted-b", |_| PlanUsageReading::NoPlanLimits {
                    read_at_ms: NOW_MS + 1,
                })
            });
            release_tx.send(()).unwrap();
            assert!(matches!(
                first.join().unwrap(),
                PlanUsageReading::Windows { .. }
            ));
            assert_eq!(
                second.join().unwrap(),
                PlanUsageReading::NoPlanLimits {
                    read_at_ms: NOW_MS + 1
                }
            );
        });

        // Rapid off->on (stop advances generation) prevents sharing the pre-disable flight.
        let gate = PlanUsageGate::default();
        let gate_ref = &gate;
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        std::thread::scope(|s| {
            let first = s.spawn(move || {
                gate_ref.read_for("hosted-a", |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    PlanUsageReading::Windows {
                        windows: vec![],
                        read_at_ms: NOW_MS,
                    }
                })
            });
            started_rx.recv().unwrap();
            gate_ref.stop();
            let second = s.spawn(move || {
                gate_ref.read_for("hosted-a", |_| PlanUsageReading::NoPlanLimits {
                    read_at_ms: NOW_MS + 2,
                })
            });
            release_tx.send(()).unwrap();
            let _ = first.join().unwrap();
            assert_eq!(
                second.join().unwrap(),
                PlanUsageReading::NoPlanLimits {
                    read_at_ms: NOW_MS + 2
                }
            );
        });
    }

    #[test]
    fn settle_for_config_rejects_hosted_answer_after_switch_to_local_or_other_profile() {
        let hosted = PlanUsageReading::Windows {
            windows: vec![],
            read_at_ms: NOW_MS,
        };
        let mut off = AppConfig::default();
        off.ui.clear();
        assert_eq!(
            settle_for_config(&off, "claude", hosted.clone(), NOW_MS + 5),
            PlanUsageReading::Off
        );

        let mut local = on();
        let mut local_profile = local.profiles[0].clone();
        local_profile.id = "local".into();
        local_profile.provider = Some("lmstudio".into());
        local.default_profile_id = "local".into();
        local.profiles.push(local_profile);
        assert_eq!(
            settle_for_config(&local, "claude", hosted.clone(), NOW_MS + 5),
            PlanUsageReading::NoPlanLimits {
                read_at_ms: NOW_MS + 5
            }
        );

        let mut other = on();
        let mut hosted_b = other.profiles[0].clone();
        hosted_b.id = "claude-b".into();
        other.default_profile_id = "claude-b".into();
        other.profiles.push(hosted_b);
        assert!(matches!(
            settle_for_config(&other, "claude", hosted.clone(), NOW_MS + 5),
            PlanUsageReading::Unavailable { .. }
        ));

        let same = on();
        assert_eq!(
            settle_for_config(&same, "claude", hosted.clone(), NOW_MS + 5),
            hosted
        );

        // Switching A -> B before the flight starts must refuse to launch B's helper.
        let stop = AtomicBool::new(false);
        let launched = Cell::new(false);
        let res = read_as_saved_for(&|| Ok(other.clone()), Some("claude"), &stop, |_, _| {
            launched.set(true);
            hosted.clone()
        });
        assert!(
            !launched.get(),
            "helper must not run for a different profile"
        );
        assert!(matches!(res, PlanUsageReading::Unavailable { .. }));
    }
}
