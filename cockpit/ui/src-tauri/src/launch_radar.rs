//! Launch Radar: how far each project is from launch, and what to do next.
//!
//! A scan reads local files and runs `git status`, nothing else. Only `launch_radar_refresh_prs`
//! reaches the network, through `gh pr list`. Portfolio files and git results are cached.
//! Burn is recomputed from the local worker ledger on each scan.

use crate::reach::{lexical, stays_here};
use crate::workers::admission::OperatingRegime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, PoisonError};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Manager;

const CACHE_VERSION: u32 = 1;
const MAX_TASK_BYTES: u64 = 256 * 1024;
const MAX_GRAPH_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LEDGER_BYTES: u64 = 16 * 1024 * 1024;
const MAX_STDOUT_BYTES: u64 = 512 * 1024;
const MAX_FILES_PER_DIR: usize = 1000;
const MAX_THREADS: usize = 4;
const MAX_OPEN_DESK_P1: usize = 10;
const GIT_CACHE_TTL_MS: i64 = 15_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(2);
const GH_TIMEOUT: Duration = Duration::from_secs(5);
const UNCLASSIFIED: &str = "unclassified";
const CLOSED: [&str; 6] = [
    "done",
    "closed",
    "dropped",
    "archived",
    "cancelled",
    "applied",
];
const QUARANTINED_CLASSES: [&str; 4] = ["low-burn", "paused", "archived", "retired"];
const DEFAULT_WEIGHTS: [(&str, f64); 8] = [
    ("P1", 45.0),
    ("P2", 25.0),
    ("P3", 16.0),
    ("P4", 14.0),
    ("force-multiplier", 12.0),
    ("runway-bridge", 10.0),
    ("internal", 8.0),
    ("low-burn", 3.0),
];

/// Declares structs that share the IPC derives.
macro_rules! records {
    ($($(#[$meta:meta])* pub struct $name:ident { $($(#[$fm:meta])* $field:ident: $ty:ty,)* })*) => {
        $(
            $(#[$meta])*
            #[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
            #[serde(rename_all = "camelCase")]
            pub struct $name { $($(#[$fm])* pub $field: $ty,)* }
        )*
    };
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchRadarSnapshot {
    pub regime: String,
    pub total_burn_tokens: u64,
    pub total_burn_usd: f64,
    pub configured: bool,
    pub pillars_path: Option<String>,
    pub docs_hub_dir: Option<String>,
    pub generated_at_ms: i64,
    pub elapsed_ms: u64,
    pub cache_stats: RadarCacheStats,
    pub weights: BTreeMap<String, f64>,
    pub backpressure: BackpressureStatus,
    pub pr_cache_updated_at_ms: Option<i64>,
    pub projects: Vec<RadarProject>,
    pub queue: Vec<RadarQueueItem>,
    pub warnings: Vec<String>,
}

impl Default for LaunchRadarSnapshot {
    fn default() -> Self {
        Self {
            regime: OperatingRegime::default().as_str().to_owned(),
            total_burn_tokens: 0,
            total_burn_usd: 0.0,
            configured: false,
            pillars_path: None,
            docs_hub_dir: None,
            generated_at_ms: 0,
            elapsed_ms: 0,
            cache_stats: RadarCacheStats::default(),
            weights: BTreeMap::new(),
            backpressure: BackpressureStatus::default(),
            pr_cache_updated_at_ms: None,
            projects: Vec::new(),
            queue: Vec::new(),
            warnings: Vec::new(),
        }
    }
}

records! {
    pub struct RadarCacheStats {
        hits: usize,
        misses: usize,
        git_skipped: usize,
        git_ran: usize,
    }

    pub struct BackpressureStatus {
        max_open_desk_p1: usize,
        open_desk_p1: usize,
        throttled: bool,
        quarantined_repos: usize,
        quarantined_items: usize,
    }

    pub struct RadarPr {
        number: u64,
        title: String,
        url: String,
        is_draft: bool,
        checks_state: String,
        head_ref_name: String,
    }

    pub struct RadarBlocker {
        kind: String,
        id: String,
        title: String,
        source_path: Option<String>,
    }

    pub struct RadarProject {
        #[serde(default)]
        burn_tokens: u64,
        #[serde(default)]
        burn_usd: f64,
        #[serde(default)]
        burn_runs: usize,
        repo_key: String,
        name: String,
        path: String,
        exists: bool,
        pillar_class: String,
        weight: f64,
        program: Option<String>,
        freeze: Option<String>,
        quarantined: bool,
        launch_readiness_pct: Option<u8>,
        done_nodes: usize,
        total_nodes: usize,
        doing_nodes: usize,
        ready_nodes: usize,
        open_gates: usize,
        distance_to_launch: usize,
        branch: Option<String>,
        ahead: usize,
        behind: usize,
        dirty_count: usize,
        untracked_count: usize,
        staged_count: usize,
        git_error: Option<String>,
        open_prs: Vec<RadarPr>,
        pr_error: Option<String>,
        open_desk_count: usize,
        open_remote_count: usize,
        open_overnight_count: usize,
        next_blocker: RadarBlocker,
        leverage_score: f64,
    }

    pub struct RadarQueueItem {
        id: String,
        source: String,
        title: String,
        repo_key: String,
        folder: Option<String>,
        pillar_class: String,
        weight: f64,
        status: String,
        kind: String,
        gates: Vec<String>,
        est_min: Option<u32>,
        priority: Option<String>,
        quarantined: bool,
        leverage_score: f64,
        source_path: Option<String>,
        url: Option<String>,
        summary: Option<String>,
    }

    pub struct ScanOptions {
        #[serde(default)]
        ledger_path: Option<PathBuf>,
        #[serde(default)]
        regime: Option<String>,
        pillars_path: Option<PathBuf>,
        docs_hub_dir: Option<PathBuf>,
        pr_cache_path: Option<PathBuf>,
        force: bool,
        now_ms: i64,
    }

    pub struct LaunchRadarCache {
        version: u32,
        pillars: BTreeMap<String, Cached<Pillars>>,
        graphs: BTreeMap<String, Cached<Graph>>,
        tasks: BTreeMap<String, Cached<Task>>,
        git: BTreeMap<String, GitEntry>,
        /// Kept in its own file, which wins over this copy.
        #[serde(skip)]
        prs: PrCache,
    }

    pub struct PrCache {
        updated_at_ms: Option<i64>,
        repos: BTreeMap<String, PrEntry>,
    }

    pub struct PrEntry {
        prs: Vec<RadarPr>,
        error: Option<String>,
    }

    pub struct Stamp {
        mtime_ms: i64,
        size: u64,
    }

    pub struct Pillars {
        weights: BTreeMap<String, f64>,
        excluded: Vec<String>,
        repos: Vec<Repo>,
    }

    pub struct Repo {
        key: String,
        path: Option<String>,
        name: Option<String>,
        class: String,
        weight: f64,
        program: Option<String>,
        freeze: Option<String>,
        aliases: Vec<String>,
    }

    pub struct Graph {
        done: usize,
        total: usize,
        doing: usize,
        ready: usize,
        standalone_open_gates: usize,
        gates: Vec<Task>,
        next: Vec<Task>,
    }

    /// A docs-hub task, or a node of a work graph.
    pub struct Task {
        id: Option<String>,
        title: Option<String>,
        repo: Option<String>,
        folder: Option<String>,
        status: String,
        gates: Vec<String>,
        est_min: Option<u32>,
        priority: Option<String>,
        class: Option<String>,
        url: Option<String>,
        summary: Option<String>,
        held: bool,
    }

    pub struct GitEntry {
        fingerprint: String,
        #[serde(default)]
        checked_at_ms: i64,
        branch: Option<String>,
        ahead: usize,
        behind: usize,
        dirty: usize,
        untracked: usize,
        staged: usize,
        error: Option<String>,
    }
}

/// A parsed file, or why it could not be parsed, and what the file looked like then.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cached<T> {
    pub stamp: Stamp,
    pub value: Result<T, String>,
}

#[derive(Default)]
pub struct LaunchRadarState(pub std::sync::Mutex<LaunchRadarCache>);

impl ScanOptions {
    fn operating_regime(&self) -> OperatingRegime {
        OperatingRegime::from_str_lossy(self.regime.as_deref().unwrap_or_default())
    }
}

// ---- Commands ----

#[tauri::command]
pub async fn launch_radar_scan(
    app: tauri::AppHandle,
    state: tauri::State<'_, LaunchRadarState>,
    pillars_path: Option<String>,
    docs_hub_dir: Option<String>,
    force: Option<bool>,
    regime: Option<String>,
) -> Result<LaunchRadarSnapshot, String> {
    let (dir, mut opts) = options(&app, pillars_path, docs_hub_dir, regime)?;
    opts.force = force.unwrap_or(false);
    run_job(&state, dir, move |cache| scan_with(cache, &opts)).await
}

#[tauri::command]
pub async fn launch_radar_refresh_prs(
    app: tauri::AppHandle,
    state: tauri::State<'_, LaunchRadarState>,
    pillars_path: Option<String>,
    docs_hub_dir: Option<String>,
    regime: Option<String>,
) -> Result<LaunchRadarSnapshot, String> {
    let (dir, opts) = options(&app, pillars_path, docs_hub_dir, regime)?;
    run_job(&state, dir, move |cache| {
        refresh_prs_with(cache, &opts, gh_pr_list)
    })
    .await
}

fn detect_sibling_paths(roots: &[PathBuf]) -> (Option<PathBuf>, Option<PathBuf>) {
    let mut pillars = None;
    let mut docs_hub = None;
    for root in roots {
        if pillars.is_none() {
            let candidate = root.join("NEXUS").join("portfolio").join("pillars.json");
            if guard(&candidate).is_ok() && stamp_of(&candidate).is_some() {
                pillars = Some(candidate);
            }
        }
        if docs_hub.is_none() {
            let candidate = root.join("docs-hub");
            if guard(&candidate).is_ok() && candidate.is_dir() {
                docs_hub = Some(candidate);
            }
        }
        if pillars.is_some() && docs_hub.is_some() {
            break;
        }
    }
    (pillars, docs_hub)
}

fn sibling_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !roots.contains(&p) {
            roots.push(p);
        }
    };
    for seed in [std::env::current_dir().ok(), std::env::current_exe().ok()]
        .into_iter()
        .flatten()
    {
        for anc in seed.ancestors().take(6) {
            push_unique(anc.to_path_buf());
            let major = anc.join("MajorProjects");
            if guard(&major).is_ok() && major.is_dir() {
                push_unique(major);
            }
        }
    }
    roots
}

fn options(
    app: &tauri::AppHandle,
    pillars_path: Option<String>,
    docs_hub_dir: Option<String>,
    regime: Option<String>,
) -> Result<(PathBuf, ScanOptions), String> {
    let setting = |param: Option<String>, var: &str| {
        param
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var(var).ok().filter(|s| !s.trim().is_empty()))
            .map(|s| PathBuf::from(s.trim()))
    };
    let mut pillars_path = setting(pillars_path, "VANTAGE_PILLARS_PATH");
    let mut docs_hub_dir = setting(docs_hub_dir, "VANTAGE_DOCS_HUB_DIR");
    if pillars_path.is_none() && docs_hub_dir.is_none() {
        let (detected_pillars, detected_docs) = detect_sibling_paths(&sibling_search_roots());
        pillars_path = detected_pillars;
        docs_hub_dir = detected_docs;
    }
    let config = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let dir = config.join("launch-radar");
    let now = std::time::SystemTime::now();
    let opts = ScanOptions {
        pillars_path,
        docs_hub_dir,
        pr_cache_path: Some(dir.join("pr-cache.json")),
        ledger_path: None,
        regime,
        force: false,
        now_ms: epoch_ms(now),
    };
    Ok((dir, opts))
}

/// Runs `job` off the async threads on a copy of the cache, so a slow job never holds the lock.
async fn run_job(
    state: &LaunchRadarState,
    dir: PathBuf,
    job: impl FnOnce(&mut LaunchRadarCache) -> LaunchRadarSnapshot + Send + 'static,
) -> Result<LaunchRadarSnapshot, String> {
    let mut cache = state
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let (snapshot, cache) = tauri::async_runtime::spawn_blocking(move || {
        let file = dir.join("cache.json");
        if cache.version != CACHE_VERSION {
            cache = load_cache(&file);
        }
        let before = cache.clone();
        let mut snapshot = job(&mut cache);
        if cache != before {
            if let Err(e) = save_cache(&file, &cache) {
                snapshot.warnings.push(e);
            }
        }
        (snapshot, cache)
    })
    .await
    .map_err(|e| e.to_string())?;
    *state.0.lock().unwrap_or_else(PoisonError::into_inner) = cache;
    Ok(snapshot)
}

// ---- Cache files ----

/// The saved cache, or an empty one when it is missing, corrupt or from another version.
pub fn load_cache(path: &Path) -> LaunchRadarCache {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<LaunchRadarCache>(&text).ok())
        .filter(|cache| cache.version == CACHE_VERSION)
        .unwrap_or_default()
}

pub fn save_cache(path: &Path, cache: &LaunchRadarCache) -> Result<(), String> {
    write_json(path, cache)
}

/// Writes next to `path` and renames, so a reader never sees half a file.
fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(fail)?;
    }
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("{}-{serial}.tmp", std::process::id()));
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text)
        .and_then(|()| std::fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            fail(e)
        })
}

