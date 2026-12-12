//! Handoff briefs that are ready to be picked up.
//!
//! An agent that stops with work left writes a brief to `<repo>/docs/handoffs/*.md` with flat YAML
//! front matter (written by `repo-state` in claude-kit): `type: handoff`, `status: open|active|closed`,
//! `session`, `claimed_by`, `repo`, `branch`, `goal`, `superseded_by`, `updated`. The view passes
//! every folder it knows; this lists the briefs there that are open or active, one per brief however
//! many worktrees carry a copy of it.
//!
//! Nothing here fails because of one file: a brief that cannot be read, has no front matter, or
//! has a status other than those three is left out.
//!
//! The scan runs by itself, so it never reaches a computer the operator did not choose: a `.git`
//! file, a `commondir`, or a link or junction in a repository can name a share, and Windows would
//! connect to it and hand over the operator's credentials. Each path is walked first (see
//! `reach`), and one that leads to another computer than the folder's own is not read.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use crate::reach;

/// Markdown files read per folder.
pub const MAX_FILES_PER_FOLDER: usize = 200;
/// Larger files are not briefs, or not ones to read here.
pub const MAX_FILE_BYTES: u64 = 256 * 1024;
/// Folders looked at per scan.
pub const MAX_FOLDERS: usize = 400;
/// How far up from a folder its worktree's root is looked for.
const MAX_DEPTH: usize = 64;

const HANDOFFS_DIR: &str = "docs/handoffs";

/// Whether a path may be read: it stays on this computer, or on the one the folder is on.
type Reach<'a> = &'a dyn Fn(&Path) -> bool;

/// One brief that is open or active. `folder` is where to start its successor.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    /// The same for every copy of the brief: its repo and its file name.
    pub id: String,
    pub folder: String,
    /// Relative to `folder`, with forward slashes: `docs/handoffs/<name>.md`.
    pub file: String,
    pub status: String,
    pub goal: Option<String>,
    pub session: Option<String>,
    pub claimed_by: Option<String>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub updated: Option<String>,
    pub mtime_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Front matter
// ---------------------------------------------------------------------------------------------

/// Flat `key: value` lines between `---` lines at the top, read as `repo-state` reads them: quoted
/// values unquoted, a trailing ` # comment` dropped, any other line ignored. None without a block.
pub fn parse_front_matter(text: &str) -> Option<HashMap<String, String>> {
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
        if let Some((key, value)) = key_value(line) {
            data.insert(key.to_string(), parse_scalar(value));
        }
    }
    None
}

fn key_value(line: &str) -> Option<(&str, &str)> {
    let (key, rest) = line.split_once(':')?;
    let mut chars = key.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some((key, rest))
}

fn parse_scalar(raw: &str) -> String {
    let v = raw.trim();
    if v.starts_with('"') {
        if let Some(end) = closing_double_quote(v) {
            if let Ok(s) = serde_json::from_str::<String>(&v[..=end]) {
                return s;
            }
        }
    }
    if let Some(inner) = v.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = inner.chars().peekable();
        while let Some(c) = chars.next() {
            if c != '\'' {
                out.push(c);
            } else if chars.peek() == Some(&'\'') {
                out.push('\'');
                chars.next();
            } else {
                return out;
            }
        }
    }
    let cut = v
        .char_indices()
        .find(|&(i, c)| c == '#' && i > 0 && v[..i].ends_with(char::is_whitespace))
        .map_or(v.len(), |(i, _)| i);
    v[..cut].trim().to_string()
}

/// The index of the quote that ends a double-quoted string starting at 0.
fn closing_double_quote(v: &str) -> Option<usize> {
    let mut escaped = false;
    for (i, c) in v.char_indices().skip(1) {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '"' => return Some(i),
            _ => {}
        }
    }
    None
}

/// The fields that make a file a brief, or None when it is not one this lists or hides.
#[derive(Debug, Clone)]
struct Brief {
    status: String,
    goal: Option<String>,
    session: Option<String>,
    claimed_by: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    updated: Option<String>,
    kind: Option<String>,
    parent_session: Option<String>,
    queue: Option<String>,
    priority: Option<String>,
}

/// Normalizes a priority value to `"P0"`..=`"P3"`, or returns `None` if unrecognized.
fn normalize_priority(raw: &str) -> Option<String> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "P0" => Some("P0".to_string()),
        "P1" => Some("P1".to_string()),
        "P2" => Some("P2".to_string()),
        "P3" => Some("P3".to_string()),
        _ => None,
    }
}

fn brief_of(text: &str) -> Option<Brief> {
    let data = parse_front_matter(text)?;
    let field = |key: &str| {
        data.get(key)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty() && v != "null" && v != "~")
    };
    let status = field("status")?;
    match field("type").as_deref() {
        None | Some("handoff") => {}
        Some(_) => return None,
    }
    if !matches!(status.as_str(), "open" | "active" | "closed") {
        return None;
    }
    Some(Brief {
        status,
        goal: field("goal"),
        session: field("session"),
        claimed_by: field("claimed_by"),
        repo: field("repo"),
        branch: field("branch"),
        updated: field("updated"),
        kind: field("kind"),
        parent_session: field("parent_session"),
        queue: field("queue"),
        priority: field("priority").and_then(|v| normalize_priority(&v)),
    })
}

// ---------------------------------------------------------------------------------------------
// Where a folder's briefs are
// ---------------------------------------------------------------------------------------------

/// A folder's git worktree: its root, the repo it belongs to, and the branch it has out.
#[derive(Debug, Clone)]
struct Place {
    root: PathBuf,
    /// The repo, lower case: `owner/name` from the `origin` remote, else the main checkout's folder
    /// name, else (no git) the folder itself.
    repo_key: String,
    branch: Option<String>,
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

/// A folder taken as it is, without git.
fn without_git(dir: &Path) -> Place {
    Place {
        root: dir.to_path_buf(),
        repo_key: path_key(dir),
        branch: None,
    }
}

fn git_place(dir: &Path, dot_git: &Path, ok: Reach) -> Option<Place> {
    let read = |path: &Path| ok(path).then(|| fs::read_to_string(path).ok()).flatten();
    // A `.git` that leads to another computer is left alone, and the folder taken without git.
    if !ok(dot_git) {
        return Some(without_git(dir));
    }
    let meta = fs::metadata(dot_git).ok()?;
    let git_dir = if meta.is_dir() {
        dot_git.to_path_buf()
    } else {
        let text = read(dot_git)?;
        let target = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        dir.join(target)
    };
    if !ok(&git_dir) {
        return Some(without_git(dir));
    }
    let common = match read(&git_dir.join("commondir")) {
        Some(rel) => git_dir.join(rel.trim()),
        None => git_dir.clone(),
    };
    let branch = read(&git_dir.join("HEAD")).and_then(|h| {
        h.trim()
            .strip_prefix("ref: refs/heads/")
            .map(str::to_string)
    });
    let repo_key = read(&common.join("config"))
        .and_then(|c| origin_slug(&c))
        .unwrap_or_else(|| {
            let common = normalize(&common);
            let main = if common.file_name().is_some_and(|n| n == ".git") {
                common.parent().map(Path::to_path_buf).unwrap_or(common)
            } else {
                common
            };
            main.file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_else(|| path_key(&main))
        });
    Some(Place {
        root: dir.to_path_buf(),
        repo_key,
        branch,
    })
}

/// Takes out `.` and `..`, so `wt/.git/../../main/.git` names its folder.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `owner/name`, lower case, from the `origin` remote of a git config when it is on GitHub.
fn origin_slug(config: &str) -> Option<String> {
    let mut in_origin = false;
    for line in config.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_origin = line.replace(' ', "") == "[remote\"origin\"]";
            continue;
        }
        if !in_origin {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "url" {
            continue;
        }
        let url = value.trim();
        let at = url.to_ascii_lowercase().find("github.com")?;
        let rest = url[at + "github.com".len()..].trim_start_matches([':', '/']);
        let rest = rest.trim_end_matches('/');
        let rest = rest.strip_suffix(".git").unwrap_or(rest);
        let (owner, name) = rest.split_once('/')?;
        if owner.is_empty() || name.is_empty() || name.contains('/') {
            return None;
        }
        return Some(format!("{owner}/{name}").to_lowercase());
    }
    None
}

