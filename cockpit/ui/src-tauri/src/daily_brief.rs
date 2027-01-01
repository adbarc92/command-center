//! Daily Brief (`O24` — Work-Day Start Summary viewer).
//!
//! Aggregates local-first morning orientation data across pinned repositories and open
//! spinoff/handoff briefs without blocking on network calls or disabled plan-usage probes:
//!
//! 1. **Overnight Runs (Category 1):** Reads structured JSON run logs from
//!    `<app_config_dir>/overnight/runs/*.json` (the canonical schema for `O22`/`O14b`) and falls
//!    back to recent `<repo>/docs/runs/*.md` logs (including fenced YAML `provisional_decisions`).
//! 2. **Cross-Project Workspace Status (Category 2):** Runs bounded, read-only local `git log`
//!    and reads `docs/work-graph.json` across pinned/known workspaces. Open PRs and CI check
//!    rollups arrive separately via async `daily_brief_remote` (`gh pr list`).
//! 3. **Ready to Loose (Decision-Consolidated Spinoff Cards):** Scans open/active briefs across
//!    worktrees, extracts `## Open questions` / `## Decisions needed` (with `*(Rec: ...)*`
//!    defaults), reconciles existing `## Decisions` answers by label, and writes recorded answers
//!    back idempotently via atomic temp-file replacement.
//! 4. **Learning Pulse:** Reads `ALIGNMENT.json` and `PROGRESS.md` from the operator's `LEARNING`
//!    folder, for the slots of the current operating regime and the reps done this week.
//! 5. **Widget Feeds:** Reads the `vantage.widget.v1` JSON cards that programs outside Vantage leave
//!    in `state/vantage-feeds`. They are only shown: nothing in them is run, opened or written back.
//!
//! Every path is checked with `reach::stays_here` so UNC/SMB shares are never contacted, every
//! write rejects symlinks/junctions, and every subprocess uses fixed argv with bounded timeouts
//! and `CREATE_NO_WINDOW` on Windows.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

use crate::config;
use crate::reach;
use crate::workers::admission::OperatingRegime;

const MAX_PROJECT_FOLDERS: usize = 50;
const MAX_HANDOFF_FOLDERS: usize = 400;
const MAX_FILES_PER_FOLDER: usize = 200;
const MAX_BRIEF_BYTES: u64 = 256 * 1024;
const MAX_RUN_JSON_FILES: usize = 20;
const MAX_RUN_JSON_BYTES: u64 = 512 * 1024;
const MAX_RUN_MD_FILES: usize = 10;
const MAX_GRAPH_BYTES: u64 = 4 * 1024 * 1024;
const MAX_DEPTH: usize = 64;
const MAX_SUBPROCESS_CONCURRENCY: usize = 4;
const GIT_TIMEOUT: Duration = Duration::from_secs(3);
const GH_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_STDOUT_BYTES: usize = 512 * 1024;
const DEFAULT_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// A last visit further back than this does not start the window: `DEFAULT_WINDOW_MS` does.
const MAX_LAST_VISIT_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// The longest window that can be asked for: the 7 days of the longest preset, and a day on top. The
/// view asks for the same window again for hours after it was counted (`WINDOW_KEEP_MS` in
/// `lib/brief/store.svelte.ts`), and cut off at 7 days it would lose its oldest hours to each Refresh.
const MAX_WINDOW_MS: i64 = 8 * 24 * 60 * 60 * 1000;
const HANDOFFS_DIR: &str = "docs/handoffs";
const RUNS_DIR: &str = "docs/runs";
const GRAPH_FILE: &str = "docs/work-graph.json";
const LEARNING_DIR_VAR: &str = "VANTAGE_LEARNING_DIR";
const LEARNING_DIR: &str = "LEARNING";
/// How far above a project folder `LEARNING` is looked for. The third is for a worktree, which is
/// one folder deeper than its main checkout (`<group>/<repo>-wt/<lane>`).
const LEARNING_ANCESTORS: usize = 3;
const ALIGNMENT_FILE: &str = "ALIGNMENT.json";
const PROGRESS_FILE: &str = "PROGRESS.md";
const MAX_LEARNING_BYTES: u64 = 256 * 1024;
const RESTRUCTURING_ONLY: &str = "**Type:** Restructuring only";
/// The `schema` of a widget feed. A file with any other is not one.
pub const WIDGET_FEED_SCHEMA: &str = "vantage.widget.v1";
const FEEDS_DIR_VAR: &str = "VANTAGE_FEEDS_DIR";
const FEEDS_DIR: &str = "state/vantage-feeds";
const MAX_WIDGET_DIR_ENTRIES: usize = 4096;
const MAX_WIDGET_READ_FILES: usize = 64;
const MAX_WIDGET_FILES: usize = 16;
const MAX_WIDGET_BYTES: u64 = 128 * 1024;
const MAX_WIDGET_METRICS: usize = 8;
const MAX_WIDGET_ITEMS: usize = 10;
const DEFAULT_WIDGET_STALE_SEC: u64 = 86_400;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static STATE_LOCK: Mutex<()> = Mutex::new(());
static BRIEF_WRITE_LOCK: Mutex<()> = Mutex::new(());

type Reach<'a> = &'a dyn Fn(&Path) -> bool;

// ---------------------------------------------------------------------------------------------
// IPC contract types (mirrored in cockpit/ui/src/lib/brief/types.ts)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyBriefLocal {
    pub generated_at_ms: i64,
    pub window_start_ms: i64,
    pub last_viewed_ms: Option<i64>,
    pub overnight_runs: Vec<OvernightRunSummary>,
    pub projects: Vec<ProjectStatusSummary>,
    pub spinoffs: Vec<SpinoffDecisionCard>,
    #[serde(default)]
    pub learning_pulse: Option<LearningPulse>,
    #[serde(default)]
    pub widget_feeds: Vec<WidgetFeedCard>,
}