// ---- Reading files ----

fn epoch_ms(time: std::time::SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Refuses a path that leads to another computer. An empty home has no share of its own to allow.
fn guard(path: &Path) -> Result<(), String> {
    if stays_here(Path::new(""), path) {
        Ok(())
    } else {
        Err(format!("{}: refused, not on this computer", path.display()))
    }
}

/// None for anything but a plain file. Callers guard the path first.
fn stamp_of(path: &Path) -> Option<Stamp> {
    let meta = std::fs::symlink_metadata(path)
        .ok()
        .filter(|m| m.is_file())?;
    Some(Stamp {
        mtime_ms: meta.modified().map_or(0, epoch_ms),
        size: meta.len(),
    })
}

fn read_text(path: &Path, max: u64) -> Result<String, String> {
    guard(path)?;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(max + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() as u64 > max {
        return Err(format!(
            "{}: over {} KiB, skipped",
            path.display(),
            max / 1024
        ));
    }
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// The parsed file at `path`, from `old` when it has not changed. None when there is no file.
/// Carrying only what is read over to `new` drops entries for files that are gone.
fn read_cached<T: Clone>(
    old: &BTreeMap<String, Cached<T>>,
    new: &mut BTreeMap<String, Cached<T>>,
    path: &Path,
    max: u64,
    force: bool,
    stats: &mut RadarCacheStats,
    parse: fn(&Value) -> Result<T, String>,
) -> Option<Result<T, String>> {
    if let Err(e) = guard(path) {
        return Some(Err(e));
    }
    let stamp = stamp_of(path)?;
    let key = path.to_string_lossy().into_owned();
    let entry = match old.get(&key).filter(|c| !force && c.stamp == stamp) {
        Some(hit) => {
            stats.hits += 1;
            hit.clone()
        }
        None => {
            stats.misses += 1;
            let value = read_text(path, max).and_then(|text| {
                serde_json::from_str::<Value>(&text)
                    .map_err(|e| e.to_string())
                    .and_then(|json| parse(&json))
                    .map_err(|e| format!("{}: {e}", path.display()))
            });
            Cached { stamp, value }
        }
    };
    let value = entry.value.clone();
    new.insert(key, entry);
    Some(value)
}

// ---- Parsing ----

fn norm(s: &str) -> String {
    s.trim().to_lowercase().replace(['_', ' '], "-")
}

fn is_closed(status: &str) -> bool {
    CLOSED.contains(&norm(status).as_str())
}

fn is_held(text: &str) -> bool {
    let text = text.to_lowercase();
    text.contains("post-10k") || text.contains("quarantine")
}

fn plain(v: &Value) -> Option<String> {
    match v {
        Value::Null | Value::Bool(false) => None,
        Value::String(s) => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
        other => Some(other.to_string()),
    }
}

fn text(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| v.get(k).and_then(plain))
}

fn list(v: &Value, keys: &[&str]) -> Vec<String> {
    match keys.iter().find_map(|k| v.get(k)) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| text(i, &["id", "title"]).or_else(|| plain(i)))
            .collect(),
        Some(one) => plain(one).into_iter().collect(),
        None => Vec::new(),
    }
}

/// The members of an array, or of an object with their keys.
fn members(v: Option<&Value>) -> Vec<(Option<&str>, &Value)> {
    match v {
        Some(Value::Array(items)) => items.iter().map(|i| (None, i)).collect(),
        Some(Value::Object(map)) => map.iter().map(|(k, i)| (Some(k.as_str()), i)).collect(),
        _ => Vec::new(),
    }
}

/// `key` at the top of a document, or one level down.
fn find<'a>(root: &'a Value, key: &str) -> Option<&'a Value> {
    root.get(key)
        .or_else(|| root.as_object()?.values().find_map(|v| v.get(key)))
}

fn default_weights() -> BTreeMap<String, f64> {
    DEFAULT_WEIGHTS
        .iter()
        .map(|(k, w)| (k.to_string(), *w))
        .collect()
}

/// The weight of a class, or of the pillar it starts with: `P1-growth` weighs what `P1` does.
fn weight_of(weights: &BTreeMap<String, f64>, class: &str) -> Option<f64> {
    let class = norm(class);
    let get = |name: &str| {
        weights
            .iter()
            .find(|(k, _)| norm(k) == name)
            .map(|(_, w)| *w)
    };
    get(&class).or_else(|| get(class.split(['-', ':']).next()?))
}

