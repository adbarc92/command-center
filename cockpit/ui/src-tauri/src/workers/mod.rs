//! Fenced worker lanes (O15a): an untrusted implementation worker run through `claude-worker`, and
//! the subscription quota probe that paces dispatch.
//!
//! The worker is untrusted. Its own prose (`untrusted_worker_output`) and its own `verdict` are
//! never what decides the outcome: [`evaluate_report`] recomputes the verdict mechanically from the
//! freeze check, the scope check, the independent checks and the process's exit code, and fails
//! closed whenever any of them disagree with a pass.
//!
//! `claude-worker` is a Node script. It is started through Node directly on every platform where
//! that can be arranged (a `.mjs`/`.cjs`/`.js` path, or a Windows `.cmd` shim that only forwards to
//! one), so no `cmd.exe` stands between this process and the worker, and no console window flashes.

use serde::{Deserialize, Deserializer, Serialize};
use std::cell::Cell;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::reach;

pub mod admission;
pub mod firewall;

/// The model a worker runs when the request names none.
pub const DEFAULT_WORKER_MODEL: &str = "claude-opus-5-5";
/// The report format `claude-worker run` prints on stdout.
pub const REPORT_SCHEMA: &str = "claude-worker.report.v1";
/// Names the `claude-worker` to run, instead of the one on `PATH`.
pub const WORKER_ENV: &str = "VANTAGE_CLAUDE_WORKER";
/// Names the `codex-worker` to run, instead of the one on `PATH`.
pub const CODEX_WORKER_ENV: &str = "VANTAGE_CODEX_WORKER";

/// `claude-worker`'s exit codes.
pub const EXIT_PASS: i32 = 0;
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_TAMPERED: i32 = 2;
pub const EXIT_SCOPE_VIOLATION: i32 = 3;
pub const EXIT_COULD_NOT_RUN: i32 = 75;
pub const EXIT_TIMEOUT: i32 = 124;

const WORKER_NAME: &str = "claude-worker";
const CODEX_WORKER_NAME: &str = "codex-worker";
/// A report larger than this is not one: it is not parsed, and the run fails closed.
const MAX_STDOUT_BYTES: usize = 16 * 1024 * 1024;
/// How much of the end of stderr is kept for the operator.
const TAIL_BYTES: usize = 4 * 1024;
/// A `.cmd` shim larger than this is not a shim.
const SHIM_MAX_BYTES: u64 = 64 * 1024;
/// The quota probe is one small request.
const QUOTA_DEADLINE: Duration = Duration::from_secs(90);
/// The worker enforces its own `--timeout`; it is killed from here only this long after that.
const WATCHDOG_GRACE: Duration = Duration::from_secs(120);
/// The longest a worker may run, whatever its timeout.
const WATCHDOG_CEILING: Duration = Duration::from_secs(6 * 60 * 60);
/// How long the output pipes are waited on once the worker has exited.
const PIPE_GRACE: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------------------------
// Wire types. camelCase for Tauri IPC; snake_case accepted too, as `claude-worker` prints it.
// ---------------------------------------------------------------------------------------------

/// What a worker may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkerMode {
    /// File edits only, no shell.
    Restricted,
    /// A shell, inside the worker's sandbox.
    SandboxShell,
    /// Reads only.
    Audit,
}

impl WorkerMode {
    /// As `claude-worker --mode` spells it.
    pub fn as_str(self) -> &'static str {
        match self {
            WorkerMode::Restricted => "restricted",
            WorkerMode::SandboxShell => "sandbox-shell",
            WorkerMode::Audit => "audit",
        }
    }
}

/// How a worker run ended, as decided by [`evaluate_report`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum WorkerVerdict {
    Pass,
    ChecksFailed,
    WorkerError,
    Tampered,
    ScopeViolation,
    CouldNotRun,
    Timeout,
}

/// What the quota probe advises.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuotaPacing {
    /// Plenty left: dispatch freely.
    Burn,
    /// Getting close: dispatch sparingly.
    Pace,
    /// Dispatch nothing.
    Stop,
    /// The probe could not tell.
    #[default]
    Unknown,
}

/// Which worker backend runs a dispatched request.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum WorkerProvider {
    #[default]
    Claude,
    Codex,
}

impl WorkerProvider {
    /// Parses an optional provider name. `None`/blank defaults to `Claude`; unknown values fail closed.
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(Self::Claude);
        };
        if trimmed.eq_ignore_ascii_case("claude") {
            Ok(Self::Claude)
        } else if trimmed.eq_ignore_ascii_case("codex") {
            Ok(Self::Codex)
        } else {
            Err(format!(
                "unsupported worker provider: {trimmed} (expected \"claude\" or \"codex\")"
            ))
        }
    }

    fn bin_name(self) -> &'static str {
        match self {
            Self::Claude => WORKER_NAME,
            Self::Codex => CODEX_WORKER_NAME,
        }
    }

    fn env_var(self) -> &'static str {
        match self {
            Self::Claude => WORKER_ENV,
            Self::Codex => CODEX_WORKER_ENV,
        }
    }
}

/// `worker_dispatch { req }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerDispatchRequest {
    /// The worktree the worker runs in.
    pub cwd: String,
    /// The work-graph node the worker is implementing.
    #[serde(default, alias = "node_id")]
    pub node_id: String,
    pub prompt: String,
    pub mode: WorkerMode,
    /// Worker provider (`"claude"` default, or `"codex"`). Unknown values fail closed.
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default, alias = "timeout_sec")]
    pub timeout_sec: Option<u64>,
    /// Paths the worker must leave exactly as they are.
    #[serde(default)]
    pub freeze: Vec<String>,
    /// The only paths the worker may change.
    #[serde(default)]
    pub allow: Vec<String>,
    /// Commands run independently after the worker, which decide whether it passed.
    #[serde(default)]
    pub checks: Vec<String>,
    /// Where `claude-worker` also writes its report.
    #[serde(default, alias = "report_path")]
    pub report_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeViolation {
    pub path: String,
    #[serde(default, deserialize_with = "null_default")]
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeSummary {
    pub ok: bool,
    #[serde(
        default,
        alias = "frozen_file_count",
        deserialize_with = "null_default"
    )]
    pub frozen_file_count: u64,
    #[serde(default, deserialize_with = "null_default")]
    pub violations: Vec<FreezeViolation>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeSummary {
    pub ok: bool,
    #[serde(default, deserialize_with = "null_default")]
    pub disallowed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    #[serde(default, deserialize_with = "null_default")]
    pub command: String,
    /// A check with no exit code (killed, never started) counts as failed.
    #[serde(alias = "exit_code", deserialize_with = "null_as_failure")]
    pub exit_code: i32,
    #[serde(default, alias = "timed_out", deserialize_with = "null_default")]
    pub timed_out: bool,
    #[serde(default, alias = "duration_ms", deserialize_with = "null_default")]
    pub duration_ms: u64,
    #[serde(default, alias = "stdout_tail", deserialize_with = "null_default")]
    pub stdout_tail: String,
    #[serde(default, alias = "stderr_tail", deserialize_with = "null_default")]
    pub stderr_tail: String,
}