/// A path as a key: forward slashes, and on Windows lower case.
fn path_key(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

// ---------------------------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------------------------

struct Cached {
    mtime_ms: i64,
    size: u64,
    brief: Option<Brief>,
}

/// Remembers what each brief said at a given size and time, so a scan reads only what changed.
#[derive(Default)]
pub struct HandoffIndex {
    cache: Mutex<HashMap<String, Cached>>,
    epoch: std::sync::atomic::AtomicU64,
}

struct Copy {
    place: Place,
    name: String,
    brief: Brief,
    mtime_ms: i64,
    order: usize,
}

impl HandoffIndex {
    /// Open and active briefs in `folders`, newest first.
    pub fn scan(&self, folders: &[PathBuf]) -> Vec<Handoff> {
        self.scan_with(folders, &reach::stays_here)
    }

    /// `scan`, with `reach(folder, path)` saying whether `path` may be read for `folder`.
    fn scan_with(&self, folders: &[PathBuf], reach: &dyn Fn(&Path, &Path) -> bool) -> Vec<Handoff> {
        let mut seen_roots = HashSet::new();
        let mut seen_files = HashSet::new();
        let mut copies: Vec<Copy> = Vec::new();
        for folder in folders.iter().take(MAX_FOLDERS) {
            let ok = |path: &Path| reach(folder, path);
            let place = place_of(folder, &ok);
            if !seen_roots.insert(path_key(&place.root)) {
                continue;
            }
            for (path, name, mtime_ms) in brief_files(&place.root, &ok) {
                seen_files.insert(path_key(&path));
                if let Some(brief) = self.brief_at(&path, mtime_ms) {
                    let order = copies.len();
                    copies.push(Copy {
                        place: place.clone(),
                        name,
                        brief,
                        mtime_ms,
                        order,
                    });
                }
            }
        }
        if let Ok(mut cache) = self.cache.lock() {
            cache.retain(|path, _| seen_files.contains(path));
        }
        newest_copies(copies)
    }

    /// Drops any cached entry for `path` (e.g. after `close_brief` or `set_brief_priority`).
    pub fn invalidate(&self, path: &Path) {
        self.epoch.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Ok(mut cache) = self.cache.lock() {
            cache.remove(&path_key(path));
        }
    }

    fn brief_at(&self, path: &Path, mtime_ms: i64) -> Option<Brief> {
        let size = fs::metadata(path).ok()?.len();
        if size > MAX_FILE_BYTES {
            return None;
        }
        let key = path_key(path);
        let epoch = self.epoch.load(std::sync::atomic::Ordering::Acquire);
        if let Ok(cache) = self.cache.lock() {
            if let Some(c) = cache
                .get(&key)
                .filter(|c| c.mtime_ms == mtime_ms && c.size == size)
            {
                return c.brief.clone();
            }
        }
        let bytes = fs::read(path).ok()?;
        let brief = brief_of(&String::from_utf8_lossy(&bytes));
        if let Ok(mut cache) = self.cache.lock() {
            if self.epoch.load(std::sync::atomic::Ordering::Acquire) == epoch {
                cache.insert(
                    key,
                    Cached {
                        mtime_ms,
                        size,
                        brief: brief.clone(),
                    },
                );
            }
        }
        brief
    }
}

/// The Markdown files in a worktree's `docs/handoffs`, at most `MAX_FILES_PER_FOLDER`, by name.
/// A brief that is a link is left out: its entry is not followed.
fn brief_files(root: &Path, ok: Reach) -> Vec<(PathBuf, String, i64)> {
    let dir = root.join(HANDOFFS_DIR);
    if !ok(&dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<(PathBuf, String, i64)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.to_ascii_lowercase().ends_with(".md") {
                return None;
            }
            let meta = e.metadata().ok().filter(|m| m.is_file())?;
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as i64);
            Some((e.path(), name, mtime_ms))
        })
        .collect();
    files.sort_by(|a, b| a.1.cmp(&b.1));
    files.truncate(MAX_FILES_PER_FOLDER);
    files
}

/// One per brief: the newest copy by `updated`, then file time, then the copy on the brief's own
/// branch, then the first. Copies are compared before the status is, so a newer copy that says
/// `closed` hides an older one that still says `open`.
fn newest_copies(copies: Vec<Copy>) -> Vec<Handoff> {
    let mut best: HashMap<String, Copy> = HashMap::new();
    for copy in copies {
        let id = brief_id(&copy);
        let better = match best.get(&id) {
            None => true,
            Some(held) => rank(&copy) > rank(held),
        };
        if better {
            best.insert(id, copy);
        }
    }
    let mut list: Vec<Handoff> = best
        .into_iter()
        .filter(|(_, c)| matches!(c.brief.status.as_str(), "open" | "active"))
        .map(|(id, c)| {
            let kind = c.brief.kind.or_else(|| {
                c.name
                    .to_ascii_lowercase()
                    .starts_with("spinoff-")
                    .then(|| "spinoff".to_string())
            });
            Handoff {
                id,
                folder: c.place.root.to_string_lossy().into_owned(),
                file: format!("{HANDOFFS_DIR}/{}", c.name),
                status: c.brief.status,
                goal: c.brief.goal,
                session: c.brief.session,
                claimed_by: c.brief.claimed_by,
                repo: c.brief.repo,
                branch: c.brief.branch,
                updated: c.brief.updated,
                mtime_ms: c.mtime_ms,
                kind,
                parent_session: c.brief.parent_session,
                queue: c.brief.queue,
                priority: c.brief.priority,
            }
        })
        .collect();
    list.sort_by(|a, b| {
        b.updated
            .cmp(&a.updated)
            .then(b.mtime_ms.cmp(&a.mtime_ms))
            .then_with(|| a.id.cmp(&b.id))
    });
    list
}

fn brief_id(copy: &Copy) -> String {
    let repo = copy
        .brief
        .repo
        .as_deref()
        .map(str::to_lowercase)
        .unwrap_or_else(|| copy.place.repo_key.clone());
    format!("{repo}|{}", copy.name)
}

type Rank<'a> = (Option<&'a str>, i64, bool, std::cmp::Reverse<usize>);