fn parse_pillars(root: &Value) -> Result<Pillars, String> {
    let mut weights = default_weights();
    for key in ["weights", "class_weights", "classes"] {
        for (class, v) in members(find(root, key)) {
            let weight = v.as_f64().or_else(|| v.get("weight")?.as_f64());
            if let (Some(class), Some(weight)) = (class, weight) {
                weights.retain(|k, _| norm(k) != norm(class));
                weights.insert(class.to_string(), weight);
            }
        }
    }
    let excluded = members(find(root, "excluded_classes"))
        .into_iter()
        .filter_map(|(_, v)| v.as_str().map(norm))
        .collect();
    let found = ["repos", "repositories", "projects", "pillars"]
        .iter()
        .find_map(|k| root.get(k))
        .ok_or("no `repos` in it")?;
    let mut repos = Vec::new();
    for (key, v) in members(Some(found)) {
        let named = || text(v, &["repo_key", "key", "repo", "id", "name"]);
        let Some(key) = key.map(str::to_string).or_else(named) else {
            continue;
        };
        let class = text(v, &["pillar_class", "class", "pillar"])
            .or_else(|| v.as_str().map(str::to_string))
            .unwrap_or_else(|| UNCLASSIFIED.to_string());
        repos.push(Repo {
            key,
            path: text(v, &["path", "local_path"]),
            name: text(v, &["name", "title"]),
            weight: v
                .get("weight")
                .and_then(Value::as_f64)
                .or_else(|| weight_of(&weights, &class))
                .unwrap_or(0.0),
            class,
            program: text(v, &["program"]),
            freeze: text(v, &["freeze"]),
            aliases: list(v, &["aliases"]),
        });
    }
    Ok(Pillars {
        weights,
        excluded,
        repos,
    })
}

fn parse_task(v: &Value) -> Result<Task, String> {
    if !v.is_object() {
        return Err("not a JSON object".to_string());
    }
    let est = ["est_min", "estMin"]
        .iter()
        .find_map(|k| v.get(k)?.as_f64());
    Ok(Task {
        id: text(v, &["id"]),
        title: text(v, &["title", "name"]),
        repo: text(v, &["repo", "repo_key"]),
        folder: text(v, &["folder"]),
        status: text(v, &["status", "state"]).unwrap_or_else(|| "open".to_string()),
        gates: list(v, &["gates"]),
        est_min: est.map(|n| n.round() as u32),
        priority: text(v, &["priority"]),
        class: text(v, &["pillar_class", "pillar", "class"]),
        url: text(v, &["url"]),
        summary: text(v, &["summary", "description"]),
        held: ["block", "queue", "notes"]
            .iter()
            .any(|k| text(v, &[*k]).is_some_and(|t| is_held(&t))),
    })
}

fn parse_graph(root: &Value) -> Result<Graph, String> {
    let nodes = root.get("nodes").ok_or("no `nodes` in it")?;
    let parse = |(key, v): (Option<&str>, &Value)| {
        let mut task = parse_task(v).unwrap_or_else(|_| Task {
            id: plain(v),
            status: "open".to_string(),
            ..Task::default()
        });
        task.id = task.id.or_else(|| key.map(str::to_string));
        task
    };
    let nodes: Vec<(Task, &Value)> = members(Some(nodes))
        .into_iter()
        .map(|m| (parse(m), m.1))
        .collect();
    let passed = |t: &Task| {
        is_closed(&t.status) || ["passed", "approved"].contains(&norm(&t.status).as_str())
    };
    let settled = |id: &String| {
        nodes
            .iter()
            .any(|(t, _)| t.id.as_ref() == Some(id) && passed(t))
    };
    let mut graph = Graph::default();
    for (task, v) in &nodes {
        let status = norm(&task.status);
        if ["dropped", "archived", "cancelled"].contains(&status.as_str()) {
            continue;
        }
        graph.total += 1;
        let is_gate = text(v, &["kind", "type"]).is_some_and(|k| norm(&k) == "gate");
        if is_closed(&status) || (is_gate && passed(task)) {
            graph.done += 1;
        } else if is_gate {
            graph.gates.push(task.clone());
        } else if ["doing", "in-progress", "active", "wip"].contains(&status.as_str()) {
            graph.doing += 1;
            graph.next.push(task.clone());
        } else if status == "ready"
            || (["open", "todo", "pending"].contains(&status.as_str())
                && list(v, &["deps", "depends_on", "needs"])
                    .iter()
                    .all(settled))
        {
            graph.ready += 1;
            graph.next.push(task.clone());
        }
    }
    for gate in members(root.get("gates")).into_iter().map(parse) {
        let known = nodes.iter().any(|(t, _)| t.id.is_some() && t.id == gate.id);
        if !known && !passed(&gate) {
            graph.standalone_open_gates += 1;
            graph.gates.push(gate);
        }
    }
    Ok(graph)
}

/// The project a task names: by key or alias, else by a bare name only one project has.
fn match_repo(repos: &[Repo], name: &str) -> Option<usize> {
    let name = name.trim().to_lowercase();
    let same = |s: &String| s.trim().to_lowercase() == name;
    if let Some(i) = repos
        .iter()
        .position(|r| same(&r.key) || r.aliases.iter().any(same))
    {
        return Some(i);
    }
    let base = |s: &str| s.rsplit('/').next().unwrap_or_default().to_lowercase();
    // `other/app` is not `acme/app`: only a name without an owner is matched by its last part.
    let mut hits = repos.iter().enumerate().filter(|(_, r)| {
        base(&r.key) == base(&name) && !(name.contains('/') && r.key.contains('/'))
    });
    let (first, _) = hits.next()?;
    hits.next().is_none().then_some(first)
}

// ---- Processes ----

/// Terminates `child` and any descendants it spawned.
fn kill_process_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(unix)]
    {
        if let Ok(pgid) = i32::try_from(pid) {
            unsafe {
                let _ = libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// What `cmd` printed, unless it fails, prints too much or takes longer than `timeout`.
fn run_capped(cmd: &mut Command, what: &str, timeout: Duration) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let deadline = Instant::now() + timeout;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("{what}: {e}"))?;
    let (tx, rx) = mpsc::channel();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let read = out.take(MAX_STDOUT_BYTES + 1).read_to_end(&mut bytes);
            let _ = tx.send(read.map(|_| bytes));
        });
    }
    let result = match rx.recv_timeout(timeout) {
        Ok(Ok(bytes)) if bytes.len() as u64 > MAX_STDOUT_BYTES => Err(format!(
            "{what}: printed over {} KiB",
            MAX_STDOUT_BYTES / 1024
        )),
        Ok(Ok(bytes)) => loop {
            match child.try_wait() {
                Ok(Some(s)) if s.success() => {
                    break Ok(String::from_utf8_lossy(&bytes).into_owned())
                }
                Ok(Some(s)) => break Err(format!("{what}: failed ({s})")),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ok(None) => break Err(format!("{what}: timed out")),
                Err(e) => break Err(format!("{what}: {e}")),
            }
        },
        Ok(Err(e)) => Err(format!("{what}: {e}")),
        Err(_) => Err(format!("{what}: timed out")),
    };
    if result.is_err() {
        kill_process_tree(&mut child);
    }
    result
}

/// `f` of each item, in order, on at most `MAX_THREADS` threads.
fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let work = || {
        let mut out = Vec::new();
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(i) else {
                return out;
            };
            out.push((i, f(item)));
        }
    };
    let mut done: Vec<(usize, R)> = std::thread::scope(|s| {
        let threads: Vec<_> = (0..MAX_THREADS.min(items.len()))
            .map(|_| s.spawn(work))
            .collect();
        threads
            .into_iter()
            .flat_map(|t| t.join().expect("radar worker panicked"))
            .collect()
    });
    done.sort_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, r)| r).collect()
}