/// One file of `state/vantage-feeds`. All of its text is from outside Vantage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetFeedCard {
    pub schema: String,
    pub id: String,
    pub source: String,
    pub title: String,
    /// 0 when the file does not say, which makes it stale.
    pub generated_at_ms: i64,
    pub stale_after_sec: u64,
    pub stale: bool,
    pub status: String,
    pub summary: Option<String>,
    pub primary: Option<WidgetFeedPrimary>,
    pub metrics: Vec<WidgetFeedMetric>,
    pub items: Vec<WidgetFeedItem>,
    pub source_file: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetFeedPrimary {
    pub label: Option<String>,
    pub title: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetFeedMetric {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetFeedItem {
    pub title: String,
    pub tag: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningPulse {
    /// `"runway"` or `"sovereign"`.
    pub regime: String,
    pub regime_label: String,
    pub weekly_reps_done: usize,
    pub weekly_run_goal: usize,
    pub weekly_budget_minutes: Option<usize>,
    pub slots: Vec<LearningPulseSlot>,
    pub source_dir: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningPulseSlot {
    pub slot_id: String,
    pub label: String,
    pub bundle_id: String,
    pub role: String,
    pub next_rep: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OvernightRunSummary {
    pub run_id: String,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub usage_pct: Option<f64>,
    pub budget_pct: Option<f64>,
    /// `"json"` (structured overnight run) or `"markdown"` (`docs/runs/*.md` fallback).
    pub source: String,
    pub lanes: Vec<OvernightLane>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OvernightLane {
    pub lane_id: String,
    pub repo: String,
    pub folder: Option<String>,
    pub branch: Option<String>,
    pub pr: Option<u64>,
    pub pr_url: Option<String>,
    /// `"completed"`, `"parked"`, or `"failed"`.
    pub outcome: String,
    pub summary: String,
    pub checks: Option<String>,
    pub blocker: Option<String>,
    pub brief_file: Option<String>,
    #[serde(default)]
    pub provisional_decisions: Vec<ProvisionalDecision>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionalDecision {
    pub id: String,
    #[serde(default)]
    pub run_id: String,
    pub repo: String,
    #[serde(default)]
    pub folder: Option<String>,
    pub pr: Option<u64>,
    pub summary: String,
    pub rationale: Option<String>,
    pub category: Option<String>,
    pub undo: Option<String>,
    #[serde(default)]
    pub acknowledged: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatusSummary {
    pub repo_key: String,
    pub name: String,
    pub folder: String,
    pub branch: Option<String>,
    pub commits: Vec<CommitSummary>,
    pub work_graph: Option<WorkGraphSummary>,
    pub open_spinoff_count: usize,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub hash: String,
    pub subject: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkGraphSummary {
    pub ready_count: usize,
    pub doing_count: usize,
    pub open_gate_count: usize,
    pub top_ready: Vec<ReadyNodeSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyNodeSummary {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpinoffDecisionCard {
    pub handoff_id: String,
    pub folder: String,
    pub file: String,
    pub repo: String,
    pub branch: Option<String>,
    pub goal: String,
    pub status: String,
    pub claimed_by: Option<String>,
    pub kind: Option<String>,
    pub queue: Option<String>,
    pub updated: Option<String>,
    pub mtime_ms: i64,
    pub questions: Vec<DecisionQuestion>,
    pub unanswered_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionQuestion {
    pub id: String,
    pub label: String,
    pub prompt: String,
    pub recommended: Option<String>,
    pub recorded_answer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyBriefRemote {
    /// `"ok"`, `"gh_unavailable"`, or `"partial"`.
    pub status: String,
    pub repos: Vec<RemoteRepoStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRepoStatus {
    pub repo_key: String,
    pub folder: String,
    pub prs: Vec<RemotePrSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePrSummary {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub is_draft: bool,
    /// `"passing"`, `"failing"`, `"pending"`, or `"unknown"`.
    pub checks_state: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordDecisionsRequest {
    pub folder: String,
    pub file: String,
    pub answers: Vec<DecisionAnswerInput>,
    #[serde(default)]
    pub expected_mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionAnswerInput {
    pub label: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub prompt: Option<String>,
    pub answer: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordDecisionsResult {
    pub updated: String,
    pub recorded_count: usize,
    pub unanswered_count: usize,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct BriefState {
    version: u32,
    last_viewed_ms: Option<i64>,
    acknowledged_provisionals: Vec<String>,
}

// Raw JSON schema on disk under `<app_config_dir>/overnight/runs/*.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOvernightRunFile {
    run_id: String,
    started_at_ms: i64,
    #[serde(default)]
    finished_at_ms: Option<i64>,
    #[serde(default)]
    usage_pct: Option<f64>,
    #[serde(default)]
    budget_pct: Option<f64>,
    #[serde(default)]
    lanes: Vec<RawOvernightLane>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOvernightLane {
    lane_id: String,
    repo: String,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    pr: Option<u64>,
    #[serde(default)]
    pr_url: Option<String>,
    #[serde(default = "default_outcome")]
    outcome: String,
    summary: String,
    #[serde(default)]
    checks: Option<String>,
    #[serde(default)]
    blocker: Option<String>,
    #[serde(default)]
    brief_file: Option<String>,
    #[serde(default)]
    provisional_decisions: Vec<RawProvisionalDecision>,
}

fn default_outcome() -> String {
    "completed".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawProvisionalDecision {
    id: String,
    repo: String,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    pr: Option<u64>,
    summary: String,
    #[serde(default)]
    rationale: Option<String>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    undo: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Tauri commands (all async so main event loop never blocks)
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn daily_brief_local(
    app: AppHandle,
    project_folders: Vec<String>,
    handoff_folders: Vec<String>,
    since_ms: Option<i64>,
) -> Result<DailyBriefLocal, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("could not resolve app config dir: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let regime = config::load(&app, &app.state::<config::ConfigStore>())
            .map(|saved| operating_regime(&saved))
            .unwrap_or_default();
        build_local_with(
            &config_dir,
            &project_folders,
            &handoff_folders,
            since_ms,
            now_ms(),
            true,
            regime,
        )
    })
    .await
    .map_err(|e| format!("daily brief scan failed: {e}"))?
}

#[tauri::command]
pub async fn daily_brief_remote(project_folders: Vec<String>) -> Result<DailyBriefRemote, String> {
    tokio::task::spawn_blocking(move || fetch_remote_for_folders(&project_folders))
        .await
        .map_err(|e| format!("daily brief remote enrichment failed: {e}"))?
}

#[tauri::command]
pub async fn daily_brief_record_decisions(
    req: RecordDecisionsRequest,
) -> Result<RecordDecisionsResult, String> {
    tokio::task::spawn_blocking(move || {
        let folder = Path::new(req.folder.trim());
        record_decisions_with(
            folder,
            &req,
            &|p| reach::stays_here(folder, p),
            &today_utc(),
        )
    })
    .await
    .map_err(|e| format!("could not record decisions: {e}"))?
}

#[tauri::command]
pub async fn daily_brief_ack_provisional(
    app: AppHandle,
    run_id: String,
    decision_id: String,
) -> Result<(), String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("could not resolve app config dir: {e}"))?;
    tokio::task::spawn_blocking(move || ack_provisional_in(&config_dir, &run_id, &decision_id))
        .await
        .map_err(|e| format!("could not acknowledge provisional decision: {e}"))?
}

#[tauri::command]
pub async fn daily_brief_mark_viewed(app: AppHandle, viewed_at_ms: i64) -> Result<(), String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("could not resolve app config dir: {e}"))?;
    tokio::task::spawn_blocking(move || mark_viewed_in(&config_dir, viewed_at_ms))
        .await
        .map_err(|e| format!("could not mark brief viewed: {e}"))?
}

// ---------------------------------------------------------------------------------------------
// Persisted state (<app_config_dir>/daily-brief/state.json)
// ---------------------------------------------------------------------------------------------

fn state_path(config_dir: &Path) -> PathBuf {
    config_dir.join("daily-brief").join("state.json")
}

fn load_state(config_dir: &Path) -> BriefState {
    let path = state_path(config_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return BriefState {
            version: 1,
            ..Default::default()
        };
    };
    serde_json::from_str::<BriefState>(&raw).unwrap_or_else(|_| BriefState {
        version: 1,
        ..Default::default()
    })
}

fn save_state(config_dir: &Path, state: &BriefState) -> Result<(), String> {
    let dir = config_dir.join("daily-brief");
    fs::create_dir_all(&dir).map_err(|e| format!("could not create daily-brief dir: {e}"))?;
    let target = state_path(config_dir);
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("could not serialize brief state: {e}"))?;
    atomic_replace(&dir, &target, &bytes)
}

fn ack_key(run_id: &str, decision_id: &str) -> String {
    format!("{}:{}", run_id.trim(), decision_id.trim())
}

pub fn ack_provisional_in(
    config_dir: &Path,
    run_id: &str,
    decision_id: &str,
) -> Result<(), String> {
    let key = ack_key(run_id, decision_id);
    if run_id.trim().is_empty() || decision_id.trim().is_empty() {
        return Err("runId and decisionId are required".into());
    }
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut state = load_state(config_dir);
    state.version = 1;
    if !state.acknowledged_provisionals.iter().any(|k| k == &key) {
        state.acknowledged_provisionals.push(key);
        // Bound history cleanly.
        if state.acknowledged_provisionals.len() > 500 {
            let drain = state.acknowledged_provisionals.len() - 500;
            state.acknowledged_provisionals.drain(0..drain);
        }
        save_state(config_dir, &state)?;
    }
    Ok(())
}

pub fn mark_viewed_in(config_dir: &Path, viewed_at_ms: i64) -> Result<(), String> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut state = load_state(config_dir);
    state.version = 1;
    state.last_viewed_ms = Some(viewed_at_ms);
    save_state(config_dir, &state)
}

// ---------------------------------------------------------------------------------------------
// Core local builder
// ---------------------------------------------------------------------------------------------

pub fn build_local_with(
    config_dir: &Path,
    project_folders: &[String],
    handoff_folders: &[String],
    since_ms: Option<i64>,
    now: i64,
    run_git: bool,
    regime: OperatingRegime,
) -> Result<DailyBriefLocal, String> {
    let state = {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_state(config_dir)
    };
    let acked: HashSet<String> = state.acknowledged_provisionals.iter().cloned().collect();

    let oldest_visit = now.saturating_sub(MAX_LAST_VISIT_MS);
    let default_window = match state.last_viewed_ms {
        Some(ts) if ts >= oldest_visit && ts < now => ts,
        _ => now.saturating_sub(DEFAULT_WINDOW_MS),
    };
    let window_start_ms = since_ms
        .map(|s| s.clamp(now.saturating_sub(MAX_WINDOW_MS), now))
        .unwrap_or(default_window);

    // 1. Scan spinoff/handoff briefs across all handoff_folders (per-worktree, deduped by repo|file).
    let spinoffs = scan_spinoff_cards(handoff_folders);
    let mut spinoff_counts_by_repo: HashMap<String, usize> = HashMap::new();
    for card in &spinoffs {
        if card.status == "open" {
            *spinoff_counts_by_repo
                .entry(card.repo.to_lowercase())
                .or_insert(0) += 1;
        }
    }

    // 2. Deduplicate project_folders by canonical repo root (capped at MAX_PROJECT_FOLDERS).
    let deduped_projects = dedupe_project_places(project_folders);

    // 3. Scan each project (commits + work-graph + active classification) in parallel chunks.
    let mut projects: Vec<ProjectStatusSummary> = Vec::with_capacity(deduped_projects.len());
    for chunk in deduped_projects.chunks(MAX_SUBPROCESS_CONCURRENCY) {
        let results: Vec<ProjectStatusSummary> = thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|place| {
                    let spinoff_count = spinoff_counts_by_repo
                        .get(&place.repo_key.to_lowercase())
                        .copied()
                        .unwrap_or(0);
                    scope.spawn(move || {
                        scan_one_project(place, window_start_ms, spinoff_count, run_git)
                    })
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        projects.extend(results);
    }

    // 4. Load overnight runs: canonical JSON files first, then markdown docs/runs/*.md fallback.
    let mut overnight_runs = load_json_overnight_runs(config_dir, window_start_ms, &acked);
    let md_runs = load_markdown_runs(&deduped_projects, window_start_ms, &acked);
    overnight_runs.extend(md_runs);
    overnight_runs.sort_by_key(|a| std::cmp::Reverse(a.started_at_ms));

    // 5. Learning Pulse: absent when there is no readable LEARNING folder, never an error.
    let chosen = std::env::var(LEARNING_DIR_VAR).ok();
    let learning_pulse = load_learning_pulse(project_folders, chosen.as_deref(), regime, now);

    // 6. Widget feeds: none when there is no feeds folder, never an error.
    let chosen = std::env::var(FEEDS_DIR_VAR).ok();
    let widget_feeds = load_widget_feeds(project_folders, chosen.as_deref(), now);

    Ok(DailyBriefLocal {
        generated_at_ms: now,
        window_start_ms,
        last_viewed_ms: state.last_viewed_ms,
        overnight_runs,
        projects,
        spinoffs,
        learning_pulse,
        widget_feeds,
    })
}

// ---------------------------------------------------------------------------------------------
// Learning Pulse (<LEARNING>/ALIGNMENT.json + PROGRESS.md)
// ---------------------------------------------------------------------------------------------

/// The regime chosen with Launch Radar's switch, which saves it in the config. The admission gate
/// in `workers` is not told of it, so it is not asked.
fn operating_regime(saved: &config::AppConfig) -> OperatingRegime {
    let regime = saved
        .ui
        .get("launchRadar")
        .and_then(|radar| radar.get("regime"))
        .and_then(Value::as_str);
    OperatingRegime::from_str_lossy(regime.unwrap_or_default())
}

fn load_learning_pulse(
    project_folders: &[String],
    chosen_dir: Option<&str>,
    regime: OperatingRegime,
    now: i64,
) -> Option<LearningPulse> {
    let dir = find_learning_dir(project_folders, chosen_dir)?;
    let alignment: Value = serde_json::from_str(&read_learning_file(&dir, ALIGNMENT_FILE)?).ok()?;
    let loadout = alignment
        .get("regimeLoadouts")
        .and_then(|loadouts| loadouts.get(regime.as_str()))
        .filter(|loadout| loadout.is_object())
        .or_else(|| {
            alignment
                .get("activeLoadout")
                .filter(|loadout| loadout.is_object())
        })?;
    // The weekly figures may be given once for every loadout.
    let weekly = |key: &str| {
        [loadout, &alignment]
            .into_iter()
            .find_map(|from| from.get(key)?.as_u64())
            .and_then(|n| usize::try_from(n).ok())
    };
    let slots = loadout
        .get("slots")
        .and_then(Value::as_array)
        .map(|slots| slots.iter().filter_map(learning_slot).collect())
        .unwrap_or_default();
    let weekly_reps_done = read_learning_file(&dir, PROGRESS_FILE)
        .map_or(0, |progress| count_weekly_reps(&progress, now));
    let regime_label = match regime {
        OperatingRegime::Runway => "Runway",
        OperatingRegime::Sovereign => "Sovereign",
    };
    Some(LearningPulse {
        regime: regime.as_str().to_string(),
        regime_label: regime_label.to_string(),
        weekly_reps_done,
        weekly_run_goal: weekly("weeklyRunGoal").unwrap_or(0),
        weekly_budget_minutes: weekly("weeklyBudgetMinutes"),
        slots,
        source_dir: dir.to_string_lossy().into_owned(),
    })
}

/// A slot of a loadout. None for one that names neither itself nor its bundle.
fn learning_slot(slot: &Value) -> Option<LearningPulseSlot> {
    let text = |key: &str| {
        slot.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let slot_id = text("slotId").or_else(|| text("id"));
    let bundle_id = text("bundleId");
    let label = text("label")
        .or_else(|| slot_id.clone())
        .or_else(|| bundle_id.clone())?;
    Some(LearningPulseSlot {
        slot_id: slot_id.unwrap_or_default(),
        label,
        bundle_id: bundle_id.unwrap_or_default(),
        role: text("role").unwrap_or_default(),
        next_rep: text("nextRep"),
    })
}

/// The `LEARNING` folder. One that the operator chose is the only one looked at, so that a mistake
/// in it does not show another folder's figures as its own.
fn find_learning_dir(project_folders: &[String], chosen_dir: Option<&str>) -> Option<PathBuf> {
    if let Some(chosen) = chosen_dir.map(str::trim).filter(|d| !d.is_empty()) {
        let dir = PathBuf::from(chosen);
        return has_alignment(&dir, &dir).then_some(dir);
    }
    let folders = || {
        project_folders
            .iter()
            .map(|folder| Path::new(folder.trim()))
            .take(MAX_PROJECT_FOLDERS)
    };
    folders()
        .find(|folder| has_alignment(folder, folder))
        .map(Path::to_path_buf)
        .or_else(|| {
            folders().find_map(|folder| {
                folder
                    .ancestors()
                    .skip(1)
                    .take(LEARNING_ANCESTORS)
                    .map(|above| above.join(LEARNING_DIR))
                    .find(|dir| has_alignment(folder, dir))
            })
        })
}

/// Whether `dir`, found from the operator's folder `home`, is on this machine with the file in it.
fn has_alignment(home: &Path, dir: &Path) -> bool {
    if !dir.is_absolute() || matches!(reach::root_of(dir), reach::Root::Remote) {
        return false;
    }
    let file = dir.join(ALIGNMENT_FILE);
    reach::stays_here(home, &file) && file.is_file()
}

fn read_learning_file(dir: &Path, name: &str) -> Option<String> {
    read_capped_file(dir, &dir.join(name), MAX_LEARNING_BYTES)
}

/// The text of the file `path`, found from the folder `home`, without its byte order mark. None when
/// it is on another computer, is not a file or is over `max_bytes`.
fn read_capped_file(home: &Path, path: &Path, max_bytes: u64) -> Option<String> {
    if !reach::stays_here(home, path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let mut buf = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    let text = String::from_utf8(buf).ok()?;
    Some(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

/// The entries of `## Session Log` dated today (UTC) or in the 6 days before, without those that
/// only restructured the plan.
fn count_weekly_reps(progress: &str, now: i64) -> usize {
    let today = now.div_euclid(DAY_MS);
    let mut reps = 0;
    let mut in_log = false;
    let mut open_fence: Option<(u8, usize)> = None;
    // Whether the entry being read is a rep of this week, as far as it has been read.
    let mut counts = false;
    for line in progress.lines().map(str::trim) {
        if let Some((fence_ch, fence_len)) = fence_marker(line) {
            match open_fence {
                None => {
                    open_fence = Some((fence_ch, fence_len));
                    continue;
                }
                Some((open_ch, open_len))
                    if fence_ch == open_ch
                        && fence_len >= open_len
                        && line[fence_len..].trim().is_empty() =>
                {
                    open_fence = None;
                    continue;
                }
                Some(_) => continue,
            }
        }
        if open_fence.is_some() {
            continue;
        }
        if line.starts_with("# ") || line.starts_with("## ") {
            reps += usize::from(counts);
            counts = false;
            in_log = line
                .strip_prefix("## ")
                .is_some_and(|h| h.trim().to_ascii_lowercase().starts_with("session log"));
        } else if in_log {
            if let Some(heading) = line.strip_prefix("### ") {
                reps += usize::from(counts);
                let day = leading_date_day(heading);
                counts = day.is_some_and(|day| (today - 6..=today).contains(&day));
            } else if line.contains(RESTRUCTURING_ONLY) {
                counts = false;
            }
        }
    }
    reps + usize::from(counts)
}

fn fence_marker(line: &str) -> Option<(u8, usize)> {
    let first = *line.as_bytes().first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let len = line.bytes().take_while(|&b| b == first).count();
    (len >= 3).then_some((first, len))
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// The `YYYY-MM-DD` that `text` starts with, in days since 1970-01-01.
fn leading_date_day(text: &str) -> Option<i64> {
    let mut parts = text.trim_start().get(..10)?.split('-');
    let mut number = |digits: usize| {
        parts
            .next()
            .filter(|p| p.len() == digits && p.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|p| p.parse::<i64>().ok())
    };
    let (year, month, day) = (number(4)?, number(2)?, number(2)?);
    let max_day = days_in_month(year, month);
    if max_day == 0 || !(1..=max_day).contains(&day) {
        return None;
    }
    // Howard Hinnant's days-from-civil algorithm, the reverse of the one in `today_utc`.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

// ---------------------------------------------------------------------------------------------
// Widget feeds (<ancestor>/state/vantage-feeds/*.json)
// ---------------------------------------------------------------------------------------------

/// The cards of the feeds folder, by id. A file that is not a widget feed is passed over.
pub fn load_widget_feeds(
    project_folders: &[String],
    chosen_dir: Option<&str>,
    now: i64,
) -> Vec<WidgetFeedCard> {
    let Some(dir) = find_feeds_dir(project_folders, chosen_dir) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .take(MAX_WIDGET_DIR_ENTRIES)
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        })
        .collect();
    // Sort deterministically by filename before capping reads and accepted cards.
    files.sort();
    let mut cards: Vec<WidgetFeedCard> = files
        .iter()
        .take(MAX_WIDGET_READ_FILES)
        .filter_map(|path| read_widget_feed(&dir, path, now))
        .take(MAX_WIDGET_FILES)
        .collect();
    cards.sort_by_cached_key(|card| (card.id.to_lowercase(), card.source_file.clone()));
    cards
}

/// The feeds folder. As with `LEARNING`, one that the operator chose is the only one looked at.
fn find_feeds_dir(project_folders: &[String], chosen_dir: Option<&str>) -> Option<PathBuf> {
    if let Some(chosen) = chosen_dir.map(str::trim).filter(|d| !d.is_empty()) {
        let dir = PathBuf::from(chosen);
        return is_feeds_dir(&dir, &dir).then_some(dir);
    }
    project_folders
        .iter()
        .map(|folder| Path::new(folder.trim()))
        .take(MAX_PROJECT_FOLDERS)
        .find_map(|folder| {
            folder
                .ancestors()
                .skip(1)
                .take(LEARNING_ANCESTORS)
                .map(|above| above.join(FEEDS_DIR))
                .find(|dir| is_feeds_dir(folder, dir))
        })
}

/// Whether `dir`, found from the operator's folder `home`, is a folder on this machine, and not a
/// link to one.
fn is_feeds_dir(home: &Path, dir: &Path) -> bool {
    dir.is_absolute()
        && !matches!(reach::root_of(dir), reach::Root::Remote)
        && reach::stays_here(home, dir)
        && fs::symlink_metadata(dir).is_ok_and(|meta| !meta.is_symlink() && meta.is_dir())
}

fn read_widget_feed(dir: &Path, path: &Path, now: i64) -> Option<WidgetFeedCard> {
    if !reach::stays_here(dir, path) {
        return None;
    }
    // Open with no-follow + post-open handle verification per docs/SECURITY.md external-feed trust boundary.
    let file = crate::external_sources::open_no_follow(path).ok()?;
    let meta = file.metadata().ok()?;
    if crate::external_sources::is_link(&meta)
        || !meta.is_file()
        || meta.len() > MAX_WIDGET_BYTES
        || !crate::external_sources::opened_here(&file, path)
    {
        return None;
    }
    let mut buf = Vec::new();
    file.take(MAX_WIDGET_BYTES + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > MAX_WIDGET_BYTES {
        return None;
    }
    let raw = String::from_utf8(buf).ok()?;
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let feed: Value = serde_json::from_str(text).ok()?;
    if feed.get("schema").and_then(Value::as_str) != Some(WIDGET_FEED_SCHEMA) {
        return None;
    }
    let raw_generated = feed.get("generatedAtMs").and_then(Value::as_i64);
    let generated_at_ms = raw_generated.unwrap_or(0);
    let stale_after_sec = feed
        .get("staleAfterSec")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_WIDGET_STALE_SEC);
    let age_sec = (now.saturating_sub(generated_at_ms).max(0) / 1000) as u64;
    let stale = match raw_generated {
        Some(ts) if ts > 0 => age_sec > stale_after_sec,
        _ => true,
    };
    Some(WidgetFeedCard {
        schema: WIDGET_FEED_SCHEMA.to_string(),
        id: widget_text(&feed, "id")?,
        source: widget_text(&feed, "source").unwrap_or_default(),
        title: widget_text(&feed, "title")?,
        generated_at_ms,
        stale_after_sec,
        stale,
        status: widget_text(&feed, "status").unwrap_or_else(|| "unknown".to_string()),
        summary: widget_text(&feed, "summary"),
        primary: feed.get("primary").and_then(|primary| {
            Some(WidgetFeedPrimary {
                label: widget_text(primary, "label"),
                title: widget_text(primary, "title")?,
                detail: widget_text(primary, "detail"),
            })
        }),
        metrics: widget_list(&feed, "metrics", MAX_WIDGET_METRICS, |metric| {
            let value = match metric.get("value")? {
                Value::Number(number) => number.to_string(),
                _ => widget_text(metric, "value")?,
            };
            Some(WidgetFeedMetric {
                label: widget_text(metric, "label")?,
                value,
            })
        }),
        items: widget_list(&feed, "items", MAX_WIDGET_ITEMS, |item| {
            Some(WidgetFeedItem {
                title: widget_text(item, "title")?,
                tag: widget_text(item, "tag"),
                detail: widget_text(item, "detail"),
            })
        }),
        source_file: path.to_string_lossy().into_owned(),
    })
}

/// The text under `key`, trimmed. None when it is empty or not text.
fn widget_text(from: &Value, key: &str) -> Option<String> {
    from.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The first `max` entries of the list under `key` that `read` can make something of.
fn widget_list<T>(
    feed: &Value,
    key: &str,
    max: usize,
    read: impl Fn(&Value) -> Option<T>,
) -> Vec<T> {
    feed.get(key)
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(read).take(max).collect())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------------------------
// Overnight runs: JSON + Markdown fallback
// ---------------------------------------------------------------------------------------------

fn load_json_overnight_runs(
    config_dir: &Path,
    window_start_ms: i64,
    acked: &HashSet<String>,
) -> Vec<OvernightRunSummary> {
    let dir = config_dir.join("overnight").join("runs");
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut candidates: Vec<(i64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_RUN_JSON_BYTES {
            continue;
        }
        let mtime = file_mtime_ms(&meta);
        candidates.push((mtime, path));
    }
    candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
    candidates.truncate(MAX_RUN_JSON_FILES);

    let mut runs = Vec::new();
    for (_, path) in candidates {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<RawOvernightRunFile>(&raw) else {
            continue;
        };
        let relevant_ts = parsed.finished_at_ms.unwrap_or(parsed.started_at_ms);
        if parsed.started_at_ms < window_start_ms && relevant_ts < window_start_ms {
            continue;
        }
        let run_id = parsed.run_id.clone();
        let lanes = parsed
            .lanes
            .into_iter()
            .map(|lane| {
                let lane_folder = lane.folder.clone();
                let provisionals = lane
                    .provisional_decisions
                    .into_iter()
                    .map(|p| {
                        let is_acked = acked.contains(&ack_key(&run_id, &p.id));
                        ProvisionalDecision {
                            id: p.id,
                            run_id: run_id.clone(),
                            repo: p.repo,
                            folder: p.folder.or_else(|| lane_folder.clone()),
                            pr: p.pr.or(lane.pr),
                            summary: p.summary,
                            rationale: p.rationale,
                            category: p.category,
                            undo: p.undo,
                            acknowledged: is_acked,
                        }
                    })
                    .collect();
                OvernightLane {
                    lane_id: lane.lane_id,
                    repo: lane.repo,
                    folder: lane.folder,
                    branch: lane.branch,
                    pr: lane.pr,
                    pr_url: lane.pr_url,
                    outcome: normalize_outcome(&lane.outcome),
                    summary: lane.summary,
                    checks: lane.checks,
                    blocker: lane.blocker,
                    brief_file: lane.brief_file,
                    provisional_decisions: provisionals,
                }
            })
            .collect();
        runs.push(OvernightRunSummary {
            run_id,
            started_at_ms: parsed.started_at_ms,
            finished_at_ms: parsed.finished_at_ms,
            usage_pct: parsed.usage_pct,
            budget_pct: parsed.budget_pct,
            source: "json".to_string(),
            lanes,
        });
    }
    runs
}

fn normalize_outcome(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "merged" | "ok" => "completed".to_string(),
        "parked" | "blocked" | "waiting" => "parked".to_string(),
        "failed" | "error" => "failed".to_string(),
        _ => "completed".to_string(),
    }
}

fn load_markdown_runs(
    places: &[Place],
    window_start_ms: i64,
    acked: &HashSet<String>,
) -> Vec<OvernightRunSummary> {
    let mut runs = Vec::new();
    for place in places {
        let ok = |p: &Path| reach::stays_here(&place.root, p);
        let dir = place.root.join(RUNS_DIR);
        if !ok(&dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut files: Vec<(i64, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            if !ok(&path) {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_BRIEF_BYTES {
                continue;
            }
            let mtime = file_mtime_ms(&meta);
            if mtime < window_start_ms {
                continue;
            }
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.eq_ignore_ascii_case("ledger.md") {
                continue;
            }
            files.push((mtime, path));
        }
        files.sort_by_key(|a| std::cmp::Reverse(a.0));
        files.truncate(MAX_RUN_MD_FILES);

        for (mtime, path) in files {
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("run.md");
            let run_id = format!("md:{}:{}", place.repo_key, file_name);
            let title =
                first_h1(&text).unwrap_or_else(|| file_name.trim_end_matches(".md").to_string());
            let mut provisionals =
                parse_md_provisional_decisions(&text, &run_id, &place.repo_key, &place.root);
            for p in &mut provisionals {
                p.acknowledged = acked.contains(&ack_key(&run_id, &p.id));
            }
            let lane = OvernightLane {
                lane_id: file_name.trim_end_matches(".md").to_string(),
                repo: place.repo_key.clone(),
                folder: Some(place.root.to_string_lossy().into_owned()),
                branch: place.branch.clone(),
                pr: None,
                pr_url: None,
                outcome: "completed".to_string(),
                summary: title,
                checks: None,
                blocker: None,
                brief_file: Some(format!("{RUNS_DIR}/{file_name}")),
                provisional_decisions: provisionals,
            };
            runs.push(OvernightRunSummary {
                run_id,
                started_at_ms: mtime,
                finished_at_ms: Some(mtime),
                usage_pct: None,
                budget_pct: None,
                source: "markdown".to_string(),
                lanes: vec![lane],
            });
        }
    }
    runs
}

/// Extracts `provisional_decisions:` items from any fenced ```yaml block in a markdown run log.
pub fn parse_md_provisional_decisions(
    text: &str,
    run_id: &str,
    default_repo: &str,
    folder: &Path,
) -> Vec<ProvisionalDecision> {
    let mut out = Vec::new();
    let mut in_yaml = false;
    let mut in_list = false;
    let mut current: Option<HashMap<String, String>> = None;

    let flush = |cur: &mut Option<HashMap<String, String>>, out: &mut Vec<ProvisionalDecision>| {
        if let Some(map) = cur.take() {
            if let Some(summary) = map.get("summary").filter(|s| !s.is_empty()) {
                let repo = map
                    .get("repo")
                    .cloned()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| default_repo.to_string());
                let pr = map.get("pr").and_then(|v| v.parse::<u64>().ok());
                let id = map
                    .get("id")
                    .cloned()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| stable_provisional_id(&repo, pr, summary));
                out.push(ProvisionalDecision {
                    id,
                    run_id: run_id.to_string(),
                    repo,
                    folder: Some(folder.to_string_lossy().into_owned()),
                    pr,
                    summary: summary.clone(),
                    rationale: map.get("rationale").cloned().filter(|s| !s.is_empty()),
                    category: map.get("category").cloned().filter(|s| !s.is_empty()),
                    undo: map.get("undo").cloned().filter(|s| !s.is_empty()),
                    acknowledged: false,
                });
            }
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            if in_yaml {
                flush(&mut current, &mut out);
                in_yaml = false;
                in_list = false;
            } else {
                let lang = trimmed.trim_start_matches('`').trim().to_ascii_lowercase();
                if lang == "yaml" || lang == "yml" {
                    in_yaml = true;
                    in_list = false;
                }
            }
            continue;
        }
        if !in_yaml {
            continue;
        }
        if trimmed == "provisional_decisions:" {
            in_list = true;
            continue;
        }
        if !in_list {
            continue;
        }
        // Top-level unindented key ends the list.
        if !line.starts_with([' ', '\t', '-']) && trimmed.ends_with(':') {
            flush(&mut current, &mut out);
            in_list = false;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            flush(&mut current, &mut out);
            let mut map = HashMap::new();
            if let Some((k, v)) = split_kv(rest) {
                map.insert(k, v);
            }
            current = Some(map);
        } else if let Some(map) = current.as_mut() {
            if let Some((k, v)) = split_kv(trimmed) {
                map.insert(k, v);
            }
        }
    }
    flush(&mut current, &mut out);
    out
}

fn split_kv(s: &str) -> Option<(String, String)> {
    let (k, v) = s.split_once(':')?;
    let key = k.trim();
    if key.is_empty() {
        return None;
    }
    Some((key.to_string(), unquote_scalar(v)))
}

fn first_h1(text: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("# ") {
            let t = rest.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Category 2: Local project scan (git log + work-graph.json)
// ---------------------------------------------------------------------------------------------

fn scan_one_project(
    place: &Place,
    window_start_ms: i64,
    open_spinoff_count: usize,
    run_git: bool,
) -> ProjectStatusSummary {
    let commits = if run_git {
        read_recent_commits(place, window_start_ms)
    } else {
        Vec::new()
    };
    let work_graph = read_work_graph_summary(&place.root);
    let open_gate_count = work_graph.as_ref().map_or(0, |g| g.open_gate_count);
    let active = !commits.is_empty() || open_spinoff_count > 0 || open_gate_count > 0;
    ProjectStatusSummary {
        repo_key: place.repo_key.clone(),
        name: folder_display_name(&place.root),
        folder: place.root.to_string_lossy().into_owned(),
        branch: place.branch.clone(),
        commits,
        work_graph,
        open_spinoff_count,
        active,
    }
}

fn read_recent_commits(place: &Place, window_start_ms: i64) -> Vec<CommitSummary> {
    if !place.git_safe {
        return Vec::new();
    }
    let since_secs = (window_start_ms / 1000).max(0);
    let since_arg = format!("--since=@{since_secs}");
    let args = [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=off",
        "-c",
        "color.ui=false",
        "log",
        &since_arg,
        "--max-count=15",
        "--format=%h\x1f%s\x1f%ct",
    ];
    let Some(stdout) = run_subprocess(
        "git",
        &args,
        &place.root,
        GIT_TIMEOUT,
        &[
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_ALLOW_PROTOCOL", "none"),
            ("GIT_NO_LAZY_FETCH", "1"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("LC_ALL", "C"),
        ],
        &["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"],
    ) else {
        return Vec::new();
    };
    let mut commits = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.split('\x1f');
        let Some(hash) = parts.next().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(subject) = parts.next() else {
            continue;
        };
        let ts_secs = parts
            .next()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);
        commits.push(CommitSummary {
            hash: hash.to_string(),
            subject: subject.trim().to_string(),
            timestamp_ms: ts_secs.saturating_mul(1000),
        });
    }
    commits
}

fn read_work_graph_summary(root: &Path) -> Option<WorkGraphSummary> {
    let candidate = root.join(GRAPH_FILE);
    if !reach::stays_here(root, &candidate) {
        return None;
    }
    let meta = fs::metadata(&candidate).ok()?;
    if !meta.is_file() || meta.len() > MAX_GRAPH_BYTES {
        return None;
    }
    let text = fs::read_to_string(&candidate).ok()?;
    summarize_work_graph(&text)
}

/// Evaluates `docs/work-graph.json` using the same hard-dependency semantics as `lib/graph/state.ts`.
pub fn summarize_work_graph(text: &str) -> Option<WorkGraphSummary> {
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text);
    let root: Value = serde_json::from_str(trimmed).ok()?;
    let nodes = root.get("nodes")?.as_array()?;

    let mut status_by_id: HashMap<&str, &str> = HashMap::with_capacity(nodes.len());
    for node in nodes {
        if let (Some(id), Some(status)) = (
            node.get("id").and_then(Value::as_str),
            node.get("status").and_then(Value::as_str),
        ) {
            status_by_id.insert(id, status);
        }
    }

    let hard_deps_satisfied = |node: &Value| -> bool {
        let Some(deps) = node.get("deps").and_then(Value::as_array) else {
            return true;
        };
        deps.iter().all(|dep| {
            let is_hard = dep.get("hard").and_then(Value::as_bool).unwrap_or(true);
            if !is_hard {
                return true;
            }
            let Some(target) = dep.get("on").and_then(Value::as_str) else {
                return true;
            };
            matches!(
                status_by_id.get(target).copied(),
                Some("done") | Some("dropped")
            )
        })
    };

    let mut ready_count = 0usize;
    let mut doing_count = 0usize;
    let mut open_gate_count = 0usize;
    let mut top_ready = Vec::new();

    for node in nodes {
        let Some(id) = node.get("id").and_then(Value::as_str) else {
            continue;
        };
        let status = node.get("status").and_then(Value::as_str).unwrap_or("");
        let kind = node.get("kind").and_then(Value::as_str).unwrap_or("task");
        let title = node
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();

        if status == "doing" {
            doing_count += 1;
            continue;
        }
        if status != "todo" {
            continue;
        }
        if !hard_deps_satisfied(node) {
            continue;
        }
        if kind == "decision" || kind == "gate" {
            open_gate_count += 1;
        } else {
            ready_count += 1;
            if top_ready.len() < 2 {
                top_ready.push(ReadyNodeSummary {
                    id: id.to_string(),
                    title,
                });
            }
        }
    }

    Some(WorkGraphSummary {
        ready_count,
        doing_count,
        open_gate_count,
        top_ready,
    })
}

// ---------------------------------------------------------------------------------------------
// Async remote enrichment (`gh pr list`)
// ---------------------------------------------------------------------------------------------

fn fetch_remote_for_folders(project_folders: &[String]) -> Result<DailyBriefRemote, String> {
    if !gh_is_available() {
        return Ok(DailyBriefRemote {
            status: "gh_unavailable".to_string(),
            repos: Vec::new(),
        });
    }
    let places = dedupe_project_places(project_folders);
    let mut repos = Vec::with_capacity(places.len());
    let mut had_error = false;

    for chunk in places.chunks(MAX_SUBPROCESS_CONCURRENCY) {
        let batch: Vec<RemoteRepoStatus> = thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|place| scope.spawn(move || fetch_remote_for_one_place(place)))
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        for item in batch {
            if item.error.is_some() {
                had_error = true;
            }
            repos.push(item);
        }
    }

    Ok(DailyBriefRemote {
        status: if had_error { "partial" } else { "ok" }.to_string(),
        repos,
    })
}

fn gh_is_available() -> bool {
    let cwd = std::env::temp_dir();
    run_subprocess(
        "gh",
        &["--version"],
        &cwd,
        Duration::from_secs(2),
        &[("GH_PROMPT_DISABLED", "1")],
        &[],
    )
    .is_some()
}

fn fetch_remote_for_one_place(place: &Place) -> RemoteRepoStatus {
    if !place.git_safe {
        return RemoteRepoStatus {
            repo_key: place.repo_key.clone(),
            folder: place.root.to_string_lossy().into_owned(),
            prs: Vec::new(),
            error: None,
        };
    }
    let args = [
        "pr",
        "list",
        "--state",
        "open",
        "--json",
        "number,title,url,isDraft,statusCheckRollup",
        "--limit",
        "10",
    ];
    let Some(stdout) = run_subprocess(
        "gh",
        &args,
        &place.root,
        GH_TIMEOUT,
        &[
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GH_PROMPT_DISABLED", "1"),
        ],
        &["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"],
    ) else {
        return RemoteRepoStatus {
            repo_key: place.repo_key.clone(),
            folder: place.root.to_string_lossy().into_owned(),
            prs: Vec::new(),
            error: Some("gh pr list timed out or failed".to_string()),
        };
    };
    match parse_gh_pr_list(&stdout) {
        Ok(prs) => RemoteRepoStatus {
            repo_key: place.repo_key.clone(),
            folder: place.root.to_string_lossy().into_owned(),
            prs,
            error: None,
        },
        Err(err) => RemoteRepoStatus {
            repo_key: place.repo_key.clone(),
            folder: place.root.to_string_lossy().into_owned(),
            prs: Vec::new(),
            error: Some(err),
        },
    }
}

pub fn parse_gh_pr_list(raw: &str) -> Result<Vec<RemotePrSummary>, String> {
    let arr: Vec<Value> = serde_json::from_str(raw).map_err(|e| format!("invalid gh json: {e}"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(number) = item.get("number").and_then(Value::as_u64) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let is_draft = item
            .get("isDraft")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let checks_state = summarize_checks_rollup(item.get("statusCheckRollup"));
        out.push(RemotePrSummary {
            number,
            title,
            url,
            is_draft,
            checks_state,
        });
    }
    Ok(out)
}

fn summarize_checks_rollup(val: Option<&Value>) -> String {
    let Some(items) = val.and_then(Value::as_array) else {
        return "unknown".to_string();
    };
    if items.is_empty() {
        return "unknown".to_string();
    }
    let mut any_pending = false;
    let mut any_pass = false;
    for item in items {
        let conclusion = item
            .get("conclusion")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let state = item
            .get("state")
            .and_then(Value::as_str)
            .or_else(|| item.get("status").and_then(Value::as_str))
            .unwrap_or("")
            .to_ascii_uppercase();
        if matches!(
            conclusion.as_str(),
            "FAILURE" | "TIMED_OUT" | "ACTION_REQUIRED" | "CANCELLED" | "STARTUP_FAILURE"
        ) || matches!(state.as_str(), "FAILURE" | "ERROR")
        {
            return "failing".to_string();
        }
        if matches!(
            state.as_str(),
            "PENDING" | "QUEUED" | "IN_PROGRESS" | "EXPECTED" | "WAITING"
        ) || (conclusion.is_empty() && state != "SUCCESS")
        {
            any_pending = true;
        } else if matches!(conclusion.as_str(), "SUCCESS" | "NEUTRAL" | "SKIPPED")
            || state == "SUCCESS"
        {
            any_pass = true;
        }
    }
    if any_pending {
        "pending".to_string()
    } else if any_pass {
        "passing".to_string()
    } else {
        "unknown".to_string()
    }
}

// ---------------------------------------------------------------------------------------------
// Spinoff / Handoff decision card scanning & parsing
// ---------------------------------------------------------------------------------------------

fn scan_spinoff_cards(handoff_folders: &[String]) -> Vec<SpinoffDecisionCard> {
    let mut best_by_id: HashMap<String, (String, i64, bool, SpinoffDecisionCard)> = HashMap::new();
    let mut seen_roots: HashSet<String> = HashSet::new();

    for raw in handoff_folders.iter().take(MAX_HANDOFF_FOLDERS) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let folder = Path::new(trimmed);
        if !folder.is_absolute() || matches!(reach::root_of(folder), reach::Root::Remote) {
            continue;
        }
        let ok = |p: &Path| reach::stays_here(folder, p);
        if !ok(folder) {
            continue;
        }
        let place = place_of(folder, &ok);
        let root_key = normalize_path_key(&place.root);
        if !seen_roots.insert(root_key) {
            continue;
        }
        let dir = place.root.join(HANDOFFS_DIR);
        if !ok(&dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
        let mut count = 0usize;
        for path in paths {
            if count >= MAX_FILES_PER_FOLDER {
                break;
            }
            if !path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            {
                continue;
            }
            if !ok(&path) {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_BRIEF_BYTES {
                continue;
            }
            count += 1;
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Some(fm) = parse_front_matter(&text) else {
                continue;
            };
            let field = |key: &str| {
                fm.get(key)
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty() && v != "null" && v != "~")
            };
            let Some(status) = field("status") else {
                continue;
            };
            if !matches!(status.as_str(), "open" | "active" | "closed") {
                continue;
            }
            if let Some(t) = field("type") {
                if t != "handoff" {
                    continue;
                }
            }
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            // Match handoffs.rs: prefer front-matter `repo:` first, else `place.repo_key`.
            let id_repo = field("repo")
                .unwrap_or_else(|| place.repo_key.clone())
                .to_lowercase();
            let id = format!("{id_repo}|{file_name}");
            let mtime_ms = file_mtime_ms(&meta);
            let updated = field("updated");
            let updated_rank = updated.clone().unwrap_or_default();
            let brief_branch = field("branch");
            let on_branch = brief_branch.is_some() && brief_branch == place.branch;

            let questions = parse_open_questions(&text);
            let unanswered_count = questions
                .iter()
                .filter(|q| q.recorded_answer.is_none())
                .count();
            let goal =
                field("goal").unwrap_or_else(|| file_name.trim_end_matches(".md").to_string());
            let card = SpinoffDecisionCard {
                handoff_id: id.clone(),
                folder: place.root.to_string_lossy().into_owned(),
                file: format!("{HANDOFFS_DIR}/{file_name}"),
                repo: field("repo").unwrap_or_else(|| place.repo_key.clone()),
                branch: brief_branch.or_else(|| place.branch.clone()),
                goal,
                status,
                claimed_by: field("claimed_by"),
                kind: field("kind"),
                queue: field("queue"),
                updated,
                mtime_ms,
                questions,
                unanswered_count,
            };

            let replace = match best_by_id.get(&id) {
                None => true,
                Some((prev_updated, prev_mtime, prev_on_branch, _)) => {
                    (updated_rank.as_str(), mtime_ms, on_branch)
                        > (prev_updated.as_str(), *prev_mtime, *prev_on_branch)
                }
            };
            if replace {
                best_by_id.insert(id, (updated_rank, mtime_ms, on_branch, card));
            }
        }
    }

    let mut cards: Vec<SpinoffDecisionCard> = best_by_id
        .into_values()
        .map(|(_, _, _, card)| card)
        .filter(|card| card.status != "closed")
        .collect();
    // Cards needing decisions first, then newest first.
    cards.sort_by(|a, b| {
        (b.unanswered_count > 0)
            .cmp(&(a.unanswered_count > 0))
            .then_with(|| b.mtime_ms.cmp(&a.mtime_ms))
    });
    cards
}

/// Parses `## Open questions` / `## Decisions needed` and reconciles any existing `## Decisions`
/// section in the same markdown document by normalized label.
pub fn parse_open_questions(text: &str) -> Vec<DecisionQuestion> {
    let recorded = parse_recorded_decisions(text);
    let mut in_section = false;
    let mut raw_items: Vec<String> = Vec::new();

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if let Some(heading) = trimmed.strip_prefix("## ") {
            let low = heading.trim().to_ascii_lowercase();
            if low.starts_with("open questions") || low.starts_with("decisions needed") {
                in_section = true;
            } else if in_section {
                break;
            }
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some(item_text) = strip_list_prefix(line) {
            raw_items.push(item_text.to_string());
        } else if !trimmed.is_empty() && (line.starts_with("  ") || line.starts_with('\t')) {
            if let Some(last) = raw_items.last_mut() {
                last.push(' ');
                last.push_str(trimmed);
            }
        }
    }

    raw_items
        .into_iter()
        .enumerate()
        .map(|(idx, item)| {
            let (prompt_body, recommended) = extract_recommendation(&item);
            let label = extract_question_label(&prompt_body);
            let norm = normalize_label(&label);
            let recorded_answer = recorded.get(&norm).cloned();
            DecisionQuestion {
                id: format!("q{}", idx + 1),
                label,
                prompt: prompt_body,
                recommended,
                recorded_answer,
            }
        })
        .collect()
}

/// Parses any `## Decisions` or `## Decisions (YYYY-MM-DD)` sections into `normalized_label -> answer`.
pub fn parse_recorded_decisions(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut in_section = false;
    let mut in_fence = false;
    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(heading) = trimmed.strip_prefix("## ") {
            let low = heading.trim().to_ascii_lowercase();
            in_section = low == "decisions"
                || low.starts_with("decisions (")
                || low.starts_with("decisions:");
            continue;
        }
        if !in_section {
            continue;
        }
        let Some(item) = strip_list_prefix(line) else {
            continue;
        };
        if let Some((label, answer)) = parse_decision_bullet(item) {
            let norm = normalize_label(&label);
            if !norm.is_empty() && !answer.is_empty() {
                out.insert(norm, answer);
            }
        }
    }
    out
}

fn parse_decision_bullet(item: &str) -> Option<(String, String)> {
    let trimmed = item.trim();
    if let Some(rest) = trimmed.strip_prefix("**") {
        let end = rest.find("**")?;
        let raw_label = rest[..end].trim();
        let after = rest[end + 2..].trim();
        let answer = after.strip_prefix(':').unwrap_or(after).trim();
        let label = raw_label.trim_end_matches(':').trim();
        return Some((label.to_string(), answer.to_string()));
    }
    let (label, answer) = trimmed.split_once(':')?;
    Some((label.trim().to_string(), answer.trim().to_string()))
}

fn strip_list_prefix(line: &str) -> Option<&str> {
    // Only top-level list items (not deeply indented sub-bullets).
    if line.starts_with("  ") || line.starts_with('\t') {
        return None;
    }
    let trimmed = line.trim_start();
    if let Some(rest) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
    {
        let t = rest.trim();
        return (!t.is_empty()).then_some(t);
    }
    // Numbered list: `1. ...` or `12) ...`
    let digits_end = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_end > 0 {
        let after = &trimmed[digits_end..];
        if let Some(rest) = after
            .strip_prefix(". ")
            .or_else(|| after.strip_prefix(") "))
        {
            let t = rest.trim();
            return (!t.is_empty()).then_some(t);
        }
    }
    None
}

fn extract_recommendation(item: &str) -> (String, Option<String>) {
    // Pattern 1: `*(Rec: ...)*` or `(Rec: ...)`
    for (open, close) in [
        ("*(Rec:", ")*"),
        ("*(Recommend:", ")*"),
        ("(Rec:", ")"),
        ("(Recommend:", ")"),
    ] {
        if let Some(idx) = find_ascii_ci(item, open) {
            let after = &item[idx + open.len()..];
            if let Some(end) = after.find(close) {
                let rec = after[..end].trim().trim_end_matches('.').trim().to_string();
                let before = item[..idx].trim();
                let tail = after[end + close.len()..].trim();
                let clean = if tail.is_empty() {
                    before.to_string()
                } else {
                    format!("{before} {tail}")
                };
                if !rec.is_empty() {
                    return (clean, Some(rec));
                }
            }
        }
    }
    // Pattern 2: trailing `Recommend: ...` or `Rec: ...`
    for marker in ["Recommend:", "Rec:"] {
        if let Some(idx) = find_ascii_ci(item, marker) {
            let rec = item[idx + marker.len()..]
                .trim()
                .trim_end_matches(['*', ')'])
                .trim()
                .trim_end_matches('.')
                .trim()
                .to_string();
            let before = item[..idx]
                .trim()
                .trim_end_matches(['*', '('])
                .trim()
                .to_string();
            if !rec.is_empty() && !before.is_empty() {
                return (before, Some(rec));
            }
        }
    }
    (item.trim().to_string(), None)
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.to_ascii_lowercase();
    let n = needle.to_ascii_lowercase();
    h.find(&n)
}

fn extract_question_label(prompt: &str) -> String {
    let trimmed = prompt.trim();
    if let Some(rest) = trimmed.strip_prefix("**") {
        if let Some(end) = rest.find("**") {
            let raw = rest[..end].trim().trim_end_matches([':', '.']).trim();
            if !raw.is_empty() {
                return raw.to_string();
            }
        }
    }
    // Fall back to first clause up to `:`, `?`, or `.` (bounded to 80 chars).
    let cut = trimmed
        .find([':', '?', '.'])
        .filter(|&i| i > 0 && i <= 80)
        .unwrap_or_else(|| trimmed.chars().take(60).map(char::len_utf8).sum());
    trimmed[..cut].trim().to_string()
}

fn normalize_label(label: &str) -> String {
    label
        .trim()
        .trim_matches('*')
        .trim_end_matches([':', '.', '?'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

// ---------------------------------------------------------------------------------------------
// Recording decisions back to a brief (atomic, symlink-safe, idempotent)
// ---------------------------------------------------------------------------------------------

pub fn record_decisions_with(
    folder: &Path,
    req: &RecordDecisionsRequest,
    ok: Reach,
    today: &str,
) -> Result<RecordDecisionsResult, String> {
    if !folder.is_absolute() {
        return Err("choose an absolute folder path".into());
    }
    if matches!(reach::root_of(folder), reach::Root::Remote) || !ok(folder) {
        return Err("folder leads to another computer, so nothing was written".into());
    }
    let name = validate_brief_name(&req.file)?;
    let docs_dir = folder.join("docs");
    let handoffs_dir = folder.join(HANDOFFS_DIR);
    let path = handoffs_dir.join(&name);
    if !ok(&docs_dir) || !ok(&handoffs_dir) || !ok(&path) {
        return Err("brief path leads to another computer, so nothing was written".into());
    }
    reject_symlink(folder)?;
    reject_symlink(&docs_dir)?;
    reject_symlink(&handoffs_dir)?;
    let _write_guard = BRIEF_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let sym = fs::symlink_metadata(&path).map_err(|e| format!("could not read brief: {e}"))?;
    if !sym.file_type().is_file() {
        return Err("that is not a handoff brief".into());
    }
    if sym.len() > MAX_BRIEF_BYTES {
        return Err("the brief is too large to modify here".into());
    }
    if let Some(expected) = req.expected_mtime_ms {
        let actual = file_mtime_ms(&sym);
        if actual != expected {
            return Err("brief changed on disk; refresh Daily Brief and try again".into());
        }
    }

    let cleaned: Vec<(String, String)> = req
        .answers
        .iter()
        .filter_map(|a| {
            let label = a
                .label
                .replace(['\r', '\n'], " ")
                .trim()
                .trim_end_matches(':')
                .to_string();
            let answer = a.answer.replace(['\r', '\n'], " ").trim().to_string();
            if label.is_empty() || answer.is_empty() {
                None
            } else {
                Some((label, answer))
            }
        })
        .collect();
    if cleaned.is_empty() {
        return Err("provide at least one non-empty decision answer".into());
    }

    let raw = fs::read(&path).map_err(|e| format!("could not read brief: {e}"))?;
    let text =
        std::str::from_utf8(&raw).map_err(|_| "that brief is not valid UTF-8 text".to_string())?;
    let fm = parse_front_matter(text)
        .ok_or_else(|| "that file has no valid handoff front matter".to_string())?;
    let status = fm.get("status").map(|s| s.trim()).unwrap_or("");
    if !matches!(status, "open" | "active" | "closed") {
        return Err("that file is not a valid handoff brief".into());
    }
    if let Some(t) = fm.get("type").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if t != "handoff" {
            return Err("that file is not a handoff brief".into());
        }
    }

    let with_decisions = merge_decisions_section(text, &cleaned, today);
    let updated_text = set_front_matter_updated(&with_decisions, today)
        .ok_or_else(|| "could not update handoff front matter".to_string())?;
    atomic_replace(&handoffs_dir, &path, updated_text.as_bytes())?;
    let mtime_ms = fs::symlink_metadata(&path)
        .map(|m| file_mtime_ms(&m))
        .unwrap_or_else(|_| now_ms());

    let questions = parse_open_questions(&updated_text);
    let unanswered_count = questions
        .iter()
        .filter(|q| q.recorded_answer.is_none())
        .count();
    Ok(RecordDecisionsResult {
        updated: today.to_string(),
        recorded_count: cleaned.len(),
        unanswered_count,
        mtime_ms,
    })
}

/// Idempotently merges `(label, answer)` pairs into the LAST existing `## Decisions` section
/// (matching `parse_recorded_decisions` precedence and skipping fenced code blocks), or appends a
/// new `## Decisions (<today>)` section.
pub fn merge_decisions_section(text: &str, answers: &[(String, String)], today: &str) -> String {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    // Find the LAST `## Decisions` section outside fenced code blocks so updates always win on read.
    let mut in_fence = false;
    let mut last_section: Option<(usize, usize)> = None;
    let mut current_start: Option<usize> = None;
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(heading) = trimmed.strip_prefix("## ") {
            if let Some(start) = current_start.take() {
                last_section = Some((start, idx));
            }
            let low = heading.trim().to_ascii_lowercase();
            if low == "decisions" || low.starts_with("decisions (") || low.starts_with("decisions:")
            {
                current_start = Some(idx);
            }
        }
    }
    if let Some(start) = current_start {
        last_section = Some((start, lines.len()));
    }

    // Deduplicate answers normalizing to the same label (last value wins, preserving order).
    let mut pending: Vec<(String, String, String)> = Vec::new();
    for (l, a) in answers {
        let norm = normalize_label(l);
        if let Some(slot) = pending.iter_mut().find(|(k, _, _)| *k == norm) {
            slot.1 = l.clone();
            slot.2 = a.clone();
        } else {
            pending.push((norm, l.clone(), a.clone()));
        }
    }

    if let Some((start, sec_end)) = last_section {
        let mut out: Vec<String> = Vec::with_capacity(lines.len() + pending.len());
        for line in &lines[..start] {
            out.push((*line).to_string());
        }
        out.push(format!("## Decisions ({today})"));

        let mut matched: HashSet<String> = HashSet::new();
        let mut body_lines: Vec<String> = Vec::new();
        let mut body_fence = false;
        for line in &lines[start + 1..sec_end] {
            let trimmed = line.trim();
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                body_fence = !body_fence;
                body_lines.push((*line).to_string());
                continue;
            }
            if !body_fence {
                if let Some(item) = strip_list_prefix(line) {
                    if let Some((existing_label, _)) = parse_decision_bullet(item) {
                        let norm = normalize_label(&existing_label);
                        if let Some((_, new_label, new_ans)) =
                            pending.iter().find(|(k, _, _)| *k == norm)
                        {
                            matched.insert(norm);
                            body_lines.push(format!("- **{new_label}:** {new_ans}"));
                            continue;
                        }
                    }
                }
            }
            body_lines.push((*line).to_string());
        }
        while body_lines.last().is_some_and(|l| l.trim().is_empty()) {
            body_lines.pop();
        }
        if body_lines.is_empty() {
            body_lines.push(String::new());
        }
        for (norm, label, ans) in pending.drain(..) {
            if !matched.contains(&norm) {
                body_lines.push(format!("- **{label}:** {ans}"));
            }
        }
        out.extend(body_lines);
        if sec_end < lines.len() {
            out.push(String::new());
            for line in &lines[sec_end..] {
                out.push((*line).to_string());
            }
        } else {
            out.push(String::new());
        }
        return out.join(eol);
    }

    let mut trimmed = text.trim_end_matches(['\r', '\n']).to_string();
    trimmed.push_str(eol);
    trimmed.push_str(eol);
    trimmed.push_str(&format!("## Decisions ({today})"));
    trimmed.push_str(eol);
    trimmed.push_str(eol);
    for (_, label, ans) in pending {
        trimmed.push_str(&format!("- **{label}:** {ans}{eol}"));
    }
    trimmed
}

fn set_front_matter_updated(text: &str, today: &str) -> Option<String> {
    let (bom, body) = match text.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", text),
    };
    let eol = if body.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if lines.first().copied() != Some("---") {
        return None;
    }
    let close = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, l)| l.trim_end_matches([' ', '\t']) == "---")?
        .0;

    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 1);
    out.push("---".to_string());
    let mut saw_updated = false;
    for line in &lines[1..close] {
        let trimmed = line.trim_start();
        if trimmed.starts_with("updated:") {
            out.push(format!("updated: {today}"));
            saw_updated = true;
        } else {
            out.push((*line).to_string());
        }
    }
    if !saw_updated {
        out.push(format!("updated: {today}"));
    }
    for line in &lines[close..] {
        out.push((*line).to_string());
    }
    Some(format!("{bom}{}", out.join(eol)))
}

// ---------------------------------------------------------------------------------------------
// Shared helpers: front matter, git place detection, safe subprocess, atomic writes
// ---------------------------------------------------------------------------------------------

fn parse_front_matter(text: &str) -> Option<HashMap<String, String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l));
    if lines.next()? != "---" {
        return None;
    }
    let mut data = HashMap::new();
    for line in lines {
        if line.trim_end_matches([' ', '\t']) == "---" {
            return Some(data);
        }
        if let Some((k, rest)) = line.split_once(':') {
            let key = k.trim();
            if !key.is_empty()
                && key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                data.insert(key.to_string(), unquote_scalar(rest));
            }
        }
    }
    None
}

fn unquote_scalar(raw: &str) -> String {
    let v = raw.trim();
    if v.starts_with('"') && v.ends_with('"') && v.len() >= 2 {
        if let Ok(s) = serde_json::from_str::<String>(v) {
            return s;
        }
    }
    if v.starts_with('\'') && v.ends_with('\'') && v.len() >= 2 {
        return v[1..v.len() - 1].replace("''", "'");
    }
    let cut = v
        .char_indices()
        .find(|&(i, c)| c == '#' && i > 0 && v[..i].ends_with(char::is_whitespace))
        .map_or(v.len(), |(i, _)| i);
    v[..cut].trim().to_string()
}

#[derive(Debug, Clone)]
struct Place {
    root: PathBuf,
    repo_key: String,
    branch: Option<String>,
    /// True only when `.git`, `gitdir`, `commondir`, and `HEAD` were all verified local via `reach`.
    git_safe: bool,
}

fn without_git(dir: &Path) -> Place {
    Place {
        root: dir.to_path_buf(),
        repo_key: normalize_path_key(dir),
        branch: None,
        git_safe: false,
    }
}

fn dedupe_project_places(folders: &[String]) -> Vec<Place> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for raw in folders {
        if out.len() >= MAX_PROJECT_FOLDERS {
            break;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() || matches!(reach::root_of(path), reach::Root::Remote) {
            continue;
        }
        let ok = |p: &Path| reach::stays_here(path, p);
        if !ok(path) || !path.is_dir() {
            continue;
        }
        let place = place_of(path, &ok);
        let key = place.repo_key.to_lowercase();
        if seen.insert(key) {
            out.push(place);
        }
    }
    out
}

fn place_of(folder: &Path, ok: Reach) -> Place {
    let mut dir = folder;
    for _ in 0..MAX_DEPTH {
        let dot_git = dir.join(".git");
        if let Some(place) = git_place(dir, &dot_git, ok) {
            return place;
        }
        match dir.parent() {
            Some(parent) if parent != dir => dir = parent,
            _ => break,
        }
    }
    without_git(folder)
}

fn git_place(dir: &Path, dot_git: &Path, ok: Reach) -> Option<Place> {
    let read = |p: &Path| ok(p).then(|| fs::read_to_string(p).ok()).flatten();
    // If `.git` leads to another computer, stop climbing and refuse git/gh execution here.
    if !ok(dot_git) {
        return Some(without_git(dir));
    }
    let meta = fs::metadata(dot_git).ok()?;
    let git_dir = if meta.is_dir() {
        dot_git.to_path_buf()
    } else {
        let text = read(dot_git)?;
        let target = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        let p = Path::new(target);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            dir.join(p)
        }
    };
    if !ok(&git_dir) {
        return Some(without_git(dir));
    }
    let common = match read(&git_dir.join("commondir")) {
        Some(rel) => {
            let p = Path::new(rel.trim());
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                git_dir.join(p)
            }
        }
        None => git_dir.clone(),
    };
    if !ok(&common) || !ok(&git_dir.join("HEAD")) || !ok(&common.join("config")) {
        return Some(without_git(dir));
    }
    let branch = read(&git_dir.join("HEAD")).and_then(|h| {
        h.trim()
            .strip_prefix("ref: refs/heads/")
            .map(str::to_string)
    });
    let repo_key = read(&common.join("config"))
        .and_then(|c| origin_slug(&c))
        .unwrap_or_else(|| {
            // Match handoffs.rs: lexically normalize `common` and strip trailing `.git` so
            // worktrees without an origin remote share their main checkout's repo key.
            let common = normalize_lexical(&common);
            let main_root = if common.file_name().is_some_and(|n| n == ".git") {
                common.parent().map(Path::to_path_buf).unwrap_or(common)
            } else {
                common
            };
            main_root
                .file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_else(|| normalize_path_key(&main_root))
        });
    Some(Place {
        root: dir.to_path_buf(),
        repo_key,
        branch,
        git_safe: true,
    })
}

fn origin_slug(config_text: &str) -> Option<String> {
    let mut in_origin = false;
    for line in config_text.lines() {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            in_origin = t.eq_ignore_ascii_case("[remote \"origin\"]");
            continue;
        }
        if !in_origin {
            continue;
        }
        if let Some((k, v)) = t.split_once('=') {
            if k.trim().eq_ignore_ascii_case("url") {
                return parse_repo_slug(v.trim());
            }
        }
    }
    None
}

fn parse_repo_slug(url: &str) -> Option<String> {
    let cleaned = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let tail = cleaned
        .rsplit_once(':')
        .map(|(_, r)| r)
        .unwrap_or(cleaned)
        .trim_start_matches('/');
    let parts: Vec<&str> = tail.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 2 {
        let owner = parts[parts.len() - 2];
        let repo = parts[parts.len() - 1];
        return Some(format!("{}/{}", owner.to_lowercase(), repo.to_lowercase()));
    }
    None
}

fn folder_display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn normalize_path_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase()
}

fn validate_brief_name(file: &str) -> Result<String, String> {
    let normalized = file.replace('\\', "/");
    let name = normalized
        .strip_prefix("docs/handoffs/")
        .ok_or_else(|| "that is not a handoff brief path".to_string())?;
    let lower = name.to_ascii_lowercase();
    if !lower.ends_with(".md") || name.contains('/') || name.contains(':') {
        return Err("that is not a valid handoff brief filename".into());
    }
    let comps: Vec<Component> = Path::new(name).components().collect();
    if !matches!(comps.as_slice(), [Component::Normal(_)]) {
        return Err("that is not a valid handoff brief filename".into());
    }
    Ok(name.to_string())
}

fn stable_provisional_id(repo: &str, pr: Option<u64>, summary: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for chunk in [
        repo.as_bytes(),
        b"|",
        pr.map(|n| n.to_string()).unwrap_or_default().as_bytes(),
        b"|",
        summary.as_bytes(),
    ] {
        for &b in chunk {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    format!("prov-{:08x}", (hash & 0xffff_ffff) as u32)
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err("refusing to write through a symbolic link".into())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn atomic_replace(dir: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let pid = std::process::id();
    for _ in 0..16 {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join(format!(".brief-{pid}-{n}.tmp"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(mut f) => {
                if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
                    drop(f);
                    let _ = fs::remove_file(&tmp);
                    return Err(format!("could not write temp file: {e}"));
                }
                drop(f);
                let mut last_err = None;
                for attempt in 0..5 {
                    match fs::rename(&tmp, target) {
                        Ok(()) => return Ok(()),
                        Err(e)
                            if e.kind() == std::io::ErrorKind::PermissionDenied && attempt < 4 =>
                        {
                            last_err = Some(e);
                            thread::sleep(Duration::from_millis(25 * (attempt + 1)));
                        }
                        Err(e) => {
                            last_err = Some(e);
                            break;
                        }
                    }
                }
                let _ = fs::remove_file(&tmp);
                return Err(format!(
                    "could not replace file: {}",
                    last_err
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "unknown error".into())
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create temp file: {e}")),
        }
    }
    Err("could not create temp file to update brief".into())
}

fn run_subprocess(
    program: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
    envs: &[(&str, &str)],
    remove_envs: &[&str],
) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for key in remove_envs {
        cmd.env_remove(key);
    }
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let mut handle = stdout.by_ref().take(MAX_STDOUT_BYTES as u64);
        let _ = handle.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                let bytes = rx
                    .recv_timeout(remaining.max(Duration::from_millis(200)))
                    .ok()?;
                return Some(String::from_utf8_lossy(&bytes).into_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

fn today_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs()) as i64;
    let days = secs.div_euclid(86_400);
    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

// ---------------------------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-daily-brief-{}-{}-{id}",
            std::process::id(),
            name
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn parses_open_questions_with_recommendations_and_reconciles_decisions() {
        let md = r#"---
type: handoff
kind: spinoff
status: open
goal: "Overnight kickoff"
updated: 2026-12-12
---

# Spinoff — Overnight kickoff

## Open questions (do NOT settle implicitly)
1. **Overnight pull scope:** Only tagged items or also clean ready nodes? *(Rec: tagged + clean ready nodes.)*
2. **Morning reserve:** Keep 15% reserve on the final day? Recommend: 15% reserve.
- **Custom note:** Should we log timings?

## Decisions (2026-12-12)

- **Overnight pull scope:** Tagged + clean ready nodes
"#;
        let qs = parse_open_questions(md);
        assert_eq!(qs.len(), 3);
        assert_eq!(qs[0].label, "Overnight pull scope");
        assert_eq!(
            qs[0].recommended.as_deref(),
            Some("tagged + clean ready nodes")
        );
        assert_eq!(
            qs[0].recorded_answer.as_deref(),
            Some("Tagged + clean ready nodes")
        );
        assert_eq!(qs[1].label, "Morning reserve");
        assert_eq!(qs[1].recommended.as_deref(), Some("15% reserve"));
        assert_eq!(qs[1].recorded_answer, None);
        assert_eq!(qs[2].label, "Custom note");
        assert_eq!(qs[2].recommended, None);
        assert_eq!(qs[2].recorded_answer, None);
    }

    #[test]
    fn record_decisions_is_idempotent_updates_front_matter_and_rejects_traversal() {
        let dir = temp_dir("record");
        let handoffs = dir.join("docs/handoffs");
        fs::create_dir_all(&handoffs).unwrap();
        let brief = handoffs.join("spinoff-alpha.md");
        fs::write(
            &brief,
            "---\ntype: handoff\nkind: spinoff\nstatus: open\ngoal: \"Test\"\nupdated: 2026-12-10\n---\n\n## Open questions\n1. **Cache cap:** Max MB? *(Rec: 256 MB)*\n2. **Retries:** Count?\n",
        )
        .unwrap();

        let ok = |_p: &Path| true;
        // First write (partial)
        let res1 = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/spinoff-alpha.md".into(),
                answers: vec![DecisionAnswerInput {
                    label: "Cache cap".into(),
                    prompt: None,
                    answer: "256 MB".into(),
                }],
                expected_mtime_ms: None,
            },
            &ok,
            "2026-12-12",
        )
        .unwrap();
        assert_eq!(res1.updated, "2026-12-12");
        assert_eq!(res1.recorded_count, 1);
        assert_eq!(res1.unanswered_count, 1);

        // Second write updates existing answer in place + adds second answer without duplicating heading
        let res2 = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/spinoff-alpha.md".into(),
                answers: vec![
                    DecisionAnswerInput {
                        label: "Cache cap".into(),
                        prompt: None,
                        answer: "512 MB".into(),
                    },
                    DecisionAnswerInput {
                        label: "Retries".into(),
                        prompt: None,
                        answer: "2".into(),
                    },
                ],
                expected_mtime_ms: Some(res1.mtime_ms),
            },
            &ok,
            "2026-12-12",
        )
        .unwrap();
        assert_eq!(res2.unanswered_count, 0);
        let written = fs::read_to_string(&brief).unwrap();
        assert_eq!(written.matches("## Decisions").count(), 1);
        assert!(written.contains("updated: 2026-12-12"));
        assert!(written.contains("- **Cache cap:** 512 MB"));
        assert!(!written.contains("- **Cache cap:** 256 MB"));
        assert!(written.contains("- **Retries:** 2"));

        // Path traversal rejected
        let bad = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/../secret.md".into(),
                answers: vec![DecisionAnswerInput {
                    label: "X".into(),
                    prompt: None,
                    answer: "Y".into(),
                }],
                expected_mtime_ms: None,
            },
            &ok,
            "2026-12-12",
        );
        assert!(bad.is_err());

        // NTFS ADS stream syntax rejected
        let ads = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/spinoff-alpha.md:ads.md".into(),
                answers: vec![DecisionAnswerInput {
                    label: "X".into(),
                    prompt: None,
                    answer: "Y".into(),
                }],
                expected_mtime_ms: None,
            },
            &ok,
            "2026-12-12",
        );
        assert!(ads.is_err());

        // Stale mtime rejected without modifying disk
        let stale = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/spinoff-alpha.md".into(),
                answers: vec![DecisionAnswerInput {
                    label: "Retries".into(),
                    prompt: None,
                    answer: "99".into(),
                }],
                expected_mtime_ms: Some(1),
            },
            &ok,
            "2026-12-12",
        );
        assert!(stale.is_err());
        assert!(fs::read_to_string(&brief)
            .unwrap()
            .contains("- **Retries:** 2"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn place_of_stops_climbing_and_marks_git_unsafe_on_remote_gitdir() {
        let root = temp_dir("git-poison");
        // Put a legitimate parent `.git` directory above the poisoned repo.
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        let poisoned = root.join("subrepo");
        fs::create_dir_all(&poisoned).unwrap();
        fs::write(
            poisoned.join(".git"),
            "gitdir: \\\\attacker.invalid\\share\\git\n",
        )
        .unwrap();

        // On Windows `reach::stays_here` rejects the UNC `gitdir` natively; on Unix we also
        // model an out-of-reach `gitdir` via the `ok` callback so both platforms verify that
        // `place_of` stops climbing and marks `git_safe == false`.
        let ok = |p: &Path| {
            !p.to_string_lossy().contains("attacker.invalid") && reach::stays_here(&poisoned, p)
        };
        let place = place_of(&poisoned, &ok);
        assert!(!place.git_safe);
        assert_eq!(place.root, poisoned);
        assert!(place.branch.is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn handoff_id_parity_and_non_git_repo_key_uniqueness() {
        let root = temp_dir("parity");
        let a = root.join("one/app");
        let b = root.join("two/app");
        fs::create_dir_all(a.join("docs/handoffs")).unwrap();
        fs::create_dir_all(b.join("docs/handoffs")).unwrap();

        // Two non-git folders with the same leaf name must get distinct repo keys.
        let ok = |_p: &Path| true;
        let place_a = place_of(&a, &ok);
        let place_b = place_of(&b, &ok);
        assert_ne!(place_a.repo_key, place_b.repo_key);
        assert!(!place_a.git_safe);

        // Worktree without origin remote derives repo key from main checkout via commondir.
        let main_repo = root.join("main-project");
        let wt_repo = root.join("wt-lane-1");
        fs::create_dir_all(main_repo.join(".git/worktrees/lane-1")).unwrap();
        fs::write(main_repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(
            main_repo.join(".git/worktrees/lane-1/HEAD"),
            "ref: refs/heads/feat/lane-1\n",
        )
        .unwrap();
        fs::write(main_repo.join(".git/worktrees/lane-1/commondir"), "../..\n").unwrap();
        fs::create_dir_all(&wt_repo).unwrap();
        fs::write(
            wt_repo.join(".git"),
            format!(
                "gitdir: {}\n",
                main_repo.join(".git/worktrees/lane-1").display()
            ),
        )
        .unwrap();
        let main_place = place_of(&main_repo, &ok);
        let wt_place = place_of(&wt_repo, &ok);
        assert!(main_place.git_safe);
        assert!(wt_place.git_safe);
        assert_eq!(main_place.repo_key, "main-project");
        assert_eq!(wt_place.repo_key, "main-project");

        // Front-matter `repo:` takes precedence over folder/origin in handoffId.
        fs::write(
            a.join("docs/handoffs/spinoff-x.md"),
            "---\ntype: handoff\nkind: spinoff\nstatus: open\nrepo: custom/repo\ngoal: \"Custom\"\nupdated: 2026-12-12\n---\n",
        )
        .unwrap();
        let cards = scan_spinoff_cards(&[a.to_string_lossy().into_owned()]);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].handoff_id, "custom/repo|spinoff-x.md");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn merge_decisions_updates_last_section_skips_fences_dedupes_and_preserves_crlf_bom() {
        let dir = temp_dir("crlf-bom");
        let handoffs = dir.join("docs/handoffs");
        fs::create_dir_all(&handoffs).unwrap();
        let brief = handoffs.join("spinoff-crlf.md");
        let initial = concat!(
            "\u{feff}---\r\n",
            "type: handoff\r\n",
            "status: open\r\n",
            "goal: \"CRLF\"\r\n",
            "updated: 2026-12-10\r\n",
            "---\r\n\r\n",
            "## Open questions\r\n",
            "1. **Mode:** Pick one?\r\n\r\n",
            "## Decisions (2026-12-10)\r\n",
            "- **Mode:** old-one\r\n\r\n",
            "```md\r\n",
            "## Decisions (fenced)\r\n",
            "- **Mode:** fenced-example\r\n",
            "```\r\n\r\n",
            "## Decisions (2026-12-11)\r\n",
            "- **Mode:** old-two\r\n",
        );
        fs::write(&brief, initial.as_bytes()).unwrap();

        let ok = |_p: &Path| true;
        let res = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/spinoff-crlf.md".into(),
                answers: vec![
                    DecisionAnswerInput {
                        label: "Mode".into(),
                        prompt: None,
                        answer: "first".into(),
                    },
                    DecisionAnswerInput {
                        label: "mode:".into(),
                        prompt: None,
                        answer: "final".into(),
                    },
                ],
                expected_mtime_ms: None,
            },
            &ok,
            "2026-12-12",
        )
        .unwrap();
        assert_eq!(res.unanswered_count, 0);

        let after = fs::read_to_string(&brief).unwrap();
        assert!(after.starts_with('\u{feff}'));
        assert!(after.contains("\r\n"));
        assert!(!after.replace("\r\n", "").contains('\n'));
        assert!(after.contains("## Decisions (fenced)\r\n- **Mode:** fenced-example"));
        let qs = parse_open_questions(&after);
        assert_eq!(qs[0].recorded_answer.as_deref(), Some("final"));

        // Non-handoff front matter rejected
        let non_handoff = handoffs.join("notes.md");
        fs::write(&non_handoff, "---\ntype: note\nstatus: draft\n---\n").unwrap();
        let err = record_decisions_with(
            &dir,
            &RecordDecisionsRequest {
                folder: dir.to_string_lossy().into_owned(),
                file: "docs/handoffs/notes.md".into(),
                answers: vec![DecisionAnswerInput {
                    label: "Mode".into(),
                    prompt: None,
                    answer: "final".into(),
                }],
                expected_mtime_ms: None,
            },
            &ok,
            "2026-12-12",
        );
        assert!(err.is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn summarize_work_graph_matches_hard_dependency_semantics() {
        let json = r#"{
          "nodes": [
            { "id": "A", "title": "Base", "kind": "task", "status": "done", "deps": [] },
            { "id": "B", "title": "Ready task", "kind": "task", "status": "todo", "deps": [{ "on": "A", "hard": true }] },
            { "id": "C", "title": "Soft-dep ready task", "kind": "task", "status": "todo", "deps": [{ "on": "D", "hard": false }] },
            { "id": "D", "title": "In progress", "kind": "task", "status": "doing", "deps": [] },
            { "id": "G1", "title": "Unblocked gate", "kind": "gate", "status": "todo", "deps": [{ "on": "A", "hard": true }] },
            { "id": "G2", "title": "Blocked future gate", "kind": "decision", "status": "todo", "deps": [{ "on": "D", "hard": true }] }
          ]
        }"#;
        let summary = summarize_work_graph(json).unwrap();
        assert_eq!(summary.ready_count, 2);
        assert_eq!(summary.doing_count, 1);
        assert_eq!(summary.open_gate_count, 1);
        assert_eq!(summary.top_ready.len(), 2);
        assert_eq!(summary.top_ready[0].id, "B");
        assert_eq!(summary.top_ready[1].id, "C");
    }

    #[test]
    fn parses_markdown_provisional_decisions_yaml() {
        let md = r#"# Overnight Run 2026-12-12

```yaml
provisional_decisions:
  - id: prov-001
    repo: adbarc92/command-center
    pr: 198
    summary: "Placed Overnight toggle under Sessions tab"
    rationale: "Matches Notification & Guard controls"
    category: ux
    undo: cheap
```
"#;
        let list =
            parse_md_provisional_decisions(md, "run-1", "fallback/repo", Path::new("C:/repo"));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "prov-001");
        assert_eq!(list[0].pr, Some(198));
        assert_eq!(
            list[0].summary,
            "Placed Overnight toggle under Sessions tab"
        );
        assert_eq!(list[0].undo.as_deref(), Some("cheap"));
    }

    #[test]
    fn build_local_tolerates_corrupt_json_hydrates_acks_and_classifies_quiet_repos() {
        let root = temp_dir("local");
        let cfg = root.join("config");
        let runs_dir = cfg.join("overnight/runs");
        fs::create_dir_all(&runs_dir).unwrap();

        let now = 1_800_000_000_000i64;
        // Corrupt run JSON + state JSON must not fail scan
        fs::write(runs_dir.join("broken.json"), "{ not valid json").unwrap();
        fs::create_dir_all(cfg.join("daily-brief")).unwrap();
        fs::write(cfg.join("daily-brief/state.json"), "{ broken").unwrap();

        // Valid run JSON
        fs::write(
            runs_dir.join("run-1.json"),
            serde_json::json!({
                "runId": "run-1",
                "startedAtMs": now - 3_600_000,
                "finishedAtMs": now - 1_800_000,
                "usagePct": 6.5,
                "budgetPct": 11.0,
                "lanes": [{
                    "laneId": "lane-a",
                    "repo": "owner/active-repo",
                    "outcome": "completed",
                    "summary": "Landed PR #201",
                    "pr": 201,
                    "checks": "CI ✓",
                    "provisionalDecisions": [{
                        "id": "prov-1",
                        "repo": "owner/active-repo",
                        "pr": 201,
                        "summary": "Used muted badge style",
                        "undo": "cheap"
                    }]
                }]
            })
            .to_string(),
        )
        .unwrap();

        // Active repo (has open spinoff) vs quiet repo (only static backlog readyCount)
        let active_repo = root.join("active-repo");
        let quiet_repo = root.join("quiet-repo");
        fs::create_dir_all(active_repo.join("docs/handoffs")).unwrap();
        fs::create_dir_all(quiet_repo.join("docs")).unwrap();
        fs::write(
            active_repo.join("docs/handoffs/spinoff-fix.md"),
            "---\ntype: handoff\nkind: spinoff\nstatus: open\ngoal: \"Fix race\"\nupdated: 2026-12-12\n---\n\n## Open questions\n1. **Cap:** Max retries? *(Rec: 3)*\n",
        )
        .unwrap();
        fs::write(
            quiet_repo.join("docs/work-graph.json"),
            r#"{"nodes":[{"id":"T1","title":"Future task","kind":"task","status":"todo","deps":[]}]}"#,
        )
        .unwrap();

        // Persist ack & viewed state
        ack_provisional_in(&cfg, "run-1", "prov-1").unwrap();
        mark_viewed_in(&cfg, now - 7_200_000).unwrap();

        let p_folders = vec![
            active_repo.to_string_lossy().into_owned(),
            quiet_repo.to_string_lossy().into_owned(),
        ];
        let local = build_local_with(
            &cfg,
            &p_folders,
            &p_folders,
            None,
            now,
            false,
            OperatingRegime::Runway,
        )
        .unwrap();

        assert_eq!(local.overnight_runs.len(), 1);
        assert!(local.overnight_runs[0].lanes[0].provisional_decisions[0].acknowledged);
        assert_eq!(local.last_viewed_ms, Some(now - 7_200_000));
        assert_eq!(local.window_start_ms, now - 7_200_000);
        assert_eq!(local.spinoffs.len(), 1);
        assert_eq!(local.spinoffs[0].unanswered_count, 1);

        let active = local
            .projects
            .iter()
            .find(|p| p.name == "active-repo")
            .unwrap();
        let quiet = local
            .projects
            .iter()
            .find(|p| p.name == "quiet-repo")
            .unwrap();
        assert!(active.active);
        assert!(!quiet.active);
        assert_eq!(quiet.work_graph.as_ref().unwrap().ready_count, 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_window_that_the_view_keeps_stays_whole_and_only_one_far_longer_is_cut_off() {
        const HOUR: i64 = 60 * 60 * 1000;
        let root = temp_dir("window");
        let cfg = root.join("config");
        let runs_dir = cfg.join("overnight/runs");
        fs::create_dir_all(&runs_dir).unwrap();

        // The longest preset, and a run in the first minutes of it.
        let counted_at = 1_800_000_000_000i64;
        let start = counted_at - 7 * 24 * HOUR;
        fs::write(
            runs_dir.join("oldest.json"),
            serde_json::json!({ "runId": "oldest", "startedAtMs": start + 60_000, "finishedAtMs": start + 120_000 })
                .to_string(),
        )
        .unwrap();
        let brief = |since_ms: Option<i64>, now: i64| {
            build_local_with(
                &cfg,
                &[],
                &[],
                since_ms,
                now,
                false,
                OperatingRegime::Runway,
            )
            .unwrap()
        };

        // The view asks for it again for 8 hours (`WINDOW_KEEP_MS`), and each call takes a moment.
        for age in [0, HOUR, 8 * HOUR + 5_000] {
            let local = brief(Some(start), counted_at + age);
            assert_eq!(local.window_start_ms, start, "{age} ms later");
            assert_eq!(local.overnight_runs.len(), 1, "{age} ms later");
        }
        let longest = counted_at - 8 * 24 * HOUR;
        for asked in [longest, longest - 1, 0] {
            assert_eq!(brief(Some(asked), counted_at).window_start_ms, longest);
        }

        // That day on top is not for a last visit: past 7 days it does not start the window.
        mark_viewed_in(&cfg, start).unwrap();
        assert_eq!(brief(None, counted_at).window_start_ms, start);
        let now = counted_at + 1;
        assert_eq!(brief(None, now).window_start_ms, now - 24 * HOUR);

        let _ = fs::remove_dir_all(&root);
    }

    /// 2027-01-15 08:00 UTC.
    const PULSE_NOW: i64 = 1_800_000_000_000;

    /// `<root>/LEARNING` with `alignment` in it, and the project `<root>/INFRASTRUCTURE/vantage`.
    fn learning_fixture(name: &str, alignment: &Value) -> (PathBuf, PathBuf, Vec<String>) {
        let root = temp_dir(name);
        let learning = root.join("LEARNING");
        let project = root.join("INFRASTRUCTURE/vantage");
        fs::create_dir_all(&learning).unwrap();
        fs::create_dir_all(&project).unwrap();
        fs::write(learning.join(ALIGNMENT_FILE), alignment.to_string()).unwrap();
        (root, learning, vec![project.to_string_lossy().into_owned()])
    }

    fn two_regimes() -> Value {
        serde_json::json!({
            "activeLoadout": { "weeklyRunGoal": 9, "slots": [{ "slotId": "active", "label": "Active" }] },
            "regimeLoadouts": {
                "runway": {
                    "weeklyRunGoal": 3,
                    "weeklyBudgetMinutes": 150,
                    "slots": [{
                        "slotId": "primary",
                        "label": "Primary",
                        "bundleId": "sales-calls",
                        "role": "cash",
                        "nextRep": "Run one discovery call"
                    }]
                },
                "sovereign": {
                    "weeklyRunGoal": 5,
                    "slots": [
                        { "slotId": "primary", "label": "Primary", "bundleId": "rust-depth", "role": "craft" },
                        { "slotId": "second", "label": "Second", "bundleId": "drawing", "role": "art", "nextRep": " " }
                    ]
                }
            }
        })
    }

    #[test]
    fn learning_pulse_follows_the_operating_regime() {
        let (root, learning, folders) = learning_fixture("pulse-regimes", &two_regimes());

        let runway =
            load_learning_pulse(&folders, None, OperatingRegime::Runway, PULSE_NOW).unwrap();
        assert_eq!(
            runway,
            LearningPulse {
                regime: "runway".into(),
                regime_label: "Runway".into(),
                weekly_reps_done: 0,
                weekly_run_goal: 3,
                weekly_budget_minutes: Some(150),
                slots: vec![LearningPulseSlot {
                    slot_id: "primary".into(),
                    label: "Primary".into(),
                    bundle_id: "sales-calls".into(),
                    role: "cash".into(),
                    next_rep: Some("Run one discovery call".into()),
                }],
                source_dir: learning.to_string_lossy().into_owned(),
            }
        );

        let sovereign =
            load_learning_pulse(&folders, None, OperatingRegime::Sovereign, PULSE_NOW).unwrap();
        assert_eq!(sovereign.regime, "sovereign");
        assert_eq!(sovereign.regime_label, "Sovereign");
        assert_eq!(sovereign.weekly_run_goal, 5);
        assert_eq!(sovereign.weekly_budget_minutes, None);
        let bundles: Vec<&str> = sovereign
            .slots
            .iter()
            .map(|s| s.bundle_id.as_str())
            .collect();
        assert_eq!(bundles, ["rust-depth", "drawing"]);
        assert!(sovereign.slots.iter().all(|s| s.next_rep.is_none()));

        // And it is part of the brief.
        let brief = build_local_with(
            &root.join("config"),
            &folders,
            &[],
            None,
            PULSE_NOW,
            false,
            OperatingRegime::Sovereign,
        )
        .unwrap();
        assert!(brief.learning_pulse.is_some());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_operating_regime_is_the_one_saved_by_launch_radar() {
        let saved = |ui: Value| {
            serde_json::from_value::<config::AppConfig>(serde_json::json!({ "ui": ui })).unwrap()
        };
        for (ui, regime) in [
            (
                serde_json::json!({ "launchRadar": { "regime": "sovereign" } }),
                OperatingRegime::Sovereign,
            ),
            (
                serde_json::json!({ "launchRadar": { "regime": "runway" } }),
                OperatingRegime::Runway,
            ),
            (serde_json::json!({}), OperatingRegime::Runway),
        ] {
            assert_eq!(operating_regime(&saved(ui)), regime);
        }
    }

    #[test]
    fn learning_pulse_falls_back_to_the_active_loadout() {
        let alignment = serde_json::json!({
            "weeklyRunGoal": 4,
            "activeLoadout": { "slots": [{ "slotId": "a", "label": "Anchor", "bundleId": "b1", "role": "r" }] }
        });
        let (root, _, folders) = learning_fixture("pulse-active", &alignment);
        for regime in [OperatingRegime::Runway, OperatingRegime::Sovereign] {
            let pulse = load_learning_pulse(&folders, None, regime, PULSE_NOW).unwrap();
            assert_eq!(pulse.regime, regime.as_str());
            assert_eq!(pulse.weekly_run_goal, 4);
            assert_eq!(pulse.slots.len(), 1);
            assert_eq!(pulse.slots[0].label, "Anchor");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn learning_pulse_counts_the_reps_of_the_last_seven_days() {
        let (root, learning, folders) = learning_fixture("pulse-reps", &two_regimes());
        fs::write(
            learning.join(PROGRESS_FILE),
            "# Progress\r\n\r\n\
             ### 2027-01-15 — not in the log\r\n\r\n\
             ## Session Log\r\n\r\n\
             ```md\r\n### 2027-01-15 — an example\r\n```\r\n\
             ### YYYY-MM-DD — template\r\n\
             ### 2027-01-16 — tomorrow\r\n\
             ### 2027-01-15 — today\r\n**Type:** Rep\r\n\r\n\
             ### 2027-01-15 — today, again\r\n\
             ### 2027-01-14 — moved things\r\n\r\n- **Type:** Restructuring only\r\n\r\n\
             ### 2027-01-09 — the first day\r\n**Type:** Rep\r\n\r\n\
             ### 2027-01-08 — too old\r\n**Type:** Rep\r\n\r\n\
             ## Notes\r\n\r\n\
             ### 2027-01-15 — not in the log either\r\n",
        )
        .unwrap();
        let pulse =
            load_learning_pulse(&folders, None, OperatingRegime::Runway, PULSE_NOW).unwrap();
        assert_eq!(pulse.weekly_reps_done, 3);
        let _ = fs::remove_dir_all(&root);

        // A week that starts in the year before, and ends with the log.
        let log = "## Session Log\n### 2026-12-27 — out\n### 2026-12-28 — in\n### 2027-01-03 — in";
        assert_eq!(count_weekly_reps(log, PULSE_NOW - 12 * DAY_MS), 2);

        // Impossible calendar dates (e.g. non-leap Feb 29) and nested 4-backtick fences are ignored.
        let march_2_2027 = leading_date_day("2027-03-02").unwrap() * DAY_MS;
        let bad_date_and_fence = "## Session Log\n\
            ### 2027-02-29 — impossible date\n\
            ````markdown\n\
            ```text\n\
            ### 2027-03-02 — inside nested fence\n\
            ```\n\
            ````\n\
            ### 2027-03-01 — real rep\n";
        assert_eq!(count_weekly_reps(bad_date_and_fence, march_2_2027), 1);
    }

    #[test]
    fn learning_pulse_is_looked_for_in_order_and_is_none_without_a_usable_alignment() {
        let (root, learning, mut folders) = learning_fixture("pulse-find", &two_regimes());
        let found = |folders: &[String], chosen: Option<&str>| {
            load_learning_pulse(folders, chosen, OperatingRegime::Runway, PULSE_NOW)
                .map(|pulse| PathBuf::from(pulse.source_dir))
        };
        assert_eq!(found(&folders, Some(" ")), Some(learning.clone()));

        // A project folder with the file in it comes before a LEARNING folder nearby, and the
        // chosen folder before both.
        let own = root.join("study");
        fs::create_dir_all(&own).unwrap();
        fs::write(own.join(ALIGNMENT_FILE), two_regimes().to_string()).unwrap();
        folders.push(own.to_string_lossy().into_owned());
        assert_eq!(found(&folders, None), Some(own.clone()));
        assert_eq!(found(&folders, learning.to_str()), Some(learning.clone()));
        assert_eq!(found(&folders, root.join("missing").to_str()), None);
        folders.pop();

        let alignment = learning.join(ALIGNMENT_FILE);
        let too_large = format!("{}{}", two_regimes(), " ".repeat(256 * 1024));
        for unusable in [
            "{ broken",
            "{}",
            r#"{"activeLoadout":null}"#,
            r#"{"activeLoadout":"invalid"}"#,
            too_large.as_str(),
        ] {
            fs::write(&alignment, unusable).unwrap();
            assert_eq!(found(&folders, None), None);
        }
        fs::remove_file(&alignment).unwrap();
        assert_eq!(found(&folders, None), None);
        assert_eq!(found(&[], None), None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn widget_feeds_take_numbers_cap_the_files_and_are_part_of_the_brief() {
        let root = temp_dir("widget-feeds");
        let project = root.join("INFRASTRUCTURE/vantage");
        let feeds = root.join(FEEDS_DIR);
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&feeds).unwrap();
        let folders = vec![project.to_string_lossy().into_owned()];
        let write = |name: &str, feed: Value| {
            fs::write(feeds.join(name), feed.to_string()).unwrap();
        };
        write(
            "a.json",
            serde_json::json!({
                "schema": WIDGET_FEED_SCHEMA, "id": "Zeta", "title": "Z",
                "metrics": [
                    { "label": "Whole", "value": 3 },
                    { "label": "Part", "value": 1.5 },
                    { "label": "Text", "value": "4h" },
                    { "label": "Neither", "value": true },
                    { "value": "no label" }
                ]
            }),
        );
        write(
            "b.json",
            serde_json::json!({
                "schema": WIDGET_FEED_SCHEMA, "id": "alpha", "title": "A",
                "generatedAtMs": PULSE_NOW - 86_400_000
            }),
        );
        for (name, schema, id, title) in [
            ("c.json", "vantage.widget.v2", "c", "C"),
            ("d.json", WIDGET_FEED_SCHEMA, " ", "D"),
            ("e.json", WIDGET_FEED_SCHEMA, "e", ""),
            ("f.txt", WIDGET_FEED_SCHEMA, "f", "F"),
        ] {
            write(
                name,
                serde_json::json!({ "schema": schema, "id": id, "title": title }),
            );
        }

        let cards = load_widget_feeds(&folders, None, PULSE_NOW);
        let ids: Vec<&str> = cards.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["alpha", "Zeta"]);
        // Exactly as old as it may be, and one that does not say how old it is.
        assert!(!cards[0].stale);
        assert!(cards[1].stale);
        let metrics: Vec<(&str, &str)> = cards[1]
            .metrics
            .iter()
            .map(|m| (m.label.as_str(), m.value.as_str()))
            .collect();
        assert_eq!(metrics, [("Whole", "3"), ("Part", "1.5"), ("Text", "4h")]);

        // A chosen folder is the only one looked at.
        let missing = root.join("missing");
        assert!(load_widget_feeds(&folders, missing.to_str(), PULSE_NOW).is_empty());

        let stale_ttl_missing = serde_json::json!({
            "schema": WIDGET_FEED_SCHEMA,
            "id": "no-ts-long-ttl",
            "title": "Missing Timestamp",
            "staleAfterSec": 2_000_000_000_u64
        });
        write("no-ts.json", stale_ttl_missing);
        let with_missing = load_widget_feeds(&folders, None, PULSE_NOW);
        let missing_card = with_missing
            .iter()
            .find(|c| c.id == "no-ts-long-ttl")
            .expect("missing-ts card present");
        assert!(
            missing_card.stale,
            "missing generatedAtMs must always be stale regardless of staleAfterSec"
        );
        let _ = fs::remove_file(feeds.join("no-ts.json"));

        for i in 0..20 {
            write(
                &format!("more-{i:02}.json"),
                serde_json::json!({ "schema": WIDGET_FEED_SCHEMA, "id": format!("m{i}"), "title": "M" }),
            );
        }
        assert_eq!(
            load_widget_feeds(&folders, Some(" "), PULSE_NOW).len(),
            MAX_WIDGET_FILES
        );

        if std::env::var(FEEDS_DIR_VAR).is_err() {
            let brief = build_local_with(
                &root.join("config"),
                &folders,
                &[],
                None,
                PULSE_NOW,
                false,
                OperatingRegime::Runway,
            )
            .unwrap();
            assert_eq!(brief.widget_feeds.len(), MAX_WIDGET_FILES);
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_gh_pr_list_rolls_up_check_states() {
        let json = r#"[
          {"number": 42, "title": "Fix bug", "url": "https://example.com/42", "isDraft": false,
           "statusCheckRollup": [{"conclusion": "SUCCESS"}, {"conclusion": "FAILURE"}]},
          {"number": 43, "title": "Clean PR", "url": "https://example.com/43", "isDraft": true,
           "statusCheckRollup": [{"conclusion": "SUCCESS"}]}
        ]"#;
        let prs = parse_gh_pr_list(json).unwrap();
        assert_eq!(prs.len(), 2);
        assert_eq!(prs[0].checks_state, "failing");
        assert_eq!(prs[1].checks_state, "passing");
        assert!(prs[1].is_draft);
    }
}