/// `claude-worker.report.v1`. The verdict and exit code are always [`evaluate_report`]'s.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerReport {
    pub schema: String,
    pub verdict: WorkerVerdict,
    #[serde(default, alias = "exit_code", deserialize_with = "null_default")]
    pub exit_code: i32,
    #[serde(default, deserialize_with = "null_default")]
    pub mode: String,
    #[serde(default, deserialize_with = "null_default")]
    pub cwd: String,
    #[serde(default, deserialize_with = "null_default")]
    pub model: String,
    #[serde(default, deserialize_with = "null_default")]
    pub effort: String,
    #[serde(default, alias = "wall_s", deserialize_with = "null_default")]
    pub wall_s: f64,
    #[serde(default, alias = "timed_out", deserialize_with = "null_default")]
    pub timed_out: bool,
    #[serde(default, alias = "changed_files", deserialize_with = "null_default")]
    pub changed_files: Vec<String>,
    #[serde(default, alias = "head_moved", deserialize_with = "null_default")]
    pub head_moved: bool,
    /// Required: a report without a freeze check is not a report.
    pub freeze: FreezeSummary,
    /// Required: a report without a scope check is not a report.
    pub scope: ScopeSummary,
    #[serde(default, deserialize_with = "null_default")]
    pub checks: Vec<CheckResult>,
    #[serde(default)]
    pub usage: Option<serde_json::Value>,
    /// The worker's own account of its work. Shown, never believed.
    #[serde(
        default,
        alias = "untrusted_worker_output",
        deserialize_with = "null_default"
    )]
    pub untrusted_worker_output: String,
    #[serde(default, alias = "stderr_tail", deserialize_with = "null_default")]
    pub stderr_tail: String,
}

/// One rate-limit window of the subscription.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct QuotaWindow {
    /// 0 to 1.
    pub utilization: Option<f64>,
    /// Unix seconds.
    #[serde(alias = "resets_at")]
    pub resets_at: Option<f64>,
    pub status: Option<String>,
}

/// `claude-worker quota`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct QuotaStatus {
    pub ok: bool,
    #[serde(alias = "five_hour")]
    pub five_hour: Option<QuotaWindow>,
    #[serde(alias = "seven_day")]
    pub seven_day: Option<QuotaWindow>,
    #[serde(alias = "max_utilization")]
    pub max_utilization: Option<f64>,
    pub rejected: bool,
    pub pacing: QuotaPacing,
    #[serde(alias = "exit_code")]
    pub exit_code: i32,
    #[serde(alias = "wall_s")]
    pub wall_s: f64,
    #[serde(alias = "stderr_tail")]
    pub stderr_tail: String,
}

/// A `null` reads as the field's default.
fn null_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// A `null` exit code is a failure, never a success.
fn null_as_failure<'de, D>(d: D) -> Result<i32, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<i32>::deserialize(d)?.unwrap_or(-1))
}

// ---------------------------------------------------------------------------------------------
// The verdict.
// ---------------------------------------------------------------------------------------------

/// Decides the verdict from the evidence, never from what the worker says of itself.
///
/// In order: a frozen file touched (or exit 2) is `TAMPERED`; a change outside the allowed paths
/// (or exit 3) is `SCOPE_VIOLATION`; a timeout (or exit 124) is `TIMEOUT`; a run that could not
/// start (exit 75) is `COULD_NOT_RUN`; any failed or timed-out check is `CHECKS_FAILED`; any other
/// nonzero exit, or a report that does not itself claim a pass, is `WORKER_ERROR` (or
/// `CHECKS_FAILED` if it said so). Only what survives all of that is `PASS`.
pub fn evaluate_report(mut report: WorkerReport, process_exit_code: i32) -> WorkerReport {
    let claimed = report.verdict;
    let (verdict, exit_code) = if !report.freeze.ok
        || !report.freeze.violations.is_empty()
        || process_exit_code == EXIT_TAMPERED
    {
        (WorkerVerdict::Tampered, EXIT_TAMPERED)
    } else if !report.scope.ok
        || !report.scope.disallowed.is_empty()
        || process_exit_code == EXIT_SCOPE_VIOLATION
    {
        (WorkerVerdict::ScopeViolation, EXIT_SCOPE_VIOLATION)
    } else if report.timed_out || process_exit_code == EXIT_TIMEOUT {
        (WorkerVerdict::Timeout, EXIT_TIMEOUT)
    } else if process_exit_code == EXIT_COULD_NOT_RUN || claimed == WorkerVerdict::CouldNotRun {
        (WorkerVerdict::CouldNotRun, EXIT_COULD_NOT_RUN)
    } else if report.checks.iter().any(check_failed) {
        (WorkerVerdict::ChecksFailed, EXIT_FAILED)
    } else if process_exit_code != EXIT_PASS || claimed != WorkerVerdict::Pass {
        // A failure the worker reported is never upgraded to a pass.
        if claimed == WorkerVerdict::ChecksFailed {
            (WorkerVerdict::ChecksFailed, EXIT_FAILED)
        } else {
            (WorkerVerdict::WorkerError, EXIT_FAILED)
        }
    } else {
        (WorkerVerdict::Pass, EXIT_PASS)
    };
    report.verdict = verdict;
    report.exit_code = exit_code;
    if verdict == WorkerVerdict::Timeout {
        report.timed_out = true;
    }
    report
}

/// A check fails by its exit code or by running out of time.
fn check_failed(check: &CheckResult) -> bool {
    check.exit_code != 0 || check.timed_out
}

/// The verdict for a run whose report could not be read: its exit code is all there is.
fn verdict_without_report(process_exit_code: i32) -> (WorkerVerdict, i32) {
    match process_exit_code {
        EXIT_TAMPERED => (WorkerVerdict::Tampered, EXIT_TAMPERED),
        EXIT_SCOPE_VIOLATION => (WorkerVerdict::ScopeViolation, EXIT_SCOPE_VIOLATION),
        EXIT_COULD_NOT_RUN => (WorkerVerdict::CouldNotRun, EXIT_COULD_NOT_RUN),
        EXIT_TIMEOUT => (WorkerVerdict::Timeout, EXIT_TIMEOUT),
        // Exit 0 without a readable report is not a pass.
        _ => (WorkerVerdict::WorkerError, EXIT_FAILED),
    }
}

// ---------------------------------------------------------------------------------------------
// Running `claude-worker`.
// ---------------------------------------------------------------------------------------------

/// Runs `claude-worker quota`. A rejected probe, or exit 75, always advises `stop`.
pub fn run_worker_quota(
    pace_at: Option<f64>,
    stop_at: Option<f64>,
    worker_cmd_override: Option<&str>,
) -> Result<QuotaStatus, String> {
    for (flag, value) in [("--pace-at", pace_at), ("--stop-at", stop_at)] {
        if let Some(v) = value {
            if !v.is_finite() || v.is_sign_negative() || v > 1.0 {
                return Err(format!("{flag} must be a number between 0 and 1, not {v}"));
            }
        }
    }
    let invocation = resolve_worker(worker_cmd_override)?;
    let mut command = invocation.command();
    command.arg("quota");
    if let Some(v) = pace_at {
        command.arg("--pace-at").arg(v.to_string());
    }
    if let Some(v) = stop_at {
        command.arg("--stop-at").arg(v.to_string());
    }
    let captured = run_captured(command, QUOTA_DEADLINE)?;
    quota_from(captured, stop_at)
}