/// Changes when HEAD, the index, packed refs or the checked-out branch do.
fn git_fingerprint(repo: &Path) -> Result<String, String> {
    const SMALL: u64 = 4096;
    let dot = repo.join(".git");
    guard(&dot)?;
    let meta = std::fs::metadata(&dot).map_err(|_| "not a git repository".to_string())?;
    let git_dir = if meta.is_dir() {
        dot
    } else {
        let link = read_text(&dot, SMALL)?;
        let target = link
            .trim()
            .strip_prefix("gitdir:")
            .ok_or("unreadable .git file")?;
        lexical(&repo.join(target.trim()))
    };
    guard(&git_dir)?;
    // A linked worktree keeps its branches in the main repository.
    let common = if stamp_of(&git_dir.join("commondir")).is_some() {
        lexical(&git_dir.join(read_text(&git_dir.join("commondir"), SMALL)?.trim()))
    } else {
        git_dir.clone()
    };
    guard(&common)?;
    let head = read_text(&git_dir.join("HEAD"), SMALL)?;
    let mut files = vec![
        git_dir.join("HEAD"),
        git_dir.join("index"),
        git_dir.join("FETCH_HEAD"),
        common.join("config"),
        common.join("packed-refs"),
    ];
    let remotes_dir = common.join("refs").join("remotes");
    if guard(&remotes_dir).is_ok()
        && std::fs::symlink_metadata(&remotes_dir).is_ok_and(|m| m.is_dir())
    {
        if let Ok(entries) = std::fs::read_dir(&remotes_dir) {
            for remote in entries.flatten().take(8) {
                let rpath = remote.path();
                if guard(&rpath).is_ok()
                    && std::fs::symlink_metadata(&rpath).is_ok_and(|m| m.is_dir())
                {
                    if let Ok(refs) = std::fs::read_dir(&rpath) {
                        for r in refs.flatten().take(16) {
                            let ref_path = r.path();
                            if guard(&ref_path).is_ok()
                                && std::fs::symlink_metadata(&ref_path).is_ok_and(|m| m.is_file())
                            {
                                files.push(ref_path);
                            }
                        }
                    }
                }
            }
        }
    }
    let mut tip = String::new();
    if let Some(name) = head.trim().strip_prefix("ref:") {
        let file = lexical(&common.join(name.trim()));
        if file.starts_with(&common) {
            tip = read_text(&file, SMALL).unwrap_or_default();
            files.push(file);
        }
    }
    let mut print = format!("{}|{}", head.trim(), tip.trim());
    for file in files {
        guard(&file)?;
        let s = stamp_of(&file).unwrap_or_default();
        print.push_str(&format!("|{}:{}", s.mtime_ms, s.size));
    }
    Ok(print)
}

fn parse_status(out: &str) -> GitEntry {
    let mut git = GitEntry::default();
    for line in out.lines() {
        if let Some(branch) = line.strip_prefix("# branch.head ") {
            git.branch = Some(branch.to_string());
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            let mut counts = ab
                .split(' ')
                .map(|n| n.trim_start_matches(['+', '-']).parse().unwrap_or(0));
            git.ahead = counts.next().unwrap_or(0);
            git.behind = counts.next().unwrap_or(0);
        } else if line.starts_with("? ") {
            git.untracked += 1;
        } else if line.starts_with(['1', '2', 'u']) {
            git.dirty += 1;
            let in_index = line.as_bytes().get(2) != Some(&b'.');
            git.staged += usize::from(in_index && !line.starts_with('u'));
        }
    }
    git
}

/// The state of `repo`, and whether git had to run for it.
fn git_state(repo: &Path, old: Option<&GitEntry>, force: bool, now_ms: i64) -> (GitEntry, bool) {
    let failed = |error| GitEntry {
        error: Some(error),
        ..GitEntry::default()
    };
    let fingerprint = match git_fingerprint(repo) {
        Ok(f) => f,
        Err(e) => return (failed(e), false),
    };
    if let Some(hit) = old.filter(|o| {
        !force
            && o.fingerprint == fingerprint
            && now_ms >= o.checked_at_ms
            && now_ms.saturating_sub(o.checked_at_ms) < GIT_CACHE_TTL_MS
    }) {
        return (hit.clone(), false);
    }
    let mut cmd = Command::new("git");
    // Without optional locks, status leaves the index, and so the fingerprint, as it was.
    cmd.args(["--no-optional-locks", "-c", "core.fsmonitor=false", "-C"])
        .arg(repo)
        .args([
            "status",
            "--porcelain=v2",
            "--branch",
            "--ignore-submodules=all",
        ])
        .env("GIT_TERMINAL_PROMPT", "0");
    for var in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        cmd.env_remove(var);
    }
    let git = match run_capped(&mut cmd, "git status", GIT_TIMEOUT) {
        Ok(out) => GitEntry {
            fingerprint,
            checked_at_ms: now_ms,
            ..parse_status(&out)
        },
        Err(e) => failed(e),
    };
    (git, true)
}

fn valid_repo_slug(key: &str) -> bool {
    let mut parts = key.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let ok_seg = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    ok_seg(owner) && ok_seg(repo)
}

fn gh_pr_list(repo_key: &str, dir: &Path) -> Result<Vec<RadarPr>, String> {
    let mut cmd = Command::new("gh");
    cmd.args(["pr", "list", "--state", "open", "--limit", "50"]);
    if valid_repo_slug(repo_key) {
        cmd.args(["--repo", repo_key]);
    }
    cmd.arg("--json")
        .arg("number,title,url,isDraft,headRefName,statusCheckRollup")
        .env("GH_PROMPT_DISABLED", "1")
        .env_remove("GH_REPO")
        .current_dir(dir);
    parse_prs(&run_capped(&mut cmd, "gh pr list", GH_TIMEOUT)?)
}

fn parse_prs(json: &str) -> Result<Vec<RadarPr>, String> {
    let prs: Vec<Value> = serde_json::from_str(json).map_err(|e| format!("gh pr list: {e}"))?;
    let string = |v: &Value, key: &str| text(v, &[key]).unwrap_or_default();
    Ok(prs
        .iter()
        .map(|pr| RadarPr {
            number: pr["number"].as_u64().unwrap_or(0),
            title: string(pr, "title"),
            url: string(pr, "url"),
            is_draft: pr["isDraft"].as_bool().unwrap_or(false),
            checks_state: checks_state(&pr["statusCheckRollup"]).to_string(),
            head_ref_name: string(pr, "headRefName"),
        })
        .collect())
}

/// Check runs have a `conclusion` once they complete; commit statuses only have a `state`.
fn checks_state(rollup: &Value) -> &'static str {
    let results: Vec<String> = members(Some(rollup))
        .into_iter()
        .map(|(_, c)| {
            text(c, &["conclusion", "state"])
                .unwrap_or_default()
                .to_uppercase()
        })
        .collect();
    let good = ["SUCCESS", "NEUTRAL", "SKIPPED"];
    let waiting = ["", "PENDING", "EXPECTED"];
    if results.is_empty() {
        "unknown"
    } else if results.iter().all(|r| good.contains(&r.as_str())) {
        "passing"
    } else if results
        .iter()
        .all(|r| good.contains(&r.as_str()) || waiting.contains(&r.as_str()))
    {
        "pending"
    } else {
        "failing"
    }
}

// ---- Scan ----

fn urgency_bonus(kind: &str) -> f64 {
    match kind {
        "pr-ci" => 18.0,
        "gate" => 15.0,
        "remote-decision" => 12.0,
        "desk" => 10.0,
        "overnight" => 8.0,
        "work-node" => 6.0,
        "pr" => 5.0,
        "dirty" => 4.0,
        _ => 0.0,
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn is_top_priority(priority: Option<&str>) -> bool {
    priority.is_some_and(|p| ["p0", "p1"].contains(&norm(p).as_str()))
}

fn resolve_pillars(path: &Path) -> Result<PathBuf, String> {
    guard(path)?;
    let candidates = if path.is_dir() {
        vec![
            path.join("pillars.json"),
            path.join("portfolio").join("pillars.json"),
        ]
    } else {
        vec![path.to_path_buf()]
    };
    candidates
        .into_iter()
        .find(|p| guard(p).is_ok() && p.is_file())
        .ok_or_else(|| format!("{}: no pillars.json there", path.display()))
}

/// A project with where it is on disk.
struct Site {
    repo: Repo,
    dir: PathBuf,
    refused: Option<String>,
    exists: bool,
    quarantined: bool,
}

struct Portfolio {
    file: Option<PathBuf>,
    pillars: Pillars,
    sites: Vec<Site>,
}

impl Pillars {
    fn quarantines(&self, regime: OperatingRegime, class: &str, held: bool) -> bool {
        let class = norm(class);
        match regime {
            OperatingRegime::Runway => {
                held || QUARANTINED_CLASSES.contains(&class.as_str())
                    || self.excluded.contains(&class)
            }
            OperatingRegime::Sovereign => {
                matches!(class.as_str(), "paused" | "archived" | "retired")
            }
        }
    }
}

fn load_portfolio(
    cache: &mut LaunchRadarCache,
    opts: &ScanOptions,
    stats: &mut RadarCacheStats,
    warnings: &mut Vec<String>,
) -> Portfolio {
    let old = std::mem::take(&mut cache.pillars);
    let mut file = None;
    let mut pillars = Pillars {
        weights: default_weights(),
        ..Pillars::default()
    };
    if let Some(path) = &opts.pillars_path {
        let read = resolve_pillars(path).and_then(|found| {
            let new = &mut cache.pillars;
            let value = read_cached(
                &old,
                new,
                &found,
                MAX_GRAPH_BYTES,
                opts.force,
                stats,
                parse_pillars,
            );
            file = Some(found);
            value.unwrap_or_else(|| Err("pillars.json is not a plain file".to_string()))
        });
        match read {
            Ok(p) => pillars = p,
            Err(e) => warnings.push(e),
        }
    }
    let base = file
        .as_deref()
        .and_then(Path::parent)
        .unwrap_or(Path::new(""));
    let regime = opts.operating_regime();
    let sites = pillars.repos.iter().map(|repo| {
        let dir = repo
            .path
            .as_ref()
            .map(|p| lexical(&base.join(p)))
            .unwrap_or_default();
        let refused = guard(&dir).err();
        Site {
            exists: repo.path.is_some() && refused.is_none() && dir.is_dir(),
            quarantined: pillars.quarantines(
                regime,
                &repo.class,
                repo.freeze.as_deref().is_some_and(is_held),
            ),
            repo: repo.clone(),
            dir,
            refused,
        }
    });
    let sites = sites.collect();
    Portfolio {
        file,
        pillars,
        sites,
    }
}

fn load_prs(cache: &mut LaunchRadarCache, opts: &ScanOptions, warnings: &mut Vec<String>) {
    let Some(path) = opts.pr_cache_path.as_deref().filter(|p| p.exists()) else {
        return;
    };
    let read = read_text(path, MAX_GRAPH_BYTES)
        .and_then(|t| serde_json::from_str(&t).map_err(|e| format!("{}: {e}", path.display())));
    match read {
        Ok(prs) => cache.prs = prs,
        Err(e) => warnings.push(e),
    }
}

/// The task files in a folder: no dotfiles, no links.
fn task_files(dir: &Path, warnings: &mut Vec<String>) -> Vec<PathBuf> {
    if let Err(e) = guard(dir) {
        warnings.push(e);
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("json"))
        })
        .collect();
    files.sort();
    if files.len() > MAX_FILES_PER_DIR {
        let (all, dir) = (files.len(), dir.display());
        warnings.push(format!("{dir}: {all} files, only {MAX_FILES_PER_DIR} read"));
        files.truncate(MAX_FILES_PER_DIR);
    }
    files
}

