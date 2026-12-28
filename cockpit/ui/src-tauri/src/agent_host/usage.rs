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

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
fn usage_profile(config: &AppConfig) -> Option<&LaunchProfile> {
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

/// One reading. With the setting off or no eligible hosted profile, nothing is started.
pub fn read_plan_usage(
    config: &AppConfig,
    start: impl FnOnce(&LaunchProfile) -> Result<String, String>,
    now_ms: u64,
) -> PlanUsageReading {
    if !plan_usage_enabled(config) {
        return PlanUsageReading::Off;
    }
    let Some(profile) = usage_profile(config) else {
        if config.profiles.iter().any(is_claude) {
            return PlanUsageReading::NoPlanLimits { read_at_ms: now_ms };
        }
        return PlanUsageReading::unavailable(NO_PROFILE);
    };
    match start(profile) {
        Ok(line) => reading_from_line(&line, now_ms),
        Err(reason) => PlanUsageReading::unavailable(reason),
    }
}

/// Starts `node <helper_dir>/dist/main.js --usage`, hands it the request, and returns the one line
/// it prints. The helper and everything under it are ended before this returns, whatever happened.
#[cfg(any(windows, unix))]
pub fn run_helper(
    helper_dir: &Path,
    node: &Path,
    claude: &Path,
    cwd: &Path,
    deadline: Duration,
) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Instant;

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
        let read = stdout.map(|out| BufReader::new(out.take(MAX_LINE_BYTES)).read_line(&mut line));
        let _ = tx.send(matches!(read, Some(Ok(n)) if n > 0).then_some(line));
    });
    let answer = match sent {
        Err(e) => Err(format!("The agent helper could not be asked: {e}")),
        Ok(()) => match rx.recv_timeout(deadline) {
            Ok(Some(line)) if !line.trim().is_empty() => Ok(line),
            Ok(_) => Err("The agent helper ended without an answer.".to_owned()),
            Err(_) => Err(format!(
                "Claude Code did not answer within {} s.",
                deadline.as_secs()
            )),
        },
    };
    // It has closed its query and is on its way out: let it go by itself, briefly.
    if answer.is_ok() {
        let until = Instant::now() + EXIT_GRACE;
        while Instant::now() < until && matches!(child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    // Whatever is left of the helper's tree ends here.
    drop(tree);
    end(child);
    answer
}

#[cfg(not(any(windows, unix)))]
pub fn run_helper(
    helper_dir: &Path,
    node: &Path,
    claude: &Path,
    cwd: &Path,
    deadline: Duration,
) -> Result<String, String> {
    let _ = (helper_dir, node, claude, cwd, deadline);
    Err("Plan usage is not supported on this platform.".into())
}

/// A reading asked of the real helper, in `data_dir`.
fn read_with_helper(
    config: &AppConfig,
    data_dir: Result<PathBuf, String>,
    helper_dir: &Path,
) -> PlanUsageReading {
    let start = |profile: &LaunchProfile| {
        let dir = data_dir?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("The plan usage folder could not be made: {e}"))?;
        let claude = super::commands::find_claude(profile, &dir)?;
        let node = super::find_node().ok_or("Node.js was not found on PATH.")?;
        run_helper(helper_dir, &node, &claude, &dir, READ_DEADLINE)
    };
    read_plan_usage(config, start, now_ms())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// One reading at a time: a second is refused while the first runs.
#[derive(Default)]
pub struct PlanUsageGate(AtomicBool);

struct Reading(Arc<PlanUsageGate>);

impl Reading {
    fn begin(gate: &Arc<PlanUsageGate>) -> Option<Reading> {
        (!gate.0.swap(true, Ordering::SeqCst)).then(|| Reading(Arc::clone(gate)))
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::SeqCst);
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
    let config = config::load(&app, &store)?;
    if !plan_usage_enabled(&config) {
        return Ok(PlanUsageReading::Off);
    }
    let Some(reading) = Reading::begin(gate.inner()) else {
        return Err("A plan usage reading is already under way.".into());
    };
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join(DATA_FOLDER))
        .map_err(|e| format!("The app's data folder could not be found: {e}"));
    let helper_dir = super::helper_dir(app.path().resource_dir().ok().as_deref());
    // It starts a process and waits for it.
    let read = tauri::async_runtime::spawn_blocking(move || {
        let _reading = reading;
        read_with_helper(&config, data_dir, &helper_dir)
    })
    .await;
    Ok(read.unwrap_or_else(|e| PlanUsageReading::unavailable(format!("The reading failed: {e}"))))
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
        let reading = read_plan_usage(&config(json!({ "planUsage": false })), start, NOW_MS);
        assert_eq!(reading, PlanUsageReading::Off);
        assert_eq!(started.get(), 0);
        let reading = read_plan_usage(&AppConfig::default(), start, NOW_MS);
        assert_eq!(reading, PlanUsageReading::Off);
        assert_eq!(started.get(), 0);
        // On, it is started once.
        let reading = read_plan_usage(&on(), start, NOW_MS);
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
            NOW_MS,
        );
        assert_eq!(asked.take(), "claude");
        assert_eq!(
            reading,
            PlanUsageReading::Unavailable {
                reason: "Node.js was not found on PATH.".into()
            }
        );
        config.profiles.retain(|p| p.id == "shell");
        let reading = read_plan_usage(&config, |_| unreachable!("nothing to ask"), NOW_MS);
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
            let reading = read_plan_usage(&config, start, NOW_MS);
            assert!(matches!(reading, PlanUsageReading::Windows { .. }));
            assert_eq!(asked.take(), "claude");
        }

        // A local default must suppress the reading even when a hosted profile is available.
        for default in [&local, &gateway] {
            config.default_profile_id = default.id.clone();
            assert_eq!(
                read_plan_usage(&config, |_| unreachable!("hosted fallback"), NOW_MS),
                PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS }
            );
        }

        for only in [local, gateway] {
            config.default_profile_id = only.id.clone();
            config.profiles = vec![only];
            assert_eq!(
                read_plan_usage(&config, |_| unreachable!("a local profile"), NOW_MS),
                PlanUsageReading::NoPlanLimits { read_at_ms: NOW_MS }
            );
        }
    }

    #[test]
    fn only_one_reading_runs_at_a_time() {
        let gate = Arc::new(PlanUsageGate::default());
        let first = Reading::begin(&gate).expect("free");
        assert!(Reading::begin(&gate).is_none());
        drop(first);
        assert!(Reading::begin(&gate).is_some());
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

    #[cfg(any(windows, unix))]
    #[test]
    fn a_helper_that_never_answers_or_ends_silent_is_ended_and_said_so() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let silent = fake_helper("silent", "setInterval(() => {}, 1000);");
        let started = std::time::Instant::now();
        let err = run_helper(
            &silent,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_millis(400),
        )
        .unwrap_err();
        assert!(err.contains("did not answer"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(20));
        let _ = std::fs::remove_dir_all(&silent);

        let gone = fake_helper("gone", "process.exit(3);");
        let err = run_helper(
            &gone,
            &node,
            Path::new("c"),
            Path::new("d"),
            Duration::from_secs(30),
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
        )
        .unwrap_err();
        assert!(err.contains("not built"), "{err}");
    }
}