fn quota_from(captured: Captured, stop_at: Option<f64>) -> Result<QuotaStatus, String> {
    let stderr_tail = tail_text(&captured.stderr, TAIL_BYTES);
    let parsed: Option<QuotaStatus> = if captured.stdout_cut {
        None
    } else {
        serde_json::from_slice(json_body(&captured.stdout)).ok()
    };
    let mut status = match parsed {
        Some(status) => status,
        None if captured.code == EXIT_COULD_NOT_RUN => QuotaStatus {
            pacing: QuotaPacing::Stop,
            ..QuotaStatus::default()
        },
        None if captured.killed => {
            return Err(format!(
                "the quota probe did not finish within {} s",
                QUOTA_DEADLINE.as_secs()
            ));
        }
        None => {
            return Err(format!(
                "the quota probe's output could not be read (exit {}): {stderr_tail}",
                captured.code
            ));
        }
    };
    status.exit_code = captured.code;
    if status.stderr_tail.is_empty() {
        status.stderr_tail = stderr_tail;
    }
    if status.wall_s <= 0.0 {
        status.wall_s = captured.elapsed.as_secs_f64();
    }
    if captured.code != EXIT_PASS && captured.code != EXIT_COULD_NOT_RUN {
        status.ok = false;
    }
    // Pacing only ever tightens here.
    if status.rejected || status.exit_code == EXIT_COULD_NOT_RUN {
        status.pacing = QuotaPacing::Stop;
    }
    if let (Some(used), Some(stop)) = (status.max_utilization, stop_at) {
        if used >= stop {
            status.pacing = QuotaPacing::Stop;
        }
    }
    // A probe that failed cannot advise spending.
    if !status.ok && status.pacing != QuotaPacing::Stop {
        status.pacing = QuotaPacing::Unknown;
    }
    Ok(status)
}

/// Runs `claude-worker run` (or `codex-worker run`) for `req` and returns its report, with the verdict decided here.
pub fn run_worker_dispatch(
    req: WorkerDispatchRequest,
    worker_cmd_override: Option<&str>,
) -> Result<WorkerReport, String> {
    run_worker_dispatch_with_gate(req, worker_cmd_override, None)
}

pub fn runtime_admission_gate() -> &'static admission::WorkerAdmissionGate {
    static GATE: OnceLock<admission::WorkerAdmissionGate> = OnceLock::new();
    GATE.get_or_init(admission::WorkerAdmissionGate::default)
}

/// Runs `claude-worker` / `codex-worker` after enforcing [`admission::WorkerAdmissionGate`] when supplied.
pub fn run_worker_dispatch_with_gate(
    req: WorkerDispatchRequest,
    worker_cmd_override: Option<&str>,
    gate: Option<&admission::WorkerAdmissionGate>,
) -> Result<WorkerReport, String> {
    let _lease = match gate {
        Some(g) => Some(g.try_acquire_lease().map_err(|decision| {
            format!("worker dispatch deferred by admission gate: {decision:?}")
        })?),
        None => None,
    };
    let provider = WorkerProvider::parse(req.provider.as_deref())?;
    // Every provider `parse` accepts is a cloud one ("local" is refused), so every dispatch is
    // checked. Before anything else: later errors quote what they refuse, and nothing may be
    // resolved, written or started for a denied brief.
    firewall::authorize_dispatch(&req.prompt, &req.allow, &req.freeze)
        .map_err(|denied| denied.to_string())?;
    let cwd = checked_cwd(&req.cwd)?;
    if let Some(model) = worker_model_for(&req, provider) {
        validate_arg_value("--model", &model)?;
    }
    if let Some(effort) = worker_effort(&req) {
        validate_arg_value("--effort", &effort)?;
    }
    for (flag, entries) in [
        ("--freeze", &req.freeze),
        ("--allow", &req.allow),
        ("--check", &req.checks),
    ] {
        for entry in entries {
            validate_arg_value(flag, entry)?;
        }
    }
    if let Some(report) = &req.report_path {
        validate_arg_value("--report", report)?;
        let report_abs = cwd.join(report.trim());
        if reach::walk(&report_abs, None, &reach::link_at, &reach::is_network_drive).is_err() {
            return Err("the report path leads to another computer".into());
        }
    }

    let invocation = resolve_worker_for(provider, worker_cmd_override)?;
    let prompt = PromptFile::create(&req.node_id, &req.prompt)?;
    let mut command = invocation.command();
    command
        .args(dispatch_args(&req, provider, &cwd, &prompt.path))
        .current_dir(&cwd);
    let deadline = req
        .timeout_sec
        .map(|s| Duration::from_secs(s).saturating_add(WATCHDOG_GRACE))
        .unwrap_or(WATCHDOG_CEILING)
        .min(WATCHDOG_CEILING);
    let captured = run_captured(command, deadline)?;
    drop(prompt);
    Ok(report_from(&req, provider, &cwd, captured))
}

fn worker_model_for(req: &WorkerDispatchRequest, provider: WorkerProvider) -> Option<String> {
    let explicit = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_owned);
    match provider {
        WorkerProvider::Claude => Some(explicit.unwrap_or_else(|| DEFAULT_WORKER_MODEL.to_owned())),
        WorkerProvider::Codex => explicit,
    }
}

fn worker_effort(req: &WorkerDispatchRequest) -> Option<String> {
    req.effort
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(str::to_owned)
}

fn dispatch_args(
    req: &WorkerDispatchRequest,
    provider: WorkerProvider,
    cwd: &Path,
    prompt_file: &Path,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        "run".into(),
        "--cwd".into(),
        cwd.into(),
        "--mode".into(),
        req.mode.as_str().into(),
    ];
    let mut pair = |flag: &str, value: OsString| {
        args.push(flag.into());
        args.push(value);
    };
    if let Some(model) = worker_model_for(req, provider) {
        pair("--model", model.into());
    }
    if let Some(effort) = worker_effort(req) {
        pair("--effort", effort.into());
    }
    if let Some(timeout) = req.timeout_sec {
        pair("--timeout", timeout.to_string().into());
    }
    pair("--prompt-file", prompt_file.into());
    for (flag, entries) in [
        ("--freeze", &req.freeze),
        ("--allow", &req.allow),
        ("--check", &req.checks),
    ] {
        for entry in entries {
            pair(flag, entry.trim().into());
        }
    }
    if let Some(report) = &req.report_path {
        pair("--report", report.trim().into());
    }
    args
}

fn validate_arg_value(flag: &str, raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("a {flag} entry is empty"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{flag} value must not start with '-': {trimmed}"));
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err(format!(
            "{flag} value contains a forbidden control character"
        ));
    }
    Ok(())
}

/// The worktree, if it is an absolute path to a folder that stays on this computer.
fn checked_cwd(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("the worker folder is empty".into());
    }
    let cwd = PathBuf::from(raw);
    if !cwd.is_absolute() {
        return Err(format!("the worker folder is not an absolute path: {raw}"));
    }
    // Before anything reads it: pass `home = None` so UNC/network roots on `cwd` itself are rejected.
    if reach::walk(&cwd, None, &reach::link_at, &reach::is_network_drive).is_err() {
        return Err(format!(
            "the worker folder leads to another computer: {raw}"
        ));
    }
    match fs::metadata(&cwd) {
        Ok(meta) if meta.is_dir() => Ok(cwd),
        Ok(_) => Err(format!("the worker folder is not a folder: {raw}")),
        Err(e) => Err(format!("the worker folder cannot be read: {raw}: {e}")),
    }
}

fn parse_report(stdout: &[u8]) -> Option<WorkerReport> {
    let report: WorkerReport = serde_json::from_slice(json_body(stdout)).ok()?;
    (report.schema == REPORT_SCHEMA).then_some(report)
}