fn rank(copy: &Copy) -> Rank<'_> {
    let on_branch = copy.brief.branch.is_some() && copy.brief.branch == copy.place.branch;
    (
        copy.brief.updated.as_deref(),
        copy.mtime_ms,
        on_branch,
        std::cmp::Reverse(copy.order),
    )
}

/// The text of one brief: `file` must be `docs/handoffs/<name>.md` under `folder`.
pub fn read_brief(folder: &Path, file: &str) -> Result<String, String> {
    read_brief_with(folder, file, &|path| reach::stays_here(folder, path))
}

fn read_brief_with(folder: &Path, file: &str, ok: Reach) -> Result<String, String> {
    let name = validate_brief_name(file)?;
    let path = folder.join(HANDOFFS_DIR).join(&name);
    if !ok(&path) {
        return Err("it leads to another computer, so it was not read".into());
    }
    let meta = fs::metadata(&path).map_err(read_error)?;
    if !meta.is_file() {
        return Err("that is not a handoff brief".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("the brief is too large to show here".into());
    }
    let bytes = fs::read(&path).map_err(read_error)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Why a brief could not be read, to follow "Could not read the brief: ".
fn read_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        "it is no longer there".into()
    } else {
        e.to_string()
    }
}

// ---------------------------------------------------------------------------------------------
// Creating and closing Spinoff / Handoff briefs (O17b / O21 provider-agnostic disk registry)
// ---------------------------------------------------------------------------------------------

const MAX_GOAL_CHARS: usize = 240;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_SLUG_CHARS: usize = 48;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHandoffRequest {
    pub folder: String,
    pub goal: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub parent_session: Option<String>,
    #[serde(default)]
    pub queue: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = true;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= MAX_SLUG_CHARS {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "task".to_string()
    } else {
        trimmed
    }
}

fn yaml_scalar(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// Current UTC calendar date (`YYYY-MM-DD`) without external date crates.
fn today_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs()) as i64;
    let days = secs.div_euclid(86_400);
    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn validate_brief_name(file: &str) -> Result<String, String> {
    let name = file
        .replace('\\', "/")
        .strip_prefix(&format!("{HANDOFFS_DIR}/"))
        .map(str::to_string)
        .ok_or_else(|| "that is not a handoff brief".to_string())?;
    if name.is_empty()
        || name.contains('/')
        || name.contains(':')
        || name.contains("..")
        || !name.to_ascii_lowercase().ends_with(".md")
        || !matches!(
            Path::new(&name).components().collect::<Vec<_>>()[..],
            [std::path::Component::Normal(_)]
        )
    {
        return Err("that is not a handoff brief".into());
    }
    Ok(name)
}

/// Rejects any existing path component that is a symlink/junction (prevents local symlink escapes).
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

/// Writes a new open spinoff brief under `<worktree>/docs/handoffs/spinoff-<slug>.md`.
pub fn create_spinoff(req: &CreateHandoffRequest) -> Result<Handoff, String> {
    let folder = Path::new(req.folder.trim());
    create_spinoff_with(folder, req, &|path| reach::stays_here(folder, path))
}

fn create_spinoff_with(
    folder: &Path,
    req: &CreateHandoffRequest,
    ok: Reach,
) -> Result<Handoff, String> {
    let goal: String = req
        .goal
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_GOAL_CHARS)
        .collect();
    if goal.is_empty() {
        return Err("give the spinoff a short title or goal".into());
    }
    if req.body.len() > MAX_BODY_BYTES {
        return Err("the spinoff brief is too large (max 64 KB)".into());
    }
    if !folder.is_absolute() {
        return Err("choose an absolute folder path".into());
    }
    if matches!(reach::root_of(folder), reach::Root::Remote) || !ok(folder) {
        return Err("that folder leads to another computer, so nothing was written".into());
    }
    reject_symlink(folder)?;
    let meta = fs::metadata(folder).map_err(|_| "that folder does not exist".to_string())?;
    if !meta.is_dir() {
        return Err("that path is not a folder".into());
    }
    let place = place_of(folder, ok);
    let docs_dir = place.root.join("docs");
    let handoffs_dir = place.root.join(HANDOFFS_DIR);
    if !ok(&docs_dir) || !ok(&handoffs_dir) {
        return Err("docs/handoffs leads to another computer, so nothing was written".into());
    }
    reject_symlink(&docs_dir)?;
    reject_symlink(&handoffs_dir)?;
    fs::create_dir_all(&handoffs_dir)
        .map_err(|e| format!("could not create docs/handoffs: {e}"))?;
    if !ok(&handoffs_dir) {
        return Err("docs/handoffs leads to another computer, so nothing was written".into());
    }
    reject_symlink(&docs_dir)?;
    reject_symlink(&handoffs_dir)?;

    let base_slug = sanitize_slug(req.slug.as_deref().unwrap_or(&goal));
    let updated = today_utc();
    let parent_session = req
        .parent_session
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(['\r', '\n']))
        .map(str::to_string);
    let queue = req
        .queue
        .as_deref()
        .map(str::trim)
        .filter(|s| *s == "overnight")
        .map(str::to_string);
    let priority = match req
        .priority
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(raw) => Some(
            normalize_priority(raw)
                .ok_or_else(|| "priority must be P0, P1, P2, or P3".to_string())?,
        ),
    };

    let mut content = String::new();
    content.push_str("---\n");
    content.push_str("type: handoff\n");
    content.push_str("kind: spinoff\n");
    content.push_str("status: open\n");
    content.push_str(&format!("repo: {}\n", yaml_scalar(&place.repo_key)));
    if let Some(branch) = &place.branch {
        content.push_str(&format!("branch: {}\n", yaml_scalar(branch)));
    }
    content.push_str(&format!("goal: {}\n", yaml_scalar(&goal)));
    if let Some(parent) = &parent_session {
        content.push_str(&format!("parent_session: {}\n", yaml_scalar(parent)));
    }
    if let Some(q) = &queue {
        content.push_str(&format!("queue: {}\n", yaml_scalar(q)));
    }
    if let Some(p) = &priority {
        content.push_str(&format!("priority: {p}\n"));
    }
    content.push_str(&format!("updated: {}\n", yaml_scalar(&updated)));
    content.push_str("---\n\n");
    content.push_str(&format!("# Spinoff — {goal}\n\n"));
    let body = req.body.trim();
    if body.is_empty() {
        content.push_str("Spun off for separate attention.\n");
    } else {
        content.push_str(body);
        content.push('\n');
    }

    let mut chosen: Option<(PathBuf, String)> = None;
    for n in 1..=99u32 {
        let name = if n == 1 {
            format!("spinoff-{base_slug}.md")
        } else {
            format!("spinoff-{base_slug}-{n}.md")
        };
        let path = handoffs_dir.join(&name);
        if !ok(&path) {
            return Err("the brief path leads to another computer, so nothing was written".into());
        }
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut f) => {
                use std::io::Write;
                if let Err(e) = f.write_all(content.as_bytes()) {
                    drop(f);
                    let _ = fs::remove_file(&path);
                    return Err(format!("could not write the brief: {e}"));
                }
                chosen = Some((path, name));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create the brief: {e}")),
        }
    }
    let (path, name) =
        chosen.ok_or_else(|| "too many spinoffs with that name already exist".to_string())?;
    let mtime_ms = fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64);

    Ok(Handoff {
        id: format!("{}|{name}", place.repo_key.to_lowercase()),
        folder: place.root.to_string_lossy().into_owned(),
        file: format!("{HANDOFFS_DIR}/{name}"),
        status: "open".to_string(),
        goal: Some(goal),
        session: None,
        claimed_by: None,
        repo: Some(place.repo_key),
        branch: place.branch,
        updated: Some(updated),
        mtime_ms,
        kind: Some("spinoff".to_string()),
        parent_session,
        queue,
        priority,
    })
}