/// `task` as a queue item. `site` is its project, when it has one.
fn queue_item(
    task: Task,
    (source, kind): (&str, &str),
    path: &Path,
    site: Option<&Site>,
    pillars: &Pillars,
    regime: OperatingRegime,
) -> RadarQueueItem {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let id = task.id.unwrap_or_else(|| stem.into_owned());
    let own = task
        .class
        .as_deref()
        .and_then(|c| weight_of(&pillars.weights, c));
    let class = task.class.or_else(|| site.map(|s| s.repo.class.clone()));
    let class = class.unwrap_or_else(|| UNCLASSIFIED.to_string());
    RadarQueueItem {
        title: task.title.unwrap_or_else(|| id.clone()),
        id,
        source: source.to_string(),
        repo_key: site
            .map(|s| s.repo.key.clone())
            .or(task.repo)
            .unwrap_or_default(),
        folder: task.folder,
        weight: own.or(site.map(|s| s.repo.weight)).unwrap_or(0.0),
        status: task.status,
        kind: kind.to_string(),
        gates: task.gates,
        est_min: task.est_min,
        priority: task.priority,
        quarantined: site.is_some_and(|s| s.quarantined)
            || pillars.quarantines(regime, &class, task.held),
        pillar_class: class,
        leverage_score: 0.0,
        source_path: Some(path.to_string_lossy().into_owned()),
        url: task.url,
        summary: task.summary,
    }
}

/// The most urgent thing in the way. `queue` is sorted, so the best of equals comes first.
fn next_blocker(project: &RadarProject, queue: &[RadarQueueItem]) -> RadarBlocker {
    let mut best: Option<&RadarQueueItem> = None;
    for item in queue
        .iter()
        .filter(|i| i.repo_key == project.repo_key && i.kind != "pr")
    {
        let waits = item.quarantined && !project.quarantined;
        let bar = best.map_or(0.0, |b| urgency_bonus(&b.kind));
        if !waits && urgency_bonus(&item.kind) > bar {
            best = Some(item);
        }
    }
    match best {
        Some(item) => RadarBlocker {
            kind: item.kind.clone(),
            id: item.id.clone(),
            title: item.title.clone(),
            source_path: item.source_path.clone(),
        },
        None if project.dirty_count > 0 => RadarBlocker {
            kind: "dirty".to_string(),
            id: "dirty".to_string(),
            title: format!("{} uncommitted changes", project.dirty_count),
            source_path: Some(project.path.clone()),
        },
        None => RadarBlocker {
            kind: "none".to_string(),
            ..RadarBlocker::default()
        },
    }
}