fn report_from(
    req: &WorkerDispatchRequest,
    provider: WorkerProvider,
    cwd: &Path,
    captured: Captured,
) -> WorkerReport {
    let stderr_tail = tail_text(&captured.stderr, TAIL_BYTES);
    let parsed = if captured.stdout_cut {
        None
    } else {
        parse_report(&captured.stdout)
    };
    match parsed {
        Some(mut report) => {
            if captured.killed {
                report.timed_out = true;
            }
            if report.stderr_tail.is_empty() {
                report.stderr_tail = stderr_tail;
            }
            evaluate_report(report, captured.code)
        }
        None => {
            let (verdict, exit_code) = verdict_without_report(captured.code);
            WorkerReport {
                schema: REPORT_SCHEMA.to_owned(),
                verdict,
                exit_code,
                mode: req.mode.as_str().to_owned(),
                cwd: cwd.to_string_lossy().into_owned(),
                model: worker_model_for(req, provider).unwrap_or_default(),
                effort: worker_effort(req).unwrap_or_default(),
                wall_s: captured.elapsed.as_secs_f64(),
                timed_out: verdict == WorkerVerdict::Timeout,
                changed_files: Vec::new(),
                head_moved: false,
                freeze: FreezeSummary {
                    ok: verdict != WorkerVerdict::Tampered,
                    frozen_file_count: 0,
                    violations: Vec::new(),
                },
                scope: ScopeSummary {
                    ok: verdict != WorkerVerdict::ScopeViolation,
                    disallowed: Vec::new(),
                },
                checks: Vec::new(),
                usage: None,
                untrusted_worker_output: String::new(),
                stderr_tail,
            }
        }
    }
}

thread_local! {
    static PROMPT_WRITES: Cell<usize> = const { Cell::new(0) };
}

/// How many prompt files this thread has set out to write, failed ones too. A dispatch writes its
/// prompt on the thread that calls [`run_worker_dispatch`], so runs on other threads do not count.
pub fn prompt_write_count() -> usize {
    PROMPT_WRITES.get()
}

/// The prompt, in a file of its own that is removed when this is dropped, however the run ends.
struct PromptFile {
    path: PathBuf,
}

impl PromptFile {
    fn create(node_id: &str, prompt: &str) -> Result<Self, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tag: String = node_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(32)
            .collect();
        let tag = if tag.is_empty() { "node".into() } else { tag };
        let path = std::env::temp_dir().join(format!(
            "vantage-worker-prompt-{tag}-{}-{nanos}-{n}.md",
            std::process::id()
        ));
        let mut options = fs::OpenOptions::new();
        // Never one that is already there.
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        PROMPT_WRITES.set(PROMPT_WRITES.get() + 1);
        let mut file = options
            .open(&path)
            .map_err(|e| format!("the prompt file could not be created: {e}"))?;
        // Ours from here on, so removed on every way out.
        let guard = PromptFile { path };
        let written = file.write_all(prompt.as_bytes());
        let written = written.and_then(|()| file.flush());
        drop(file);
        written.map_err(|e| format!("the prompt file could not be written: {e}"))?;
        Ok(guard)
    }
}

impl Drop for PromptFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

// ---------------------------------------------------------------------------------------------
// Finding `claude-worker`.
// ---------------------------------------------------------------------------------------------

/// A program and the arguments that come before the subcommand's.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Invocation {
    program: PathBuf,
    lead: Vec<PathBuf>,
}

impl Invocation {
    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.lead);
        command
    }
}

/// `worker_cmd_override`, else `VANTAGE_CLAUDE_WORKER`, else `claude-worker` on `PATH`, else in
/// `~/.local/bin`.
fn resolve_worker(worker_cmd_override: Option<&str>) -> Result<Invocation, String> {
    resolve_worker_for(WorkerProvider::Claude, worker_cmd_override)
}

fn resolve_worker_for(
    provider: WorkerProvider,
    worker_cmd_override: Option<&str>,
) -> Result<Invocation, String> {
    let worker_name = provider.bin_name();
    let worker_env = provider.env_var();
    let named = worker_cmd_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var(worker_env)
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    let found = match named {
        Some(name) => {
            locate_named(&name).ok_or_else(|| format!("{worker_name} was not found at {name}"))?
        }
        None => search_path(worker_name)
            .or_else(|| in_local_bin(worker_name))
            .ok_or_else(|| {
                format!(
                    "{worker_name} was not found on PATH or in ~/.local/bin; install it, or set \
                     {worker_env} to it"
                )
            })?,
    };
    invocation_for(found)
}

/// A path is taken as written; a bare name is looked for on `PATH`.
fn locate_named(name: &str) -> Option<PathBuf> {
    let path = Path::new(name);
    let path_like = path.is_absolute() || name.contains('/') || name.contains('\\');
    if !path_like {
        return search_path(name);
    }
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(path)
    };
    if (!cfg!(windows) || path.extension().is_some()) && path.is_file() {
        return Some(path);
    }
    // On Windows, `...\claude-worker` with its extension left off.
    search_path(&path.to_string_lossy())
}

/// `name` on the app's own `PATH`, found as the terminal path finds programs.
fn search_path(name: &str) -> Option<PathBuf> {
    use crate::pty::resolve::{find_program, is_launchable, SearchEnv};
    let var = |name: &str| std::env::var(name).ok();
    let (path, pathext) = (var("PATH"), var("PATHEXT"));
    let home = home_dir();
    let cwd = std::env::current_dir().unwrap_or_default();
    find_program(
        name,
        &SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            system_dir: None,
            cwd: &cwd,
            is_file: &is_launchable,
        },
    )
}

fn home_dir() -> Option<String> {
    std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .ok()
        .filter(|h| !h.is_empty())
}

/// Where a worker installs itself when `PATH` does not have it.
fn in_local_bin(worker_name: &str) -> Option<PathBuf> {
    let file = if cfg!(windows) {
        format!("{worker_name}.cmd")
    } else {
        worker_name.to_owned()
    };
    let path = PathBuf::from(home_dir()?)
        .join(".local")
        .join("bin")
        .join(file);
    path.is_file().then_some(path)
}

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| extensions.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

fn is_node_script(path: &Path) -> bool {
    has_extension(path, &["mjs", "cjs", "js"])
}

fn is_batch(path: &Path) -> bool {
    has_extension(path, &["cmd", "bat"])
}

fn invocation_for(found: PathBuf) -> Result<Invocation, String> {
    if is_node_script(&found) {
        return Ok(through_node(found));
    }
    if cfg!(windows) && is_batch(&found) {
        // Never through `cmd.exe`: the check commands are passed as arguments, and a batch file
        // reads its arguments as more commands.
        return unwrap_cmd_shim(&found).map(through_node).ok_or_else(|| {
            format!(
                "{} is a batch file that does not just start a Node script; set {WORKER_ENV} \
                 to the {WORKER_NAME} script itself",
                found.display()
            )
        });
    }
    Ok(Invocation {
        program: found,
        lead: Vec::new(),
    })
}

fn through_node(script: PathBuf) -> Invocation {
    let node = crate::agent_host::find_node();
    Invocation {
        program: node.unwrap_or_else(|| PathBuf::from("node")),
        lead: vec![script],
    }
}

/// The Node script a `.cmd` shim starts, as in `@node "%~dp0claude-worker.mjs" %*` or npm's
/// `"%_prog%" "%dp0%\node_modules\...\cli.js" %*`. None unless the script is there.
fn unwrap_cmd_shim(shim: &Path) -> Option<PathBuf> {
    let meta = fs::metadata(shim).ok()?;
    if !meta.is_file() || meta.len() > SHIM_MAX_BYTES {
        return None;
    }
    let text = fs::read_to_string(shim).ok()?;
    let dir = shim.parent()?;
    let mut dir_prefix = dir.to_string_lossy().into_owned();
    if !dir_prefix.ends_with(['\\', '/']) {
        dir_prefix.push(std::path::MAIN_SEPARATOR);
    }
    for line in text.lines() {
        let line = line.trim();
        let lower = line.to_ascii_lowercase();
        if line.starts_with("::")
            || lower == "rem"
            || lower.starts_with("rem ")
            || lower.starts_with("rem\t")
        {
            continue;
        }
        if !line.contains("%*") {
            continue;
        }
        let tokens = batch_tokens(line);
        let Some(at) = tokens.iter().position(|t| is_node_script(Path::new(t))) else {
            continue;
        };
        let runs_node = tokens[..at].iter().any(|t| {
            let t = t.trim_start_matches('@').to_ascii_lowercase();
            let base = t.rsplit(['\\', '/']).next().unwrap_or("");
            base == "node" || base == "node.exe" || t == "%_prog%"
        });
        if !runs_node {
            continue;
        }
        let script = replace_ascii_ci(&tokens[at], "%~dp0", &dir_prefix);
        let script = replace_ascii_ci(&script, "%dp0%", &dir_prefix);
        if script.contains('%') {
            continue;
        }
        let script = PathBuf::from(script);
        let script = if script.is_absolute() {
            script
        } else {
            dir.join(script)
        };
        if script.is_file() {
            return Some(script);
        }
    }
    None
}