/// Marks a brief `status: closed` in its YAML front matter so it leaves Ready to resume.
pub fn close_brief(folder: &Path, file: &str) -> Result<PathBuf, String> {
    close_brief_with(folder, file, &|path| reach::stays_here(folder, path))
}

fn close_brief_with(folder: &Path, file: &str, ok: Reach) -> Result<PathBuf, String> {
    mutate_brief_with(folder, file, ok, |text, today| {
        set_front_matter_status(text, "closed", today)
    })
}

/// Sets or clears `priority` (`P0`..=`P3`) in a brief's YAML front matter and bumps `updated`.
pub fn set_brief_priority(
    folder: &Path,
    file: &str,
    priority: Option<&str>,
) -> Result<PathBuf, String> {
    set_brief_priority_with(folder, file, priority, &|path| {
        reach::stays_here(folder, path)
    })
}

fn set_brief_priority_with(
    folder: &Path,
    file: &str,
    priority: Option<&str>,
    ok: Reach,
) -> Result<PathBuf, String> {
    let normalized = match priority.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => Some(
            normalize_priority(raw)
                .ok_or_else(|| "priority must be P0, P1, P2, or P3".to_string())?,
        ),
    };
    mutate_brief_with(folder, file, ok, |text, today| {
        set_front_matter_priority(text, normalized.as_deref(), today)
    })
}

fn mutate_brief_with(
    folder: &Path,
    file: &str,
    ok: Reach,
    transform: impl FnOnce(&str, &str) -> Option<String>,
) -> Result<PathBuf, String> {
    if !folder.is_absolute() {
        return Err("choose an absolute folder path".into());
    }
    if matches!(reach::root_of(folder), reach::Root::Remote) || !ok(folder) {
        return Err("it leads to another computer, so it was not changed".into());
    }
    let name = validate_brief_name(file)?;
    let docs_dir = folder.join("docs");
    let handoffs_dir = folder.join(HANDOFFS_DIR);
    let path = handoffs_dir.join(&name);
    if !ok(&docs_dir) || !ok(&handoffs_dir) || !ok(&path) {
        return Err("it leads to another computer, so it was not changed".into());
    }
    reject_symlink(folder)?;
    reject_symlink(&docs_dir)?;
    reject_symlink(&handoffs_dir)?;
    let sym = fs::symlink_metadata(&path).map_err(read_error)?;
    if !sym.file_type().is_file() {
        return Err("that is not a handoff brief".into());
    }
    if sym.len() > MAX_FILE_BYTES {
        return Err("the brief is too large to modify here".into());
    }
    let raw = fs::read(&path).map_err(read_error)?;
    let text =
        std::str::from_utf8(&raw).map_err(|_| "that brief is not valid UTF-8 text".to_string())?;
    if brief_of(text).is_none() {
        return Err("that file is not a valid handoff brief".into());
    }
    let updated_text = transform(text, &today_utc())
        .ok_or_else(|| "that file has no valid handoff front matter".to_string())?;
    atomic_replace(&handoffs_dir, &path, updated_text.as_bytes())?;
    Ok(path)
}

/// Writes `bytes` to a unique temporary file in `dir` and renames it over `target`.
fn atomic_replace(dir: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};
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
                    return Err(format!("could not update brief: {e}"));
                }
                drop(f);
                if let Err(e) = fs::rename(&tmp, target) {
                    let _ = fs::remove_file(&tmp);
                    return Err(format!("could not replace brief: {e}"));
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create temp brief: {e}")),
        }
    }
    Err("could not create temp file to update brief".into())
}

fn set_front_matter_status(text: &str, new_status: &str, today: &str) -> Option<String> {
    let (bom, body) = match text.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", text),
    };
    let eol = if body.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines = body.split_inclusive('\n');
    let first = lines.next()?;
    let first_trimmed = first.trim_end_matches(['\r', '\n']);
    if first_trimmed != "---" {
        return None;
    }
    let mut out = String::with_capacity(text.len() + 32);
    out.push_str(bom);
    out.push_str(first);
    let mut found_status = false;
    let mut found_updated = false;
    let mut closed_fence = false;
    for raw_line in lines {
        if closed_fence {
            out.push_str(raw_line);
            continue;
        }
        let line_eol = if raw_line.ends_with("\r\n") {
            "\r\n"
        } else if raw_line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let line = &raw_line[..raw_line.len() - line_eol.len()];
        if line.trim_end_matches([' ', '\t']) == "---" {
            if !found_status {
                out.push_str(&format!("status: {new_status}{eol}"));
            }
            if !found_updated {
                out.push_str(&format!("updated: {}{eol}", yaml_scalar(today)));
            }
            out.push_str(raw_line);
            closed_fence = true;
            continue;
        }
        if let Some((key, val)) = key_value(line) {
            if key == "status" {
                out.push_str(&format!("status: {new_status}{line_eol}"));
                found_status = true;
                continue;
            }
            if key == "updated" {
                let existing = parse_scalar(val);
                let chosen = if existing.as_str() >= today {
                    existing
                } else {
                    today.to_string()
                };
                out.push_str(&format!("updated: {}{line_eol}", yaml_scalar(&chosen)));
                found_updated = true;
                continue;
            }
        }
        out.push_str(raw_line);
    }
    if !closed_fence {
        return None;
    }
    Some(out)
}