fn ledger_path(opts: &ScanOptions) -> Option<PathBuf> {
    opts.ledger_path
        .clone()
        .or_else(|| {
            ["LLM_WORKER_LEDGER_PATH", "SKOPOS_LEDGER_PATH"]
                .into_iter()
                .filter_map(std::env::var_os)
                .find(|p| !p.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| {
            let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
            Some(PathBuf::from(home).join(".local/state/llm-suite/worker-ledger.jsonl"))
        })
}

fn ledger_key(path: &str) -> String {
    let path = path.trim_end_matches(['/', '\\']).replace('\\', "/");
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

fn usage_tokens(usage: &Value) -> u64 {
    [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ]
    .iter()
    .filter_map(|key| usage[*key].as_u64())
    .reduce(u64::saturating_add)
    .or_else(|| usage["total_tokens"].as_u64())
    .unwrap_or_default()
}

fn join_burn(opts: &ScanOptions, projects: &mut [RadarProject], warnings: &mut Vec<String>) {
    let Some(path) = ledger_path(opts) else {
        return;
    };
    if projects.is_empty() || guard(&path).is_err() || stamp_of(&path).is_none() {
        return;
    }
    let ledger = match read_text(&path, MAX_LEDGER_BYTES) {
        Ok(text) => text,
        Err(error) => {
            warnings.push(error);
            return;
        }
    };
    // First match owns the run, including when one repo is nested inside another.
    let mut roots: Vec<_> = projects
        .iter()
        .enumerate()
        .map(|(i, p)| (ledger_key(&p.path), i))
        .filter(|(root, _)| !root.is_empty())
        .collect();
    roots.sort_by_key(|(root, _)| std::cmp::Reverse(root.len()));
    for line in ledger.lines() {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if row["schema"] != "llm-worker.ledger.v1" || !row["usage"].is_object() {
            continue;
        }
        let Some(cwd) = row["cwd"].as_str().map(ledger_key) else {
            continue;
        };
        let Some((_, index)) = roots.iter().find(|(root, _)| {
            cwd.strip_prefix(root.as_str()).is_some_and(|suffix| {
                let rest = suffix.strip_prefix("-wt").unwrap_or(suffix);
                rest.is_empty() || rest.starts_with('/')
            })
        }) else {
            continue;
        };
        let project = &mut projects[*index];
        let usage = &row["usage"];
        project.burn_tokens = project.burn_tokens.saturating_add(usage_tokens(usage));
        project.burn_usd += ["cost_usd", "total_cost_usd", "usd"]
            .iter()
            .find_map(|key| usage[*key].as_f64())
            .unwrap_or_default();
        project.burn_runs += 1;
    }
}

pub fn scan_with_options(opts: ScanOptions) -> LaunchRadarSnapshot {
    scan_with(&mut LaunchRadarCache::default(), &opts)
}

pub fn scan_with(cache: &mut LaunchRadarCache, opts: &ScanOptions) -> LaunchRadarSnapshot {
    let started = Instant::now();
    let regime = opts.operating_regime();
    let mut stats = RadarCacheStats::default();
    let mut warnings = Vec::new();
    cache.version = CACHE_VERSION;
    let Portfolio {
        file,
        pillars,
        sites,
    } = load_portfolio(cache, opts, &mut stats, &mut warnings);
    load_prs(cache, opts, &mut warnings);

    let old_git = std::mem::take(&mut cache.git);
    let git_states = par_map(&sites, |site| {
        let key = site.dir.to_string_lossy();
        (site.exists && !site.quarantined)
            .then(|| git_state(&site.dir, old_git.get(&*key), opts.force, opts.now_ms))
    });

    let old_graphs = std::mem::take(&mut cache.graphs);
    let mut standalone_gates = Vec::with_capacity(sites.len());
    let mut queue = Vec::new();
    let mut projects = Vec::new();
    for (site, git) in sites.iter().zip(git_states) {
        let repo = &site.repo;
        let git = match git {
            Some((git, ran)) => {
                stats.git_ran += usize::from(ran);
                stats.git_skipped += usize::from(!ran);
                if git.error.is_none() {
                    cache
                        .git
                        .insert(site.dir.to_string_lossy().into_owned(), git.clone());
                }
                git
            }
            None => {
                stats.git_skipped += usize::from(site.exists);
                GitEntry {
                    error: site.refused.clone(),
                    ..GitEntry::default()
                }
            }
        };
        let mut graph = Graph::default();
        if site.exists {
            let path = site.dir.join("docs").join("work-graph.json");
            let new = &mut cache.graphs;
            let force = opts.force;
            match read_cached(
                &old_graphs,
                new,
                &path,
                MAX_GRAPH_BYTES,
                force,
                &mut stats,
                parse_graph,
            ) {
                Some(Ok(g)) => graph = g,
                Some(Err(e)) => warnings.push(e),
                None => {}
            }
            for (tasks, kind) in [(&graph.gates, "gate"), (&graph.next, "work-node")] {
                queue.extend(tasks.iter().map(|t| {
                    queue_item(
                        t.clone(),
                        ("work-graph", kind),
                        &path,
                        Some(site),
                        &pillars,
                        regime,
                    )
                }));
            }
        }
        let prs = cache.prs.repos.get(&repo.key).cloned().unwrap_or_default();
        for pr in &prs.prs {
            let task = Task {
                id: Some(format!("{}#{}", repo.key, pr.number)),
                title: Some(pr.title.clone()),
                status: if pr.is_draft { "draft" } else { "open" }.to_string(),
                url: Some(pr.url.clone()),
                ..Task::default()
            };
            let kind = if pr.checks_state == "failing" {
                "pr-ci"
            } else {
                "pr"
            };
            let mut item = queue_item(task, ("pr", kind), &site.dir, Some(site), &pillars, regime);
            item.source_path = None;
            queue.push(item);
        }
        standalone_gates.push(graph.standalone_open_gates);
        let base = repo.key.rsplit('/').next().unwrap_or(&repo.key);
        projects.push(RadarProject {
            repo_key: repo.key.clone(),
            name: repo.name.clone().unwrap_or_else(|| base.to_string()),
            path: site.dir.to_string_lossy().into_owned(),
            exists: site.exists,
            pillar_class: repo.class.clone(),
            weight: repo.weight,
            program: repo.program.clone(),
            freeze: repo.freeze.clone(),
            quarantined: site.quarantined,
            launch_readiness_pct: (graph.done * 100)
                .checked_div(graph.total)
                .and_then(|pct| u8::try_from(pct).ok()),
            done_nodes: graph.done,
            total_nodes: graph.total,
            doing_nodes: graph.doing,
            ready_nodes: graph.ready,
            open_gates: graph.gates.len(),
            branch: git.branch,
            ahead: git.ahead,
            behind: git.behind,
            dirty_count: git.dirty,
            untracked_count: git.untracked,
            staged_count: git.staged,
            git_error: git.error,
            open_prs: prs.prs,
            pr_error: prs.error,
            ..RadarProject::default()
        });
    }

    let old_tasks = std::mem::take(&mut cache.tasks);
    if let Some(hub) = &opts.docs_hub_dir {
        if guard(hub).is_ok() && !hub.is_dir() {
            warnings.push(format!("{}: no such folder", hub.display()));
        }
        for (lane, kind) in [
            ("overnight", "overnight"),
            ("remote", "remote-decision"),
            ("desk", "desk"),
        ] {
            for path in task_files(&hub.join(lane), &mut warnings) {
                let new = &mut cache.tasks;
                let force = opts.force;
                let task = match read_cached(
                    &old_tasks,
                    new,
                    &path,
                    MAX_TASK_BYTES,
                    force,
                    &mut stats,
                    parse_task,
                ) {
                    Some(Ok(task)) if !is_closed(&task.status) => task,
                    Some(Err(e)) => {
                        warnings.push(e);
                        continue;
                    }
                    _ => continue,
                };
                let index = task
                    .repo
                    .as_deref()
                    .and_then(|r| match_repo(&pillars.repos, r));
                if let Some(i) = index {
                    let project = &mut projects[i];
                    match lane {
                        "overnight" => project.open_overnight_count += 1,
                        "remote" => project.open_remote_count += 1,
                        _ => project.open_desk_count += 1,
                    }
                }
                let site = index.map(|i| &sites[i]);
                queue.push(queue_item(
                    task,
                    (lane, kind),
                    &path,
                    site,
                    &pillars,
                    regime,
                ));
            }
        }
    }

    for item in &mut queue {
        if regime == OperatingRegime::Sovereign {
            item.leverage_score = item.weight;
            continue;
        }
        let boost = if is_top_priority(item.priority.as_deref()) {
            10.0
        } else {
            0.0
        };
        item.leverage_score = round1(item.weight + urgency_bonus(&item.kind) + boost);
    }
    queue.sort_by(|a, b| {
        b.leverage_score
            .total_cmp(&a.leverage_score)
            .then_with(|| (&a.repo_key, &a.id).cmp(&(&b.repo_key, &b.id)))
    });
    let standalone_by_repo: BTreeMap<String, usize> = sites
        .iter()
        .zip(standalone_gates)
        .map(|(s, count)| (s.repo.key.clone(), count))
        .collect();
    for p in &mut projects {
        p.next_blocker = next_blocker(p, &queue);
        let extra_gates = standalone_by_repo.get(&p.repo_key).copied().unwrap_or(0);
        p.distance_to_launch = (p.total_nodes - p.done_nodes)
            + extra_gates
            + p.open_prs.len()
            + p.open_desk_count
            + p.open_remote_count
            + p.open_overnight_count
            + usize::from(p.dirty_count > 0);
        if regime == OperatingRegime::Sovereign {
            p.leverage_score = p.weight;
            continue;
        }
        let factor = if p.next_blocker.kind == "none" {
            1.0
        } else {
            1.5
        };
        let readiness = f64::from(p.launch_readiness_pct.unwrap_or(0));
        let urgency = urgency_bonus(&p.next_blocker.kind);
        p.leverage_score = round1(p.weight * factor + readiness * 0.2 + urgency);
    }
    let suppressed = |p: &RadarProject| regime == OperatingRegime::Runway && p.quarantined;
    projects.sort_by(|a, b| {
        suppressed(a)
            .cmp(&suppressed(b))
            .then_with(|| b.leverage_score.total_cmp(&a.leverage_score))
            .then_with(|| a.repo_key.cmp(&b.repo_key))
    });

    let is_p1 = |i: &&RadarQueueItem| {
        i.source == "desk"
            && !i.quarantined
            && (norm(&i.pillar_class).starts_with("p1") || is_top_priority(i.priority.as_deref()))
    };
    let open_desk_p1 = queue.iter().filter(is_p1).count();
    join_burn(opts, &mut projects, &mut warnings);
    let shown = |p: &Path| p.to_string_lossy().into_owned();
    LaunchRadarSnapshot {
        regime: regime.as_str().to_owned(),
        total_burn_tokens: projects
            .iter()
            .fold(0_u64, |sum, p| sum.saturating_add(p.burn_tokens)),
        total_burn_usd: projects.iter().map(|p| p.burn_usd).sum(),
        configured: opts.pillars_path.is_some() || opts.docs_hub_dir.is_some(),
        pillars_path: file.as_deref().or(opts.pillars_path.as_deref()).map(shown),
        docs_hub_dir: opts.docs_hub_dir.as_deref().map(shown),
        generated_at_ms: opts.now_ms,
        elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        cache_stats: stats,
        weights: pillars.weights,
        backpressure: BackpressureStatus {
            max_open_desk_p1: MAX_OPEN_DESK_P1,
            open_desk_p1,
            throttled: open_desk_p1 > MAX_OPEN_DESK_P1,
            quarantined_repos: projects.iter().filter(|p| p.quarantined).count(),
            quarantined_items: queue.iter().filter(|i| i.quarantined).count(),
        },
        pr_cache_updated_at_ms: cache.prs.updated_at_ms,
        projects,
        queue,
        warnings,
    }
}

/// Asks `fetch_prs` (repo key, folder) about each project that is not quarantined, then scans.
/// A project it fails for keeps the pull requests it had, next to the error.
pub fn refresh_prs_with<F>(
    cache: &mut LaunchRadarCache,
    opts: &ScanOptions,
    fetch_prs: F,
) -> LaunchRadarSnapshot
where
    F: Fn(&str, &Path) -> Result<Vec<RadarPr>, String> + Sync,
{
    // The scan below reports these files again, warnings included.
    let mut ignored = Vec::new();
    let sites = load_portfolio(cache, opts, &mut RadarCacheStats::default(), &mut ignored).sites;
    load_prs(cache, opts, &mut ignored);
    let fetched = par_map(&sites, |site| {
        (site.exists && !site.quarantined).then(|| fetch_prs(&site.repo.key, &site.dir))
    });
    let mut old = std::mem::take(&mut cache.prs.repos);
    for (site, result) in sites.iter().zip(fetched) {
        let key = &site.repo.key;
        let entry = match result {
            Some(Ok(prs)) => PrEntry { prs, error: None },
            Some(Err(e)) => PrEntry {
                prs: old.remove(key).unwrap_or_default().prs,
                error: Some(e),
            },
            None => continue,
        };
        cache.prs.repos.insert(key.clone(), entry);
    }
    cache.prs.updated_at_ms = Some(opts.now_ms);
    let saved = opts
        .pr_cache_path
        .as_deref()
        .map_or(Ok(()), |p| write_json(p, &cache.prs));
    // When it could not be saved, the file is out of date: scan with what is in memory.
    let pr_cache_path = opts.pr_cache_path.clone().filter(|_| saved.is_ok());
    let mut snapshot = scan_with(
        cache,
        &ScanOptions {
            pr_cache_path,
            ..opts.clone()
        },
    );
    snapshot.warnings.extend(saved.err());
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    impl Fixture {
        fn empty() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let serial = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("launch-radar-{}-{serial}", std::process::id());
            let dir = std::env::temp_dir().join(name);
            std::fs::create_dir_all(&dir).unwrap();
            Fixture(dir)
        }

        /// Alpha (P1) with a work graph, beta (P2) and gamma (P3, frozen), and a docs hub.
        fn portfolio() -> Self {
            let f = Self::empty();
            f.write(
                "portfolio/pillars.json",
                &json!({ "repos": {
                    "acme/alpha": { "class": "P1", "path": "../alpha", "aliases": ["storefront"] },
                    "acme/beta": { "class": "P2", "path": "../beta" },
                    "acme/gamma": { "class": "P3", "path": "../gamma", "freeze": "Post-10K" },
                }}),
            );
            for repo in ["alpha", "beta", "gamma"] {
                let dir = f.0.join(repo);
                std::fs::create_dir_all(&dir).unwrap();
                let git = Command::new("git")
                    .args(["init", "-q"])
                    .current_dir(&dir)
                    .status();
                assert!(git.unwrap().success());
                std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
            }
            f.write(
                "alpha/docs/work-graph.json",
                &json!({ "nodes": [
                    { "id": "n1", "status": "done" },
                    { "id": "n2", "status": "doing" },
                    { "id": "n3", "status": "todo", "deps": ["n1"] },
                    { "id": "g1", "status": "open", "kind": "gate", "title": "Sign-off" },
                ]}),
            );
            for i in 0..11 {
                f.write(
                    &format!("hub/desk/d{i}.json"),
                    &json!({ "repo": "storefront" }),
                );
            }
            f.write(
                "hub/desk/x.json",
                &json!({ "repo": "gamma", "priority": "P1" }),
            );
            f.write(
                "hub/remote/r1.json",
                &json!({ "id": "r1", "repo": "ALPHA" }),
            );
            f.write(
                "hub/overnight/o1.json",
                &json!({ "repo": "acme/beta", "notes": "wait for POST-10K" }),
            );
            f
        }

        fn write(&self, at: &str, value: &Value) {
            let path = self.0.join(at);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, value.to_string()).unwrap();
        }

        fn opts(&self) -> ScanOptions {
            ScanOptions {
                pillars_path: Some(self.0.clone()),
                docs_hub_dir: Some(self.0.join("hub")),
                pr_cache_path: Some(self.0.join("pr-cache.json")),
                ledger_path: Some(self.0.join("worker-ledger.jsonl")),
                now_ms: 1_000,
                ..ScanOptions::default()
            }
        }
    }

    fn project<'a>(s: &'a LaunchRadarSnapshot, key: &str) -> &'a RadarProject {
        s.projects.iter().find(|p| p.repo_key == key).unwrap()
    }

    #[test]
    fn unconfigured_is_empty_and_quiet() {
        let s = scan_with(&mut LaunchRadarCache::default(), &ScanOptions::default());
        assert!(!s.configured);
        assert!(s.projects.is_empty() && s.queue.is_empty() && s.warnings.is_empty());
        assert_eq!(s.weights["P1"], 45.0);
        assert_eq!(s.backpressure.max_open_desk_p1, 10);
    }

    #[test]
    fn burn_uses_the_longest_root_and_counts_each_token_once() {
        let f = Fixture::empty();
        let mut projects = ["repo", "repo/nested"].map(|path| RadarProject {
            path: path.to_owned(),
            ..RadarProject::default()
        });
        let entry = |cwd: &str, usage: Value| {
            json!({"schema": "llm-worker.ledger.v1", "cwd": cwd, "usage": usage}).to_string()
        };
        let lines = [
            entry("repo-wt", json!({"total_tokens": 7, "usd": 0.5})),
            entry(
                "repo/nested-wt/lane",
                json!({
                    "input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 3,
                    "cache_creation_input_tokens": 4, "total_tokens": 99,
                }),
            ),
            entry(
                "repo/nested/src",
                json!({"input_tokens": 0, "total_tokens": 99}),
            ),
            entry("repo-wt-other", json!({"total_tokens": 99})),
            "partial".to_owned(),
        ];
        std::fs::write(f.0.join("worker-ledger.jsonl"), lines.join("\n")).unwrap();
        join_burn(&f.opts(), &mut projects, &mut Vec::new());
        assert_eq!((projects[0].burn_runs, projects[0].burn_tokens), (1, 7));
        assert_eq!(projects[0].burn_usd, 0.5);
        assert_eq!((projects[1].burn_runs, projects[1].burn_tokens), (2, 10));
    }

    #[test]
    fn sovereign_reuses_pillars_but_ranks_by_weight_alone() {
        let f = Fixture::empty();
        f.write(
            "pillars.json",
            &json!({
                "excluded_classes": ["low-burn"],
                "repos": {
                    "art": {"class": "low-burn", "weight": 46, "freeze": "POST-10K"},
                    "cash": {"class": "P1", "weight": 45},
                    "past": {"class": "paused"},
                }
            }),
        );
        f.write("hub/desk/a.json", &json!({"repo": "art"}));
        f.write(
            "hub/desk/b.json",
            &json!({"repo": "cash", "priority": "P1"}),
        );
        let mut opts = f.opts();
        let mut cache = LaunchRadarCache::default();
        let runway = scan_with(&mut cache, &opts);
        assert_eq!(runway.regime, "runway");
        assert!(project(&runway, "art").quarantined);
        assert_eq!(runway.queue[0].repo_key, "cash");
        opts.regime = Some("sovereign".to_owned());
        let sovereign = scan_with(&mut cache, &opts);
        assert_eq!(sovereign.projects[0].repo_key, "art");
        assert_eq!(sovereign.projects[0].leverage_score, 46.0);
        assert!(!sovereign.projects[0].quarantined);
        assert!(project(&sovereign, "past").quarantined);
        assert_eq!(sovereign.queue[0].repo_key, "art");
        assert!(!sovereign.queue[0].quarantined);
    }

    #[test]
    fn a_portfolio_is_measured_and_ranked() {
        let f = Fixture::portfolio();
        let s = scan_with(&mut LaunchRadarCache::default(), &f.opts());
        assert_eq!(s.warnings, Vec::<String>::new());
        let keys: Vec<_> = s.projects.iter().map(|p| p.repo_key.as_str()).collect();
        assert_eq!(keys, ["acme/alpha", "acme/beta", "acme/gamma"]);

        let alpha = project(&s, "acme/alpha");
        assert_eq!(alpha.launch_readiness_pct, Some(25));
        assert_eq!(
            (alpha.doing_nodes, alpha.ready_nodes, alpha.open_gates),
            (1, 1, 1)
        );
        assert_eq!((alpha.open_desk_count, alpha.open_remote_count), (11, 1));
        assert_eq!(alpha.distance_to_launch, 15);
        assert_eq!(
            (alpha.next_blocker.kind.as_str(), &*alpha.next_blocker.id),
            ("gate", "g1")
        );
        assert_eq!(alpha.leverage_score, 87.5);
        assert_eq!(alpha.branch.as_deref(), Some("main"));
        assert_eq!(alpha.untracked_count, 1);

        // Its only task is held back, so it does not block.
        let beta = project(&s, "acme/beta");
        assert_eq!(
            (beta.next_blocker.kind.as_str(), beta.leverage_score),
            ("none", 25.0)
        );
        assert_eq!(
            (beta.launch_readiness_pct, beta.distance_to_launch),
            (None, 1)
        );
        let gamma = project(&s, "acme/gamma");
        assert!(gamma.quarantined && gamma.branch.is_none());

        let b = &s.backpressure;
        assert_eq!((b.open_desk_p1, b.throttled), (11, true));
        assert_eq!((b.quarantined_repos, b.quarantined_items), (1, 2));
        assert_eq!(
            (s.queue[0].id.as_str(), s.queue[0].leverage_score),
            ("g1", 60.0)
        );
        assert_eq!((s.cache_stats.git_ran, s.cache_stats.git_skipped), (2, 1));
    }

    #[test]
    fn only_what_changed_is_read_again() {
        let f = Fixture::portfolio();
        let mut cache = LaunchRadarCache::default();
        let cold = scan_with(&mut cache, &f.opts());
        assert_eq!(cold.cache_stats.hits, 0);

        let warm = scan_with(&mut cache, &f.opts());
        assert_eq!((warm.cache_stats.misses, warm.cache_stats.git_ran), (0, 0));
        assert!(warm.cache_stats.git_skipped > 0 && warm.cache_stats.hits > 0);
        assert_eq!((&warm.projects, &warm.queue), (&cold.projects, &cold.queue));

        f.write(
            "alpha/docs/work-graph.json",
            &json!({ "nodes": [{ "status": "done" }] }),
        );
        let s = scan_with(&mut cache, &f.opts());
        assert_eq!((s.cache_stats.misses, s.cache_stats.git_ran), (1, 0));
        assert_eq!(project(&s, "acme/alpha").launch_readiness_pct, Some(100));

        std::fs::write(f.0.join("beta/.git/HEAD"), "ref: refs/heads/next\n").unwrap();
        let s = scan_with(&mut cache, &f.opts());
        assert_eq!((s.cache_stats.misses, s.cache_stats.git_ran), (0, 1));
        assert_eq!(project(&s, "acme/beta").branch.as_deref(), Some("next"));

        let s = scan_with(
            &mut cache,
            &ScanOptions {
                force: true,
                ..f.opts()
            },
        );
        assert_eq!((s.cache_stats.hits, s.cache_stats.git_ran), (0, 2));
    }

    #[test]
    fn failing_ci_blocks_and_outlives_a_failed_refresh() {
        let f = Fixture::portfolio();
        let fetch = |key: &str, _: &Path| {
            assert_ne!(key, "acme/gamma", "quarantined");
            let checks = json!([{ "status": "COMPLETED", "conclusion": "FAILURE" }]);
            let prs = json!([{ "number": 7, "title": "Fix", "statusCheckRollup": checks }]);
            if key == "acme/beta" {
                parse_prs(&prs.to_string())
            } else {
                Ok(Vec::new())
            }
        };
        refresh_prs_with(&mut LaunchRadarCache::default(), &f.opts(), fetch);

        // A new process finds them in pr-cache.json.
        let mut cache = LaunchRadarCache::default();
        let s = scan_with(&mut cache, &f.opts());
        let beta = project(&s, "acme/beta");
        assert_eq!(
            (beta.next_blocker.kind.as_str(), beta.leverage_score),
            ("pr-ci", 55.5)
        );
        assert_eq!(
            (beta.distance_to_launch, s.pr_cache_updated_at_ms),
            (2, Some(1_000))
        );

        let s = refresh_prs_with(&mut cache, &f.opts(), |_, _| Err("offline".to_string()));
        let beta = project(&s, "acme/beta");
        assert_eq!(
            (beta.open_prs.len(), beta.pr_error.as_deref()),
            (1, Some("offline"))
        );
    }

    #[test]
    fn check_results_are_summed_up() {
        assert_eq!(checks_state(&json!([])), "unknown");
        assert_eq!(
            checks_state(&json!([{ "conclusion": "SUCCESS" }])),
            "passing"
        );
        let running =
            json!([{ "conclusion": "SUCCESS" }, { "status": "QUEUED", "conclusion": "" }]);
        assert_eq!(checks_state(&running), "pending");
        assert_eq!(
            checks_state(&json!([{ "state": "PENDING" }, { "state": "ERROR" }])),
            "failing"
        );
    }

    #[test]
    fn the_cache_survives_a_restart_and_corruption() {
        let f = Fixture::portfolio();
        let mut cache = LaunchRadarCache::default();
        scan_with(&mut cache, &f.opts());
        let file = f.0.join("config/cache.json");
        save_cache(&file, &cache).unwrap();
        let mut loaded = load_cache(&file);
        assert_eq!(loaded, cache);
        assert_eq!(scan_with(&mut loaded, &f.opts()).cache_stats.git_ran, 0);

        std::fs::write(&file, "{ not json").unwrap();
        assert_eq!(load_cache(&file), LaunchRadarCache::default());
        std::fs::write(f.0.join("pr-cache.json"), "{ not json").unwrap();
        std::fs::write(f.0.join("hub/desk/d0.json"), "{ not json").unwrap();
        let s = scan_with(&mut cache, &f.opts());
        assert_eq!((s.warnings.len(), s.projects.len()), (2, 3));
    }

    #[test]
    fn closed_tasks_and_dotfiles_are_left_out() {
        let f = Fixture::empty();
        for status in CLOSED {
            let task = json!({ "status": status.to_uppercase() });
            f.write(&format!("hub/desk/{status}.json"), &task);
        }
        f.write("hub/desk/.hidden.json", &json!({}));
        f.write("hub/desk/notes.txt", &json!({}));
        f.write("hub/desk/open.json", &json!({}));
        let opts = ScanOptions {
            pillars_path: None,
            ..f.opts()
        };
        let s = scan_with(&mut LaunchRadarCache::default(), &opts);
        let ids: Vec<_> = s.queue.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, ["open"]);
    }

    #[test]
    fn a_bare_name_matches_only_when_one_project_has_it() {
        let repo = |key: &str| Repo {
            key: key.to_string(),
            ..Repo::default()
        };
        let repos = [repo("acme/alpha"), repo("acme/beta"), repo("other/beta")];
        assert_eq!(match_repo(&repos, "Alpha"), Some(0));
        assert_eq!(match_repo(&repos, "OTHER/Beta"), Some(2));
        assert_eq!(match_repo(&repos, "beta"), None);
        assert_eq!(match_repo(&repos, "other/alpha"), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_share_is_never_opened() {
        let f = Fixture::empty();
        let share = r"\\attacker.invalid\share\x";
        f.write(
            "pillars.json",
            &json!({ "repos": { "acme/alpha": { "class": "P1", "path": share } } }),
        );
        let s = scan_with(&mut LaunchRadarCache::default(), &f.opts());
        let alpha = project(&s, "acme/alpha");
        assert!(!alpha.exists && alpha.git_error.is_some());
        assert_eq!(s.cache_stats.git_ran, 0);

        let opts = ScanOptions {
            pillars_path: Some(share.into()),
            ..ScanOptions::default()
        };
        let s = scan_with(&mut LaunchRadarCache::default(), &opts);
        assert!(s.projects.is_empty() && s.warnings[0].contains("refused"));
    }

    #[test]
    fn standalone_gates_count_toward_distance_and_git_refreshes_after_ttl() {
        let f = Fixture::portfolio();
        f.write(
            "alpha/docs/work-graph.json",
            &json!({
                "nodes": [{ "id": "n1", "status": "done" }],
                "gates": [{ "id": "ext-g1", "status": "open", "title": "Legal check" }]
            }),
        );
        let mut cache = LaunchRadarCache::default();
        let first = scan_with(&mut cache, &f.opts());
        let alpha = project(&first, "acme/alpha");
        assert_eq!(alpha.launch_readiness_pct, Some(100));
        assert_eq!(alpha.open_gates, 1);
        assert!(alpha.distance_to_launch >= 1);

        // Within TTL, unchanged git metadata skips git.
        let same = scan_with(&mut cache, &f.opts());
        assert_eq!(same.cache_stats.git_ran, 0);

        // After TTL, working-tree edits are picked up even without git metadata changes.
        let later = ScanOptions {
            now_ms: 1_000 + GIT_CACHE_TTL_MS,
            ..f.opts()
        };
        let refreshed = scan_with(&mut cache, &later);
        assert!(refreshed.cache_stats.git_ran >= 2);
    }

    #[test]
    fn sibling_auto_detect_finds_local_paths_and_ignores_missing_or_remote() {
        let empty = Fixture::empty();
        assert_eq!(
            detect_sibling_paths(std::slice::from_ref(&empty.0)),
            (None, None)
        );

        let found = Fixture::empty();
        found.write("NEXUS/portfolio/pillars.json", &json!({ "repos": {} }));
        std::fs::create_dir_all(found.0.join("docs-hub")).unwrap();
        let (pillars, docs) = detect_sibling_paths(&[empty.0.clone(), found.0.clone()]);
        assert_eq!(
            pillars,
            Some(found.0.join("NEXUS").join("portfolio").join("pillars.json"))
        );
        assert_eq!(docs, Some(found.0.join("docs-hub")));

        let partial = Fixture::empty();
        std::fs::create_dir_all(partial.0.join("docs-hub")).unwrap();
        assert_eq!(
            detect_sibling_paths(std::slice::from_ref(&partial.0)),
            (None, Some(partial.0.join("docs-hub")))
        );

        #[cfg(windows)]
        {
            let remote = PathBuf::from(r"\\attacker.invalid\share");
            assert_eq!(detect_sibling_paths(&[remote]), (None, None));
        }
    }

    #[test]
    fn valid_repo_slug_filters_unsafe_keys() {
        assert!(valid_repo_slug("acme/alpha"));
        assert!(valid_repo_slug("org-1/repo_2.js"));
        assert!(!valid_repo_slug("alpha"));
        assert!(!valid_repo_slug("-bad/repo"));
        assert!(!valid_repo_slug("acme/a/b"));
    }
}