/// A batch line split on whitespace outside double quotes, the quotes dropped.
fn batch_tokens(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in line.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// `hay` with every `needle`, in any ASCII case, replaced by `with`.
fn replace_ascii_ci(hay: &str, needle: &str, with: &str) -> String {
    let lower = hay.to_ascii_lowercase();
    let needle = needle.to_ascii_lowercase();
    let mut out = String::with_capacity(hay.len());
    let mut at = 0;
    while let Some(found) = lower[at..].find(&needle) {
        out.push_str(&hay[at..at + found]);
        out.push_str(with);
        at += found + needle.len();
    }
    out.push_str(&hay[at..]);
    out
}

// ---------------------------------------------------------------------------------------------
// Running a process to the end, or to its deadline.
// ---------------------------------------------------------------------------------------------

pub const DEFAULT_WORKER_CPU_CAP_PCT: u32 = 75;
pub const HIGH_CPU_THRESHOLD_PCT: u8 = 85;

pub struct WorkerLimiter {
    max_concurrent: usize,
    high_cpu_threshold_pct: u8,
    sampler: Arc<dyn Fn() -> Option<u8> + Send + Sync>,
    active: Mutex<usize>,
    available: Condvar,
}

#[must_use = "dropping the permit releases the worker slot"]
pub struct WorkerPermit<'a>(&'a WorkerLimiter);

impl Drop for WorkerPermit<'_> {
    fn drop(&mut self) {
        *self.0.active.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.available.notify_one();
    }
}

impl WorkerLimiter {
    pub fn new(
        max_concurrent: usize,
        high_cpu_threshold_pct: u8,
        sampler: Arc<dyn Fn() -> Option<u8> + Send + Sync>,
    ) -> Self {
        Self {
            max_concurrent: max_concurrent.max(1),
            high_cpu_threshold_pct,
            sampler,
            active: Mutex::new(0),
            available: Condvar::new(),
        }
    }

    pub fn default_host() -> Self {
        let max = std::env::var("VANTAGE_MAX_WORKERS")
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|n| (1..=16).contains(n))
            .unwrap_or_else(|| {
                std::thread::available_parallelism()
                    .map(|n| (n.get() / 2).clamp(1, 4))
                    .unwrap_or(2)
            });
        Self::new(max, HIGH_CPU_THRESHOLD_PCT, Arc::new(host_cpu_sampler()))
    }

    pub fn global() -> &'static WorkerLimiter {
        static LIMITER: OnceLock<WorkerLimiter> = OnceLock::new();
        LIMITER.get_or_init(Self::default_host)
    }

    pub fn effective_limit(&self, host_cpu_pct: Option<u8>) -> usize {
        if host_cpu_pct.is_some_and(|pct| pct >= self.high_cpu_threshold_pct) {
            1
        } else {
            self.max_concurrent
        }
    }

    pub fn acquire(&self) -> WorkerPermit<'_> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let limit = self.effective_limit((self.sampler)());
            if *active < limit {
                *active += 1;
                return WorkerPermit(self);
            }
            active = if limit < self.max_concurrent {
                // Load can fall without a worker finishing.
                self.available
                    .wait_timeout(active, Duration::from_millis(250))
                    .unwrap_or_else(|e| e.into_inner())
                    .0
            } else {
                self.available
                    .wait(active)
                    .unwrap_or_else(|e| e.into_inner())
            };
        }
    }
}

#[cfg(not(windows))]
fn host_cpu_sampler() -> impl Fn() -> Option<u8> {
    || None
}

#[cfg(windows)]
fn host_cpu_sampler() -> impl Fn() -> Option<u8> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetSystemTimes;

    fn ticks(t: FILETIME) -> u64 {
        (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
    }

    let previous = Mutex::new(None::<(u64, u64, Option<u8>)>);
    move || {
        let mut previous = previous.lock().unwrap_or_else(|e| e.into_inner());
        let (mut idle, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        // SAFETY: all three output pointers are valid, distinct FILETIME buffers.
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return None;
        }
        // Kernel time includes idle. Concurrent acquisitions can share a clock tick.
        let idle = ticks(idle);
        let total = ticks(kernel) + ticks(user);
        let pct = previous.and_then(|(last_idle, last_total, last_pct)| {
            let elapsed = total.checked_sub(last_total)?;
            if elapsed == 0 {
                return last_pct;
            }
            let busy = elapsed.saturating_sub(idle.checked_sub(last_idle)?);
            Some((busy * 100 / elapsed) as u8)
        });
        *previous = Some((idle, total, pct));
        pct
    }
}

struct Captured {
    /// The exit code; 124 when killed at the deadline, -1 when there was none.
    code: i32,
    stdout: Vec<u8>,
    /// Stdout was larger than `MAX_STDOUT_BYTES`.
    stdout_cut: bool,
    /// The end of stderr.
    stderr: Vec<u8>,
    killed: bool,
    elapsed: Duration,
}

#[cfg(windows)]
fn wait_for_worker(
    child: &std::process::Child,
    started: Instant,
    deadline: Duration,
) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    loop {
        let remaining = deadline.saturating_sub(started.elapsed());
        // Round up fractional milliseconds. DWORD::MAX means an infinite wait.
        let wait_ms = remaining
            .as_nanos()
            .div_ceil(1_000_000)
            .min(u128::from(u32::MAX - 1)) as u32;
        // SAFETY: child owns the live process handle for the entire wait.
        match unsafe { WaitForSingleObject(child.as_raw_handle() as HANDLE, wait_ms) } {
            WAIT_OBJECT_0 => return Ok(true),
            WAIT_TIMEOUT if started.elapsed() >= deadline => return Ok(false),
            WAIT_TIMEOUT => continue,
            _ => return Err(io::Error::last_os_error()),
        }
    }
}