fn set_front_matter_priority(text: &str, priority: Option<&str>, today: &str) -> Option<String> {
    let (bom, body) = match text.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", text),
    };
    let eol = if body.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines = body.split_inclusive('\n');
    let first = lines.next()?;
    if first.trim_end_matches(['\r', '\n']) != "---" {
        return None;
    }
    let mut out = String::with_capacity(text.len() + 32);
    out.push_str(bom);
    out.push_str(first);
    let mut wrote_priority = false;
    let mut found_updated = false;
    let mut closed_fence = false;
    for raw_line in lines {
        if closed_fence {
            out.push_str(raw_line);
            continue;
        }
        let line_eol = if raw_line.ends_with("\r\n") {
            "\r\n"
        } else if raw_line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let line = &raw_line[..raw_line.len() - line_eol.len()];
        if line.trim_end_matches([' ', '\t']) == "---" {
            if let Some(p) = priority {
                if !wrote_priority {
                    out.push_str(&format!("priority: {p}{eol}"));
                }
            }
            if !found_updated {
                out.push_str(&format!("updated: {}{eol}", yaml_scalar(today)));
            }
            out.push_str(raw_line);
            closed_fence = true;
            continue;
        }
        if let Some((key, val)) = key_value(line) {
            if key == "priority" {
                if let Some(p) = priority {
                    if !wrote_priority {
                        out.push_str(&format!("priority: {p}{line_eol}"));
                        wrote_priority = true;
                    }
                }
                continue;
            }
            if key == "updated" {
                let existing = parse_scalar(val);
                let chosen = if existing.as_str() >= today {
                    existing
                } else {
                    today.to_string()
                };
                out.push_str(&format!("updated: {}{line_eol}", yaml_scalar(&chosen)));
                found_updated = true;
                continue;
            }
        }
        out.push_str(raw_line);
    }
    if !closed_fence {
        return None;
    }
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// `handoffs_scan { folders } -> Handoff[]`, newest first.
#[tauri::command]
pub async fn handoffs_scan(
    index: tauri::State<'_, Arc<HandoffIndex>>,
    folders: Vec<String>,
) -> Result<Vec<Handoff>, String> {
    let index = Arc::clone(index.inner());
    let folders: Vec<PathBuf> = folders
        .into_iter()
        .filter(|f| !f.trim().is_empty())
        .map(PathBuf::from)
        .collect();
    tauri::async_runtime::spawn_blocking(move || index.scan(&folders))
        .await
        .map_err(|e| format!("handoff scan failed: {e}"))
}

/// `handoff_read { folder, file } -> string`.
#[tauri::command]
pub async fn handoff_read(folder: String, file: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_brief(Path::new(&folder), &file))
        .await
        .map_err(|e| format!("handoff read failed: {e}"))?
}

/// `handoff_create { req } -> Handoff`.
#[tauri::command]
pub async fn handoff_create(req: CreateHandoffRequest) -> Result<Handoff, String> {
    tauri::async_runtime::spawn_blocking(move || create_spinoff(&req))
        .await
        .map_err(|e| format!("handoff create failed: {e}"))?
}

/// `handoff_close { folder, file } -> ()`.
#[tauri::command]
pub async fn handoff_close(
    index: tauri::State<'_, Arc<HandoffIndex>>,
    folder: String,
    file: String,
) -> Result<(), String> {
    let index = Arc::clone(index.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let path = close_brief(Path::new(&folder), &file)?;
        index.invalidate(&path);
        Ok(())
    })
    .await
    .map_err(|e| format!("handoff close failed: {e}"))?
}