#[cfg(not(windows))]
fn wait_for_worker(
    child: &mut std::process::Child,
    started: Instant,
    deadline: Duration,
) -> io::Result<bool> {
    loop {
        if child.try_wait()?.is_some() {
            return Ok(true);
        }
        if started.elapsed() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn run_captured(mut command: Command, deadline: Duration) -> Result<Captured, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let permit = WorkerLimiter::global().acquire();
    #[cfg(windows)]
    let job = {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
        };
        command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        crate::agent_host::job::Job::worker_isolated(Some(DEFAULT_WORKER_CPU_CAP_PCT)).or_else(
            |error| {
                log::warn!(
                    "Could not apply CPU rate cap to {WORKER_NAME} job; falling back to kill-on-close + below-normal priority: {error}"
                );
                crate::agent_host::job::Job::worker_isolated(None)
            },
        )
    };
    let started = Instant::now();
    let mut child = command
        .spawn()
        .map_err(|e| format!("{WORKER_NAME} could not be started: {e}"))?;

    #[cfg(windows)]
    let job = match job.and_then(|job| job.assign(&child).map(|()| job)) {
        Ok(job) => Some(job),
        Err(error) => {
            log::warn!("Could not isolate {WORKER_NAME} in a job: {error}");
            None
        }
    };

    let (out_tx, out_rx) = mpsc::channel();
    let stdout = child.stdout.take();
    std::thread::spawn(move || {
        let read = stdout
            .map(|s| drain(s, MAX_STDOUT_BYTES, false))
            .unwrap_or_default();
        let _ = out_tx.send(read);
    });
    let (err_tx, err_rx) = mpsc::channel();
    let stderr = child.stderr.take();
    std::thread::spawn(move || {
        let read = stderr
            .map(|s| drain(s, TAIL_BYTES, true))
            .unwrap_or_default();
        let _ = err_tx.send(read);
    });

    #[cfg(windows)]
    let result = wait_for_worker(&child, started, deadline);
    #[cfg(not(windows))]
    let result = wait_for_worker(&mut child, started, deadline);
    let killed = matches!(result, Ok(false));
    if let Err(error) = &result {
        log::warn!("Failed waiting for {WORKER_NAME}: {error}");
    }
    // Close the job before draining pipes that descendants may have inherited.
    #[cfg(windows)]
    drop(job);
    if !matches!(result, Ok(true)) {
        let _ = child.kill();
    }
    let status = child.wait().ok();
    drop(permit);
    let elapsed = started.elapsed();
    let code = if killed {
        EXIT_TIMEOUT
    } else {
        status.and_then(|s| s.code()).unwrap_or(-1)
    };
    // Something the worker started may still hold a pipe open; it is not waited for long.
    let (stdout, stdout_cut) = out_rx.recv_timeout(PIPE_GRACE).unwrap_or_default();
    let (stderr, _) = err_rx.recv_timeout(PIPE_GRACE).unwrap_or_default();
    Ok(Captured {
        code,
        stdout,
        stdout_cut,
        stderr,
        killed,
        elapsed,
    })
}

/// Reads `from` to its end. Keeps its first `limit` bytes, or with `keep_tail` its last; says
/// whether any were dropped.
fn drain(mut from: impl Read, limit: usize, keep_tail: bool) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut cut = false;
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if keep_tail {
            out.extend_from_slice(&buf[..n]);
            if out.len() > limit.saturating_mul(2) {
                out.drain(..out.len() - limit);
                cut = true;
            }
        } else {
            let room = limit.saturating_sub(out.len());
            if n > room {
                cut = true;
            }
            out.extend_from_slice(&buf[..n.min(room)]);
        }
    }
    if keep_tail && out.len() > limit {
        out.drain(..out.len() - limit);
        cut = true;
    }
    (out, cut)
}

/// The JSON in a process's stdout: without surrounding whitespace or a byte order mark.
fn json_body(stdout: &[u8]) -> &[u8] {
    let s = stdout.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(stdout);
    let start = s
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(s.len());
    let end = s
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |i| i + 1);
    &s[start..end]
}

/// The last `max` bytes, as text.
fn tail_text(bytes: &[u8], max: usize) -> String {
    let start = bytes.len().saturating_sub(max);
    let text = String::from_utf8_lossy(&bytes[start..]);
    text.trim_end().to_owned()
}

// ---------------------------------------------------------------------------------------------
// Tauri commands.
// ---------------------------------------------------------------------------------------------

/// `worker_quota { paceAt?, stopAt? } -> QuotaStatus`.
#[tauri::command]
pub async fn worker_quota(
    pace_at: Option<f64>,
    stop_at: Option<f64>,
) -> Result<QuotaStatus, String> {
    tauri::async_runtime::spawn_blocking(move || run_worker_quota(pace_at, stop_at, None))
        .await
        .map_err(|e| format!("the quota probe failed: {e}"))?
}

/// `worker_dispatch { req } -> WorkerReport`.
#[tauri::command]
pub async fn worker_dispatch(req: WorkerDispatchRequest) -> Result<WorkerReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_worker_dispatch_with_gate(req, None, Some(runtime_admission_gate()))
    })
    .await
    .map_err(|e| format!("the worker dispatch failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-workers-unit-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn clean_report() -> WorkerReport {
        WorkerReport {
            schema: REPORT_SCHEMA.to_owned(),
            verdict: WorkerVerdict::Pass,
            exit_code: 0,
            mode: "restricted".to_owned(),
            cwd: String::new(),
            model: DEFAULT_WORKER_MODEL.to_owned(),
            effort: String::new(),
            wall_s: 1.0,
            timed_out: false,
            changed_files: Vec::new(),
            head_moved: false,
            freeze: FreezeSummary {
                ok: true,
                frozen_file_count: 1,
                violations: Vec::new(),
            },
            scope: ScopeSummary {
                ok: true,
                disallowed: Vec::new(),
            },
            checks: Vec::new(),
            usage: None,
            untrusted_worker_output: String::new(),
            stderr_tail: String::new(),
        }
    }

    fn verdict(report: WorkerReport, code: i32) -> (WorkerVerdict, i32) {
        let r = evaluate_report(report, code);
        (r.verdict, r.exit_code)
    }

    #[test]
    fn a_clean_report_and_a_clean_exit_pass() {
        assert_eq!(verdict(clean_report(), 0), (WorkerVerdict::Pass, 0));
    }

    #[test]
    fn the_exit_code_alone_fails_a_clean_looking_report() {
        assert_eq!(verdict(clean_report(), 2), (WorkerVerdict::Tampered, 2));
        assert_eq!(
            verdict(clean_report(), 3),
            (WorkerVerdict::ScopeViolation, 3)
        );
        assert_eq!(verdict(clean_report(), 124), (WorkerVerdict::Timeout, 124));
        assert_eq!(
            verdict(clean_report(), 75),
            (WorkerVerdict::CouldNotRun, 75)
        );
        assert_eq!(verdict(clean_report(), 9), (WorkerVerdict::WorkerError, 1));
        assert_eq!(verdict(clean_report(), -1), (WorkerVerdict::WorkerError, 1));
    }

    #[test]
    fn scope_outranks_timeout_and_a_failed_check() {
        let mut r = clean_report();
        r.scope.disallowed = vec!["README.md".into()];
        r.timed_out = true;
        r.checks = vec![CheckResult {
            command: "x".into(),
            exit_code: 1,
            timed_out: false,
            duration_ms: 0,
            stdout_tail: String::new(),
            stderr_tail: String::new(),
        }];
        assert_eq!(verdict(r, 0), (WorkerVerdict::ScopeViolation, 3));
    }

    #[test]
    fn a_timed_out_check_fails_the_run() {
        let mut r = clean_report();
        r.checks = vec![CheckResult {
            command: "x".into(),
            exit_code: 0,
            timed_out: true,
            duration_ms: 0,
            stdout_tail: String::new(),
            stderr_tail: String::new(),
        }];
        assert_eq!(verdict(r, 0), (WorkerVerdict::ChecksFailed, 1));
    }

    #[test]
    fn a_failure_the_worker_reported_is_never_upgraded_to_a_pass() {
        let mut r = clean_report();
        r.verdict = WorkerVerdict::ChecksFailed;
        assert_eq!(verdict(r.clone(), 0), (WorkerVerdict::ChecksFailed, 1));
        assert_eq!(verdict(r.clone(), 1), (WorkerVerdict::ChecksFailed, 1));
        r.verdict = WorkerVerdict::Tampered;
        assert_eq!(verdict(r, 0), (WorkerVerdict::WorkerError, 1));
    }

    #[test]
    fn an_unreadable_report_is_judged_by_its_exit_code_and_never_passes() {
        assert_eq!(
            verdict_without_report(0),
            (WorkerVerdict::WorkerError, EXIT_FAILED)
        );
        assert_eq!(verdict_without_report(2).0, WorkerVerdict::Tampered);
        assert_eq!(verdict_without_report(3).0, WorkerVerdict::ScopeViolation);
        assert_eq!(verdict_without_report(75).0, WorkerVerdict::CouldNotRun);
        assert_eq!(verdict_without_report(124).0, WorkerVerdict::Timeout);
    }

    #[test]
    fn reads_snake_case_and_writes_camel_case() {
        let json = r#"{
            "schema": "claude-worker.report.v1", "verdict": "CHECKS_FAILED", "exit_code": 1,
            "mode": "sandbox-shell", "cwd": "/r", "model": "m", "effort": null, "wall_s": 1.5,
            "changed_files": ["a"], "head_moved": false,
            "freeze": {"ok": true, "frozen_file_count": 2, "violations": []},
            "scope": {"ok": true, "disallowed": []},
            "checks": [{"command": "t", "exit_code": null, "timed_out": true}],
            "untrusted_worker_output": "fine"
        }"#;
        let report = parse_report(json.as_bytes()).expect("parses");
        assert_eq!(report.effort, "");
        assert_eq!(report.checks[0].exit_code, -1);
        assert_eq!(report.freeze.frozen_file_count, 2);
        let out = serde_json::to_value(&report).unwrap();
        assert_eq!(out["exitCode"], 1);
        assert_eq!(out["changedFiles"][0], "a");
        assert_eq!(out["freeze"]["frozenFileCount"], 2);
        assert_eq!(out["untrustedWorkerOutput"], "fine");
        assert_eq!(out["verdict"], "CHECKS_FAILED");
        // And what it wrote, it reads back.
        let again: WorkerReport = serde_json::from_value(out).unwrap();
        assert_eq!(again, report);
    }

    #[test]
    fn a_report_without_a_freeze_check_or_of_another_schema_is_not_read() {
        let no_freeze = r#"{"schema":"claude-worker.report.v1","verdict":"PASS",
            "scope":{"ok":true,"disallowed":[]}}"#;
        assert!(parse_report(no_freeze.as_bytes()).is_none());
        let other = r#"{"schema":"other","verdict":"PASS","freeze":{"ok":true},
            "scope":{"ok":true}}"#;
        assert!(parse_report(other.as_bytes()).is_none());
    }

    #[test]
    fn a_request_reads_camel_and_snake_case() {
        let camel: WorkerDispatchRequest = serde_json::from_str(
            r#"{"cwd":"/r","nodeId":"N1","prompt":"p","mode":"audit","timeoutSec":5,
                "reportPath":"r.json"}"#,
        )
        .unwrap();
        let snake: WorkerDispatchRequest = serde_json::from_str(
            r#"{"cwd":"/r","node_id":"N1","prompt":"p","mode":"audit","timeout_sec":5,
                "report_path":"r.json"}"#,
        )
        .unwrap();
        assert_eq!(camel, snake);
        assert_eq!(camel.mode, WorkerMode::Audit);
        assert_eq!(camel.timeout_sec, Some(5));
    }

    #[test]
    fn dispatch_arguments_carry_every_flag() {
        let req = WorkerDispatchRequest {
            cwd: "/r".into(),
            node_id: "N".into(),
            prompt: "p".into(),
            mode: WorkerMode::SandboxShell,
            provider: None,
            model: Some("  ".into()),
            effort: None,
            timeout_sec: Some(30),
            freeze: vec!["tests".into()],
            allow: vec!["src".into(), "docs".into()],
            checks: vec!["npm test".into()],
            report_path: Some("out.json".into()),
        };
        let args: Vec<String> = dispatch_args(
            &req,
            WorkerProvider::Claude,
            Path::new("/r"),
            Path::new("/t/p.md"),
        )
        .into_iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
        let expected = [
            "run",
            "--cwd",
            "/r",
            "--mode",
            "sandbox-shell",
            "--model",
            DEFAULT_WORKER_MODEL,
            "--timeout",
            "30",
            "--prompt-file",
            "/t/p.md",
            "--freeze",
            "tests",
            "--allow",
            "src",
            "--allow",
            "docs",
            "--check",
            "npm test",
            "--report",
            "out.json",
        ];
        assert_eq!(args, expected);
    }

    #[test]
    fn the_prompt_file_is_removed_when_dropped() {
        let prompt = PromptFile::create("O15a/../x", "hello").unwrap();
        let path = prompt.path.clone();
        assert_eq!(fs::read_to_string(&path).unwrap(), "hello");
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(!name.contains(".."), "{name}");
        drop(prompt);
        assert!(!path.exists());
    }

    #[test]
    fn a_cmd_shim_is_unwrapped_to_its_node_script() {
        let dir = tmp("shim");
        fs::write(dir.join("claude-worker.mjs"), "").unwrap();
        let shim = dir.join("claude-worker.cmd");
        fs::write(dir.join("commented.mjs"), "").unwrap();
        let shim_text = concat!(
            "@echo off\r\n",
            "rem node \"%~dp0commented.mjs\" %*\r\n",
            "@node \"%~DP0claude-worker.mjs\" %*\r\n",
        );
        fs::write(&shim, shim_text).unwrap();
        assert_eq!(unwrap_cmd_shim(&shim), Some(dir.join("claude-worker.mjs")));

        let npm = dir.join("npm-style.cmd");
        fs::create_dir_all(dir.join("lib")).unwrap();
        fs::write(dir.join("lib").join("cli.js"), "").unwrap();
        let npm_shim = concat!(
            "@ECHO off\r\n",
            "SET dp0=%~dp0\r\n",
            "IF EXIST \"%dp0%node.exe\" (SET \"_prog=%dp0%node.exe\")\r\n",
            "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ",
            "\"%_prog%\"  \"%dp0%lib/cli.js\" %*\r\n",
        );
        fs::write(&npm, npm_shim).unwrap();
        let unwrapped = unwrap_cmd_shim(&npm).expect("unwrapped");
        assert!(unwrapped.ends_with(Path::new("lib").join("cli.js")));

        // Not a shim for a script that is there.
        let missing = dir.join("missing.cmd");
        fs::write(&missing, "@node \"%~dp0gone.mjs\" %*\r\n").unwrap();
        assert_eq!(unwrap_cmd_shim(&missing), None);
        let other = dir.join("other.cmd");
        fs::write(&other, "@python \"%~dp0claude-worker.mjs\" %*\r\n").unwrap();
        assert_eq!(unwrap_cmd_shim(&other), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_script_runs_through_node() {
        let inv = invocation_for(PathBuf::from("/x/claude-worker.MJS")).unwrap();
        assert_eq!(inv.lead, vec![PathBuf::from("/x/claude-worker.MJS")]);
        let inv = invocation_for(PathBuf::from("/x/claude-worker")).unwrap();
        assert!(inv.lead.is_empty());
    }

    #[test]
    fn a_relative_or_missing_folder_is_refused() {
        assert!(checked_cwd("").is_err());
        assert!(checked_cwd("relative/dir").is_err());
        let dir = tmp("cwd");
        assert!(checked_cwd(&dir.join("missing").to_string_lossy()).is_err());
        assert_eq!(checked_cwd(&dir.to_string_lossy()), Ok(dir.clone()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rejected_or_failed_probe_never_advises_spending() {
        let captured = |code: i32, stdout: &str| Captured {
            code,
            stdout: stdout.as_bytes().to_vec(),
            stdout_cut: false,
            stderr: b"boom".to_vec(),
            killed: false,
            elapsed: Duration::from_millis(5),
        };
        let burn = r#"{"ok":true,"max_utilization":0.95,"pacing":"burn","rejected":false}"#;
        let s = quota_from(captured(0, burn), Some(0.92)).unwrap();
        assert_eq!(s.pacing, QuotaPacing::Stop);
        let s = quota_from(captured(1, burn), None).unwrap();
        assert!(!s.ok);
        assert_eq!(s.pacing, QuotaPacing::Unknown);
        let s = quota_from(captured(75, "not json"), None).unwrap();
        assert_eq!((s.pacing, s.exit_code), (QuotaPacing::Stop, 75));
        assert!(quota_from(captured(1, "not json"), None).is_err());
    }

    #[test]
    fn drain_keeps_the_head_or_the_tail() {
        let data = b"0123456789".repeat(3000);
        let (head, cut) = drain(&data[..], 5, false);
        assert_eq!((head.as_slice(), cut), (&b"01234"[..], true));
        let (tail, cut) = drain(&data[..], 5, true);
        assert_eq!((tail.as_slice(), cut), (&b"56789"[..], true));
        let (all, cut) = drain(&b"abc"[..], 5, true);
        assert_eq!((all.as_slice(), cut), (&b"abc"[..], false));
    }

    #[test]
    fn validate_arg_value_rejects_leading_dash_and_control_chars() {
        assert!(validate_arg_value("--model", "claude-opus-5-5").is_ok());
        assert!(validate_arg_value("--model", "").is_err());
        assert!(validate_arg_value("--model", "   ").is_err());
        assert!(validate_arg_value("--model", "--mode").is_err());
        assert!(validate_arg_value("--allow", " -x").is_err());
        assert!(validate_arg_value("--check", "npm test\nrm -rf /").is_err());
        assert!(validate_arg_value("--freeze", "a\0b").is_err());
        assert!(validate_arg_value("--report", "out\r.json").is_err());

        let dir = tmp("arg-flag");
        let base = WorkerDispatchRequest {
            cwd: dir.to_string_lossy().into_owned(),
            node_id: "N1".into(),
            prompt: "hello".into(),
            mode: WorkerMode::Restricted,
            provider: None,
            model: Some("--mode".into()),
            effort: None,
            timeout_sec: None,
            freeze: Vec::new(),
            allow: Vec::new(),
            checks: Vec::new(),
            report_path: None,
        };
        let err = run_worker_dispatch(base.clone(), Some("/nonexistent")).unwrap_err();
        assert!(err.contains("must not start with '-'"), "{err}");

        let mut with_allow = base;
        with_allow.model = None;
        with_allow.allow = vec!["--dangerous".into()];
        let err = run_worker_dispatch(with_allow, Some("/nonexistent")).unwrap_err();
        assert!(err.contains("must not start with '-'"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_denied_brief_stops_before_the_worker_is_even_looked_for() {
        let dir = tmp("firewall-order");
        let request = |provider: &str, prompt: &str, allow: &str| WorkerDispatchRequest {
            cwd: dir.to_string_lossy().into_owned(),
            node_id: "N1".into(),
            prompt: prompt.into(),
            mode: WorkerMode::Restricted,
            provider: Some(provider.into()),
            model: None,
            effort: None,
            timeout_sec: None,
            freeze: Vec::new(),
            allow: vec![allow.into()],
            checks: Vec::new(),
            report_path: None,
        };
        // The worker is resolved before the prompt file is made, so an error that is not about the
        // missing worker means neither happened.
        let run = |req| run_worker_dispatch(req, Some("/nonexistent")).unwrap_err();
        for provider in ["claude", "codex"] {
            let err = run(request(provider, "Fix the parser.", "src"));
            assert!(err.contains("was not found"), "{err}");
            for (prompt, allow) in [
                ("open /srv/hush", "src"),
                ("Fix the parser.", "../hush"),
                // Would otherwise be quoted by the leading-dash check.
                ("Fix the parser.", "-hush/nexus"),
                (" ", "src"),
            ] {
                let err = run(request(provider, prompt, allow));
                assert!(err.contains("dispatch firewall denied"), "{err}");
                assert!(!err.contains("hush"), "{err}");
            }
        }
        // Nor does a folder that would be refused get quoted first.
        let mut req = request("claude", "open /srv/x", "src");
        req.cwd = "relative/hush".into();
        let err = run(req);
        assert!(err.contains("dispatch firewall denied"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn unc_path_is_refused_before_touching_filesystem() {
        let err = checked_cwd(r"\\attacker.invalid\share\repo").unwrap_err();
        assert!(err.contains("another computer"), "{err}");
    }

    #[test]
    fn quota_rejects_negative_zero_and_out_of_range_thresholds() {
        for bad in [-0.0_f64, -0.1, 1.01, f64::NAN, f64::INFINITY] {
            let err = run_worker_quota(Some(bad), None, Some("/nonexistent")).unwrap_err();
            assert!(err.contains("between 0 and 1"), "bad={bad}: {err}");
            let err = run_worker_quota(None, Some(bad), Some("/nonexistent")).unwrap_err();
            assert!(err.contains("between 0 and 1"), "bad={bad}: {err}");
        }
    }

    #[test]
    fn provider_defaults_to_claude_accepts_codex_and_fails_closed_on_unknown() {
        assert_eq!(WorkerProvider::parse(None), Ok(WorkerProvider::Claude));
        assert_eq!(
            WorkerProvider::parse(Some("  ")),
            Ok(WorkerProvider::Claude)
        );
        assert_eq!(
            WorkerProvider::parse(Some("claude")),
            Ok(WorkerProvider::Claude)
        );
        assert_eq!(
            WorkerProvider::parse(Some("Claude")),
            Ok(WorkerProvider::Claude)
        );
        assert_eq!(
            WorkerProvider::parse(Some("codex")),
            Ok(WorkerProvider::Codex)
        );
        assert_eq!(
            WorkerProvider::parse(Some(" CODEX ")),
            Ok(WorkerProvider::Codex)
        );
        for bad in ["grok", "local", "openai", "--provider"] {
            let err = WorkerProvider::parse(Some(bad)).unwrap_err();
            assert!(
                err.contains("unsupported worker provider"),
                "bad={bad}: {err}"
            );
        }

        let dir = tmp("provider-fail-closed");
        let bad_req = WorkerDispatchRequest {
            cwd: dir.to_string_lossy().into_owned(),
            node_id: "N1".into(),
            prompt: "hello".into(),
            mode: WorkerMode::Restricted,
            provider: Some("unknown-provider".into()),
            model: None,
            effort: None,
            timeout_sec: None,
            freeze: Vec::new(),
            allow: Vec::new(),
            checks: Vec::new(),
            report_path: None,
        };
        let err = run_worker_dispatch(bad_req, Some("/nonexistent")).unwrap_err();
        assert!(err.contains("unsupported worker provider"), "{err}");

        // Codex without an explicit model does not force Claude's default model.
        let codex_req = WorkerDispatchRequest {
            cwd: "/r".into(),
            node_id: "N2".into(),
            prompt: "hello".into(),
            mode: WorkerMode::Audit,
            provider: Some("codex".into()),
            model: None,
            effort: None,
            timeout_sec: None,
            freeze: Vec::new(),
            allow: Vec::new(),
            checks: Vec::new(),
            report_path: None,
        };
        let args: Vec<String> = dispatch_args(
            &codex_req,
            WorkerProvider::Codex,
            Path::new("/r"),
            Path::new("/t/p.md"),
        )
        .into_iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
        assert!(!args.iter().any(|a| a == "--model"), "{args:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}