/// `handoff_set_priority { folder, file, priority } -> ()`.
#[tauri::command]
pub async fn handoff_set_priority(
    index: tauri::State<'_, Arc<HandoffIndex>>,
    folder: String,
    file: String,
    priority: Option<String>,
) -> Result<(), String> {
    let index = Arc::clone(index.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let path = set_brief_priority(Path::new(&folder), &file, priority.as_deref())?;
        index.invalidate(&path);
        Ok(())
    })
    .await
    .map_err(|e| format!("handoff priority update failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, SystemTime};

    fn tmp() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-handoffs-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn brief(fields: &[(&str, &str)]) -> String {
        let lines: Vec<String> = fields.iter().map(|(k, v)| format!("{k}: {v}")).collect();
        format!(
            "---\n{}\n---\n\n# Handoff — test\n\nBody.\n",
            lines.join("\n")
        )
    }

    fn write(root: &Path, name: &str, text: &str) -> PathBuf {
        let dir = root.join(HANDOFFS_DIR);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, text).unwrap();
        path
    }

    fn touch(path: &Path, secs_ago: u64) {
        touch_at(path, SystemTime::now() - Duration::from_secs(secs_ago));
    }

    fn touch_at(path: &Path, t: SystemTime) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }

    fn scan(folders: &[&Path]) -> Vec<Handoff> {
        let folders: Vec<PathBuf> = folders.iter().map(|p| p.to_path_buf()).collect();
        HandoffIndex::default().scan(&folders)
    }

    /// A main checkout with `origin` on GitHub, and a worktree of it on `branch`.
    fn repo_with_worktree(base: &Path, origin: Option<&str>) -> (PathBuf, PathBuf) {
        let main = base.join("main");
        let git = main.join(".git");
        fs::create_dir_all(git.join("worktrees").join("wt")).unwrap();
        fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let config = match origin {
            Some(url) => format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"),
            None => "[core]\n\tbare = false\n".into(),
        };
        fs::write(git.join("config"), config).unwrap();
        let wt = base.join("wt");
        fs::create_dir_all(&wt).unwrap();
        let wt_git = git.join("worktrees").join("wt");
        fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();
        fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        fs::write(wt_git.join("HEAD"), "ref: refs/heads/feat/x\n").unwrap();
        (main, wt)
    }

    #[test]
    fn lists_an_open_brief_with_its_fields() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("repo", "owner/proj"),
                ("branch", "feat/x"),
                ("session", "s-1"),
                ("goal", "\"Finish the thing: carefully.\""),
                ("updated", "2026-12-02"),
            ]),
        );
        let list = scan(&[&root]);
        assert_eq!(list.len(), 1);
        let h = &list[0];
        assert_eq!(h.status, "open");
        assert_eq!(h.file, "docs/handoffs/a.md");
        assert_eq!(h.folder, root.to_string_lossy());
        assert_eq!(h.goal.as_deref(), Some("Finish the thing: carefully."));
        assert_eq!(h.repo.as_deref(), Some("owner/proj"));
        assert_eq!(h.branch.as_deref(), Some("feat/x"));
        assert_eq!(h.session.as_deref(), Some("s-1"));
        assert_eq!(h.claimed_by, None);
        assert_eq!(h.updated.as_deref(), Some("2026-12-02"));
        assert!(h.mtime_ms > 0);
    }

    #[test]
    fn lists_an_active_brief_with_who_claimed_it() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "active"),
                ("claimed_by", "s-2"),
            ]),
        );
        let list = scan(&[&root]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, "active");
        assert_eq!(list[0].claimed_by.as_deref(), Some("s-2"));
    }

    #[test]
    fn leaves_out_closed_briefs_and_those_without_front_matter() {
        let root = tmp();
        write(
            &root,
            "closed.md",
            &brief(&[("type", "handoff"), ("status", "closed")]),
        );
        write(
            &root,
            "old.md",
            "# Handoff — an old one\n\n**Branch:** `main`\n",
        );
        write(
            &root,
            "open.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let names: Vec<String> = scan(&[&root]).into_iter().map(|h| h.file).collect();
        assert_eq!(names, vec!["docs/handoffs/open.md"]);
    }

    #[test]
    fn skips_bad_front_matter_without_failing_the_scan() {
        let root = tmp();
        write(
            &root,
            "unclosed.md",
            "---\ntype: handoff\nstatus: open\n\n# never closed\n",
        );
        write(
            &root,
            "unknown.md",
            &brief(&[("type", "handoff"), ("status", "maybe")]),
        );
        write(
            &root,
            "nostatus.md",
            &brief(&[("type", "handoff"), ("goal", "x")]),
        );
        write(&root, "garbage.md", "---\n: : :\n\t- [\n---\n");
        write(&root, "binary.md", "\u{0}\u{1}---");
        write(
            &root,
            "note.md",
            &brief(&[("type", "note"), ("status", "open")]),
        );
        write(&root, "untyped.md", &brief(&[("status", "open")]));
        write(
            &root,
            "good.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let mut names: Vec<String> = scan(&[&root]).into_iter().map(|h| h.file).collect();
        names.sort();
        assert_eq!(
            names,
            vec!["docs/handoffs/good.md", "docs/handoffs/untyped.md"]
        );
    }

    #[test]
    fn reads_quoted_values_and_drops_comments() {
        let fm = parse_front_matter(
            "---\r\ngoal: 'it''s here'\r\nb: plain # note\r\nc: \"a \\\"q\\\"\"\r\nd:\r\n  nested: x\r\n---\r\nbody",
        )
        .unwrap();
        assert_eq!(fm["goal"], "it's here");
        assert_eq!(fm["b"], "plain");
        assert_eq!(fm["c"], "a \"q\"");
        assert_eq!(fm["d"], "");
        assert!(!fm.contains_key("nested"));
    }

    #[test]
    fn missing_folders_are_fine() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let gone = root.join("no-such-folder");
        let list = scan(&[&gone, &root]);
        assert_eq!(list.len(), 1);
    }

    #[test]
    fn a_subfolder_finds_its_worktree_root() {
        let base = tmp();
        let (main, _wt) = repo_with_worktree(&base, Some("git@github.com:Owner/Proj.git"));
        write(
            &main,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let sub = main.join("cockpit").join("ui");
        fs::create_dir_all(&sub).unwrap();
        let list = scan(&[&sub]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].folder, main.to_string_lossy());
    }

    #[test]
    fn worktrees_of_one_repo_give_one_brief_from_the_newest_copy() {
        let base = tmp();
        let (main, wt) = repo_with_worktree(&base, Some("https://github.com/owner/proj.git"));
        // No `repo` field: the remote says these are one repo.
        write(
            &main,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("updated", "2026-12-01"),
            ]),
        );
        write(
            &wt,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "active"),
                ("claimed_by", "s-9"),
                ("updated", "2026-12-02"),
            ]),
        );
        let list = scan(&[&main, &wt]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, "active");
        assert_eq!(list[0].folder, wt.to_string_lossy());
        assert_eq!(list[0].id, "owner/proj|a.md");
    }

    #[test]
    fn a_newer_closed_copy_hides_an_older_open_one() {
        let base = tmp();
        let (main, wt) = repo_with_worktree(&base, None);
        write(
            &main,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("updated", "2026-12-01"),
            ]),
        );
        write(
            &wt,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "closed"),
                ("updated", "2026-12-02"),
            ]),
        );
        assert!(scan(&[&main, &wt]).is_empty());
    }

    #[test]
    fn file_time_breaks_a_tie_on_updated_then_the_branch() {
        let base = tmp();
        let (main, wt) = repo_with_worktree(&base, None);
        let fields = [
            ("type", "handoff"),
            ("status", "open"),
            ("branch", "feat/x"),
            ("updated", "2026-12-02"),
        ];
        let a = write(&main, "a.md", &brief(&fields));
        let b = write(&wt, "a.md", &brief(&fields));
        touch(&a, 10);
        touch(&b, 500);
        assert_eq!(
            scan(&[&main, &wt])[0].folder,
            main.to_string_lossy(),
            "the newer file"
        );
        let same = SystemTime::now() - Duration::from_secs(500);
        touch_at(&a, same);
        touch_at(&b, same);
        assert_eq!(
            scan(&[&main, &wt])[0].folder,
            wt.to_string_lossy(),
            "the worktree on feat/x"
        );
    }

    #[test]
    fn the_repo_field_joins_copies_in_unrelated_folders() {
        let one = tmp();
        let two = tmp();
        write(
            &one,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("repo", "Owner/Proj"),
                ("updated", "2026-12-01"),
            ]),
        );
        write(
            &two,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("repo", "owner/proj"),
                ("updated", "2026-12-03"),
            ]),
        );
        let list = scan(&[&one, &two]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].folder, two.to_string_lossy());
    }

    #[test]
    fn folders_without_git_or_repo_stay_apart() {
        let one = tmp();
        let two = tmp();
        write(
            &one,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        write(
            &two,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        assert_eq!(scan(&[&one, &two]).len(), 2);
    }

    #[test]
    fn reads_at_most_so_many_files_and_skips_big_ones() {
        let root = tmp();
        for i in 0..MAX_FILES_PER_FOLDER + 5 {
            write(
                &root,
                &format!("{i:04}.md"),
                &brief(&[("type", "handoff"), ("status", "open")]),
            );
        }
        assert_eq!(scan(&[&root]).len(), MAX_FILES_PER_FOLDER);

        let other = tmp();
        let big = brief(&[("type", "handoff"), ("status", "open")])
            + &"x".repeat(MAX_FILE_BYTES as usize);
        write(&other, "big.md", &big);
        write(
            &other,
            "small.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let names: Vec<String> = scan(&[&other]).into_iter().map(|h| h.file).collect();
        assert_eq!(names, vec!["docs/handoffs/small.md"]);
    }

    #[test]
    fn a_changed_brief_is_read_again() {
        let root = tmp();
        let path = write(
            &root,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let index = HandoffIndex::default();
        assert_eq!(index.scan(std::slice::from_ref(&root)).len(), 1);
        fs::write(&path, brief(&[("type", "handoff"), ("status", "closed")])).unwrap();
        touch(&path, 0);
        assert!(index.scan(std::slice::from_ref(&root)).is_empty());
    }

    #[test]
    fn newest_first() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("updated", "2026-11-30"),
            ]),
        );
        write(
            &root,
            "b.md",
            &brief(&[
                ("type", "handoff"),
                ("status", "open"),
                ("updated", "2026-12-02"),
            ]),
        );
        let names: Vec<String> = scan(&[&root]).into_iter().map(|h| h.file).collect();
        assert_eq!(names, vec!["docs/handoffs/b.md", "docs/handoffs/a.md"]);
    }

    /// A scan in which nothing at or under `away` may be read, as if it were on another computer.
    fn scan_away(folders: &[&Path], away: &Path) -> (Vec<Handoff>, Vec<PathBuf>) {
        let asked = Mutex::new(Vec::new());
        let folders: Vec<PathBuf> = folders.iter().map(|p| p.to_path_buf()).collect();
        let list = HandoffIndex::default().scan_with(&folders, &|_, path| {
            asked.lock().unwrap().push(path.to_path_buf());
            !path.starts_with(away)
        });
        (list, asked.into_inner().unwrap())
    }

    #[test]
    fn a_git_folder_that_leads_away_is_not_read() {
        let base = tmp();
        let (main, wt) = repo_with_worktree(&base, Some("https://github.com/owner/proj.git"));
        write(
            &wt,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let (list, asked) = scan_away(&[&wt], &main.join(".git"));
        assert_eq!(list.len(), 1);
        // The worktree is taken without git: its remote was never read.
        assert_eq!(list[0].id, format!("{}|a.md", path_key(&wt)));
        assert!(asked.contains(&main.join(".git").join("worktrees").join("wt")));
        // Left to itself, it is one of owner/proj.
        assert_eq!(scan(&[&wt])[0].id, "owner/proj|a.md");
    }

    #[test]
    fn a_handoffs_folder_that_leads_away_is_not_read() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let (list, _) = scan_away(&[&root], &root.join("docs"));
        assert!(list.is_empty());
        assert_eq!(scan(&[&root]).len(), 1);
        let away = root.join("docs");
        let err =
            read_brief_with(&root, "docs/handoffs/a.md", &|p| !p.starts_with(&away)).unwrap_err();
        assert!(err.contains("another computer"), "{err}");
    }

    #[cfg(windows)]
    #[test]
    fn a_git_file_naming_a_share_is_not_followed() {
        let root = tmp();
        fs::write(
            root.join(".git"),
            "gitdir: \\\\attacker.invalid\\share\\x\n",
        )
        .unwrap();
        write(
            &root,
            "a.md",
            &brief(&[("type", "handoff"), ("status", "open")]),
        );
        let list = scan(&[&root]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, format!("{}|a.md", path_key(&root)));
    }

    #[test]
    fn reads_a_brief_and_nothing_else() {
        let root = tmp();
        write(&root, "a.md", "# Hello\n");
        fs::write(root.join("secret.md"), "no").unwrap();
        assert_eq!(
            read_brief(&root, "docs/handoffs/a.md").unwrap(),
            "# Hello\n"
        );
        assert_eq!(
            read_brief(&root, "docs\\handoffs\\a.md").unwrap(),
            "# Hello\n"
        );
        for bad in [
            "docs/handoffs/../../secret.md",
            "docs/handoffs/../a.md",
            "secret.md",
            "docs/handoffs/",
            "docs/handoffs/sub/a.md",
            "docs/handoffs/a.txt",
            "docs/handoffs/missing.md",
            "docs/handoffs/C:x.md",
            "docs/handoffs/a.md:s.md",
        ] {
            assert!(read_brief(&root, bad).is_err(), "{bad}");
        }
        assert_eq!(
            read_brief(&root, "docs/handoffs/missing.md").unwrap_err(),
            "it is no longer there"
        );
    }

    #[test]
    fn create_spinoff_writes_brief_dedups_slugs_and_roundtrips_through_scan() {
        let root = tmp();
        let req = CreateHandoffRequest {
            folder: root.to_string_lossy().into_owned(),
            goal: "Fix: \"quoted\" #watcher race".into(),
            body: "Split out for separate attention.".into(),
            slug: None,
            parent_session: Some("sess-parent-1".into()),
            queue: Some("overnight".into()),
            priority: None,
        };
        let first = create_spinoff(&req).unwrap();
        assert_eq!(
            first.file,
            "docs/handoffs/spinoff-fix-quoted-watcher-race.md"
        );
        assert_eq!(first.kind.as_deref(), Some("spinoff"));
        assert_eq!(first.queue.as_deref(), Some("overnight"));
        assert_eq!(first.parent_session.as_deref(), Some("sess-parent-1"));
        assert_eq!(first.goal.as_deref(), Some("Fix: \"quoted\" #watcher race"));

        let second = create_spinoff(&req).unwrap();
        assert_eq!(
            second.file,
            "docs/handoffs/spinoff-fix-quoted-watcher-race-2.md"
        );

        let scanned = scan(&[&root]);
        assert_eq!(scanned.len(), 2);
        assert!(scanned.iter().all(|h| h.kind.as_deref() == Some("spinoff")));
        assert!(scanned
            .iter()
            .all(|h| h.queue.as_deref() == Some("overnight")));
        assert!(scanned
            .iter()
            .all(|h| h.goal.as_deref() == Some("Fix: \"quoted\" #watcher race")));

        close_brief(&root, &first.file).unwrap();
        let after = scan(&[&root]);
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].file, second.file);
        let closed_text = read_brief(&root, &first.file).unwrap();
        assert!(closed_text.contains("status: closed"));
        assert!(closed_text.contains("Split out for separate attention."));
        assert!(
            !closed_text.ends_with("\n\n"),
            "close_brief must not append an extra blank line"
        );
    }

    #[test]
    fn set_front_matter_status_preserves_crlf_bom_and_exact_eof() {
        let crlf_bom =
            "\u{feff}---\r\ntype: handoff\r\nstatus: open\r\nupdated: 2020-01-01\r\n---\r\n\r\nBody\r\n";
        let res = set_front_matter_status(crlf_bom, "closed", "2026-12-11").unwrap();
        assert_eq!(
            res,
            "\u{feff}---\r\ntype: handoff\r\nstatus: closed\r\nupdated: \"2026-12-11\"\r\n---\r\n\r\nBody\r\n"
        );
        let no_eof_nl = "---\ntype: handoff\n---\nBody";
        let res2 = set_front_matter_status(no_eof_nl, "closed", "2026-12-11").unwrap();
        assert_eq!(
            res2,
            "---\ntype: handoff\nstatus: closed\nupdated: \"2026-12-11\"\n---\nBody"
        );
        assert!(set_front_matter_status(
            "---\ntype: handoff\nstatus: open\n",
            "closed",
            "2026-12-11"
        )
        .is_none());
    }

    #[test]
    fn close_brief_bumps_updated_beats_sibling_worktree_and_invalidates_cache() {
        let wt_a = tmp();
        let wt_b = tmp();
        let old_open = brief(&[
            ("type", "handoff"),
            ("status", "open"),
            ("repo", "owner/repo"),
            ("updated", "2020-01-01"),
        ]);
        let path_a = write(&wt_a, "spinoff-old.md", &old_open);
        let path_b = write(&wt_b, "spinoff-old.md", &old_open);
        let index = HandoffIndex::default();
        assert_eq!(index.scan(&[wt_a.clone(), wt_b.clone()]).len(), 1);

        let closed = close_brief(&wt_a, "docs/handoffs/spinoff-old.md").unwrap();
        index.invalidate(&closed);
        assert_eq!(closed, path_a);
        // Even if worktree B's file is touched later (newer mtime), A's bumped `updated` keeps it closed.
        let future = SystemTime::now() + Duration::from_secs(120);
        touch_at(&path_b, future);
        assert!(index.scan(&[wt_a, wt_b]).is_empty());
    }

    #[test]
    fn create_spinoff_and_close_refuse_remote_relative_and_non_handoff_inputs() {
        let root = tmp();
        let away = root.join("docs");
        let req = CreateHandoffRequest {
            folder: root.to_string_lossy().into_owned(),
            goal: "Test".into(),
            body: String::new(),
            slug: None,
            parent_session: None,
            queue: Some("unknown".into()),
            priority: None,
        };
        assert!(create_spinoff_with(&root, &req, &|p| !p.starts_with(&away)).is_err());
        let relative = CreateHandoffRequest {
            folder: "relative/path".into(),
            ..req.clone()
        };
        assert!(create_spinoff(&relative).is_err());
        #[cfg(windows)]
        {
            let unc = CreateHandoffRequest {
                folder: r"\\server\share\repo".into(),
                ..req.clone()
            };
            assert!(create_spinoff(&unc).is_err());
            assert!(close_brief(Path::new(r"\\server\share\repo"), "docs/handoffs/a.md").is_err());
        }
        let empty_goal = CreateHandoffRequest {
            goal: "   ".into(),
            ..req.clone()
        };
        assert!(create_spinoff(&empty_goal).is_err());

        let created = create_spinoff(&req).unwrap();
        assert_eq!(created.queue, None); // unrecognized queue values are dropped
        assert!(close_brief(&root, "docs/handoffs/../secret.md").is_err());
        assert!(close_brief(&root, "docs/handoffs/a.md:stream.md").is_err());
        assert!(close_brief_with(&root, &created.file, &|_| false).is_err());

        // Non-handoff Markdown file (type: doc) is refused by close_brief.
        write(
            &root,
            "readme.md",
            "---\ntype: doc\nstatus: open\n---\n\nHi\n",
        );
        assert!(close_brief(&root, "docs/handoffs/readme.md").is_err());
    }

    #[test]
    fn scan_normalizes_priority_and_ignores_invalid_values() {
        let root = tmp();
        write(
            &root,
            "a.md",
            &brief(&[
                ("status", "open"),
                ("priority", "p0"),
                ("updated", "2026-12-12"),
            ]),
        );
        write(
            &root,
            "b.md",
            &brief(&[
                ("status", "open"),
                ("priority", "\"P2\""),
                ("updated", "2026-12-11"),
            ]),
        );
        write(
            &root,
            "c.md",
            &brief(&[
                ("status", "open"),
                ("priority", "bogus"),
                ("updated", "2026-12-10"),
            ]),
        );
        write(
            &root,
            "d.md",
            &brief(&[("status", "open"), ("updated", "2026-12-09")]),
        );

        let scanned = scan(&[&root]);
        let by_file: HashMap<_, _> = scanned.into_iter().map(|h| (h.file, h.priority)).collect();
        assert_eq!(
            by_file.get("docs/handoffs/a.md").and_then(|p| p.as_deref()),
            Some("P0")
        );
        assert_eq!(
            by_file.get("docs/handoffs/b.md").and_then(|p| p.as_deref()),
            Some("P2")
        );
        assert_eq!(
            by_file.get("docs/handoffs/c.md").and_then(|p| p.as_deref()),
            None
        );
        assert_eq!(
            by_file.get("docs/handoffs/d.md").and_then(|p| p.as_deref()),
            None
        );
    }

    #[test]
    fn create_spinoff_writes_normalized_priority_and_rejects_invalid() {
        let root = tmp();
        let req = CreateHandoffRequest {
            folder: root.to_string_lossy().into_owned(),
            goal: "Ship priority".into(),
            body: "Details".into(),
            slug: None,
            parent_session: None,
            queue: None,
            priority: Some("p1".into()),
        };
        let created = create_spinoff(&req).unwrap();
        assert_eq!(created.priority.as_deref(), Some("P1"));
        let text = read_brief(&root, &created.file).unwrap();
        assert!(text.contains("priority: P1\n"));
        assert_eq!(scan(&[&root])[0].priority.as_deref(), Some("P1"));

        let bad = CreateHandoffRequest {
            priority: Some("urgent".into()),
            ..req
        };
        assert!(create_spinoff(&bad).is_err());
    }

    #[test]
    fn set_brief_priority_inserts_updates_clears_preserves_eol_and_beats_sibling_worktree() {
        let wt_a = tmp();
        let wt_b = tmp();
        let crlf_bom = "\u{feff}---\r\ntype: handoff\r\nstatus: open\r\nrepo: owner/repo\r\nupdated: 2020-01-01\r\n---\r\n\r\nBody\r\n";
        let path_a = write(&wt_a, "spinoff-p.md", crlf_bom);
        let path_b = write(&wt_b, "spinoff-p.md", crlf_bom);

        let index = HandoffIndex::default();
        assert_eq!(index.scan(&[wt_a.clone(), wt_b.clone()])[0].priority, None);

        // Insert priority P0
        let p = set_brief_priority(&wt_a, "docs/handoffs/spinoff-p.md", Some("p0")).unwrap();
        index.invalidate(&p);
        assert_eq!(p, path_a);
        let text = read_brief(&wt_a, "docs/handoffs/spinoff-p.md").unwrap();
        assert!(text.starts_with("\u{feff}---\r\n"));
        assert!(text.contains("priority: P0\r\n"));
        assert!(text.ends_with("\r\n\r\nBody\r\n"));

        // Bumped updated beats newer mtime on stale sibling worktree
        let future = SystemTime::now() + Duration::from_secs(120);
        touch_at(&path_b, future);
        assert_eq!(
            index.scan(&[wt_a.clone(), wt_b.clone()])[0]
                .priority
                .as_deref(),
            Some("P0")
        );

        // Update P0 -> P3
        let p2 = set_brief_priority(&wt_a, "docs/handoffs/spinoff-p.md", Some("P3")).unwrap();
        index.invalidate(&p2);
        let text2 = read_brief(&wt_a, "docs/handoffs/spinoff-p.md").unwrap();
        assert!(text2.contains("priority: P3\r\n"));
        assert!(!text2.contains("priority: P0"));
        assert_eq!(
            index.scan(&[wt_a.clone(), wt_b.clone()])[0]
                .priority
                .as_deref(),
            Some("P3")
        );

        // Clear priority
        let p3 = set_brief_priority(&wt_a, "docs/handoffs/spinoff-p.md", None).unwrap();
        index.invalidate(&p3);
        let text3 = read_brief(&wt_a, "docs/handoffs/spinoff-p.md").unwrap();
        assert!(!text3.contains("priority:"));
        assert!(text3.ends_with("\r\n\r\nBody\r\n"));
        assert_eq!(index.scan(&[wt_a, wt_b])[0].priority, None);
    }

    #[test]
    fn set_brief_priority_refuses_traversal_unc_and_invalid_values() {
        let root = tmp();
        write(&root, "a.md", &brief(&[("status", "open")]));
        fs::write(root.join("docs").join("a.md"), brief(&[("status", "open")])).unwrap();
        assert!(set_brief_priority(&root, "docs/handoffs/a.md", Some("P9")).is_err());
        assert_eq!(
            set_brief_priority(&root, "docs/handoffs/../a.md", Some("P1")).unwrap_err(),
            "that is not a handoff brief"
        );
        assert!(
            set_brief_priority_with(&root, "docs/handoffs/a.md", Some("P1"), &|_| false).is_err()
        );
        #[cfg(windows)]
        assert!(set_brief_priority(
            Path::new(r"\\server\share\repo"),
            "docs/handoffs/a.md",
            Some("P1")
        )
        .is_err());

        // Non-handoff file is refused.
        write(&root, "doc.md", "---\ntype: doc\nstatus: open\n---\n\nHi\n");
        assert!(set_brief_priority(&root, "docs/handoffs/doc.md", Some("P1")).is_err());

        // Deduplicates repeated priority lines and handles inline comments/single-quoted values.
        write(
            &root,
            "dup.md",
            "---\ntype: handoff\nstatus: open\npriority: 'p2' # old\npriority: p3\n---\nBody",
        );
        set_brief_priority(&root, "docs/handoffs/dup.md", Some("p1")).unwrap();
        let updated = read_brief(&root, "docs/handoffs/dup.md").unwrap();
        assert_eq!(updated.matches("priority:").count(), 1);
        assert!(updated.contains("priority: P1\n"));
        assert!(updated.ends_with("---\nBody"));
    }
}
