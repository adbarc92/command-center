//! Session discovery: every coding-agent session on this machine, cheap enough to list.
//!
//! Claude Code keeps one transcript per session at
//! `~/.claude/projects/<storeKey>/<session-uuid>.jsonl` — one JSON object per line. A
//! transcript runs from a few KB to tens of MB, and there are thousands of them, so a summary
//! never parses a whole large file: it reads a bounded **head** (where the session started and
//! what it was first asked) and a bounded **tail** (everything "last"). Summaries are cached in
//! memory keyed by path and invalidated by `(mtime, size)`.
//!
//! The reading sits behind [`SessionSource`] so a second agent CLI can be added later without
//! touching the commands. [`ClaudeCodeSource`] is the only implementation.
//!
//! The JSON shapes here are the contract in `src/lib/sessions/types.ts`.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::de::{DeserializeSeed, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::agents::{read_agents, SessionAgent};
use crate::metrics::{read_metrics, SessionMetrics};

/// The `source` of every session [`ClaudeCodeSource`] returns.
pub const CLAUDE_CODE: &str = "claude-code";

/// Read from the start of a transcript for `cwd`, the start time and the first prompt.
const HEAD_BYTES: u64 = 64 * 1024;
/// Read once more, wider, when the head held no folder, or no usable title for a session that
/// has none of its own.
const HEAD_WIDE_BYTES: u64 = 1024 * 1024;
/// The furthest a head ever reaches, to find the first line that names a folder: a prompt with
/// pasted images is one line of up to 32 MB, and may be recorded twice.
const HEAD_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// Read from the end of a transcript for everything "last".
const TAIL_BYTES: u64 = 128 * 1024;
/// Read once more, wider, when the tail held no assistant usage (one huge trailing line).
const TAIL_WIDE_BYTES: u64 = 1024 * 1024;
/// `session_transcript` reads backwards from the end in windows, starting here.
const TRANSCRIPT_WINDOW_BYTES: u64 = 2 * 1024 * 1024;
/// The furthest back `session_transcript` ever reads, however large the file claims to be: the
/// reply is what was found inside it.
const TRANSCRIPT_WINDOW_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// The JSON size of one `session_transcript` reply. The newest entries that fit are kept.
const TRANSCRIPT_REPLY_MAX_BYTES: usize = 16 * 1024 * 1024;
/// The JSON size of one entry's blocks; the rest are replaced by a marker. A quarter of the
/// reply, so the newest entries always fit in it.
const ENTRY_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Blocks in one entry; the rest are replaced by a marker. Each costs the UI a component,
/// however little text it holds.
const ENTRY_MAX_BLOCKS: usize = 500;
/// Blocks in one `session_transcript` reply. The newest entries that fit are kept.
const REPLY_MAX_BLOCKS: usize = 2000;
/// JSON values in the content of one transcript line. Each costs up to 600 bytes of memory, which
/// makes a window full of tiny ones cost gigabytes; a line past this is skipped as malformed.
const LINE_MAX_VALUES: usize = 500_000;
/// The same for a line that is read only for the tool results it holds.
const SHALLOW_MAX_VALUES: usize = 20_000;

const TITLE_MAX_CHARS: usize = 120;
const PREVIEW_MAX_CHARS: usize = 2000;
/// The input of an `Edit`, which its change is drawn from: as much as a text block may hold.
const EDIT_INPUT_MAX_CHARS: usize = TEXT_MAX_CHARS;
/// One text or thinking block, marker included.
pub(crate) const TEXT_MAX_CHARS: usize = 64 * 1024;
/// How a cut text or thinking block ends.
const TRUNCATED_MARKER: &str = "\n[… truncated]";
/// What a tool call is about, in one line.
const TARGET_MAX_CHARS: usize = 120;
/// Questions in one call, and choices in one question.
const QUESTIONS_MAX: usize = 10;
/// Short values shown as they are: branch, model, permission mode, stop reason, tool name, uuid.
pub(crate) const LABEL_MAX_CHARS: usize = 256;
/// A working directory longer than any system's path limit is not one. It is never cut: a cut
/// path names a different folder.
const DIR_MAX_BYTES: usize = 32 * 1024;
/// A session id is handed to the agent CLI as an argument.
const ID_MAX_CHARS: usize = 128;
/// The furthest a JavaScript `Date` reaches either side of the epoch, in milliseconds.
pub(crate) const DATE_MAX_MS: i64 = 8_640_000_000_000_000;
/// JavaScript's `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
/// Every entry has a block, so no reply could hold more.
const MAX_TRANSCRIPT_ENTRIES: usize = REPLY_MAX_BLOCKS;

/// How Claude Code begins the `user` line it writes when the operator ends a turn: the whole of it
/// is `[Request interrupted by user]`, or the same with `for tool use`.
const INTERRUPTED: &str = "[Request interrupted by user";
/// How the `user` line that records a local slash command begins. A slash command that is itself a
/// prompt begins with `<command-message>` instead.
const COMMAND_NAME: &str = "<command-name>";
/// How the line begins that says the agent will not be asked about the command that follows it.
const COMMAND_CAVEAT: &str = "<local-command-caveat>";
/// How the output of a `!` command begins. Unless a caveat came before the command, the agent is
/// asked to respond to it.
const BASH_OUTPUT: [&str; 2] = ["<bash-stdout>", "<bash-stderr>"];
/// How the `user` line that records a slash command that is itself a prompt begins.
const COMMAND_MESSAGE: &str = "<command-message>";
/// How the output of a slash command begins.
const COMMAND_OUTPUT: [&str; 2] = ["<local-command-stdout>", "<local-command-stderr>"];
/// How a `!` command begins.
const BASH_INPUT: &str = "<bash-input>";
/// How the `user` line begins that says a task the agent started has ended, or has news.
const TASK_NOTIFICATION: &str = "<task-notification>";
/// How the injected lines begin that carry what another agent or session says.
const FROM_OTHERS: [&str; 2] = ["Another Claude session sent a message:", "[Cross-session "];
/// How every `user` line that records a command run beside the conversation begins.
const LOCAL_COMMAND: [&str; 5] = [
    COMMAND_NAME,
    "<local-command-",
    BASH_INPUT,
    BASH_OUTPUT[0],
    BASH_OUTPUT[1],
];

// ---------------------------------------------------------------------------------------------
// Contract types (serialised to the UI)
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LastEntryKind {
    User,
    AssistantText,
    ToolUse,
    ToolResult,
    Other,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfo {
    pub last_touch_ms: i64,
    pub ttl_seconds: u32,
    pub cached_tokens: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub source: String,
    pub store_key: String,
    pub project_dir: String,
    pub title: Option<String>,
    pub last_prompt: Option<String>,
    pub git_branch: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub started_at_ms: Option<i64>,
    pub last_activity_ms: i64,
    pub file_mtime_ms: i64,
    pub file_size_bytes: u64,
    pub last_entry: Option<LastEntryKind>,
    pub last_stop_reason: Option<String>,
    pub cache: Option<CacheInfo>,
    pub context_tokens: Option<u64>,
    pub total_cost_usd: Option<f64>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TranscriptBlock {
    Text {
        text: String,
    },
    Thinking {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolUse {
        id: Option<String>,
        name: String,
        input_preview: String,
        tool: ToolKind,
        /// What it is about: a file's name, the first line of a command, a pattern.
        target: Option<String>,
        /// What the agent asks the operator: all of it, or nothing.
        questions: Vec<ToolQuestion>,
    },
    #[serde(rename_all = "camelCase")]
    ToolResult {
        tool_use_id: Option<String>,
        preview: String,
        is_error: bool,
    },
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Command,
    Read,
    Edit,
    Search,
    Web,
    Agent,
    Question,
    Other,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ToolQuestion {
    pub text: String,
    pub choices: Vec<String>,
}

/// Whose words a user line is. Only an `Operator` one starts a turn.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UserLineKind {
    Operator,
    /// The operator's too, sent while the agent was busy.
    Queued,
    Command,
    Shell,
    Compaction,
    Interruption,
    Notification,
    Other,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptEntry {
    pub uuid: String,
    pub timestamp_ms: Option<i64>,
    /// `user`, `assistant`, or `system` for a user-role line the harness injected (`isMeta`) and
    /// for a command that is recorded on a line of type `system`.
    pub role: &'static str,
    pub model: Option<String>,
    pub blocks: Vec<TranscriptBlock>,
    /// Why the agent stopped here, as it says.
    pub stop_reason: Option<String>,
    /// For a user or system line.
    pub user_kind: Option<UserLineKind>,
    /// The agent's program wrote this in place of an answer.
    pub api_error: bool,
    /// What the entry is told apart by, the same from the transcript file and from the live
    /// stream (see [`dedupe_key`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// The source seam
// ---------------------------------------------------------------------------------------------

/// One place sessions come from. Implementations must be cheap to call repeatedly: the UI polls
/// `scan` to keep its sidebar live.
pub trait SessionSource: Send + Sync {
    /// The `source` value on every summary this returns.
    fn id(&self) -> &'static str;
    /// Every session, or only those whose transcript changed after `modified_since_ms`.
    fn scan(&self, modified_since_ms: Option<i64>) -> Vec<SessionSummary>;
    /// The last `max_entries` conversation entries of one session.
    fn transcript(
        &self,
        store_key: &str,
        id: &str,
        max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String>;
    /// One session's conversation from the last line the operator began a turn with.
    fn last_turn(&self, store_key: &str, id: &str) -> Result<Vec<TranscriptEntry>, String>;
    /// The agents that one session's own agent started, and theirs.
    fn agents(&self, store_key: &str, id: &str) -> Result<Vec<SessionAgent>, String>;
    /// What one session used, in tokens per model, read from the whole of its transcripts.
    fn metrics(&self, store_key: &str, id: &str) -> Result<SessionMetrics, String>;
}

/// Tauri-managed: the sources the commands read from.
pub struct SessionIndex {
    sources: Vec<Arc<dyn SessionSource>>,
}

impl Default for SessionIndex {
    fn default() -> Self {
        Self {
            sources: vec![
                Arc::new(ClaudeCodeSource::new(default_claude_projects_dir())),
                Arc::new(crate::antigravity::AntigravitySource::default_local()),
            ],
        }
    }
}

impl SessionIndex {
    pub(crate) fn scan(&self, modified_since_ms: Option<i64>) -> Vec<SessionSummary> {
        let mut all: Vec<SessionSummary> = self
            .sources
            .iter()
            .flat_map(|s| s.scan(modified_since_ms))
            .collect();
        sort_by_activity(&mut all);
        all
    }

    /// Finds the configured source by id, defaulting to Claude Code when omitted for backward
    /// compatibility with callers that do not pass `source`.
    pub(crate) fn source_for(&self, source_id: Option<&str>) -> Result<&dyn SessionSource, String> {
        let wanted = source_id.filter(|s| !s.is_empty()).unwrap_or(CLAUDE_CODE);
        self.sources
            .iter()
            .find(|source| source.id() == wanted)
            .map(Arc::as_ref)
            .ok_or_else(|| format!("unknown session source: {wanted}"))
    }
}

fn sort_by_activity(sessions: &mut [SessionSummary]) {
    sessions.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// `$CLAUDE_CONFIG_DIR/projects` when Claude Code has been told to keep its state elsewhere,
/// else `~/.claude/projects`.
pub fn default_claude_projects_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir).join("projects");
    }
    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = std::env::var_os(home_var)
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".claude").join("projects")
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// `sessions_scan { modifiedSinceMs? } -> SessionSummary[]`, newest activity first.
///
/// The scan stats every transcript and reads the changed ones, so it runs on the blocking pool:
/// the event loop and the async workers stay free.
#[tauri::command]
pub async fn sessions_scan(
    index: tauri::State<'_, Arc<SessionIndex>>,
    modified_since_ms: Option<f64>,
) -> Result<Vec<SessionSummary>, String> {
    let index = Arc::clone(index.inner());
    let since = modified_since_ms.map(|ms| ms as i64);
    tauri::async_runtime::spawn_blocking(move || index.scan(since))
        .await
        .map_err(|e| format!("session scan failed: {e}"))
}

/// `session_transcript { storeKey, id, maxEntries?, source? } -> TranscriptEntry[]`.
#[tauri::command]
pub async fn session_transcript(
    index: tauri::State<'_, Arc<SessionIndex>>,
    store_key: String,
    id: String,
    max_entries: Option<usize>,
    source: Option<String>,
) -> Result<Vec<TranscriptEntry>, String> {
    let index = Arc::clone(index.inner());
    let max = max_entries.map(|max| max.clamp(1, MAX_TRANSCRIPT_ENTRIES));
    tauri::async_runtime::spawn_blocking(move || {
        let src = index.source_for(source.as_deref())?;
        match max {
            Some(max) => src.transcript(&store_key, &id, max),
            None => src.last_turn(&store_key, &id),
        }
    })
    .await
    .map_err(|e| format!("transcript read failed: {e}"))?
}

/// `session_agents { storeKey, id, source? } -> SessionAgent[]`, newest activity first.
#[tauri::command]
pub async fn session_agents(
    index: tauri::State<'_, Arc<SessionIndex>>,
    store_key: String,
    id: String,
    source: Option<String>,
) -> Result<Vec<SessionAgent>, String> {
    let index = Arc::clone(index.inner());
    tauri::async_runtime::spawn_blocking(move || {
        index.source_for(source.as_deref())?.agents(&store_key, &id)
    })
    .await
    .map_err(|e| format!("agents read failed: {e}"))?
}

/// `session_metrics { storeKey, id, source? } -> SessionMetrics`. Reads whole files, so only on request.
#[tauri::command]
pub async fn session_metrics(
    index: tauri::State<'_, Arc<SessionIndex>>,
    store_key: String,
    id: String,
    source: Option<String>,
) -> Result<SessionMetrics, String> {
    let index = Arc::clone(index.inner());
    tauri::async_runtime::spawn_blocking(move || {
        index
            .source_for(source.as_deref())?
            .metrics(&store_key, &id)
    })
    .await
    .map_err(|e| format!("metrics read failed: {e}"))?
}

// ---------------------------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------------------------

/// Reads Claude Code's transcript store.
pub struct ClaudeCodeSource {
    root: PathBuf,
    cache: Mutex<HashMap<PathBuf, CachedSummary>>,
    /// Transcripts whose last read failed. Every scan retries them, however old they are.
    /// Locked after `cache` where both are held.
    unread: Mutex<HashSet<PathBuf>>,
    /// How many transcripts have been read and summarised (cache misses). Diagnostic only.
    parses: AtomicUsize,
}

struct CachedSummary {
    mtime_ms: i64,
    size: u64,
    summary: SessionSummary,
}

/// One top-level `*.jsonl` found under the store.
struct TranscriptFile {
    path: PathBuf,
    store_key: String,
    id: String,
    mtime_ms: i64,
    size: u64,
}

impl ClaudeCodeSource {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            cache: Mutex::new(HashMap::new()),
            unread: Mutex::new(HashSet::new()),
            parses: AtomicUsize::new(0),
        }
    }

    /// Cache misses so far: how many transcripts were actually opened and read.
    #[cfg(test)]
    pub fn parse_count(&self) -> usize {
        self.parses.load(Ordering::Relaxed)
    }

    /// Every `<root>/<storeKey>/<id>.jsonl`. Subdirectories of a store (`<uuid>/`, `memory/`)
    /// and anything that is not a top-level `.jsonl` file are ignored. So is `agent-<id>.jsonl`,
    /// which is where older versions of Claude Code kept a subagent's transcript.
    fn list_files_filtered(
        &self,
        modified_since_ms: Option<i64>,
        unread: Option<&HashSet<PathBuf>>,
    ) -> Vec<TranscriptFile> {
        let mut out = Vec::new();
        let Ok(stores) = std::fs::read_dir(&self.root) else {
            return out;
        };
        for store in stores.flatten() {
            let store_path = store.path();
            let is_dir = match store.file_type() {
                Ok(ft) if ft.is_dir() => true,
                Ok(ft) if ft.is_symlink() => store_path.is_dir(),
                _ => false,
            };
            if !is_dir {
                continue;
            }
            let Some(store_key) = store.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(entries) = std::fs::read_dir(&store_path) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".jsonl")) else {
                    continue;
                };
                if !is_session_id(id) || id.starts_with("agent-") {
                    continue;
                }
                // On Windows the directory listing already carries size and mtime, so this is
                // free; elsewhere it is one stat per file.
                let Ok(meta) = entry.metadata() else { continue };
                if !meta.is_file() {
                    continue;
                }
                let f_mtime = mtime_ms(&meta);
                let path = if modified_since_ms.is_some_and(|since| f_mtime <= since) {
                    let Some(unread) = unread else { continue };
                    let path = entry.path();
                    if !unread.contains(&path) {
                        continue;
                    }
                    path
                } else {
                    entry.path()
                };
                out.push(TranscriptFile {
                    path,
                    store_key: store_key.clone(),
                    id: id.to_owned(),
                    mtime_ms: f_mtime,
                    size: meta.len(),
                });
            }
        }
        out
    }

    fn transcript_path(&self, store_key: &str, id: &str) -> Result<PathBuf, String> {
        validate_component(store_key, "storeKey")?;
        validate_component(id, "id")?;
        if !is_session_id(id) {
            return Err(format!("invalid id: {id:?}"));
        }
        Ok(self.root.join(store_key).join(format!("{id}.jsonl")))
    }
}

impl SessionSource for ClaudeCodeSource {
    fn id(&self) -> &'static str {
        CLAUDE_CODE
    }

    fn scan(&self, modified_since_ms: Option<i64>) -> Vec<SessionSummary> {
        // Snapshot retries without holding the mutex across filesystem I/O.
        let retries = modified_since_ms.and_then(|_| {
            let unread = self.unread.lock().unwrap();
            (!unread.is_empty()).then(|| unread.clone())
        });
        let files = self.list_files_filtered(modified_since_ms, retries.as_ref());

        // A full scan is also when sessions deleted from disk leave the cache.
        if modified_since_ms.is_none() {
            let live: HashSet<&Path> = files.iter().map(|f| f.path.as_path()).collect();
            let mut cache = self.cache.lock().unwrap();
            cache.retain(|path, _| live.contains(path.as_path()));
            let mut unread = self.unread.lock().unwrap();
            unread.retain(|path| live.contains(path.as_path()));
        }

        if files.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(files.len());
        let mut misses: Vec<&TranscriptFile> = Vec::new();
        {
            let cache = self.cache.lock().unwrap();
            let mut unread = self.unread.lock().unwrap();
            for f in &files {
                match cache.get(&f.path) {
                    Some(hit) if hit.mtime_ms == f.mtime_ms && hit.size == f.size => {
                        unread.remove(&f.path);
                        out.push(hit.summary.clone())
                    }
                    _ => misses.push(f),
                }
            }
        }

        // Cold start reads a head and a tail of every transcript: spread it over a few threads.
        // The lock is not held while reading, so two overlapping scans at worst both read a file.
        let fresh = summarise_in_parallel(&misses);
        self.parses.fetch_add(fresh.len(), Ordering::Relaxed);
        {
            let mut cache = self.cache.lock().unwrap();
            let mut unread = self.unread.lock().unwrap();
            for (f, summary) in fresh {
                let Some(summary) = summary else {
                    // What was last read of it is better than nothing, and nothing is better
                    // than a row with no folder and no title.
                    out.extend(cache.get(&f.path).map(|last| last.summary.clone()));
                    unread.insert(f.path.clone());
                    continue;
                };
                unread.remove(&f.path);
                cache.insert(
                    f.path.clone(),
                    CachedSummary {
                        mtime_ms: f.mtime_ms,
                        size: f.size,
                        summary: summary.clone(),
                    },
                );
                out.push(summary);
            }
        }

        sort_by_activity(&mut out);
        out
    }

    fn transcript(
        &self,
        store_key: &str,
        id: &str,
        max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String> {
        let path = self.transcript_path(store_key, id)?;
        read_transcript(&path, Some(max_entries))
    }

    fn last_turn(&self, store_key: &str, id: &str) -> Result<Vec<TranscriptEntry>, String> {
        let path = self.transcript_path(store_key, id)?;
        read_transcript(&path, None)
    }

    fn agents(&self, store_key: &str, id: &str) -> Result<Vec<SessionAgent>, String> {
        let transcript = self.transcript_path(store_key, id)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        read_agents(&transcript.with_extension(""), now.map_or(0, date_ms))
    }

    fn metrics(&self, store_key: &str, id: &str) -> Result<SessionMetrics, String> {
        read_metrics(&self.transcript_path(store_key, id)?)
    }
}

/// `(file, summary)` for every miss, with no summary for a file that could not be read.
fn summarise_in_parallel<'a>(
    misses: &[&'a TranscriptFile],
) -> Vec<(&'a TranscriptFile, Option<SessionSummary>)> {
    if misses.is_empty() {
        return Vec::new();
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .min(misses.len());
    let next = AtomicUsize::new(0);
    let results = Mutex::new(Vec::with_capacity(misses.len()));
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(f) = misses.get(i) else { break };
                let summary = summarise_file(f).ok();
                results.lock().unwrap().push((*f, summary));
            });
        }
    });
    results.into_inner().unwrap()
}

/// A path component the UI supplied: it must name something directly inside the store.
fn validate_component(value: &str, what: &str) -> Result<(), String> {
    let bad = value.is_empty()
        || value == "."
        || value.contains("..")
        || value
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '\0') || c.is_control());
    if bad {
        return Err(format!("invalid {what}: {value:?}"));
    }
    Ok(())
}

/// `^[0-9A-Za-z][0-9A-Za-z_-]*$`: an id reaches the agent CLI's command line, so a file named
/// like an option (`--dangerously-skip-permissions.jsonl`) is not a session.
pub(crate) fn is_session_id(id: &str) -> bool {
    id.len() <= ID_MAX_CHARS
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

pub(crate) fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, date_ms)
}

/// Milliseconds since the epoch, or 0 when a JavaScript `Date` cannot hold them. Some Unix file
/// systems can record such a time; Windows cannot.
pub(crate) fn date_ms(since_epoch: Duration) -> i64 {
    i64::try_from(since_epoch.as_millis())
        .ok()
        .filter(|ms| *ms <= DATE_MAX_MS)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// Transcript lines, as much as a summary needs
// ---------------------------------------------------------------------------------------------

/// One transcript line. Every field is optional and unknown fields are skipped without being
/// built, so the dozens of bookkeeping line types cost a scan and nothing else. A line whose
/// known fields have an unexpected type fails to parse and is skipped like any malformed line.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct RawLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<RawTimestamp>,
    cwd: Option<String>,
    git_branch: Option<String>,
    is_sidechain: Option<bool>,
    is_meta: Option<bool>,
    is_compact_summary: Option<bool>,
    tool_ends_turn: Option<bool>,
    permission_mode: Option<String>,
    message: Option<RawMessage>,
    subtype: Option<String>,
    compact_metadata: Option<RawCompact>,
    custom_title: Option<String>,
    ai_title: Option<String>,
    last_prompt: Option<String>,
    #[serde(rename = "totalCostUSD")]
    total_cost_usd: Option<f64>,
    query_source: Option<String>,
}

/// What is read of a line that may be many megabytes long. Nothing else in it is built, so it
/// costs no memory beyond its own bytes.
#[derive(Deserialize, Default)]
#[serde(default)]
struct LongLine {
    timestamp: Option<RawTimestamp>,
    cwd: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawCompact {
    trigger: Option<String>,
}

pub(crate) enum RawTimestamp {
    Iso(String),
    EpochMs(f64),
}

/// By hand because an `untagged` enum builds whatever it is given before it looks at it.
impl<'de> Deserialize<'de> for RawTimestamp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TimestampVisitor;
        impl Visitor<'_> for TimestampVisitor {
            type Value = RawTimestamp;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a timestamp")
            }
            fn visit_str<E>(self, text: &str) -> Result<RawTimestamp, E> {
                Ok(RawTimestamp::Iso(text.to_owned()))
            }
            fn visit_u64<E>(self, ms: u64) -> Result<RawTimestamp, E> {
                Ok(RawTimestamp::EpochMs(ms as f64))
            }
            fn visit_i64<E>(self, ms: i64) -> Result<RawTimestamp, E> {
                Ok(RawTimestamp::EpochMs(ms as f64))
            }
            fn visit_f64<E>(self, ms: f64) -> Result<RawTimestamp, E> {
                Ok(RawTimestamp::EpochMs(ms))
            }
        }
        deserializer.deserialize_any(TimestampVisitor)
    }
}

impl RawTimestamp {
    pub(crate) fn ms(&self) -> Option<i64> {
        match self {
            RawTimestamp::Iso(s) => parse_iso8601_ms(s),
            // NaN compares false, so it is dropped with everything out of range.
            RawTimestamp::EpochMs(n) if n.abs() <= DATE_MAX_MS as f64 => Some(*n as i64),
            RawTimestamp::EpochMs(_) => None,
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawMessage {
    model: Option<String>,
    stop_reason: Option<String>,
    content: Option<RawContent>,
    usage: Option<RawUsage>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawContent {
    Text(String),
    Blocks(Vec<RawBlock>),
    /// Anything else (a shape this build does not know): the line still counts as an entry.
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawBlock {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
}

#[derive(Deserialize, Default, Clone, Copy)]
#[serde(default)]
struct RawUsage {
    input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation: Option<RawCacheCreation>,
}

#[derive(Deserialize, Default, Clone, Copy)]
#[serde(default)]
struct RawCacheCreation {
    ephemeral_1h_input_tokens: Option<u64>,
    ephemeral_5m_input_tokens: Option<u64>,
}

impl RawUsage {
    fn written(&self) -> u64 {
        self.cache_creation_input_tokens.unwrap_or(0)
    }
    fn cached(&self) -> u64 {
        self.cache_read_input_tokens
            .unwrap_or(0)
            .saturating_add(self.written())
            .min(MAX_SAFE_INTEGER)
    }
    fn context(&self) -> u64 {
        self.input_tokens
            .unwrap_or(0)
            .saturating_add(self.cached())
            .min(MAX_SAFE_INTEGER)
    }
    fn written_1h(&self) -> u64 {
        self.cache_creation
            .and_then(|c| c.ephemeral_1h_input_tokens)
            .unwrap_or(0)
    }
    fn written_5m(&self) -> u64 {
        self.cache_creation
            .and_then(|c| c.ephemeral_5m_input_tokens)
            .unwrap_or(0)
    }
    /// The request wrote something to the cache, so it says which lifetime the session uses.
    fn wrote_cache(&self) -> bool {
        self.written() > 0 || self.written_1h() > 0 || self.written_5m() > 0
    }
}

impl RawLine {
    fn is_main_chain(&self) -> bool {
        self.is_sidechain != Some(true)
    }

    /// The folder this line ran in. One with a line break or another control character in its name
    /// is refused: it can be shown, copied, pasted and typed only as something else.
    fn usable_cwd(&self) -> Option<String> {
        let unusable = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
        self.cwd
            .clone()
            .filter(|c| !c.is_empty() && c.len() <= DIR_MAX_BYTES && !c.contains(unusable))
    }

    /// The prompt a person typed on this `user` line, if it holds one: not a tool result, not a
    /// harness-injected line, not a wrapper such as `<command-name>…` or `<ide_opened_file>…`.
    fn real_prompt(&self) -> Option<&str> {
        if self.is_meta == Some(true) || self.is_compact_summary == Some(true) {
            return None;
        }
        self.texts()
            .into_iter()
            .find(|text| !text.is_empty() && !text.starts_with('<') && !is_interrupt_marker(text))
    }

    /// The text of this line's message, or of each of its text blocks, trimmed.
    fn texts(&self) -> Vec<&str> {
        match self.message.as_ref().and_then(|m| m.content.as_ref()) {
            Some(RawContent::Text(text)) => vec![text.trim()],
            Some(RawContent::Blocks(blocks)) => blocks
                .iter()
                .filter(|b| b.kind.as_deref() == Some("text"))
                .filter_map(|b| b.text.as_deref())
                .map(str::trim)
                .collect(),
            _ => Vec::new(),
        }
    }

    /// The whole of this `user` line records a command run beside the conversation.
    fn is_local_command(&self) -> bool {
        let content = self.message.as_ref().and_then(|m| m.content.as_ref());
        let only_text = match content {
            Some(RawContent::Blocks(blocks)) => {
                blocks.iter().all(|b| b.kind.as_deref() == Some("text"))
            }
            _ => true,
        };
        let texts = self.texts();
        only_text
            && !texts.is_empty()
            && texts
                .iter()
                .all(|text| LOCAL_COMMAND.iter().any(|tag| text.starts_with(tag)))
    }

    /// What this `user` line makes the last entry, or `None` when it says nothing about whose
    /// turn it is. `command` is what the lines before it said about a local command, and is
    /// updated for the next.
    fn user_entry(&self, command: &mut LocalCommand) -> Option<LastEntryKind> {
        let before = std::mem::take(command);
        // The operator ended the turn: no reply follows, ever.
        if self.texts().into_iter().any(is_interrupt_marker) {
            return Some(LastEntryKind::AssistantText);
        }
        if self.has_block("tool_result") {
            // `toolEndsTurn` marks a tool whose result *is* the end of the turn — an SDK run's
            // `StructuredOutput`. No reply follows it, ever, so it is not "a tool finished and
            // the agent has not replied yet": the turn ended, which is what `assistant_text`
            // tells the status rule.
            return Some(if self.tool_ends_turn == Some(true) {
                LastEntryKind::AssistantText
            } else {
                LastEntryKind::ToolResult
            });
        }
        if self.is_local_command() {
            let begins = |tag: &str| self.texts().iter().any(|text| text.starts_with(tag));
            if BASH_OUTPUT.into_iter().any(begins) {
                return (before != LocalCommand::Caveat).then_some(LastEntryKind::User);
            }
            *command = if begins(COMMAND_CAVEAT) {
                LocalCommand::Caveat
            } else if !begins(COMMAND_NAME) {
                before
            } else if before == LocalCommand::Caveat {
                LocalCommand::None
            } else {
                LocalCommand::Named
            };
            return None;
        }
        if self.is_compact_summary == Some(true) {
            return None;
        }
        if self.is_meta == Some(true) {
            // A command that goes on to ask the agent something (`/goal`) writes its prompt so.
            return (before == LocalCommand::Named).then_some(LastEntryKind::User);
        }
        Some(
            match self.message.as_ref().and_then(|m| m.content.as_ref()) {
                Some(RawContent::Text(_) | RawContent::Blocks(_)) => LastEntryKind::User,
                _ => LastEntryKind::Other,
            },
        )
    }

    /// What this `assistant` line makes the last entry, which was `previous`. Claude Code writes
    /// one line per block as each is finished, so most lines are not the end of the turn.
    fn assistant_entry(&self, previous: Option<LastEntryKind>) -> LastEntryKind {
        if self.has_block("tool_use") {
            return LastEntryKind::ToolUse;
        }
        let stop = self.message.as_ref().and_then(|m| m.stop_reason.as_deref());
        let goes_on = matches!(stop, Some("tool_use" | "pause_turn"));
        let thinking_only = self.texts().is_empty()
            && (self.has_block("thinking") || self.has_block("redacted_thinking"));
        if stop.is_some() && !goes_on && !thinking_only {
            return LastEntryKind::AssistantText;
        }
        match previous {
            // More is certain to follow, so what was asked still has no answer.
            Some(asked @ (LastEntryKind::User | LastEntryKind::ToolResult))
                if goes_on || (thinking_only && stop.is_none()) =>
            {
                asked
            }
            _ => LastEntryKind::Other,
        }
    }

    fn has_block(&self, kind: &str) -> bool {
        match self.message.as_ref().and_then(|m| m.content.as_ref()) {
            Some(RawContent::Blocks(blocks)) => {
                blocks.iter().any(|b| b.kind.as_deref() == Some(kind))
            }
            _ => false,
        }
    }
}

/// What the `user` lines just read said about a local command.
#[derive(Clone, Copy, Default, PartialEq)]
enum LocalCommand {
    #[default]
    None,
    /// The agent will not be asked about the command that comes next.
    Caveat,
    /// A slash command ran, and an injected line that follows it is its prompt.
    Named,
}

pub(crate) fn is_interrupt_marker(text: &str) -> bool {
    text.strip_prefix(INTERRUPTED)
        .and_then(|rest| rest.strip_suffix(']'))
        .is_some_and(|rest| !rest.contains(']'))
}

/// The requests the session's own conversation made, as opposed to a subagent's or a side query
/// (title, compaction). `sdk` is the only value seen on the machine this was written on, where
/// every session runs through the SDK entrypoints; `repl_main_thread` is the interactive CLI's.
fn is_main_loop_query(source: Option<&str>) -> bool {
    matches!(source, Some(s) if s == "sdk" || s.starts_with("repl_main_thread"))
}

// ---------------------------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------------------------

/// Folds transcript lines into a [`SessionSummary`]. `head` sees lines from the start of the
/// file, `tail` lines from the end; for a small file every line goes through both.
#[derive(Default)]
struct Summariser {
    // From the head.
    started_at_ms: Option<i64>,
    head_cwd: Option<String>,
    first_prompt: Option<String>,
    head_git_branch: Option<String>,
    head_permission_mode: Option<String>,
    // From the tail.
    tail_cwd: Option<String>,
    custom_title: Option<String>,
    ai_title: Option<String>,
    last_prompt: Option<String>,
    git_branch: Option<String>,
    permission_mode: Option<String>,
    model: Option<String>,
    last_ts_ms: Option<i64>,
    last_entry: Option<LastEntryKind>,
    command: LocalCommand,
    last_stop_reason: Option<String>,
    last_usage: Option<RawUsage>,
    ttl_seconds: Option<u32>,
    last_assistant_ms: Option<i64>,
    last_main_request_ms: Option<i64>,
    last_any_request_ms: Option<i64>,
    total_cost_usd: Option<f64>,
}

impl Summariser {
    fn head(&mut self, line: &RawLine) {
        if self.started_at_ms.is_none() {
            self.started_at_ms = line.timestamp.as_ref().and_then(RawTimestamp::ms);
        }
        if self.head_cwd.is_none() {
            self.head_cwd = line.usable_cwd();
        }
        if self.head_git_branch.is_none() {
            self.head_git_branch = line.git_branch.clone().filter(|b| !b.is_empty());
        }
        if line.kind.as_deref() == Some("user") && line.is_main_chain() {
            if self.head_permission_mode.is_none() {
                self.head_permission_mode = line.permission_mode.clone();
            }
            if self.first_prompt.is_none() {
                self.first_prompt = line.real_prompt().map(|p| cut_title(p, TITLE_MAX_CHARS));
            }
        }
    }

    fn tail(&mut self, line: &RawLine) {
        let ts = line.timestamp.as_ref().and_then(RawTimestamp::ms);
        if let Some(ts) = ts {
            self.last_ts_ms = Some(self.last_ts_ms.map_or(ts, |prev| prev.max(ts)));
        }
        if self.tail_cwd.is_none() {
            self.tail_cwd = line.usable_cwd();
        }
        if let Some(branch) = line.git_branch.as_ref().filter(|b| !b.is_empty()) {
            self.git_branch = Some(branch.clone());
        }

        match line.kind.as_deref() {
            Some("user") if line.is_main_chain() => {
                if let Some(mode) = &line.permission_mode {
                    self.permission_mode = Some(mode.clone());
                }
                if let Some(entry) = line.user_entry(&mut self.command) {
                    self.last_entry = Some(entry);
                }
            }
            Some("assistant") if line.is_main_chain() => {
                let message = line.message.as_ref();
                self.last_entry = Some(line.assistant_entry(self.last_entry));
                self.command = LocalCommand::None;
                self.last_stop_reason = message.and_then(|m| m.stop_reason.clone());
                // `<synthetic>` marks a message Claude Code wrote itself (an API error notice):
                // it has no model and its usage is all zeroes.
                if let Some(model) = message
                    .and_then(|m| m.model.as_ref())
                    .filter(|m| !m.is_empty() && m.as_str() != "<synthetic>")
                {
                    self.model = Some(model.clone());
                }
                if let Some(usage) = message.and_then(|m| m.usage).filter(|u| u.context() > 0) {
                    self.last_usage = Some(usage);
                    if ts.is_some() {
                        self.last_assistant_ms = ts;
                    }
                    if usage.wrote_cache() {
                        self.ttl_seconds = Some(if usage.written_1h() > 0 { 3600 } else { 300 });
                    }
                }
            }
            // `/compact` runs only between turns, so the agent is back at its prompt. An automatic
            // one happens in the middle of a turn and changes nothing.
            Some("system")
                if line.is_main_chain()
                    && line.subtype.as_deref() == Some("compact_boundary")
                    && line
                        .compact_metadata
                        .as_ref()
                        .is_some_and(|compact| compact.trigger.as_deref() == Some("manual")) =>
            {
                self.last_entry = Some(LastEntryKind::AssistantText);
            }
            // The name the operator gave the session; an empty one takes it back.
            Some("custom-title") => {
                if let Some(title) = line.custom_title.as_deref() {
                    let title = cut_title(title, TITLE_MAX_CHARS);
                    self.custom_title = Some(title).filter(|title| !title.is_empty());
                }
            }
            Some("ai-title") => {
                if let Some(title) = line.ai_title.as_deref().map(str::trim) {
                    if !title.is_empty() {
                        self.ai_title = Some(cut_title(title, TITLE_MAX_CHARS));
                    }
                }
            }
            Some("last-prompt") => {
                if let Some(prompt) = line.last_prompt.as_ref().filter(|p| !p.is_empty()) {
                    self.last_prompt = Some(truncate_chars(prompt, PREVIEW_MAX_CHARS));
                }
            }
            Some("cost-state") => {
                if line.total_cost_usd.is_some() {
                    self.total_cost_usd = line.total_cost_usd;
                }
            }
            Some("api-request") => {
                if let Some(ts) = ts {
                    let newer = |prev: Option<i64>| Some(prev.map_or(ts, |p| p.max(ts)));
                    self.last_any_request_ms = newer(self.last_any_request_ms);
                    if is_main_loop_query(line.query_source.as_deref()) {
                        self.last_main_request_ms = newer(self.last_main_request_ms);
                    }
                }
            }
            _ => {}
        }
    }

    fn has_usage(&self) -> bool {
        self.last_usage.is_some()
    }

    fn has_title(&self) -> bool {
        self.custom_title.is_some() || self.ai_title.is_some() || self.first_prompt.is_some()
    }

    /// Forget everything the head taught, before reading a wider head.
    fn reset_head(&mut self) {
        let tail = std::mem::take(self);
        *self = Summariser {
            started_at_ms: None,
            head_cwd: None,
            first_prompt: None,
            head_git_branch: None,
            head_permission_mode: None,
            ..tail
        };
    }

    /// Forget everything the tail taught, before reading a wider tail.
    fn reset_tail(&mut self) {
        let old = std::mem::take(self);
        *self = Summariser {
            started_at_ms: old.started_at_ms,
            head_cwd: old.head_cwd,
            first_prompt: old.first_prompt,
            head_git_branch: old.head_git_branch,
            head_permission_mode: old.head_permission_mode,
            ..Summariser::default()
        };
    }

    fn finish(self, file: &TranscriptFile) -> SessionSummary {
        let cache = self.last_usage.map(|usage| CacheInfo {
            // Not every entrypoint records its requests, and a session can move from one that
            // does to one that does not: a reply after the last request recorded had one too.
            last_touch_ms: self
                .last_main_request_ms
                .or(self.last_any_request_ms)
                .max(self.last_assistant_ms)
                .or(self.last_ts_ms)
                .unwrap_or(file.mtime_ms),
            ttl_seconds: self.ttl_seconds.unwrap_or(300),
            cached_tokens: usage.cached(),
        });
        let label = |text: Option<String>| text.map(|t| truncate_chars(&t, LABEL_MAX_CHARS));
        SessionSummary {
            id: file.id.clone(),
            source: CLAUDE_CODE.to_owned(),
            store_key: file.store_key.clone(),
            // The first `cwd` is where the session was started, which is where it must be
            // resumed from; a later one may be a directory the agent moved into.
            project_dir: self
                .head_cwd
                .or(self.tail_cwd)
                .map(|cwd| normalise_dir(&cwd))
                .unwrap_or_default(),
            title: self.custom_title.or(self.ai_title).or(self.first_prompt),
            last_prompt: self.last_prompt,
            git_branch: label(self.git_branch.or(self.head_git_branch)),
            model: label(self.model),
            permission_mode: label(self.permission_mode.or(self.head_permission_mode)),
            started_at_ms: self.started_at_ms,
            last_activity_ms: self.last_ts_ms.unwrap_or(file.mtime_ms),
            file_mtime_ms: file.mtime_ms,
            file_size_bytes: file.size,
            last_entry: self.last_entry,
            last_stop_reason: label(self.last_stop_reason),
            cache,
            context_tokens: self.last_usage.map(|u| u.context()),
            total_cost_usd: self.total_cost_usd,
        }
    }
}

/// Read a bounded head and tail of one transcript and summarise it.
fn summarise_file(file: &TranscriptFile) -> std::io::Result<SessionSummary> {
    let mut handle = File::open(&file.path)?;
    let size = file.size;
    let mut summary = Summariser::default();

    if size <= HEAD_BYTES + TAIL_BYTES {
        // Small enough to read whole: every line is both head and tail.
        let bytes = read_head(&mut handle, size, size)?;
        for line in parse_lines(&bytes) {
            summary.head(&line);
            summary.tail(&line);
        }
        return Ok(summary.finish(file));
    }

    for line in parse_lines(&read_head(&mut handle, HEAD_BYTES, size)?) {
        summary.head(&line);
    }
    for line in parse_lines(&read_tail(&mut handle, TAIL_BYTES, size)?) {
        summary.tail(&line);
    }

    // One huge trailing line (a pasted file, a long tool result) can push the last assistant
    // entry out of the tail. Widen once; never read the whole file.
    if !summary.has_usage() && size > TAIL_BYTES {
        summary.reset_tail();
        for line in parse_lines(&read_tail(&mut handle, TAIL_WIDE_BYTES, size)?) {
            summary.tail(&line);
        }
    }
    // Sessions that open with large attachments keep their first prompt past the head. It is
    // needed for the folder, which the tail cannot be trusted with: the agent may have moved by
    // then. As a title it is only needed when the session has none of its own.
    if (summary.head_cwd.is_none() || !summary.has_title()) && size > HEAD_BYTES {
        summary.reset_head();
        for line in parse_lines(&read_head(&mut handle, HEAD_WIDE_BYTES, size)?) {
            summary.head(&line);
        }
    }
    // Still in its opening prompt, which may hold pasted images: go on until a line names one.
    if summary.head_cwd.is_none() && size > HEAD_WIDE_BYTES {
        // One reader at a time: each may hold a line of many megabytes.
        static READER: Mutex<()> = Mutex::new(());
        let _one = READER.lock().unwrap_or_else(|e| e.into_inner());
        read_first_lines(&mut handle, HEAD_MAX_BYTES, |line| {
            if let Ok(LongLine { timestamp, cwd }) = serde_json::from_slice(line) {
                summary.head(&RawLine {
                    timestamp,
                    cwd,
                    ..RawLine::default()
                });
            }
            summary.head_cwd.is_none()
        })?;
    }
    Ok(summary.finish(file))
}

/// The first `want` bytes, cut back to the last complete line unless that is the whole file.
fn read_head(file: &mut File, want: u64, size: u64) -> std::io::Result<Vec<u8>> {
    let len = want.min(size);
    let mut bytes = read_range(file, 0, len)?;
    if len < size {
        let complete = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        bytes.truncate(complete);
    }
    Ok(bytes)
}

/// Hand over the lines from the start of the file one by one, for as long as `more` wants them. A
/// line that goes past the first `max` bytes is left out.
pub(crate) fn read_first_lines(
    file: &mut File,
    max: u64,
    mut more: impl FnMut(&[u8]) -> bool,
) -> std::io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    let mut reader = BufReader::new(file.take(max));
    let mut line = Vec::new();
    loop {
        line.clear();
        reader.read_until(b'\n', &mut line)?;
        let cut = line.last() != Some(&b'\n') && reader.get_ref().limit() == 0;
        if line.is_empty() || cut || !more(&line) {
            return Ok(());
        }
    }
}

/// The last `want` bytes, starting at the first complete line.
pub(crate) fn read_tail(file: &mut File, want: u64, size: u64) -> std::io::Result<Vec<u8>> {
    if want >= size {
        return read_range(file, 0, size);
    }
    // Start one byte early: if that byte is the newline ending the previous line, the window
    // opens exactly on a line and nothing is thrown away.
    let start = size - want - 1;
    let mut bytes = read_range(file, start, want + 1)?;
    let first_line = bytes
        .iter()
        .position(|b| *b == b'\n')
        .map_or(bytes.len(), |i| i + 1);
    bytes.drain(..first_line);
    Ok(bytes)
}

fn read_range(file: &mut File, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(len).read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn non_empty_lines(bytes: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
    bytes
        .split(|b| *b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty())
}

/// Every line that parses. A malformed or half-written line is dropped, never an error.
fn parse_lines(bytes: &[u8]) -> impl Iterator<Item = RawLine> + '_ {
    non_empty_lines(bytes).filter_map(|line| serde_json::from_slice::<RawLine>(line).ok())
}

/// A Windows directory — `X:`, `X:\…`, `X:/…` or `\\server\…` — with forward slashes and an
/// upper-case drive letter: the same folder is recorded as `d:\…` by one entrypoint and `D:\…`
/// by another, and must group as one project. Anything else is returned untouched: elsewhere a
/// backslash is an ordinary character in a name. The path's shape decides, not the host, and
/// nothing is trimmed: the result is where the session is resumed.
pub fn normalise_dir(dir: &str) -> String {
    match dir.as_bytes() {
        [drive, b':'] | [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => {
            let mut out = dir.replace('\\', "/");
            out[..1].make_ascii_uppercase();
            out
        }
        [b'\\', b'\\', ..] => dir.replace('\\', "/"),
        _ => dir.to_owned(),
    }
}

/// Collapse whitespace runs and cut to `max` characters.
fn cut_title(text: &str, max: usize) -> String {
    let mut out = String::new();
    for (count, word) in text.split_whitespace().enumerate() {
        if count > 0 {
            out.push(' ');
        }
        out.push_str(word);
        if out.chars().count() >= max {
            break;
        }
    }
    let cut: String = out.chars().take(max).collect();
    cut.trim_end().to_owned()
}

/// At most `max` characters; a cut string ends in `…` so the reader can tell.
pub(crate) fn truncate_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        None => text.to_owned(),
        Some(_) => {
            let keep = max.saturating_sub(1);
            let end = text.char_indices().nth(keep).map_or(text.len(), |(i, _)| i);
            format!("{}…", &text[..end])
        }
    }
}

/// `2026-11-30T00:02:08.146Z` → Unix epoch milliseconds. Accepts a space for the `T`, any
/// number of fractional digits, and `Z`, `±HH:MM`, `±HHMM` or no zone (read as UTC).
pub(crate) fn parse_iso8601_ms(text: &str) -> Option<i64> {
    let b = text.trim().as_bytes();
    if b.len() < 19 {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let slice = b.get(range)?;
        if slice.is_empty() || !slice.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(slice).ok()?.parse().ok()
    };
    if b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let (hour, minute, second) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut i = 19;
    let mut millis = 0i64;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            if i - start < 3 {
                millis = millis * 10 + i64::from(b[i] - b'0');
            }
            i += 1;
        }
        if i == start {
            return None;
        }
        for _ in (i - start)..3 {
            millis *= 10;
        }
    }
    let offset_minutes = match b.get(i) {
        None => 0,
        Some(b'Z' | b'z') if i + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) => {
            let rest = &b[i + 1..];
            let (h, m) = match rest.len() {
                2 => (digits(i + 1..i + 3)?, 0),
                4 => (digits(i + 1..i + 3)?, digits(i + 3..i + 5)?),
                5 if rest[2] == b':' => (digits(i + 1..i + 3)?, digits(i + 4..i + 6)?),
                _ => return None,
            };
            let total = h * 60 + m;
            if *sign == b'-' {
                -total
            } else {
                total
            }
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1000 + millis)
}

/// Days since 1970-01-01 in the proleptic Gregorian calendar (Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let year_of_era = y - era * 400;
    let month_from_march = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * month_from_march + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

// ---------------------------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------------------------

/// A transcript line with its content kept as JSON: the reader builds display blocks from it.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct TranscriptLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    uuid: Option<String>,
    timestamp: Option<RawTimestamp>,
    is_sidechain: Option<bool>,
    is_meta: Option<bool>,
    message: Option<TranscriptMessage>,
    // Whatever these turn out to be, the line is still shown.
    is_compact_summary: Option<Content>,
    is_api_error_message: Option<Content>,
    prompt_source: Option<Content>,
    origin: Option<Content>,
    // Of a line that is no message.
    subtype: Option<Content>,
    content: Option<Content>,
    attachment: Option<Content>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TranscriptMessage {
    id: Option<String>,
    model: Option<String>,
    stop_reason: Option<Content>,
    content: Option<Content>,
}

/// A line's content as JSON, of at most [`LINE_MAX_VALUES`] values.
///
/// Not `Value`'s own `Deserialize`: with serde_json's `raw_value` feature, which Tauri turns on,
/// that parses the string in `{"$serde_json::private::RawValue":"…"}` as more JSON, with a fresh
/// recursion limit.
pub(crate) struct Content(pub(crate) Value);

impl<'de> Deserialize<'de> for Content {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let left = Cell::new(LINE_MAX_VALUES);
        ValueSeed(&left).deserialize(deserializer).map(Content)
    }
}

/// Builds one JSON value, and everything in it, while any of the values allowed are left.
#[derive(Clone, Copy)]
struct ValueSeed<'a>(&'a Cell<usize>);

impl<'de> DeserializeSeed<'de> for ValueSeed<'_> {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        let left = self.0.get().checked_sub(1);
        self.0
            .set(left.ok_or_else(|| D::Error::custom("too many values"))?);
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ValueSeed<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(self)? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut fields = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            fields.insert(key, map.next_value_seed(self)?);
        }
        Ok(Value::Object(fields))
    }
}

/// What is left of a line that did not parse (odd, nested too deep, or too much in it): the tool
/// results it holds, without what they say. A call without its result would look as if it ran on.
fn only_results(line: &[u8]) -> Option<TranscriptLine> {
    let line: ShallowLine = serde_json::from_slice(line).ok()?;
    let mut content = line.message?.content?.0;
    let blocks = content.as_array_mut()?;
    blocks.retain(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"));
    for block in blocks.iter_mut() {
        block["content"] = Value::from(TRUNCATED_MARKER.trim());
    }
    Some(TranscriptLine {
        kind: line.kind,
        uuid: line.uuid,
        timestamp: line.timestamp,
        is_sidechain: line.is_sidechain,
        message: Some(TranscriptMessage {
            content: Some(Content(content)),
            ..TranscriptMessage::default()
        }),
        ..TranscriptLine::default()
    })
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ShallowLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    uuid: Option<String>,
    timestamp: Option<RawTimestamp>,
    is_sidechain: Option<bool>,
    message: Option<ShallowMessage>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ShallowMessage {
    content: Option<ShallowContent>,
}

/// A line's content: a list of blocks, with only the plain fields of each, and no more of them
/// than [`SHALLOW_MAX_VALUES`]. Whatever else there is, is passed over.
struct ShallowContent(Value);

impl<'de> Deserialize<'de> for ShallowContent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let left = Cell::new(SHALLOW_MAX_VALUES);
        let seed = ShallowSeed {
            left: &left,
            depth: 2,
        };
        seed.deserialize(deserializer).map(ShallowContent)
    }
}

/// Builds a value with `depth` levels of lists and objects, while any of the values allowed are
/// left; `null` stands for the rest.
#[derive(Clone, Copy)]
struct ShallowSeed<'a> {
    left: &'a Cell<usize>,
    depth: usize,
}

impl ShallowSeed<'_> {
    fn inner(self) -> Self {
        let depth = self.depth - 1;
        Self { depth, ..self }
    }
}

impl<'de> DeserializeSeed<'de> for ShallowSeed<'_> {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        let Some(left) = self.left.get().checked_sub(1) else {
            return IgnoredAny::deserialize(deserializer).map(|_| Value::Null);
        };
        self.left.set(left);
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ShallowSeed<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::from(value))
    }
    fn visit_u64<E>(self, _: u64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        // An id or a kind; text is not wanted.
        Ok(match value.len() <= LABEL_MAX_CHARS {
            true => Value::from(value),
            false => Value::Null,
        })
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while self.depth > 0 && self.left.get() > 0 {
            match seq.next_element_seed(self.inner())? {
                Some(item) => items.push(item),
                None => return Ok(Value::Array(items)),
            }
        }
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut fields = serde_json::Map::new();
        while self.depth > 0 && self.left.get() > 0 {
            match map.next_key::<String>()? {
                Some(key) => fields.insert(key, map.next_value_seed(self.inner())?),
                None => return Ok(Value::Object(fields)),
            };
        }
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Value::Object(fields))
    }
}

/// The last `max_entries` main-chain entries, oldest first. Without a number, those from the last
/// line that the operator began a turn with, if that is within the limits.
///
/// Read backwards from the end in growing windows, so a 50 MB transcript costs what its last
/// few hundred entries cost.
pub(crate) fn read_transcript(
    path: &Path,
    max_entries: Option<usize>,
) -> Result<Vec<TranscriptEntry>, String> {
    let last_turn = max_entries.is_none();
    let max_entries = max_entries.unwrap_or(MAX_TRANSCRIPT_ENTRIES);
    let mut file = File::open(path).map_err(|e| format!("cannot open transcript: {e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("cannot stat transcript: {e}"))?
        .len();

    let mut window = TRANSCRIPT_WINDOW_BYTES;
    loop {
        let bytes = read_tail(&mut file, window, size)
            .map_err(|e| format!("cannot read transcript: {e}"))?;
        // Newest first, so no more is ever built than the reply may hold.
        let mut entries: Vec<TranscriptEntry> = Vec::new();
        let mut reply_bytes = 2; // the array's brackets
        let mut reply_blocks = 0;
        let mut full = false;
        for entry in non_empty_lines(&bytes)
            .rev()
            .filter_map(|line| {
                serde_json::from_slice::<TranscriptLine>(line)
                    .ok()
                    .or_else(|| only_results(line))
            })
            .filter_map(transcript_entry)
        {
            reply_bytes += json_len(&entry) + 1; // and a comma
            reply_blocks += entry.blocks.len();
            full = entries.len() >= max_entries
                || reply_bytes > TRANSCRIPT_REPLY_MAX_BYTES
                || reply_blocks > REPLY_MAX_BLOCKS;
            if full {
                break;
            }
            full = last_turn && entry.user_kind == Some(UserLineKind::Operator);
            entries.push(entry);
            if full {
                break;
            }
        }
        if full
            || entries.len() >= max_entries
            || window >= size
            || window >= TRANSCRIPT_WINDOW_MAX_BYTES
        {
            entries.reverse();
            return Ok(entries);
        }
        window = window.saturating_mul(4).min(TRANSCRIPT_WINDOW_MAX_BYTES);
    }
}

/// How many bytes `value` takes as JSON.
pub(crate) fn json_len<T: Serialize>(value: &T) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    // Neither the display types nor this writer can fail.
    let _ = serde_json::to_writer(&mut count, value);
    count.0
}

/// At most [`TEXT_MAX_CHARS`] characters, saying so when something was cut.
fn cut_text(text: &str) -> String {
    if text.char_indices().nth(TEXT_MAX_CHARS).is_none() {
        return text.to_owned();
    }
    let keep = TEXT_MAX_CHARS - TRUNCATED_MARKER.chars().count();
    text.chars().take(keep).collect::<String>() + TRUNCATED_MARKER
}

/// The first [`ENTRY_MAX_BLOCKS`] blocks that fit in [`ENTRY_MAX_BYTES`], saying how many were
/// left out.
fn limit_blocks(mut blocks: Vec<TranscriptBlock>) -> Vec<TranscriptBlock> {
    let mut bytes = 0;
    let fit = blocks.iter().enumerate().position(|(i, block)| {
        bytes += json_len(block);
        i >= ENTRY_MAX_BLOCKS || bytes > ENTRY_MAX_BYTES
    });
    if let Some(fit) = fit {
        let left_out = blocks.len() - fit;
        blocks.truncate(fit);
        blocks.push(TranscriptBlock::Text {
            text: format!("[… truncated: {left_out} more blocks]"),
        });
    }
    blocks
}

/// A transcript line, or a message of the Agent SDK's stream (which has the same shape), as the
/// reader sees it.
pub(crate) fn line_from_value(v: &Value) -> Option<TranscriptLine> {
    TranscriptLine::deserialize(v).ok()
}

/// What tells an entry apart, the same whether it comes from the transcript file or from the
/// live stream:
///
/// - a user line: its `uuid` (the one the sender gave it, for a message the app sent);
/// - a message sent mid-turn, which the transcript holds as a `queued_command` attachment: that
///   attachment's `source_uuid`;
/// - a tool result: its `tool_use_id`;
/// - an assistant line: its `uuid`, or, with none, the message id and the block's place.
///
/// `block_index` picks the block of a line that holds several.
pub(crate) fn dedupe_key(line: &TranscriptLine, block_index: usize) -> String {
    let uuid = line.uuid.as_deref().unwrap_or_default();
    let content = line
        .message
        .as_ref()
        .and_then(|message| message.content.as_ref())
        .map(|content| &content.0);
    match line.kind.as_deref() {
        Some("attachment") => line
            .attachment
            .as_ref()
            .and_then(|attachment| attachment.0.get("source_uuid")?.as_str())
            .unwrap_or(uuid)
            .to_owned(),
        Some("user") => {
            let blocks = content
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            let id_of = |block: &Value| {
                (block.get("type")?.as_str()? == "tool_result")
                    .then(|| block.get("tool_use_id")?.as_str().map(str::to_owned))
                    .flatten()
            };
            blocks
                .get(block_index)
                .and_then(id_of)
                .or_else(|| blocks.iter().find_map(id_of))
                .unwrap_or_else(|| uuid.to_owned())
        }
        Some("assistant") if uuid.is_empty() => {
            let id = line.message.as_ref().and_then(|m| m.id.as_deref());
            format!("{}:{block_index}", id.unwrap_or_default())
        }
        _ => uuid.to_owned(),
    }
}

pub(crate) fn transcript_entry(line: TranscriptLine) -> Option<TranscriptEntry> {
    if line.is_sidechain == Some(true) {
        return None;
    }
    let key = dedupe_key(&line, 0);
    let is_meta = line.is_meta == Some(true);
    let is_assistant = line.kind.as_deref() == Some("assistant");
    let message = line.message.unwrap_or_default();
    let (content, role, user_kind) = match line.kind.as_deref()? {
        "assistant" => (message.content?.0, "assistant", None),
        "user" => {
            let content = message.content?.0;
            let kind = user_kind(
                &content,
                &UserLine {
                    is_meta,
                    is_compact_summary: is_true(&line.is_compact_summary),
                    from_program: text_of_field(&line.prompt_source) == Some("system"),
                    origin: origin_kind(line.origin.as_ref().map(|origin| &origin.0)),
                },
            );
            let role = if is_meta { "system" } else { "user" };
            (content, role, Some(kind))
        }
        // Newer versions keep some slash commands and their output so.
        "system" if text_of_field(&line.subtype) == Some("local_command") => {
            (line.content?.0, "system", Some(UserLineKind::Command))
        }
        "attachment" => {
            let (content, kind) = queued_command(line.attachment?.0)?;
            (content, "user", Some(kind))
        }
        _ => return None,
    };
    let blocks = limit_blocks(transcript_blocks(&content));
    // An assistant line that holds only a redacted (empty) thinking block has nothing to show.
    if blocks.is_empty() {
        return None;
    }
    let label = |text: &str| truncate_chars(text, LABEL_MAX_CHARS);
    Some(TranscriptEntry {
        uuid: label(&line.uuid.unwrap_or_default()),
        timestamp_ms: line.timestamp.as_ref().and_then(RawTimestamp::ms),
        role,
        model: message
            .model
            .filter(|_| is_assistant)
            .map(|model| label(&model)),
        blocks,
        stop_reason: text_of_field(&message.stop_reason)
            .filter(|_| is_assistant)
            .map(label),
        user_kind,
        api_error: is_assistant && is_true(&line.is_api_error_message),
        key: Some(key),
    })
}

pub(crate) fn is_true(field: &Option<Content>) -> bool {
    field
        .as_ref()
        .is_some_and(|value| value.0 == Value::Bool(true))
}

pub(crate) fn text_of_field(field: &Option<Content>) -> Option<&str> {
    field.as_ref()?.0.as_str()
}

/// Who a line is from, where it says so: `{"kind":"human"}` and so on.
pub(crate) fn origin_kind(origin: Option<&Value>) -> Option<&str> {
    origin?.get("kind")?.as_str()
}

pub(crate) fn has_block(content: &Value, kind: &str) -> bool {
    let is_kind = |block: &Value| block.get("type").and_then(Value::as_str) == Some(kind);
    content
        .as_array()
        .is_some_and(|all| all.iter().any(is_kind))
}

/// The text of a line's content, or of each of its text blocks, trimmed. Blank ones are left out.
pub(crate) fn texts_of(content: &Value) -> Vec<&str> {
    let texts: Vec<&str> = match content {
        Value::String(text) => vec![text],
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text")?.as_str())
            .collect(),
        _ => Vec::new(),
    };
    let trimmed = texts.into_iter().map(str::trim);
    trimmed.filter(|text| !text.is_empty()).collect()
}

/// What a `user` line says of itself beside its content.
struct UserLine<'a> {
    is_meta: bool,
    is_compact_summary: bool,
    from_program: bool,
    origin: Option<&'a str>,
}

/// Whose words a `user` line is. Older versions mark less, so its text has a say; a line that
/// cannot be told is `Other`, because only the operator may start a turn.
fn user_kind(content: &Value, line: &UserLine) -> UserLineKind {
    let texts = texts_of(content);
    let all_begin = |tags: &[&str]| {
        let begins = |text: &&str| tags.iter().any(|tag| text.starts_with(tag));
        !texts.is_empty() && texts.iter().all(begins)
    };
    if line.is_compact_summary {
        return UserLineKind::Compaction;
    }
    if texts.iter().any(|text| is_interrupt_marker(text)) {
        return UserLineKind::Interruption;
    }
    if has_block(content, "tool_result") {
        return UserLineKind::Other;
    }
    if is_from_others(line.origin) {
        return UserLineKind::Notification;
    }
    if line.is_meta {
        return match line.origin {
            None if all_begin(&FROM_OTHERS) => UserLineKind::Notification,
            _ => UserLineKind::Other,
        };
    }
    if all_begin(&[BASH_INPUT, BASH_OUTPUT[0], BASH_OUTPUT[1]]) {
        return UserLineKind::Shell;
    }
    if all_begin(&[
        COMMAND_NAME,
        COMMAND_MESSAGE,
        COMMAND_OUTPUT[0],
        COMMAND_OUTPUT[1],
    ]) {
        return UserLineKind::Command;
    }
    match line.origin {
        Some("human") => return UserLineKind::Operator,
        Some(_) => return UserLineKind::Other,
        None if all_begin(&[TASK_NOTIFICATION]) => return UserLineKind::Notification,
        None => {}
    }
    let attached = has_block(content, "image") || has_block(content, "document");
    let wrote = match texts.is_empty() {
        true => attached,
        false => texts.iter().any(|text| !text.starts_with('<')),
    };
    if wrote && !line.from_program {
        UserLineKind::Operator
    } else {
        UserLineKind::Other
    }
}

/// A line of this origin is a task's news, or what another agent or session says.
fn is_from_others(origin: Option<&str>) -> bool {
    matches!(origin, Some("task-notification" | "peer" | "coordinator"))
}

/// What was delivered while the agent worked: the attachment is the only line of it there is. It
/// starts no turn, and only what says that it is the operator's is.
fn queued_command(mut attachment: Value) -> Option<(Value, UserLineKind)> {
    if attachment.get("type")?.as_str() != Some("queued_command") {
        return None;
    }
    let kind = match origin_kind(attachment.get("origin")) {
        Some("human") => UserLineKind::Queued,
        _ => UserLineKind::Notification,
    };
    let mut prompt = attachment.get_mut("prompt")?.take();
    if let Value::Array(blocks) = &mut prompt {
        blocks.retain(|block| block.get("type").and_then(Value::as_str) == Some("text"));
    }
    Some((prompt, kind))
}

fn transcript_blocks(content: &Value) -> Vec<TranscriptBlock> {
    let text_block = |text: &str| {
        (!text.trim().is_empty()).then(|| TranscriptBlock::Text {
            text: cut_text(text),
        })
    };
    match content {
        Value::String(text) => text_block(text).into_iter().collect(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                let str_field = |key: &str| block.get(key).and_then(Value::as_str);
                match str_field("type")? {
                    "text" => text_block(str_field("text")?),
                    "thinking" => {
                        let text = str_field("thinking")?;
                        (!text.trim().is_empty()).then(|| TranscriptBlock::Thinking {
                            text: cut_text(text),
                        })
                    }
                    "tool_use" => {
                        let name = str_field("name").unwrap_or_default();
                        let input = block.get("input").unwrap_or(&Value::Null);
                        let tool = tool_kind(name);
                        Some(TranscriptBlock::ToolUse {
                            id: whole_id(str_field("id")),
                            name: truncate_chars(name, LABEL_MAX_CHARS),
                            input_preview: truncate_chars(
                                &block
                                    .get("input")
                                    .map(|input| input.to_string())
                                    .unwrap_or_default(),
                                // Only an `Edit` is drawn as a change; the others' inputs are text.
                                match name {
                                    "Edit" => EDIT_INPUT_MAX_CHARS,
                                    _ => PREVIEW_MAX_CHARS,
                                },
                            ),
                            tool,
                            target: tool_target(name, tool, input),
                            questions: match tool {
                                ToolKind::Question => questions(input).unwrap_or_default(),
                                _ => Vec::new(),
                            },
                        })
                    }
                    "tool_result" => Some(TranscriptBlock::ToolResult {
                        tool_use_id: whole_id(str_field("tool_use_id")),
                        preview: truncate_chars(
                            &tool_result_text(block.get("content")),
                            PREVIEW_MAX_CHARS,
                        ),
                        is_error: block.get("is_error").and_then(Value::as_bool) == Some(true),
                    }),
                    // Attachments have no text to show; say that one was there.
                    kind @ ("image" | "document") => Some(TranscriptBlock::Text {
                        text: format!("[{kind}]"),
                    }),
                    _ => None,
                }
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// An id, if it is one that can be passed on whole: cut, it could be the same as another's.
pub(crate) fn whole_id(id: Option<&str>) -> Option<String> {
    id.filter(|id| !id.is_empty() && id.len() <= LABEL_MAX_CHARS)
        .map(str::to_owned)
}

pub(crate) fn tool_kind(name: &str) -> ToolKind {
    match name {
        "Bash" | "PowerShell" | "Monitor" | "run_command" | "shell" | "execute" => {
            ToolKind::Command
        }
        "Read" | "NotebookRead" | "read_file" | "view_file" | "view_file_outline"
        | "view_code_item" => ToolKind::Read,
        "Edit"
        | "MultiEdit"
        | "Write"
        | "NotebookEdit"
        | "edit_file"
        | "write_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "write_to_file"
        | "apply_patch" => ToolKind::Edit,
        "Grep" | "Glob" | "LS" | "grep_search" | "find_by_name" | "list_dir" => ToolKind::Search,
        "WebFetch" | "WebSearch" | "search_web" | "read_url_content" => ToolKind::Web,
        "Agent" | "Task" | "invoke_subagent" => ToolKind::Agent,
        "AskUserQuestion" | "ask_question" => ToolKind::Question,
        _ => ToolKind::Other,
    }
}

/// What a tool call is about, in one line: a file's name, the first line of a command, a pattern.
pub(crate) fn tool_target(name: &str, tool: ToolKind, input: &Value) -> Option<String> {
    let field = |key: &str| input.get(key).and_then(Value::as_str);
    let line = |text: &str| {
        let plain = |c: char| if c.is_control() { ' ' } else { c };
        let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
        let cut = truncate_chars(line, TARGET_MAX_CHARS);
        Some(cut.chars().map(plain).collect())
    };
    let file_name = |path: &str| {
        let path = normalise_dir(path);
        let name = path.trim_end_matches('/').rsplit('/').next();
        name.and_then(line)
    };
    match tool {
        ToolKind::Command => field("command")
            .or(field("CommandLine"))
            .or(field("cmd"))
            .and_then(line),
        ToolKind::Read | ToolKind::Edit => field("file_path")
            .or(field("notebook_path"))
            .or(field("Path"))
            .or(field("TargetFile"))
            .or(field("AbsolutePath"))
            .or(field("path"))
            .and_then(file_name),
        ToolKind::Search => field("pattern")
            .or(field("Query"))
            .or(field("Pattern"))
            .and_then(line)
            .or_else(|| {
                field("path")
                    .or(field("SearchPath"))
                    .or(field("DirectoryPath"))
                    .and_then(file_name)
            }),
        ToolKind::Web => field("query")
            .or(field("Query"))
            .or(field("url"))
            .or(field("Url"))
            .and_then(line),
        ToolKind::Agent => field("description")
            .or(field("Role"))
            .or(field("Prompt"))
            .and_then(line),
        ToolKind::Question => {
            let first = input.get("questions")?.get(0)?;
            first.get("question")?.as_str().and_then(line)
        }
        ToolKind::Other if name == "Skill" => field("skill").and_then(line),
        ToolKind::Other => None,
    }
}

fn few(list: &Value) -> Option<&Vec<Value>> {
    list.as_array().filter(|list| list.len() <= QUESTIONS_MAX)
}

/// What a call asks the operator. All of it, or nothing: half a question could be answered as if
/// it were the whole.
fn questions(input: &Value) -> Option<Vec<ToolQuestion>> {
    let whole = |text: &Value| {
        let text = text.as_str()?;
        let fits = text.char_indices().nth(PREVIEW_MAX_CHARS).is_none();
        (fits && !text.trim().is_empty()).then(|| text.to_owned())
    };
    few(input.get("questions")?)?
        .iter()
        .map(|question| {
            Some(ToolQuestion {
                text: whole(question.get("question")?)?,
                choices: few(question.get("options")?)?
                    .iter()
                    .map(|choice| whole(choice.get("label")?))
                    .collect::<Option<_>>()?,
            })
        })
        .collect()
}

/// A tool result's content is a string or a list of parts; non-text parts become `[kind]`.
pub(crate) fn tool_result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|part| match part.get("type").and_then(Value::as_str) {
                Some("text") => part
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                Some(kind) => format!("[{kind}]"),
                None => String::new(),
            })
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn tmp() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-sessions-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    const ID: &str = "11111111-2222-3333-4444-555555555555";

    /// A store with one session whose transcript is `lines` joined by newlines.
    fn store_with(lines: &[&str]) -> (ClaudeCodeSource, PathBuf) {
        let root = tmp();
        let dir = root.join("d--proj");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        fs::write(&path, lines.join("\n") + "\n").unwrap();
        (ClaudeCodeSource::new(root), path)
    }

    fn only(source: &ClaudeCodeSource) -> SessionSummary {
        let mut all = source.scan(None);
        assert_eq!(all.len(), 1, "expected exactly one session");
        all.remove(0)
    }

    fn user(ts: &str, content: &str) -> String {
        format!(
            r#"{{"parentUuid":null,"isSidechain":false,"type":"user","message":{{"role":"user","content":{content}}},"uuid":"u-{ts}","timestamp":"{ts}","permissionMode":"auto","cwd":"d:\\Work\\proj","gitBranch":"main"}}"#
        )
    }

    fn assistant(ts: &str, block: &str, stop: &str, usage: &str) -> String {
        format!(
            r#"{{"isSidechain":false,"type":"assistant","message":{{"model":"claude-fable-5","role":"assistant","stop_reason":"{stop}","content":[{block}],"usage":{usage}}},"uuid":"a-{ts}","timestamp":"{ts}","cwd":"d:\\Work\\proj","gitBranch":"feat/x"}}"#
        )
    }

    const USAGE_1H: &str = r#"{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":5,"cache_creation":{"ephemeral_1h_input_tokens":200,"ephemeral_5m_input_tokens":0}}"#;
    const USAGE_5M: &str = r#"{"input_tokens":7,"cache_creation_input_tokens":50,"cache_read_input_tokens":100,"output_tokens":5,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":50}}"#;
    const USAGE_READ_ONLY: &str = r#"{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":4000,"output_tokens":5,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":0}}"#;
    const TEXT: &str = r#"{"type":"text","text":"done"}"#;
    const TOOL_USE: &str =
        r#"{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}"#;

    #[test]
    fn iso_timestamps_become_epoch_millis() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00.001Z"), Some(1));
        assert_eq!(
            parse_iso8601_ms("2026-11-30T00:02:08.146Z"),
            Some(1_795_996_928_146)
        );
        // Leap day, and more fractional digits than milliseconds hold.
        assert_eq!(
            parse_iso8601_ms("2024-02-29T12:00:00.123456Z"),
            Some(1_709_208_000_123)
        );
        // An offset moves the instant; a short fraction is padded.
        assert_eq!(
            parse_iso8601_ms("2024-02-29T13:00:00.5+01:00"),
            Some(1_709_208_000_500)
        );
        assert_eq!(parse_iso8601_ms("not a time"), None);
        assert_eq!(parse_iso8601_ms("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso8601_ms("2026-11-30T00:02:08.146Zjunk"), None);
    }

    #[test]
    fn summary_reads_every_field_from_a_small_transcript() {
        let (source, path) = store_with(&[
            r#"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-01-01T10:00:00.000Z"}"#,
            &user("2026-01-01T10:00:01.000Z", r#""Fix the   flaky\ntest""#),
            r#"{"type":"api-request","timestamp":"2026-01-01T10:00:02.000Z","querySource":"sdk"}"#,
            &assistant("2026-01-01T10:00:09.000Z", TEXT, "end_turn", USAGE_1H),
            r#"{"type":"ai-title","aiTitle":"First title"}"#,
            r#"{"type":"ai-title","aiTitle":"Stabilise the cap race test"}"#,
            r#"{"type":"last-prompt","lastPrompt":"Fix the flaky test"}"#,
            r#"{"type":"cost-state","totalCostUSD":0.5}"#,
            r#"{"type":"cost-state","totalCostUSD":1.25}"#,
        ]);
        let s = only(&source);
        let meta = fs::metadata(&path).unwrap();

        assert_eq!(s.id, ID);
        assert_eq!(s.source, "claude-code");
        assert_eq!(s.store_key, "d--proj");
        assert_eq!(s.project_dir, "D:/Work/proj");
        assert_eq!(s.title.as_deref(), Some("Stabilise the cap race test"));
        assert_eq!(s.last_prompt.as_deref(), Some("Fix the flaky test"));
        assert_eq!(s.git_branch.as_deref(), Some("feat/x"));
        assert_eq!(s.model.as_deref(), Some("claude-fable-5"));
        assert_eq!(s.permission_mode.as_deref(), Some("auto"));
        assert_eq!(
            s.started_at_ms,
            parse_iso8601_ms("2026-01-01T10:00:00.000Z")
        );
        assert_eq!(
            Some(s.last_activity_ms),
            parse_iso8601_ms("2026-01-01T10:00:09.000Z")
        );
        assert_eq!(s.file_size_bytes, meta.len());
        assert_eq!(s.file_mtime_ms, mtime_ms(&meta));
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.last_stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(s.context_tokens, Some(10 + 200 + 3000));
        assert_eq!(s.total_cost_usd, Some(1.25));
        assert_eq!(
            s.cache,
            Some(CacheInfo {
                // The later of the API request's time and the assistant entry's.
                last_touch_ms: parse_iso8601_ms("2026-01-01T10:00:09.000Z").unwrap(),
                ttl_seconds: 3600,
                cached_tokens: 3200,
            })
        );
    }

    #[test]
    fn summary_serialises_to_the_contract_shape() {
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01.000Z", r#""hello""#),
            &assistant("2026-01-01T10:00:09.000Z", TOOL_USE, "tool_use", USAGE_5M),
        ]);
        let json = serde_json::to_value(only(&source)).unwrap();
        for key in [
            "id",
            "source",
            "storeKey",
            "projectDir",
            "title",
            "lastPrompt",
            "gitBranch",
            "model",
            "permissionMode",
            "startedAtMs",
            "lastActivityMs",
            "fileMtimeMs",
            "fileSizeBytes",
            "lastEntry",
            "lastStopReason",
            "cache",
            "contextTokens",
            "totalCostUsd",
        ] {
            assert!(json.get(key).is_some(), "missing {key} in {json}");
        }
        assert_eq!(json.as_object().unwrap().len(), 18);
        assert_eq!(json["lastEntry"], "tool_use");
        assert_eq!(json["lastPrompt"], Value::Null);
        assert_eq!(json["cache"]["ttlSeconds"], 300);
        assert_eq!(json["cache"]["cachedTokens"], 150);
        assert!(json["cache"]["lastTouchMs"].is_i64());
    }

    #[test]
    fn last_entry_follows_the_last_main_chain_line() {
        let tool_result = r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok"},{"type":"text","text":"x"}]"#;
        let cases: [(Vec<String>, LastEntryKind); 4] = [
            (
                vec![user("2026-01-01T10:00:01Z", r#""go""#)],
                LastEntryKind::User,
            ),
            (
                vec![
                    user("2026-01-01T10:00:01Z", r#""go""#),
                    assistant("2026-01-01T10:00:02Z", TOOL_USE, "tool_use", USAGE_1H),
                ],
                LastEntryKind::ToolUse,
            ),
            (
                vec![
                    assistant("2026-01-01T10:00:02Z", TOOL_USE, "tool_use", USAGE_1H),
                    user("2026-01-01T10:00:03Z", tool_result),
                ],
                LastEntryKind::ToolResult,
            ),
            (
                vec![
                    user("2026-01-01T10:00:03Z", tool_result),
                    assistant("2026-01-01T10:00:04Z", TEXT, "end_turn", USAGE_1H),
                ],
                LastEntryKind::AssistantText,
            ),
        ];
        for (lines, expected) in cases {
            let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
            let (source, _) = store_with(&refs);
            assert_eq!(only(&source).last_entry, Some(expected));
        }
    }

    #[test]
    fn a_tool_result_that_ends_the_turn_reads_as_a_finished_turn() {
        // How an SDK run with structured output ends: the tool's result is the last line and
        // nothing will ever follow it. Reported as `tool_result` it would look like an agent
        // that is still working.
        let ends_turn = user(
            "2026-01-01T10:00:03Z",
            r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]"#,
        )
        .replace(r#""type":"user""#, r#""type":"user","toolEndsTurn":true"#);
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TOOL_USE, "tool_use", USAGE_1H),
            &ends_turn,
        ]);
        let s = only(&source);
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.last_stop_reason.as_deref(), Some("tool_use"));
    }

    #[test]
    fn sidechain_and_bookkeeping_lines_do_not_count_as_the_last_entry() {
        let sidechain = assistant("2026-01-01T10:00:05Z", TOOL_USE, "tool_use", USAGE_5M)
            .replace(r#""isSidechain":false"#, r#""isSidechain":true"#);
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""go""#),
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            &sidechain,
            r#"{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-01-01T10:00:06Z"}"#,
            r#"{"type":"attachment","attachment":{"type":"x"},"timestamp":"2026-01-01T10:00:07Z"}"#,
        ]);
        let s = only(&source);
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.last_stop_reason.as_deref(), Some("end_turn"));
        // The sidechain's 5-minute usage must not replace the main chain's.
        assert_eq!(s.cache.as_ref().unwrap().ttl_seconds, 3600);
        assert_eq!(s.context_tokens, Some(3210));
        // Bookkeeping lines still count as activity.
        assert_eq!(
            Some(s.last_activity_ms),
            parse_iso8601_ms("2026-01-01T10:00:07Z")
        );
    }

    #[test]
    fn cache_ttl_comes_from_the_latest_usage_that_wrote_to_the_cache() {
        // 1h write, then a read-only request: still a 1h session, tokens from the last usage.
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            &assistant("2026-01-01T10:00:03Z", TEXT, "end_turn", USAGE_READ_ONLY),
        ]);
        let cache = only(&source).cache.unwrap();
        assert_eq!(cache.ttl_seconds, 3600);
        assert_eq!(cache.cached_tokens, 4000);

        // 1h write, then a 5m write: the session moved to the 5-minute cache.
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            &assistant("2026-01-01T10:00:03Z", TEXT, "end_turn", USAGE_5M),
        ]);
        assert_eq!(only(&source).cache.unwrap().ttl_seconds, 300);

        // Nothing ever written: the default lifetime.
        let (source, _) = store_with(&[&assistant(
            "2026-01-01T10:00:03Z",
            TEXT,
            "end_turn",
            USAGE_READ_ONLY,
        )]);
        assert_eq!(only(&source).cache.unwrap().ttl_seconds, 300);
    }

    #[test]
    fn cache_touch_prefers_api_requests_and_falls_back_to_the_assistant_entry() {
        // No api-request lines (older Claude Code): the last assistant entry's time.
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            r#"{"type":"system","timestamp":"2026-01-01T10:09:00Z"}"#,
        ]);
        assert_eq!(
            only(&source).cache.unwrap().last_touch_ms,
            parse_iso8601_ms("2026-01-01T10:00:02Z").unwrap()
        );

        // A main-loop request wins over a later subagent request.
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            r#"{"type":"api-request","timestamp":"2026-01-01T10:05:00Z","querySource":"sdk"}"#,
            r#"{"type":"api-request","timestamp":"2026-01-01T10:06:00Z","querySource":"agent:custom"}"#,
        ]);
        assert_eq!(
            only(&source).cache.unwrap().last_touch_ms,
            parse_iso8601_ms("2026-01-01T10:05:00Z").unwrap()
        );

        // Only requests of a kind this build cannot classify: the latest of them.
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            r#"{"type":"api-request","timestamp":"2026-01-01T10:06:00Z","querySource":"something_new"}"#,
        ]);
        assert_eq!(
            only(&source).cache.unwrap().last_touch_ms,
            parse_iso8601_ms("2026-01-01T10:06:00Z").unwrap()
        );
    }

    #[test]
    fn a_session_without_assistant_usage_has_no_cache_or_context() {
        let synthetic = r#"{"type":"assistant","message":{"model":"<synthetic>","stop_reason":"stop_sequence","content":[{"type":"text","text":"API Error"}],"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}},"timestamp":"2026-01-01T10:00:02Z"}"#;
        let (source, _) = store_with(&[&user("2026-01-01T10:00:01Z", r#""go""#), synthetic]);
        let s = only(&source);
        assert_eq!(s.cache, None);
        assert_eq!(s.context_tokens, None);
        assert_eq!(s.model, None, "<synthetic> is not a model");
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.total_cost_usd, None);
    }

    #[test]
    fn title_falls_back_to_the_first_real_prompt_cut_to_120_chars() {
        let long = "abcdefghij".repeat(30);
        let (source, _) = store_with(&[
            // Skipped: a tool result, a harness wrapper, an injected (meta) line, and an IDE
            // context block ahead of the real prompt in the same message.
            &user(
                "2026-01-01T10:00:00Z",
                r#"[{"type":"tool_result","tool_use_id":"t","content":"x"}]"#,
            ),
            &user(
                "2026-01-01T10:00:01Z",
                r#""<command-name>/clear</command-name>""#,
            ),
            &user("2026-01-01T10:00:02Z", r#""Caveat: injected""#)
                .replace(r#""type":"user""#, r#""type":"user","isMeta":true"#),
            &user(
                "2026-01-01T10:00:03Z",
                &format!(
                    r#"[{{"type":"text","text":"<ide_opened_file>a.rs</ide_opened_file>"}},{{"type":"text","text":"  {long}"}}]"#
                ),
            ),
            &user("2026-01-01T10:00:04Z", r#""a later prompt""#),
        ]);
        let title = only(&source).title.unwrap();
        assert_eq!(title, "abcdefghij".repeat(12));
    }

    #[test]
    fn project_dir_is_empty_when_the_transcript_names_no_cwd() {
        let (source, _) = store_with(&[r#"{"type":"last-prompt","lastPrompt":"x"}"#]);
        let s = only(&source);
        assert_eq!(s.project_dir, "");
        assert_eq!(s.title, None);
        assert_eq!(s.started_at_ms, None);
        assert_eq!(s.last_entry, None);
        // No timestamped line: activity is the file's modification time.
        assert_eq!(s.last_activity_ms, s.file_mtime_ms);
    }

    #[test]
    fn directories_are_normalised_for_grouping() {
        assert_eq!(normalise_dir(r"d:\Work\proj"), "D:/Work/proj");
        assert_eq!(normalise_dir(r"D:\Work\proj"), "D:/Work/proj");
        assert_eq!(normalise_dir("/home/me/proj"), "/home/me/proj");
        assert_eq!(normalise_dir(""), "");
    }

    #[test]
    fn malformed_lines_never_fail_the_scan() {
        let (source, _) = store_with(&[
            "this is not json",
            r#"{"type":"user","message":{"content":"#,
            "[1,2,3]",
            "null",
            r#"{"type":42}"#,
            r#"{"type":"user","timestamp":12,"cwd":["wrong","type"]}"#,
            r#"{"type":"some-future-type","payload":{"deep":[{"x":1}]}}"#,
            "",
            &user("2026-01-01T10:00:01Z", r#""still found""#),
            r#"{"type":"assistant","message":{"content":"#,
        ]);
        let s = only(&source);
        assert_eq!(s.title.as_deref(), Some("still found"));
        assert_eq!(s.last_entry, Some(LastEntryKind::User));
    }

    #[test]
    fn scan_ignores_everything_but_top_level_jsonl_files() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""hi""#)]);
        let store = path.parent().unwrap();
        // A session's sidecar directory (subagent transcripts live here), the memory directory,
        // a non-transcript file, and a stray file at the root.
        fs::create_dir_all(store.join(ID).join("subagents")).unwrap();
        fs::write(
            store.join(ID).join("subagents").join("agent-1.jsonl"),
            user("2026-01-01T10:00:01Z", r#""sub""#),
        )
        .unwrap();
        fs::create_dir_all(store.join("memory")).unwrap();
        fs::write(store.join("memory").join("MEMORY.md"), "x").unwrap();
        fs::write(store.join("notes.txt"), "x").unwrap();
        fs::write(store.parent().unwrap().join("stray.jsonl"), "{}").unwrap();
        // A directory that merely looks like a transcript.
        fs::create_dir_all(store.join("fake.jsonl")).unwrap();

        assert_eq!(source.scan(None).len(), 1);
    }

    #[test]
    fn scan_of_a_missing_store_is_empty() {
        let source = ClaudeCodeSource::new(tmp().join("does-not-exist"));
        assert!(source.scan(None).is_empty());
    }

    /// A line of roughly `bytes` bytes that carries nothing a summary reads.
    fn filler(bytes: usize) -> String {
        format!(
            r#"{{"type":"attachment","attachment":{{"blob":"{}"}}}}"#,
            "x".repeat(bytes)
        )
    }

    #[test]
    fn a_large_file_is_summarised_from_its_head_and_tail_only() {
        // head | 600 KB the summary must never need | tail. A marker in the middle that would
        // change the answer proves the middle is not read.
        let middle_title = r#"{"type":"ai-title","aiTitle":"MIDDLE"}"#;
        let middle_cost = r#"{"type":"cost-state","totalCostUSD":99.0}"#;
        let pad = filler(100 * 1024);
        let (source, path) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""the first prompt""#),
            &pad,
            &pad,
            &pad,
            middle_title,
            middle_cost,
            &pad,
            &pad,
            &pad,
            &assistant("2026-01-01T11:00:00Z", TEXT, "end_turn", USAGE_1H),
            r#"{"type":"last-prompt","lastPrompt":"the last prompt"}"#,
        ]);
        let size = fs::metadata(&path).unwrap().len();
        assert!(size > HEAD_BYTES + TAIL_BYTES + 300 * 1024);

        let s = only(&source);
        assert_eq!(
            s.title.as_deref(),
            Some("the first prompt"),
            "from the head"
        );
        assert_eq!(s.project_dir, "D:/Work/proj");
        assert_eq!(
            s.started_at_ms,
            parse_iso8601_ms("2026-01-01T10:00:01Z"),
            "from the head"
        );
        assert_eq!(s.last_prompt.as_deref(), Some("the last prompt"));
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.context_tokens, Some(3210), "from the tail");
        assert_eq!(s.total_cost_usd, None, "the middle is not read");
    }

    #[test]
    fn bounded_reads_keep_only_whole_lines() {
        let dir = tmp();
        let path = dir.join("lines.jsonl");
        //            0         10        20        30
        //            0123456789012345678901234567890123456789
        let text = "aaaaaaaaa\nbbbbbbbbb\nccccccccc\nddddddddd\n";
        fs::write(&path, text).unwrap();
        let size = text.len() as u64;
        let mut file = File::open(&path).unwrap();
        let head = |file: &mut File, want| String::from_utf8(read_head(file, want, size).unwrap());
        let tail = |file: &mut File, want| String::from_utf8(read_tail(file, want, size).unwrap());

        // A head that ends inside a line is cut back to the last whole one.
        assert_eq!(head(&mut file, 25).unwrap(), "aaaaaaaaa\nbbbbbbbbb\n");
        assert_eq!(head(&mut file, 20).unwrap(), "aaaaaaaaa\nbbbbbbbbb\n");
        assert_eq!(head(&mut file, 5).unwrap(), "");
        assert_eq!(head(&mut file, 400).unwrap(), text);

        // A tail that opens inside a line drops that partial line…
        assert_eq!(tail(&mut file, 25).unwrap(), "ccccccccc\nddddddddd\n");
        assert_eq!(tail(&mut file, 11).unwrap(), "ddddddddd\n");
        // …but one that opens exactly on a line boundary loses nothing.
        assert_eq!(tail(&mut file, 20).unwrap(), "ccccccccc\nddddddddd\n");
        assert_eq!(tail(&mut file, 10).unwrap(), "ddddddddd\n");
        assert_eq!(tail(&mut file, 5).unwrap(), "");
        assert_eq!(tail(&mut file, 400).unwrap(), text);

        // A final line still being written (no newline yet) is whatever parses — here, nothing.
        fs::write(
            &path,
            "{\"type\":\"ai-title\",\"aiTitle\":\"whole\"}\n{\"type\":\"ai-ti",
        )
        .unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(parse_lines(&bytes).count(), 1);
    }

    #[test]
    fn the_tail_is_widened_once_when_it_holds_no_assistant_usage() {
        // 300 KB of trailing bookkeeping pushes the last assistant entry out of the 128 KB
        // tail but not out of the widened one.
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""first""#),
            &filler(200 * 1024),
            &assistant("2026-01-01T11:00:00Z", TOOL_USE, "tool_use", USAGE_5M),
            &filler(300 * 1024),
        ]);
        let s = only(&source);
        assert_eq!(s.last_entry, Some(LastEntryKind::ToolUse));
        assert_eq!(s.context_tokens, Some(157));
    }

    #[test]
    fn the_head_is_widened_once_when_there_is_no_title() {
        // Large attachments ahead of the first prompt, and no ai-title anywhere.
        let (source, _) = store_with(&[
            r#"{"type":"queue-operation","timestamp":"2026-01-01T10:00:00Z"}"#,
            &filler(150 * 1024),
            &user("2026-01-01T10:00:01Z", r#""a prompt past the head""#),
            &filler(300 * 1024),
            &assistant("2026-01-01T11:00:00Z", TEXT, "end_turn", USAGE_1H),
        ]);
        let s = only(&source);
        assert_eq!(s.title.as_deref(), Some("a prompt past the head"));
        assert_eq!(s.started_at_ms, parse_iso8601_ms("2026-01-01T10:00:00Z"));
    }

    #[test]
    fn summaries_are_cached_until_mtime_or_size_changes() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""one""#)]);
        assert_eq!(only(&source).last_entry, Some(LastEntryKind::User));
        assert_eq!(source.parse_count(), 1);

        // Unchanged file: served from the cache.
        only(&source);
        only(&source);
        assert_eq!(source.parse_count(), 1);

        // Appended to (size changes): read again, and the new content shows.
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(
            f,
            "{}",
            assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H)
        )
        .unwrap();
        drop(f);
        assert_eq!(only(&source).last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(source.parse_count(), 2);

        // Same size, different mtime: read again.
        let later =
            fs::metadata(&path).unwrap().modified().unwrap() + std::time::Duration::from_secs(90);
        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(later).unwrap();
        drop(f);
        only(&source);
        assert_eq!(source.parse_count(), 3);

        // Deleted: gone from the next full scan, and from the cache.
        fs::remove_file(&path).unwrap();
        assert!(source.scan(None).is_empty());
        assert!(source.cache.lock().unwrap().is_empty());
    }

    #[test]
    fn modified_since_returns_only_newer_files_sorted_by_activity() {
        let root = tmp();
        let dir = root.join("d--proj");
        fs::create_dir_all(&dir).unwrap();
        let base =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_800_000_000);
        // (id, last entry time, file mtime offset in seconds)
        for (id, ts, offset) in [
            ("old", "2026-01-01T10:00:00Z", 0),
            ("mid", "2026-01-03T10:00:00Z", 100),
            ("new", "2026-01-02T10:00:00Z", 200),
        ] {
            let path = dir.join(format!("{id}.jsonl"));
            fs::write(&path, user(ts, r#""hi""#) + "\n").unwrap();
            let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
            f.set_modified(base + std::time::Duration::from_secs(offset))
                .unwrap();
        }
        let source = ClaudeCodeSource::new(root);
        let ids = |sessions: Vec<SessionSummary>| -> Vec<String> {
            sessions.into_iter().map(|s| s.id).collect()
        };

        // Everything, newest activity first — activity, not mtime.
        assert_eq!(ids(source.scan(None)), ["mid", "new", "old"]);

        let base_ms = 1_800_000_000_000i64;
        assert_eq!(ids(source.scan(Some(base_ms))), ["mid", "new"]);
        assert_eq!(ids(source.scan(Some(base_ms + 100_000))), ["new"]);
        assert!(source.scan(Some(base_ms + 200_000)).is_empty());
    }

    #[test]
    fn store_key_and_id_cannot_escape_the_store() {
        let (source, _) = store_with(&[&user("2026-01-01T10:00:01Z", r#""hi""#)]);
        assert!(source.transcript("d--proj", ID, 10).is_ok());

        for bad in [
            "",
            ".",
            "..",
            "../d--proj",
            "..\\d--proj",
            "a/b",
            "a\\b",
            "C:",
            "c:evil",
            "a..b",
            "nul\0",
            "line\nbreak",
        ] {
            assert!(
                source.transcript(bad, ID, 10).is_err(),
                "storeKey {bad:?} must be rejected"
            );
            assert!(
                source.transcript("d--proj", bad, 10).is_err(),
                "id {bad:?} must be rejected"
            );
        }
        // A well-formed id that names no file is an error, not a panic.
        assert!(source.transcript("d--proj", "missing", 10).is_err());
    }

    #[test]
    fn transcript_returns_the_last_entries_as_display_blocks() {
        let long_output = "o".repeat(5000);
        let long_input = "i".repeat(5000);
        let sidechain = user("2026-01-01T10:00:09Z", r#""from a subagent""#)
            .replace(r#""isSidechain":false"#, r#""isSidechain":true"#);
        let meta = user("2026-01-01T10:00:02Z", r#""injected by the harness""#)
            .replace(r#""type":"user""#, r#""type":"user","isMeta":true"#);
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""first prompt""#),
            &meta,
            &assistant(
                "2026-01-01T10:00:03Z",
                r#"{"type":"thinking","thinking":"let me think","signature":"s"},{"type":"text","text":"I will run it"}"#,
                "tool_use",
                USAGE_1H,
            ),
            // An empty thinking block (redacted): nothing to show, so no entry.
            &assistant(
                "2026-01-01T10:00:04Z",
                r#"{"type":"thinking","thinking":"","signature":"s"}"#,
                "tool_use",
                USAGE_1H,
            ),
            &assistant(
                "2026-01-01T10:00:05Z",
                &format!(
                    r#"{{"type":"tool_use","id":"t1","name":"Bash","input":{{"command":"{long_input}"}}}}"#
                ),
                "tool_use",
                USAGE_1H,
            ),
            &user(
                "2026-01-01T10:00:06Z",
                &format!(
                    r#"[{{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":[{{"type":"text","text":"{long_output}"}},{{"type":"image","source":{{}}}}]}}]"#
                ),
            ),
            &user(
                "2026-01-01T10:00:07Z",
                r#"[{"type":"tool_result","tool_use_id":"t2","content":"plain"},{"type":"image","source":{}}]"#,
            ),
            "not json",
            r#"{"type":"system","subtype":"x","timestamp":"2026-01-01T10:00:08Z"}"#,
            &sidechain,
        ]);

        let all = source.transcript("d--proj", ID, 400).unwrap();
        let roles: Vec<&str> = all.iter().map(|e| e.role).collect();
        assert_eq!(
            roles,
            ["user", "system", "assistant", "assistant", "user", "user"]
        );

        assert_eq!(all[0].uuid, "u-2026-01-01T10:00:01Z");
        assert_eq!(
            all[0].timestamp_ms,
            parse_iso8601_ms("2026-01-01T10:00:01Z")
        );
        assert_eq!(all[0].model, None);
        assert_eq!(
            all[0].blocks,
            [TranscriptBlock::Text {
                text: "first prompt".into()
            }]
        );
        assert_eq!(all[2].model.as_deref(), Some("claude-fable-5"));
        assert_eq!(
            all[2].blocks,
            [
                TranscriptBlock::Thinking {
                    text: "let me think".into()
                },
                TranscriptBlock::Text {
                    text: "I will run it".into()
                },
            ]
        );
        match &all[3].blocks[..] {
            [TranscriptBlock::ToolUse {
                id,
                name,
                input_preview,
                tool,
                target,
                questions,
            }] => {
                assert_eq!(id.as_deref(), Some("t1"));
                assert_eq!(*tool, ToolKind::Command);
                assert_eq!(target.as_ref().unwrap().chars().count(), 120);
                assert!(questions.is_empty());
                assert_eq!(name, "Bash");
                assert_eq!(input_preview.chars().count(), 2000);
                assert!(input_preview.starts_with(r#"{"command":"iii"#));
                assert!(input_preview.ends_with('…'));
            }
            other => panic!("expected one tool_use block, got {other:?}"),
        }
        match &all[4].blocks[..] {
            [TranscriptBlock::ToolResult {
                tool_use_id,
                preview,
                is_error,
            }] => {
                assert_eq!(tool_use_id.as_deref(), Some("t1"));
                assert!(*is_error);
                assert_eq!(preview.chars().count(), 2000);
                assert!(preview.starts_with("ooo"));
            }
            other => panic!("expected one tool_result block, got {other:?}"),
        }
        assert_eq!(
            all[5].blocks,
            [
                TranscriptBlock::ToolResult {
                    tool_use_id: Some("t2".into()),
                    preview: "plain".into(),
                    is_error: false
                },
                TranscriptBlock::Text {
                    text: "[image]".into()
                },
            ]
        );

        // maxEntries keeps the LAST entries.
        let last_two = source.transcript("d--proj", ID, 2).unwrap();
        assert_eq!(last_two.len(), 2);
        assert_eq!(last_two[0].uuid, all[4].uuid);
        assert_eq!(last_two[1].uuid, all[5].uuid);
    }

    #[test]
    fn transcript_blocks_serialise_to_the_contract_shape() {
        let entry = TranscriptEntry {
            key: None,
            uuid: "u".into(),
            timestamp_ms: Some(5),
            role: "assistant",
            model: Some("m".into()),
            blocks: vec![
                TranscriptBlock::Text { text: "a".into() },
                TranscriptBlock::Thinking { text: "b".into() },
                TranscriptBlock::ToolUse {
                    id: Some("t1".into()),
                    name: "Bash".into(),
                    input_preview: "{}".into(),
                    tool: ToolKind::Command,
                    target: Some("ls".into()),
                    questions: vec![ToolQuestion {
                        text: "Which?".into(),
                        choices: vec!["This".into()],
                    }],
                },
                TranscriptBlock::ToolResult {
                    tool_use_id: None,
                    preview: "ok".into(),
                    is_error: false,
                },
            ],
            stop_reason: Some("end_turn".into()),
            user_kind: None,
            api_error: false,
        };
        assert_eq!(
            serde_json::to_value(entry).unwrap(),
            serde_json::json!({
                "uuid": "u",
                "timestampMs": 5,
                "role": "assistant",
                "model": "m",
                "blocks": [
                    { "kind": "text", "text": "a" },
                    { "kind": "thinking", "text": "b" },
                    {
                        "kind": "tool_use",
                        "id": "t1",
                        "name": "Bash",
                        "inputPreview": "{}",
                        "tool": "command",
                        "target": "ls",
                        "questions": [{ "text": "Which?", "choices": ["This"] }],
                    },
                    { "kind": "tool_result", "toolUseId": null, "preview": "ok", "isError": false },
                ],
                "stopReason": "end_turn",
                "userKind": null,
                "apiError": false,
            })
        );
        use UserLineKind::*;
        assert_eq!(
            serde_json::json!([
                Operator,
                Queued,
                Command,
                Shell,
                Compaction,
                Interruption,
                Notification,
                Other
            ]),
            serde_json::json!([
                "operator",
                "queued",
                "command",
                "shell",
                "compaction",
                "interruption",
                "notification",
                "other"
            ])
        );
        use ToolKind as T;
        assert_eq!(
            serde_json::json!([
                T::Command,
                T::Read,
                T::Edit,
                T::Search,
                T::Web,
                T::Agent,
                T::Question,
                T::Other
            ]),
            serde_json::json!([
                "command", "read", "edit", "search", "web", "agent", "question", "other"
            ])
        );
    }

    /// The only entry of a transcript that holds only `line`, if it is shown at all.
    fn shown(line: &str) -> Option<TranscriptEntry> {
        let (source, _) = store_with(&[line]);
        let mut all = source.transcript("d--proj", ID, 400).unwrap();
        assert!(all.len() <= 1);
        all.pop()
    }

    /// A `user` line with `fields` beside its content.
    fn user_with(fields: &str, content: &str) -> String {
        user("2026-01-01T10:00:01Z", content)
            .replace(r#""type":"user""#, &format!(r#""type":"user"{fields}"#))
    }

    /// Each line of `(fields, content)` is shown with this role and is of this kind.
    fn assert_user_lines(lines: &[(&str, &str)], role: &'static str, kind: UserLineKind) {
        for (fields, content) in lines {
            let entry = shown(&user_with(fields, content)).expect("the line is shown");
            let found = (entry.role, entry.user_kind);
            assert_eq!(found, (role, Some(kind)), "{fields} {content}");
        }
    }

    const HUMAN: &str = r#","origin":{"kind":"human"},"promptSource":"sdk""#;
    const META: &str = r#","isMeta":true"#;

    #[test]
    fn what_the_operator_wrote_starts_a_turn() {
        assert_user_lines(
            &[
                (HUMAN, r#"[{"type":"text","text":"Fix the gate"}]"#),
                (HUMAN, r#""Fix the gate""#),
                // Older versions say nothing of where a line is from.
                ("", r#""Fix the gate""#),
                (r#","promptSource":"typed""#, r#""Fix the gate""#),
                (
                    r#","promptSource":"sdk","turnOrigin":"sdk""#,
                    r#""Fix the gate""#,
                ),
                // What an editor or a browser adds is in a block of its own before it.
                (
                    HUMAN,
                    r#"[{"type":"text","text":"<ide_opened_file>a.rs</ide_opened_file>"},{"type":"text","text":"Fix it"}]"#,
                ),
                (
                    "",
                    r#"[{"type":"text","text":"<ide_selection>x</ide_selection>"},{"type":"text","text":"Fix it"}]"#,
                ),
                // A picture alone, and prose that only looks like markup or like the harness.
                (HUMAN, r#"[{"type":"image","source":{}}]"#),
                ("", r#"[{"type":"image","source":{}}]"#),
                (HUMAN, r#""<div> is not closed in the footer""#),
                (HUMAN, r#""<task-notification> is what I see, why?""#),
                // Not a shape known here.
                (r#","origin":"human","promptSource":7"#, r#""Fix the gate""#),
                (
                    r#","origin":{"kind":[]},"isCompactSummary":"no""#,
                    r#""Fix the gate""#,
                ),
            ],
            "user",
            UserLineKind::Operator,
        );
    }

    #[test]
    fn a_slash_command_and_its_output_are_a_command() {
        let lines = [
            r#""<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>""#,
            r#""<command-message>tidy</command-message>\n<command-name>/tidy</command-name>""#,
            r#""<local-command-stdout>Set model</local-command-stdout>""#,
            r#"[{"type":"text","text":"<local-command-stderr>No</local-command-stderr>"}]"#,
        ];
        for fields in ["", HUMAN] {
            let lines = lines.map(|line| (fields, line));
            assert_user_lines(&lines, "user", UserLineKind::Command);
        }
        // Newer versions keep some of them on lines of their own type.
        let local = |subtype: &str, content: &str| {
            shown(&format!(
                r#"{{"isSidechain":false,"type":"system","subtype":"{subtype}","content":{content},"isMeta":false,"level":"info","uuid":"s1","timestamp":"2026-01-01T10:00:09Z"}}"#
            ))
        };
        for content in [
            r#""<command-name>/cost</command-name>""#,
            r#""<local-command-stdout>$1</local-command-stdout>""#,
            r#""/cost""#,
        ] {
            let entry = local("local_command", content).expect("the command is shown");
            assert_eq!(entry.role, "system");
            assert_eq!(entry.user_kind, Some(UserLineKind::Command));
            assert_eq!(entry.uuid, "s1");
            assert!(entry.timestamp_ms.is_some());
        }
        assert_eq!(local("local_command", "7"), None);
        assert_eq!(local("informational", r#""a remark""#), None);
        assert_eq!(local("compact_boundary", r#""Compacted""#), None);
    }

    #[test]
    fn a_bang_command_and_its_output_are_of_the_shell() {
        assert_user_lines(
            &[
                ("", r#""<bash-input>git status</bash-input>""#),
                (HUMAN, r#""<bash-input>git status</bash-input>""#),
                (
                    "",
                    r#""<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>""#,
                ),
                ("", r#""<bash-stderr>no</bash-stderr>""#),
            ],
            "user",
            UserLineKind::Shell,
        );
    }

    #[test]
    fn a_compaction_and_an_interruption_are_told() {
        assert_user_lines(
            &[(
                r#","isCompactSummary":true,"isVisibleInTranscriptOnly":true"#,
                r#""This session is being continued from one that ran out of context.""#,
            )],
            "user",
            UserLineKind::Compaction,
        );
        assert_user_lines(
            &[
                (
                    "",
                    r#"[{"type":"text","text":"[Request interrupted by user]"}]"#,
                ),
                (
                    "",
                    r#"[{"type":"text","text":"[Request interrupted by user for tool use]"}]"#,
                ),
                (
                    r#","interruptedByShutdown":true"#,
                    r#""[Request interrupted by user]""#,
                ),
            ],
            "user",
            UserLineKind::Interruption,
        );
    }

    #[test]
    fn what_other_agents_and_tasks_report_is_a_notification() {
        let task = r#""<task-notification>\n<task-id>a1b2</task-id>\n<tool-use-id>t9</tool-use-id>\n<status>completed</status>\n<summary>Agent \"Look\" finished</summary>\n</task-notification>""#;
        assert_user_lines(
            &[
                (
                    r#","origin":{"kind":"task-notification"},"promptSource":"sdk""#,
                    task,
                ),
                (
                    r#","origin":{"kind":"task-notification","producer":"session-task"},"promptSource":"system","turnOrigin":"task_notification""#,
                    task,
                ),
                ("", task),
                (r#","thinkingMetadata":{},"todos":[]"#, task),
            ],
            "user",
            UserLineKind::Notification,
        );
        let peer = r#""Another Claude session sent a message:\n<agent-message from=\"a1b2\">done</agent-message>""#;
        assert_user_lines(
            &[
                (
                    r#","isMeta":true,"origin":{"kind":"peer","from":"a1b2","handback":true,"body":"done"},"promptSource":"system""#,
                    peer,
                ),
                (
                    r#","isMeta":true,"origin":{"kind":"coordinator"}"#,
                    r#""Look again""#,
                ),
                (META, peer),
                (
                    r#","isMeta":true,"promptSource":"system""#,
                    r#""[Cross-session idle notice] \"elm\", which you asked to look, is idle""#,
                ),
            ],
            "system",
            UserLineKind::Notification,
        );
    }

    #[test]
    fn what_the_harness_injects_starts_no_turn() {
        let wrapped = r#""<system-reminder>remember</system-reminder>""#;
        assert_user_lines(
            &[
                (
                    "",
                    r#""<local-command-caveat>Caveat</local-command-caveat>""#,
                ),
                (r#","promptSource":"queued""#, wrapped),
                (r#","promptSource":"system""#, r#""Look in""#),
                (r#","origin":{"kind":"something-new"}"#, r#""Look in""#),
                ("", r#""<some-new-wrapper>x</some-new-wrapper>""#),
            ],
            "user",
            UserLineKind::Other,
        );
        assert_user_lines(
            &[
                (
                    META,
                    r#"[{"type":"text","text":"Base directory for this skill: /s"}]"#,
                ),
                (r#","isMeta":true,"sourceToolUseID":"t1""#, r#""Use it so""#),
                (META, r#""Continue from where you left off.""#),
                (
                    META,
                    r#""<local-command-caveat>Caveat</local-command-caveat>""#,
                ),
                (META, r#""<command-message>tidy</command-message>""#),
                (META, r#""[Image: 10x10]""#),
                (
                    r#","isMeta":true,"promptSource":"system","turnOrigin":"scheduled""#,
                    r#""Look in""#,
                ),
                (META, wrapped),
            ],
            "system",
            UserLineKind::Other,
        );
        // A tool's result is not anybody's words, whatever comes with it.
        assert_user_lines(
            &[
                (
                    "",
                    r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]"#,
                ),
                (
                    HUMAN,
                    r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok"},{"type":"text","text":"and"}]"#,
                ),
            ],
            "user",
            UserLineKind::Other,
        );
    }

    /// What is written when something arrives while the agent works. There is no other line of it.
    fn queued(fields: &str, prompt: &str) -> String {
        format!(
            r#"{{"isSidechain":false,"type":"attachment","attachment":{{"type":"queued_command"{fields},"prompt":{prompt}}},"uuid":"q1","timestamp":"2026-01-01T10:00:09Z"}}"#
        )
    }

    #[test]
    fn what_arrived_while_the_agent_worked_is_shown_and_starts_no_turn() {
        use UserLineKind::*;
        let human = r#","commandMode":"prompt","humanTurn":true,"origin":{"kind":"human"}"#;
        let blocks = r#"[{"type":"text","text":"And the docs"}]"#;
        let task = r#""<task-notification><status>completed</status></task-notification>""#;
        for (fields, prompt, kind) in [
            (human, r#""And the docs""#, Queued),
            (human, blocks, Queued),
            (r#","origin":{"kind":"human"}"#, r#""And the docs""#, Queued),
            (
                r#","commandMode":"task-notification","origin":{"kind":"task-notification"}"#,
                task,
                Notification,
            ),
            (r#","commandMode":"task-notification""#, task, Notification),
            (
                r#","commandMode":"prompt","isMeta":true,"origin":{"kind":"peer"},"handbackReportText":"x","handbackToolUseId":"t1""#,
                r#""I am done""#,
                Notification,
            ),
            // Whose it is is not known.
            (r#","commandMode":"prompt""#, blocks, Notification),
            (
                r#","origin":{"kind":"something-new"}"#,
                blocks,
                Notification,
            ),
            (r#","origin":"human""#, blocks, Notification),
            (r#","humanTurn":true"#, blocks, Notification),
        ] {
            let entry = shown(&queued(fields, prompt)).expect("it is shown");
            let found = (entry.role, entry.user_kind);
            assert_eq!(found, ("user", Some(kind)), "{fields} {prompt}");
            assert_eq!(entry.uuid, "q1");
            assert!(entry.timestamp_ms.is_some() && entry.model.is_none());
        }
        // Only its text, bounded like any other.
        let long = "x".repeat(100_000);
        let mixed = format!(
            r#"[{{"type":"text","text":"{long}"}},{{"type":"tool_use","name":"Bash"}},7,{{"type":"text","text":"b"}}]"#
        );
        let blocks = shown(&queued(human, &mixed)).unwrap().blocks;
        assert_eq!(blocks.len(), 2);
        assert_eq!(text_of(&blocks[0]).chars().count(), TEXT_MAX_CHARS);
        assert_eq!(text_of(&blocks[1]), "b");

        // Another agent's, with nothing to show, or no such thing at all.
        let mut lines = vec![
            queued(human, r#""x""#).replace(r#""isSidechain":false"#, r#""isSidechain":true"#),
            queued(human, r#""x""#).replace("queued_command", "todo_reminder"),
            r#"{"type":"attachment","attachment":"queued_command"}"#.to_owned(),
            r#"{"type":"attachment","attachment":{"type":"queued_command"}}"#.to_owned(),
            r#"{"type":"attachment"}"#.to_owned(),
        ];
        for prompt in [
            "7",
            "null",
            r#""  ""#,
            "[]",
            r#"{"type":"text","text":"x"}"#,
            r#"[{"type":"image","source":{}}]"#,
            r#"["x"]"#,
        ] {
            lines.push(queued(human, prompt));
        }
        for line in lines {
            assert_eq!(shown(&line), None, "{line}");
        }
    }

    #[test]
    fn a_tool_s_result_is_never_lost() {
        let result = |id: &str, content: &str| {
            format!(r#"{{"type":"tool_result","tool_use_id":"{id}","content":{content}}}"#)
        };
        let of = |line: &str| -> Vec<(Option<String>, bool)> {
            let entry = shown(line).expect("the result is shown");
            assert_eq!(entry.role, "user");
            assert_eq!(entry.user_kind, Some(UserLineKind::Other));
            assert!(!entry.uuid.is_empty() && entry.timestamp_ms.is_some());
            let id_of = |block: &TranscriptBlock| match block {
                TranscriptBlock::ToolResult {
                    tool_use_id,
                    preview,
                    is_error,
                } => {
                    assert!(preview.chars().count() <= 2000);
                    (tool_use_id.clone(), *is_error)
                }
                other => panic!("expected a result, got {other:?}"),
            };
            entry.blocks.iter().map(id_of).collect()
        };
        let deep = format!("{}{}", "[".repeat(5000), "]".repeat(5000));
        let many = format!("[{}]", vec![r#"{"":0}"#; 600_000].join(","));
        let long = format!(r#""{}""#, "x".repeat(3 * 1024 * 1024));
        let parts = vec![r#"{"type":"text","text":"x"}"#; 5000].join(",");
        let parts = format!("[{parts}]");
        for content in [
            "null",
            "7",
            "true",
            "{}",
            "[]",
            "[[]]",
            "[7,null]",
            r#"[{"type":7}]"#,
            r#""""#,
            r#"[{"type":"text"}]"#,
            r#"{"type":"text","text":"x"}"#,
            &deep,
            &many,
            &long,
            &parts,
        ] {
            let line = user_with("", &format!("[{}]", result("t1", content)));
            assert_eq!(of(&line), [(Some("t1".into()), false)], "{content:.40}");
        }
        // With no content, or an odd mark of an error.
        for block in [
            r#"{"type":"tool_result","tool_use_id":"t1"}"#,
            r#"{"type":"tool_result","tool_use_id":"t1","is_error":"true"}"#,
        ] {
            let found = of(&user_with("", &format!("[{block}]")));
            assert_eq!(found, [(Some("t1".into()), false)]);
        }
        // Each of those on a line that is too much, and whether it failed.
        for too_much in [&deep, &many] {
            let failed =
                result("t2", too_much).replace(r#""content""#, r#""is_error":true,"content""#);
            let both = format!("[{},{failed},7]", result("t1", r#""ok""#));
            let expected = [(Some("t1".into()), false), (Some("t2".into()), true)];
            assert_eq!(of(&user_with("", &both)), expected);
        }
        // What the line says of itself has no say.
        let content = format!("[{}]", result("t1", r#""ok""#));
        let line = user_with(r#","origin":7"#, &content).replace("null", "{}");
        assert_eq!(of(&line), [(Some("t1".into()), false)]);
        let line = user_with(r#","isMeta":"no""#, &content);
        assert_eq!(of(&line), [(Some("t1".into()), false)]);

        // Not of another agent, and nothing else of such a line.
        let line = user_with("", &format!("[{}]", result("t1", &deep)));
        let sidechain = line.replace(r#""isSidechain":false"#, r#""isSidechain":true"#);
        assert_eq!(shown(&sidechain), None);
        let other = format!(r#"[{{"type":"text","text":"x"}},{deep}]"#);
        assert_eq!(shown(&user_with("", &other)), None);
        assert_eq!(shown(&line[..line.len() - 5]), None, "half a line");
    }

    #[test]
    fn a_session_s_agents_are_read_from_its_own_folder() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""go""#)]);
        assert!(source.agents("d--proj", ID).unwrap().is_empty());
        // The folder need not have a transcript beside it.
        assert!(source.agents("d--proj", "missing").unwrap().is_empty());
        let dir = path.with_extension("").join("subagents");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("agent-a1.jsonl"),
            assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
        )
        .unwrap();
        let agents = source.agents("d--proj", ID).unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].report.as_deref(), Some("done"));

        for bad in ["", ".", "..", "../d--proj", "a/b", "a\\b", "c:", "a\0"] {
            assert!(source.agents(bad, ID).is_err(), "{bad:?}");
            assert!(source.agents("d--proj", bad).is_err(), "{bad:?}");
            assert!(source.last_turn(bad, ID).is_err(), "{bad:?}");
            assert!(source.last_turn("d--proj", bad).is_err(), "{bad:?}");
        }
        for bad in ["-x", "a b", "a.b"] {
            assert!(source.agents("d--proj", bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn countless_results_on_one_line_stay_bounded() {
        let block = r#"{"type":"tool_result","tool_use_id":"t","content":[{"":0},{"":0}]}"#;
        let line = user_with("", &format!("[{}]", vec![block; 200_000].join(",")));
        let entry = shown(&line).expect("the first of them are shown");
        assert!(entry.blocks.len() <= ENTRY_MAX_BLOCKS + 1);
        assert!(json_bytes(&entry) <= ENTRY_MAX_BYTES + 1024);
    }

    #[test]
    fn why_the_agent_stopped_is_passed_on_as_it_is_written() {
        for stop in [
            "end_turn",
            "tool_use",
            "max_tokens",
            "refusal",
            "something_new",
        ] {
            let entry = shown(&assistant("2026-01-01T10:00:01Z", TEXT, stop, USAGE_1H)).unwrap();
            assert_eq!(entry.stop_reason.as_deref(), Some(stop));
            assert_eq!(entry.user_kind, None);
        }
        let with = |stop: &str| {
            let line = assistant("2026-01-01T10:00:01Z", TEXT, "end_turn", USAGE_1H);
            let entry = shown(&line.replace(r#""end_turn""#, stop)).expect("the line is shown");
            entry.stop_reason
        };
        assert_eq!(with("null"), None);
        assert_eq!(with("7"), None);
        let long = with(&format!(r#""{}""#, "s".repeat(1000))).unwrap();
        assert_eq!(long.chars().count(), 256);
        // It is the agent's own: a user line has none.
        let line = user("2026-01-01T10:00:01Z", r#""a","stop_reason":"end_turn""#);
        assert_eq!(shown(&line).unwrap().stop_reason, None);
    }

    #[test]
    fn a_line_in_place_of_an_answer_is_an_api_error() {
        let line = assistant("2026-01-01T10:00:01Z", TEXT, "stop_sequence", USAGE_1H);
        let with = |fields: &str| {
            let fields = format!(r#""type":"assistant"{fields}"#);
            let line = line.replace(r#""type":"assistant""#, &fields);
            shown(&line).expect("the line is shown").api_error
        };
        assert!(with(r#","isApiErrorMessage":true,"error":"rate_limit""#));
        for fields in [
            "",
            r#","isApiErrorMessage":false"#,
            r#","isApiErrorMessage":null"#,
            r#","isApiErrorMessage":"true""#,
            r#","error":"rate_limit""#,
        ] {
            assert!(!with(fields), "{fields}");
        }
        let line = user_with(r#","isApiErrorMessage":true"#, r#""a""#);
        assert!(!shown(&line).unwrap().api_error);
    }

    /// The id, kind, target and questions of the only tool call in a transcript.
    fn call(block: &str) -> (Option<String>, ToolKind, Option<String>, Vec<ToolQuestion>) {
        let line = assistant("2026-01-01T10:00:01Z", block, "tool_use", USAGE_1H);
        match shown(&line).expect("the call is shown").blocks.remove(0) {
            TranscriptBlock::ToolUse {
                id,
                tool,
                target,
                questions,
                ..
            } => (id, tool, target, questions),
            other => panic!("expected a call, got {other:?}"),
        }
    }

    fn call_of(name: &str, input: &str) -> (ToolKind, Option<String>) {
        let block = format!(r#"{{"type":"tool_use","id":"t1","name":"{name}","input":{input}}}"#);
        let (_, tool, target, _) = call(&block);
        (tool, target)
    }

    #[test]
    fn a_tool_call_says_what_it_is_and_what_it_is_about() {
        use ToolKind::*;
        let path = r#"{"file_path":"/w/a.rs","content":"x"}"#;
        let look = r#"{"description":"Look for others","prompt":"p"}"#;
        for (name, input, tool, target) in [
            (
                "Bash",
                r#"{"command":"cargo test","description":"d"}"#,
                Command,
                Some("cargo test"),
            ),
            (
                "PowerShell",
                r#"{"command":"\n  ls -Force \r\nrm x"}"#,
                Command,
                Some("ls -Force"),
            ),
            ("Monitor", r#"{"command":"tail"}"#, Command, Some("tail")),
            ("Read", path, Read, Some("a.rs")),
            (
                "Read",
                r#"{"file_path":"D:\\w\\src\\gate.rs"}"#,
                Read,
                Some("gate.rs"),
            ),
            (
                "Read",
                r#"{"file_path":"/w/odd\\name.rs"}"#,
                Read,
                Some("odd\\name.rs"),
            ),
            ("Read", r#"{"file_path":"gate.rs"}"#, Read, Some("gate.rs")),
            ("Read", r#"{"file_path":"/w/src/"}"#, Read, Some("src")),
            ("Edit", path, Edit, Some("a.rs")),
            ("MultiEdit", path, Edit, Some("a.rs")),
            ("Write", path, Edit, Some("a.rs")),
            (
                "NotebookEdit",
                r#"{"notebook_path":"/w/n.ipynb"}"#,
                Edit,
                Some("n.ipynb"),
            ),
            (
                "Grep",
                r#"{"pattern":"fn \\w+","path":"/w/src"}"#,
                Search,
                Some("fn \\w+"),
            ),
            ("Glob", r#"{"pattern":"*.rs"}"#, Search, Some("*.rs")),
            ("LS", r#"{"path":"/w/src"}"#, Search, Some("src")),
            ("WebSearch", r#"{"query":"tides"}"#, Web, Some("tides")),
            (
                "WebFetch",
                r#"{"url":"https://example.com/a","prompt":"p"}"#,
                Web,
                Some("https://example.com/a"),
            ),
            ("Agent", look, Agent, Some("Look for others")),
            ("Task", look, Agent, Some("Look for others")),
            (
                "AskUserQuestion",
                r#"{"questions":[{"question":"Which gate?","options":[]}]}"#,
                Question,
                Some("Which gate?"),
            ),
            ("Skill", r#"{"skill":"tidy"}"#, Other, Some("tidy")),
            ("TodoWrite", r#"{"todos":[]}"#, Other, None),
            ("mcp__elm__Read", path, Other, None),
            ("", "{}", Other, None),
            // Nothing in it, or nothing usable: the call is still shown.
            ("Bash", r#"{"command":" \n "}"#, Command, None),
            ("Bash", r#"{"command":["ls"]}"#, Command, None),
            ("Bash", r#"{"__unparsedToolInput":"{"}"#, Command, None),
            ("Bash", r#""ls""#, Command, None),
            ("Read", r#"{"file_path":"/"}"#, Read, None),
            ("Read", "null", Read, None),
            ("AskUserQuestion", r#"{"questions":7}"#, Question, None),
            // One line of plain text.
            ("Grep", r#"{"pattern":"a\u0007b\nc"}"#, Search, Some("a b")),
        ] {
            let found = call_of(name, input);
            assert_eq!(found, (tool, target.map(str::to_owned)), "{name} {input}");
        }
        let (_, target) = call_of("Bash", &format!(r#"{{"command":"{}"}}"#, "é".repeat(500)));
        let target = target.unwrap();
        assert_eq!(target.chars().count(), 120);
        assert!(target.ends_with("é…"));
    }

    #[test]
    fn a_call_and_its_result_have_the_same_id_or_none() {
        let id_of = |id: &str| {
            let block = format!(r#"{{"type":"tool_use"{id},"name":"Bash","input":{{}}}}"#);
            call(&block).0
        };
        assert_eq!(id_of(r#","id":"t1""#).as_deref(), Some("t1"));
        assert_eq!(id_of(""), None);
        assert_eq!(id_of(r#","id":7"#), None);
        assert_eq!(id_of(r#","id":"""#), None);
        // Cut, it could be the same as another's.
        assert_eq!(id_of(&format!(r#","id":"{}""#, "i".repeat(257))), None);

        let of_result = |id: &str| {
            let content = format!(r#"[{{"type":"tool_result"{id},"content":"ok"}}]"#);
            let line = user("2026-01-01T10:00:01Z", &content);
            match shown(&line).expect("the result is shown").blocks.remove(0) {
                TranscriptBlock::ToolResult { tool_use_id, .. } => tool_use_id,
                other => panic!("expected a result, got {other:?}"),
            }
        };
        assert_eq!(of_result(r#","tool_use_id":"t1""#).as_deref(), Some("t1"));
        assert_eq!(of_result(""), None);
        assert_eq!(of_result(r#","tool_use_id":{}"#), None);
    }

    fn questions_of(questions: &str) -> Vec<ToolQuestion> {
        let block = format!(
            r#"{{"type":"tool_use","id":"t1","name":"AskUserQuestion","input":{{"questions":{questions}}}}}"#
        );
        call(&block).3
    }

    #[test]
    fn a_question_comes_whole_with_its_choices() {
        let two = r#"[{"question":"Which gate?","header":"Gate","multiSelect":false,"options":[{"label":"North","description":"d"},{"label":"South"}]},{"question":"When?","options":[{"label":"Now"}]}]"#;
        assert_eq!(
            questions_of(two),
            [
                ToolQuestion {
                    text: "Which gate?".into(),
                    choices: vec!["North".into(), "South".into()],
                },
                ToolQuestion {
                    text: "When?".into(),
                    choices: vec!["Now".into()],
                },
            ]
        );
        // From the whole input, not from the preview that is cut.
        let long = "q".repeat(2000);
        let asked = format!(
            r#"[{{"question":"{long}","options":[{{"label":"{long}"}}]}},{{"question":"{long}","options":[]}}]"#
        );
        let found = questions_of(&asked);
        assert_eq!(found[1].text, long);
        assert_eq!(found[0].choices, [long]);
        // Only of the call that asks.
        let block = format!(
            r#"{{"type":"tool_use","id":"t1","name":"mcp__elm__ask","input":{{"questions":{two}}}}}"#
        );
        assert!(call(&block).3.is_empty());
    }

    #[test]
    fn a_question_that_is_not_whole_is_absent() {
        let question =
            |text: &str, options: &str| format!(r#"{{"question":{text},"options":{options}}}"#);
        let list = |n: usize, item: &str| format!("[{}]", vec![item; n].join(","));
        let choice = r#"{"label":"This"}"#;
        let good = question(r#""Which?""#, &list(1, choice));
        assert_eq!(questions_of(&list(10, &good)).len(), 10);
        let ten = question(r#""Which?""#, &list(10, choice));
        assert_eq!(questions_of(&list(1, &ten))[0].choices.len(), 10);

        let too_long = format!(r#""{}""#, "x".repeat(2001));
        let with = |bad: &str| format!("[{good},{bad}]");
        for asked in [
            list(11, &good),
            with(&question(r#""Which?""#, &list(11, choice))),
            with(&question(&too_long, "[]")),
            with(&question(
                r#""Which?""#,
                &format!(r#"[{{"label":{too_long}}}]"#),
            )),
            with(&question("7", "[]")),
            with(&question(r#""  ""#, "[]")),
            with(&question(r#""Which?""#, r#"["This"]"#)),
            with(&question(r#""Which?""#, r#"[{"label":7}]"#)),
            with(&question(r#""Which?""#, r#"{"label":"This"}"#)),
            with(r#"{"question":"Which?"}"#),
            with(r#""Which?""#),
            "{}".to_owned(),
            r#""[]""#.to_owned(),
            "[]".to_owned(),
        ] {
            assert!(questions_of(&asked).is_empty(), "{asked:.100}");
        }
    }

    #[test]
    fn without_a_number_of_entries_the_last_turn_is_read_back_to_its_start() {
        // Further back than the first window, and more entries than the old default.
        let mut lines = vec![
            user_with(HUMAN, r#""the turn before""#),
            assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H),
            user_with(HUMAN, r#""the last turn""#),
        ];
        let result = format!(
            r#"[{{"type":"tool_result","tool_use_id":"t1","content":"ok"}},{{"type":"text","text":"{}"}}]"#,
            "z".repeat(10_000)
        );
        for i in 0..300 {
            lines.push(assistant(&i.to_string(), TOOL_USE, "tool_use", USAGE_1H));
            lines.push(user(&i.to_string(), &result));
        }
        // None of these starts a turn.
        lines.push(queued(r#","origin":{"kind":"human"}"#, r#""and the docs""#));
        lines.push(user_with("", r#""<bash-input>ls</bash-input>""#));
        lines.push(user_with("", r#""<task-notification>x""#));
        lines.push(assistant("last", TEXT, "end_turn", USAGE_1H));
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, path) = store_with(&refs);
        assert!(fs::metadata(&path).unwrap().len() > TRANSCRIPT_WINDOW_BYTES);

        let turn = source.last_turn("d--proj", ID).unwrap();
        assert_eq!(turn.len(), 1 + 600 + 4);
        assert_eq!(text_of(&turn[0].blocks[0]), "the last turn");
        assert_eq!(turn[0].user_kind, Some(UserLineKind::Operator));
        assert_eq!(turn[604].uuid, "a-last");
        // A number is kept to, as before.
        assert_eq!(source.transcript("d--proj", ID, 400).unwrap().len(), 400);

        assert!(source.last_turn("../x", ID).is_err());
        assert!(source.last_turn("d--proj", "missing").is_err());
    }

    #[test]
    fn a_last_turn_whose_start_is_out_of_reach_stops_at_the_limits() {
        // More blocks than a reply holds.
        let mut lines = vec![user_with(HUMAN, r#""too far back""#)];
        lines.extend((0..2500).map(|i| assistant(&i.to_string(), TEXT, "tool_use", USAGE_1H)));
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, _) = store_with(&refs);
        let turn = source.last_turn("d--proj", ID).unwrap();
        assert_eq!(turn.len(), REPLY_MAX_BLOCKS);
        assert_eq!(turn[0].uuid, "a-500");
        assert_eq!(turn[1999].uuid, "a-2499");

        // More bytes than a reply holds.
        let big = format!(r#"{{"type":"text","text":"{}"}}"#, "x".repeat(60_000));
        let mut lines = vec![user_with(HUMAN, r#""too far back""#)];
        lines.extend((0..400).map(|i| assistant(&i.to_string(), &big, "tool_use", USAGE_1H)));
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, _) = store_with(&refs);
        let turn = source.last_turn("d--proj", ID).unwrap();
        assert!(turn.len() > 200);
        assert!(json_bytes(&turn) <= TRANSCRIPT_REPLY_MAX_BYTES);
        assert_eq!(turn.last().unwrap().uuid, "a-399");

        // No line of the operator's at all: all there is.
        let (source, _) = store_with(&[&assistant("1", TEXT, "end_turn", USAGE_1H)]);
        assert_eq!(source.last_turn("d--proj", ID).unwrap().len(), 1);
    }

    #[test]
    fn transcript_reads_backwards_past_its_first_window() {
        // More than one 2 MiB window of entries: the reader has to widen to collect them all,
        // and must return them oldest-first without duplicates.
        let big = "z".repeat(40 * 1024);
        let lines: Vec<String> = (0..120)
            .map(|i| {
                user(
                    &format!("2026-01-01T10:{:02}:{:02}Z", i / 60, i % 60),
                    &format!(r#""{i} {big}""#),
                )
            })
            .collect();
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, path) = store_with(&refs);
        assert!(fs::metadata(&path).unwrap().len() > 2 * TRANSCRIPT_WINDOW_BYTES);

        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all.len(), 120);
        for (i, entry) in all.iter().enumerate() {
            match &entry.blocks[..] {
                [TranscriptBlock::Text { text }] => {
                    assert!(text.starts_with(&format!("{i} ")), "entry {i} out of order")
                }
                other => panic!("unexpected blocks {other:?}"),
            }
        }
        // Asking for fewer than the first window holds stops there.
        let few = source.transcript("d--proj", ID, 10).unwrap();
        assert_eq!(few.len(), 10);
        assert_eq!(few[9].uuid, all[119].uuid);
        assert_eq!(few[0].uuid, all[110].uuid);
    }

    #[test]
    fn previews_are_cut_on_character_boundaries() {
        assert_eq!(truncate_chars("short", 2000), "short");
        assert_eq!(truncate_chars("abcdef", 4), "abc…");
        assert_eq!(truncate_chars("ééééé", 5), "ééééé");
        assert_eq!(truncate_chars("éééééé", 5), "éééé…");
        assert_eq!(cut_title("  a \n\n b\tc  ", 120), "a b c");
        assert_eq!(cut_title("éé éé", 4), "éé é");
        assert_eq!(
            cut_title("abc def", 4),
            "abc",
            "no trailing space when cut at a gap"
        );
    }

    /// What a reply costs on the wire.
    fn json_bytes<T: Serialize>(value: &T) -> usize {
        serde_json::to_vec(value).unwrap().len()
    }

    fn text_of(block: &TranscriptBlock) -> &str {
        match block {
            TranscriptBlock::Text { text } | TranscriptBlock::Thinking { text } => text,
            other => panic!("expected text, got {other:?}"),
        }
    }

    #[test]
    fn transcript_never_reads_more_than_its_total_window() {
        // 70 MiB that is not JSON sits between an old entry and the recent ones: the old one is
        // further back than the reader may go, so the reply is what the last 64 MiB hold.
        let (source, path) = store_with(&[&user("2026-01-01T10:00:00Z", r#""too far back""#)]);
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let chunk = vec![0u8; 1024 * 1024];
        for _ in 0..70 {
            f.write_all(&chunk).unwrap();
        }
        writeln!(f).unwrap();
        writeln!(f, "{}", user("2026-01-01T10:00:01Z", r#""recent""#)).unwrap();
        writeln!(
            f,
            "{}",
            assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H)
        )
        .unwrap();
        drop(f);

        let all = source.transcript("d--proj", ID, 400).unwrap();
        fs::remove_file(&path).unwrap();
        let texts: Vec<&str> = all.iter().map(|e| text_of(&e.blocks[0])).collect();
        assert_eq!(texts, ["recent", "done"]);
    }

    #[test]
    fn text_and_thinking_blocks_are_cut_with_a_visible_marker() {
        let long = "é".repeat(100_000);
        let fits = "f".repeat(65_536);
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", &format!(r#""{long}""#)),
            &assistant(
                "2026-01-01T10:00:02Z",
                &format!(
                    r#"{{"type":"thinking","thinking":"{long}"}},{{"type":"text","text":"{long}"}},{{"type":"text","text":"{fits}"}}"#
                ),
                "end_turn",
                USAGE_1H,
            ),
        ]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        for block in [&all[0].blocks[0], &all[1].blocks[0], &all[1].blocks[1]] {
            let text = text_of(block);
            assert_eq!(text.chars().count(), 65_536);
            assert!(text.starts_with("ééé"));
            assert!(text.ends_with("\n[… truncated]"), "the cut must be visible");
        }
        assert_eq!(text_of(&all[1].blocks[2]), fits, "exactly the cap is kept");
    }

    #[test]
    fn an_edit_keeps_far_more_of_its_input_than_other_tools() {
        let preview = |name: &str, input: Value| {
            let blocks = transcript_blocks(&serde_json::json!([
                {"type": "tool_use", "id": "t1", "name": name, "input": input}
            ]));
            match &blocks[..] {
                [TranscriptBlock::ToolUse { input_preview, .. }] => input_preview.clone(),
                other => panic!("expected one tool_use block, got {other:?}"),
            }
        };
        // A real edit of some size: whole, where it used to be cut at 2000 characters.
        let old = "    let line = 1;\n".repeat(400);
        let new = "    let line = 2;\n".repeat(400);
        let edit =
            serde_json::json!({"file_path": "C:/w/a.rs", "old_string": old, "new_string": new});
        assert_eq!(preview("Edit", edit.clone()), edit.to_string());
        // A bigger one is cut at its own cap, which the UI sees by the closing ellipsis.
        let huge = serde_json::json!({"file_path": "C:/w/a.rs", "old_string": "x".repeat(100_000), "new_string": ""});
        let cut = preview("Edit", huge);
        assert_eq!(cut.chars().count(), EDIT_INPUT_MAX_CHARS);
        assert!(cut.ends_with('…'));
        // Other tools keep the short preview, other edits too: only an Edit is drawn as a change.
        let command = preview("Bash", serde_json::json!({"command": "y".repeat(10_000)}));
        assert_eq!(command.chars().count(), PREVIEW_MAX_CHARS);
        let write = preview("Write", serde_json::json!({"content": "w".repeat(10_000)}));
        assert_eq!(write.chars().count(), PREVIEW_MAX_CHARS);
    }

    #[test]
    fn a_transcript_reply_is_bounded_and_keeps_the_newest_entries() {
        // 20 entries of about 1.2 MB each, every block within its own cap: 24 MB in all.
        let block = format!(r#"{{"type":"text","text":"{}"}}"#, "x".repeat(60_000));
        let blocks = vec![block; 20].join(",");
        let lines: Vec<String> = (0..20)
            .map(|i| {
                assistant(
                    &format!("2026-01-01T10:00:{i:02}Z"),
                    &blocks,
                    "end_turn",
                    USAGE_1H,
                )
            })
            .collect();
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, _) = store_with(&refs);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert!(json_bytes(&all) <= 16 * 1024 * 1024, "{}", json_bytes(&all));
        assert_eq!(all.len(), 13, "as many whole entries as fit");
        for (offset, entry) in all.iter().rev().enumerate() {
            assert_eq!(
                entry.uuid,
                format!("a-2026-01-01T10:00:{:02}Z", 19 - offset)
            );
        }
    }

    #[test]
    fn one_entry_cannot_fill_the_whole_reply() {
        let block = format!(r#"{{"type":"text","text":"{}"}}"#, "x".repeat(60_000));
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""before""#),
            &assistant(
                "2026-01-01T10:00:02Z",
                &vec![block; 300].join(","),
                "end_turn",
                USAGE_1H,
            ),
        ]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all.len(), 2);
        let last = &all[1];
        assert!(json_bytes(last) <= 4 * 1024 * 1024 + 4096);
        assert!(last.blocks.len() > 60);
        assert_eq!(
            text_of(last.blocks.last().unwrap()),
            format!(
                "[… truncated: {} more blocks]",
                300 - (last.blocks.len() - 1)
            )
        );
    }

    #[test]
    fn short_labels_in_a_transcript_are_capped() {
        let long = "n".repeat(10_000);
        let line = assistant(
            "2026-01-01T10:00:02Z",
            &format!(r#"{{"type":"tool_use","name":"{long}","input":{{}}}}"#),
            "tool_use",
            USAGE_1H,
        )
        .replace("claude-fable-5", &long)
        .replace("a-2026-01-01T10:00:02Z", &long);
        let (source, _) = store_with(&[&line]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all[0].uuid.chars().count(), 256);
        assert_eq!(all[0].model.as_ref().unwrap().chars().count(), 256);
        match &all[0].blocks[..] {
            [TranscriptBlock::ToolUse { name, .. }] => assert_eq!(name.chars().count(), 256),
            other => panic!("expected one tool_use block, got {other:?}"),
        }
    }

    #[test]
    fn a_line_made_of_countless_tiny_values_is_skipped() {
        // Each `{"":0}` is 7 bytes on disk and over 600 parsed, so a window full of them would
        // take gigabytes. The same bytes inside a string are just text.
        let bomb = vec![r#"{"":0}"#; 600_000].join(",");
        let quoted = r#"{\"\":0},"#.repeat(600_000);
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""before""#),
            &user(
                "2026-01-01T10:00:02Z",
                &format!(r#"[{{"type":"text","text":"bomb"}},{bomb}]"#),
            ),
            &user("2026-01-01T10:00:03Z", &format!(r#""{quoted}""#)),
        ]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(text_of(&all[0].blocks[0]), "before");
        assert!(text_of(&all[1].blocks[0]).starts_with(r#"{"":0},{"":0}"#));
    }

    /// An object serde_json's own `Value` replaces by the JSON inside its string when Tauri turns
    /// on the `raw_value` feature.
    fn smuggle(json: &str) -> String {
        format!(
            r#"{{"$serde_json::private::RawValue":{}}}"#,
            serde_json::to_string(json).unwrap()
        )
    }

    #[test]
    fn json_inside_a_string_is_never_parsed() {
        let hidden = smuggle(r#"{"type":"text","text":"smuggled"}"#);
        let (source, _) = store_with(&[&assistant(
            "2026-01-01T10:00:02Z",
            &[
                hidden.as_str(),
                // The same key, spelled so that a search for its bytes misses it.
                &hidden.replace('$', r"\u0024"),
                &format!(r#"{{"type":"tool_use","name":"Bash","input":{hidden}}}"#),
                TEXT,
            ]
            .join(","),
            "end_turn",
            USAGE_1H,
        )]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(
            all[0].blocks,
            [
                TranscriptBlock::ToolUse {
                    id: None,
                    name: "Bash".into(),
                    input_preview: hidden,
                    tool: ToolKind::Command,
                    target: None,
                    questions: vec![],
                },
                TranscriptBlock::Text {
                    text: "done".into()
                },
            ]
        );
    }

    #[test]
    fn json_inside_strings_cannot_overflow_the_stack() {
        // Each string parsed on the way in would start a fresh 128-level recursion limit.
        let deep = |inner: &str| format!("{}{inner}{}", "[".repeat(110), "]".repeat(110));
        let mut content = deep("0");
        for _ in 0..14 {
            content = deep(&smuggle(&content));
        }
        let (source, _) = store_with(&[
            &assistant("2026-01-01T10:00:01Z", &content, "end_turn", USAGE_1H),
            &assistant(
                "2026-01-01T10:00:02Z",
                &format!("{content},{TEXT}"),
                "end_turn",
                USAGE_1H,
            ),
            // One string's worth of nesting past the limit is a malformed line, as ever.
            &user(
                "2026-01-01T10:00:03Z",
                &format!("{}{}", "[".repeat(1000), "]".repeat(1000)),
            ),
        ]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(text_of(&all[0].blocks[0]), "done");
    }

    #[test]
    fn content_is_built_as_serde_json_builds_it() {
        let deepest = format!("{}{}", "[".repeat(127), "]".repeat(127));
        for json in [
            "null",
            "true",
            "0",
            "-1",
            "-0",
            "18446744073709551615",
            "18446744073709551616",
            "-9223372036854775808",
            "1e3",
            "-1.5",
            r#""é\u00e9\n\ud83d\ude00""#,
            "[]",
            "{}",
            r#"[1,[null,"x"],{"b":[{}],"a":{"":false}}]"#,
            r#"{"a":1,"b":2,"a":3}"#,
            deepest.as_str(),
        ] {
            let built = serde_json::from_str::<Content>(json).unwrap().0;
            assert_eq!(
                built,
                serde_json::from_str::<Value>(json).unwrap(),
                "{json}"
            );
        }
        let too_deep = format!("[{deepest}]");
        for json in [
            "1e999",
            "[1,]",
            r#"{"a"}"#,
            r#""\ud800""#,
            too_deep.as_str(),
        ] {
            assert!(serde_json::from_str::<Content>(json).is_err(), "{json}");
        }
    }
    #[test]
    fn values_the_reader_never_builds_do_not_hide_an_entry() {
        let rows = vec!["1"; LINE_MAX_VALUES + 1].join(",");
        // Commas in a string are text, whatever quotes it holds.
        let commas = format!(r#"\"{}"#, ",".repeat(LINE_MAX_VALUES + 1));
        let (source, _) = store_with(&[
            &user("2026-01-01T10:00:01Z", r#""visible""#).replace(
                r#""type":"user""#,
                &format!(r#""type":"user","toolUseResult":{{"rows":[{rows}]}}"#),
            ),
            &user("2026-01-01T10:00:02Z", &format!(r#""{commas}""#)),
        ]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(text_of(&all[0].blocks[0]), "visible");
        assert!(text_of(&all[1].blocks[0]).starts_with("\",,,"));
    }

    #[test]
    fn a_line_may_hold_exactly_the_value_limit() {
        // The content array, one block, and its three fields, the last an array of the rest.
        let line = |values: usize| {
            user(
                "2026-01-01T10:00:01Z",
                &format!(
                    r#"[{{"type":"tool_use","name":"n","input":[{}]}}]"#,
                    vec!["0"; values - 5].join(",")
                ),
            )
        };
        for (values, entries) in [(LINE_MAX_VALUES, 1), (LINE_MAX_VALUES + 1, 0)] {
            let (source, _) = store_with(&[&line(values)]);
            let all = source.transcript("d--proj", ID, 400).unwrap();
            assert_eq!(all.len(), entries, "{values} values");
        }
    }

    #[test]
    fn a_timestamp_of_the_wrong_type_is_refused_without_being_built() {
        let pulled = std::cell::Cell::new(0);
        let items = (0..1000u32).inspect(|_| pulled.set(pulled.get() + 1));
        let list = serde::de::value::SeqDeserializer::<_, serde::de::value::Error>::new(items);
        assert!(RawTimestamp::deserialize(list).is_err());
        assert_eq!(pulled.get(), 0);

        let ms = |json: &str| {
            serde_json::from_str::<RawTimestamp>(json)
                .ok()
                .map(|t| t.ms())
        };
        assert_eq!(ms(r#""1970-01-01T00:00:00.001Z""#), Some(Some(1)));
        assert_eq!(ms(r#""1970-01-01T00:00:00\u002e001Z""#), Some(Some(1)));
        assert_eq!(ms("12"), Some(Some(12)));
        assert_eq!(ms("-12"), Some(Some(-12)));
        assert_eq!(ms("12.9"), Some(Some(12)));
        assert_eq!(ms(r#""never""#), Some(None));
        for wrong in ["true", "[]", "{}", r#"{"a":1}"#] {
            assert_eq!(ms(wrong), None, "{wrong}");
        }
    }
    #[test]
    fn summary_labels_are_capped_and_an_impossible_cwd_is_ignored() {
        let long = "b".repeat(100_000);
        let huge_cwd = user("2026-01-01T10:00:00Z", r#""hi""#)
            .replace(r"d:\\Work\\proj", &format!("/{long}"))
            .replace(r#""gitBranch":"main""#, &format!(r#""gitBranch":"{long}""#))
            .replace(
                r#""permissionMode":"auto""#,
                &format!(r#""permissionMode":"{long}""#),
            );
        let (source, _) = store_with(&[
            &huge_cwd,
            &assistant("2026-01-01T10:00:02Z", TEXT, &long, USAGE_1H)
                .replace("claude-fable-5", &long)
                .replace(r#""gitBranch":"feat/x""#, r#""gitBranch":"""#),
        ]);
        let s = only(&source);
        assert_eq!(s.project_dir, "D:/Work/proj", "the next line's cwd is used");
        for label in [s.git_branch, s.permission_mode, s.model, s.last_stop_reason] {
            assert_eq!(label.unwrap().chars().count(), 256);
        }
    }

    #[test]
    fn timestamps_a_javascript_date_cannot_hold_are_dropped() {
        let ms = |n: f64| RawTimestamp::EpochMs(n).ms();
        assert_eq!(ms(1e30), None);
        assert_eq!(ms(-1e30), None);
        assert_eq!(ms(9e15), None);
        assert_eq!(ms(-9e15), None);
        assert_eq!(ms(f64::NAN), None);
        assert_eq!(ms(f64::INFINITY), None);
        assert_eq!(ms(8.64e15), Some(8_640_000_000_000_000));
        assert_eq!(ms(-8.64e15), Some(-8_640_000_000_000_000));
        assert_eq!(ms(1_795_996_928_146.0), Some(1_795_996_928_146));

        let numeric = |n: &str| {
            user("2026-01-01T10:00:01Z", r#""hi""#).replace(
                r#""timestamp":"2026-01-01T10:00:01Z""#,
                &format!(r#""timestamp":{n}"#),
            )
        };
        let (source, _) = store_with(&[&numeric("1e30"), &numeric("9e15")]);
        let s = only(&source);
        assert_eq!(s.started_at_ms, None);
        assert_eq!(s.last_activity_ms, s.file_mtime_ms);
        let all = source.transcript("d--proj", ID, 10).unwrap();
        assert_eq!(all.len(), 2, "the entry is still shown");
        assert!(all.iter().all(|e| e.timestamp_ms.is_none()));
    }

    #[test]
    fn file_times_a_javascript_date_cannot_hold_are_dropped() {
        // No file can carry such a time on Windows, so the rule is tested on the number.
        assert_eq!(date_ms(Duration::ZERO), 0);
        assert_eq!(
            date_ms(Duration::from_millis(1_795_996_928_146)),
            1_795_996_928_146
        );
        assert_eq!(
            date_ms(Duration::from_millis(8_640_000_000_000_000)),
            8_640_000_000_000_000
        );
        assert_eq!(date_ms(Duration::from_millis(8_640_000_000_000_001)), 0);
        assert_eq!(date_ms(Duration::MAX), 0);
    }

    #[test]
    fn token_sums_saturate_within_javascripts_safe_integers() {
        const MAX_SAFE: u64 = (1 << 53) - 1;
        let max = u64::MAX;
        let usage = |input: u64, written: u64, read: u64| {
            format!(
                r#"{{"input_tokens":{input},"cache_creation_input_tokens":{written},"cache_read_input_tokens":{read}}}"#
            )
        };
        for (input, written, read) in [(max, max, max), (0, max, 1), (1, 0, max), (max, 1, 0)] {
            let (source, _) = store_with(&[&assistant(
                "2026-01-01T10:00:02Z",
                TEXT,
                "end_turn",
                &usage(input, written, read),
            )]);
            let s = only(&source);
            assert_eq!(s.context_tokens, Some(MAX_SAFE));
            assert!(s.cache.unwrap().cached_tokens <= MAX_SAFE);
        }
        // A single out-of-range count is clamped too; an ordinary sum is exact.
        let one = RawUsage {
            cache_read_input_tokens: Some(MAX_SAFE + 2),
            ..RawUsage::default()
        };
        assert_eq!(one.cached(), MAX_SAFE);
        let exact = RawUsage {
            input_tokens: Some(MAX_SAFE - 2),
            cache_read_input_tokens: Some(1),
            ..RawUsage::default()
        };
        assert_eq!(exact.context(), MAX_SAFE - 1);
    }

    #[test]
    fn only_ids_that_cannot_be_options_are_listed_or_read() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""hi""#)]);
        let store = path.parent().unwrap();
        let too_long = "a".repeat(129);
        let bad = [
            "--dangerously-skip-permissions",
            "-p",
            "_x",
            "a b",
            "a.b",
            "a&b",
            "a%b",
            "é",
            "a\u{202e}b",
            too_long.as_str(),
        ];
        for id in bad {
            fs::write(store.join(format!("{id}.jsonl")), "{}\n").unwrap();
        }
        let longest = "a".repeat(128);
        for id in ["reagent-a1_b2", "7", longest.as_str()] {
            fs::write(store.join(format!("{id}.jsonl")), "{}\n").unwrap();
        }

        let mut ids: Vec<String> = source.scan(None).into_iter().map(|s| s.id).collect();
        ids.sort();
        assert_eq!(ids, [ID, "7", longest.as_str(), "reagent-a1_b2"]);
        for id in bad {
            assert!(
                source.transcript("d--proj", id, 10).is_err(),
                "{id:?} must not be read"
            );
        }
        assert!(source.transcript("d--proj", "reagent-a1_b2", 10).is_ok());
    }

    #[test]
    fn only_windows_shaped_directories_are_rewritten() {
        // The shape decides, not the host: the same on Windows, macOS and Linux.
        assert_eq!(
            normalise_dir(r"d:\Work\a b & 100% ^!(x)'"),
            "D:/Work/a b & 100% ^!(x)'"
        );
        assert_eq!(normalise_dir(r"d:/Work\proj"), "D:/Work/proj");
        assert_eq!(normalise_dir("d:"), "D:");
        assert_eq!(normalise_dir(r"\\server\share\proj"), "//server/share/proj");

        // A backslash is an ordinary character in a Unix folder name.
        assert_eq!(normalise_dir(r"/home/me/we\ird"), r"/home/me/we\ird");
        assert_eq!(normalise_dir(r"~/we\ird"), r"~/we\ird");
        assert_eq!(normalise_dir(r"c:we\ird"), r"c:we\ird");
        assert_eq!(normalise_dir(r"é:\x"), r"é:\x");

        // Whitespace is part of the name.
        assert_eq!(normalise_dir("/home/me/trailing "), "/home/me/trailing ");
        assert_eq!(normalise_dir(" /home/me"), " /home/me");
        let (source, _) = store_with(&[&user("2026-01-01T10:00:01Z", r#""hi""#)
            .replace(r"d:\\Work\\proj", r"/home/me/we\\ird ")]);
        assert_eq!(only(&source).project_dir, r"/home/me/we\ird ");
    }

    #[test]
    fn titles_and_last_prompts_are_capped() {
        let long = "word ".repeat(2_000);
        let (source, _) = store_with(&[
            &format!(r#"{{"type":"ai-title","aiTitle":" {long}"}}"#),
            &format!(r#"{{"type":"last-prompt","lastPrompt":"{long}"}}"#),
        ]);
        let s = only(&source);
        assert_eq!(s.title.unwrap(), "word ".repeat(24).trim_end());
        let prompt = s.last_prompt.unwrap();
        assert_eq!(prompt.chars().count(), 2000);
        assert!(prompt.ends_with('…'));
    }

    /// The last entry of a store holding a finished turn and then `after`.
    fn last_entry_after_a_reply(after: &[&str]) -> Option<LastEntryKind> {
        let prompt = user("2026-01-01T10:00:01Z", r#""go""#);
        let reply = assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H);
        let mut lines = vec![prompt.as_str(), reply.as_str()];
        lines.extend(after);
        only(&store_with(&lines).0).last_entry
    }

    #[test]
    fn an_interrupted_turn_is_the_operators_turn() {
        for marker in [
            r#"[{"type":"text","text":"[Request interrupted by user]"}]"#,
            r#"[{"type":"text","text":"[Request interrupted by user for tool use]"}]"#,
            r#""[Request interrupted by user]""#,
        ] {
            let marker = user("2026-01-01T10:00:09Z", marker);
            let rejected = user(
                "2026-01-01T10:00:08Z",
                r#"[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"no"}]"#,
            );
            let tool_use = assistant("2026-01-01T10:00:07Z", TOOL_USE, "tool_use", USAGE_1H);
            let prompt = user("2026-01-01T10:00:06Z", r#""more""#);
            for before in [
                vec![prompt.as_str()],
                vec![prompt.as_str(), tool_use.as_str()],
                vec![prompt.as_str(), tool_use.as_str(), rejected.as_str()],
            ] {
                let mut lines = before;
                lines.push(marker.as_str());
                assert_eq!(
                    last_entry_after_a_reply(&lines),
                    Some(LastEntryKind::AssistantText),
                    "{marker}"
                );
            }
            // Nor is it what the session was first asked.
            assert_eq!(only(&store_with(&[&marker]).0).title, None);
        }
        // A prompt that only talks about the marker is a prompt.
        for prompt in [
            r#""why does it say [Request interrupted by user]""#,
            r#""[Request interrupted by user] is in my log, why?""#,
        ] {
            assert_eq!(
                last_entry_after_a_reply(&[&user("2026-01-01T10:00:09Z", prompt)]),
                Some(LastEntryKind::User),
                "{prompt}"
            );
        }
    }

    #[test]
    fn lines_the_agent_will_not_answer_leave_the_last_entry_alone() {
        let flagged = |flag: &str| {
            user("2026-01-01T10:00:09Z", r#""injected""#).replace(
                r#""type":"user""#,
                &format!(r#""type":"user","{flag}":true"#),
            )
        };
        let mut lines = vec![flagged("isMeta"), flagged("isCompactSummary")];
        for text in [
            r"<command-name>/model</command-name>\n<command-message>model</command-message>",
            "<local-command-caveat>Caveat: …</local-command-caveat>",
            "<local-command-stdout>Set model</local-command-stdout>",
            "<local-command-stderr>no</local-command-stderr>",
            "<bash-input>ls</bash-input>",
        ] {
            lines.push(user("2026-01-01T10:00:09Z", &format!(r#""{text}""#)));
            lines.push(user(
                "2026-01-01T10:00:09Z",
                &format!(r#"[{{"type":"text","text":"{text}"}}]"#),
            ));
        }
        for line in &lines {
            assert_eq!(
                last_entry_after_a_reply(&[line]),
                Some(LastEntryKind::AssistantText),
                "{line}"
            );
            // An agent that is answering goes on answering.
            let prompt = user("2026-01-01T10:00:03Z", r#""more""#);
            assert_eq!(
                last_entry_after_a_reply(&[&prompt, line]),
                Some(LastEntryKind::User),
                "{line}"
            );
        }
        // What the agent will answer: a prompt that starts with a tag of its own, one with an
        // editor's context block, and a command that is itself a prompt (its message comes first).
        for content in [
            r#""<div> is not closed, fix it""#,
            r#"[{"type":"text","text":"<ide_opened_file>a</ide_opened_file>"},{"type":"text","text":"go"}]"#,
            r#""<command-message>init</command-message>\n<command-name>/init</command-name>""#,
            r#"[{"type":"image","source":{}}]"#,
        ] {
            assert_eq!(
                last_entry_after_a_reply(&[&user("2026-01-01T10:00:09Z", content)]),
                Some(LastEntryKind::User),
                "{content}"
            );
        }
    }

    #[test]
    fn a_shell_command_is_a_prompt_unless_a_caveat_says_it_is_not() {
        let line = |text: &str| user("2026-01-01T10:00:09Z", &format!(r#""{text}""#));
        let input = line("<bash-input>npm test</bash-input>");
        let caveat = line("<local-command-caveat>Caveat: …</local-command-caveat>")
            .replace(r#""type":"user""#, r#""type":"user","isMeta":true"#);
        let model = line(r"<command-name>/model</command-name>\n<command-args></command-args>");
        let model_out = line("<local-command-stdout>Set model</local-command-stdout>");
        let attachment = filler(10);
        for output in [
            line("<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>"),
            line("<bash-stderr>Command failed: no</bash-stderr>"),
        ] {
            let user = Some(LastEntryKind::User);
            let finished = Some(LastEntryKind::AssistantText);
            assert_eq!(last_entry_after_a_reply(&[&input, &output]), user);
            assert_eq!(
                last_entry_after_a_reply(&[&caveat, &input, &output]),
                finished
            );
            assert_eq!(
                last_entry_after_a_reply(&[&caveat, &attachment, &input, &attachment, &output]),
                finished
            );
            // The caveat is about one command: not about the next, and not about what follows a
            // prompt or a reply.
            assert_eq!(
                last_entry_after_a_reply(&[&caveat, &input, &output, &input, &output]),
                user
            );
            assert_eq!(
                last_entry_after_a_reply(&[&caveat, &model, &model_out, &input, &output]),
                user
            );
            let reply = assistant("2026-01-01T10:00:09Z", TEXT, "end_turn", USAGE_1H);
            assert_eq!(
                last_entry_after_a_reply(&[&caveat, &reply, &input, &output]),
                user
            );
            assert_eq!(
                last_entry_after_a_reply(&[&input, &output, &reply]),
                finished
            );
        }
    }

    #[test]
    fn a_command_that_goes_on_to_ask_the_agent_is_a_prompt() {
        let line = |text: &str| user("2026-01-01T10:00:09Z", &format!(r#""{text}""#));
        let meta =
            |text: &str| line(text).replace(r#""type":"user""#, r#""type":"user","isMeta":true"#);
        let goal = line(r"<command-name>/goal</command-name>\n<command-args>go</command-args>");
        let prompt = meta("Work towards the goal");
        let caveat = meta("<local-command-caveat>Caveat: …</local-command-caveat>");
        let old_output = line("<local-command-stdout>Goal set</local-command-stdout>");
        let output = r#"{"isSidechain":false,"type":"system","subtype":"local_command","content":"<local-command-stdout>Goal set</local-command-stdout>","timestamp":"2026-01-01T10:00:09Z"}"#;
        for output in [output, old_output.as_str()] {
            assert_eq!(
                last_entry_after_a_reply(&[&goal, output, &prompt]),
                Some(LastEntryKind::User)
            );
            assert_eq!(
                last_entry_after_a_reply(&[&goal, output, &prompt, &prompt]),
                Some(LastEntryKind::User)
            );
            // Without a prompt it is only a command; with the caveat, so is all of it.
            for lines in [
                vec![goal.as_str(), output],
                vec![&caveat, &goal, output, &prompt],
                vec![&goal, output, &caveat],
                vec![output, &prompt],
            ] {
                assert_eq!(
                    last_entry_after_a_reply(&lines),
                    Some(LastEntryKind::AssistantText),
                    "{lines:?}"
                );
            }
            // Answered: an injected line after that is nobody's prompt.
            let reply = assistant("2026-01-01T10:00:09Z", TEXT, "end_turn", USAGE_1H);
            assert_eq!(
                last_entry_after_a_reply(&[&goal, output, &reply, &prompt]),
                Some(LastEntryKind::AssistantText)
            );
        }
    }

    #[test]
    fn a_manual_compact_ends_as_the_operators_turn() {
        let boundary = |trigger: &str| {
            format!(
                r#"{{"isSidechain":false,"type":"system","subtype":"compact_boundary","compactMetadata":{{"trigger":"{trigger}","preTokens":5}},"timestamp":"2026-01-01T10:00:08Z"}}"#
            )
        };
        let prompt = user("2026-01-01T10:00:07Z", r#""more""#);
        let summary = user("2026-01-01T10:00:08Z", r#""This session is continued…""#).replace(
            r#""type":"user""#,
            r#""type":"user","isCompactSummary":true"#,
        );
        assert_eq!(
            last_entry_after_a_reply(&[&prompt, &boundary("manual"), &summary]),
            Some(LastEntryKind::AssistantText)
        );
        // One the agent made for itself, in the middle of its turn, does not end it.
        assert_eq!(
            last_entry_after_a_reply(&[&prompt, &boundary("auto"), &summary]),
            Some(LastEntryKind::User)
        );
    }

    #[test]
    fn only_text_that_ends_the_turn_is_a_finished_turn() {
        const THINKING: &str = r#"{"type":"thinking","thinking":"hm","signature":"s"}"#;
        const REDACTED: &str = r#"{"type":"redacted_thinking","data":"x"}"#;
        let line = |block: &str, stop: Option<&str>| {
            let line = assistant("2026-01-01T10:00:09Z", block, "STOP", USAGE_1H);
            match stop {
                Some(stop) => line.replace("STOP", stop),
                None => line.replace(r#""STOP""#, "null"),
            }
        };
        let prompt = user("2026-01-01T10:00:07Z", r#""more""#);
        let result = user(
            "2026-01-01T10:00:08Z",
            r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]"#,
        );

        for stop in [
            "end_turn",
            "stop_sequence",
            "max_tokens",
            "refusal",
            "model_context_window_exceeded",
        ] {
            let both = format!("{THINKING},{TEXT}");
            for block in [TEXT, &both] {
                assert_eq!(
                    last_entry_after_a_reply(&[&prompt, &line(block, Some(stop))]),
                    Some(LastEntryKind::AssistantText),
                    "{stop}"
                );
            }
        }
        // Certainly mid-turn: the prompt, or the tool result, still has no answer.
        for (block, stop) in [
            (THINKING, None),
            (THINKING, Some("tool_use")),
            (REDACTED, None),
            (TEXT, Some("tool_use")),
            (TEXT, Some("pause_turn")),
        ] {
            let mid_turn = line(block, stop);
            assert_eq!(
                last_entry_after_a_reply(&[&prompt, &mid_turn]),
                Some(LastEntryKind::User),
                "{block} {stop:?}"
            );
            assert_eq!(
                last_entry_after_a_reply(&[&prompt, &result, &mid_turn]),
                Some(LastEntryKind::ToolResult),
                "{block} {stop:?}"
            );
            // After a finished turn it is the sign that another has begun.
            assert_eq!(
                last_entry_after_a_reply(&[&mid_turn]),
                Some(LastEntryKind::Other),
                "{block} {stop:?}"
            );
        }
        // The transcript does not say: the status rule goes by how long it has been quiet.
        for (block, stop) in [(TEXT, None), (THINKING, Some("end_turn"))] {
            assert_eq!(
                last_entry_after_a_reply(&[&prompt, &line(block, stop)]),
                Some(LastEntryKind::Other),
                "{block} {stop:?}"
            );
        }
    }

    #[test]
    fn the_operators_own_title_wins() {
        let prompt = user("2026-01-01T10:00:01Z", r#""go""#);
        let ai = r#"{"type":"ai-title","aiTitle":"The AI title"}"#;
        let custom = r#"{"type":"custom-title","customTitle":"  My   name ","sessionId":"x"}"#;
        let cleared = r#"{"type":"custom-title","customTitle":" "}"#;
        let title = |lines: &[&str]| only(&store_with(lines).0).title;
        assert_eq!(title(&[&prompt, custom, ai]).as_deref(), Some("My name"));
        assert_eq!(title(&[&prompt, ai, custom]).as_deref(), Some("My name"));
        assert_eq!(title(&[&prompt, custom]).as_deref(), Some("My name"));
        assert_eq!(
            title(&[&prompt, ai, custom, cleared]).as_deref(),
            Some("The AI title")
        );
        assert_eq!(title(&[&prompt, custom, cleared]).as_deref(), Some("go"));
        let long = format!(
            r#"{{"type":"custom-title","customTitle":"{}"}}"#,
            "n".repeat(500)
        );
        assert_eq!(title(&[&long]).unwrap().chars().count(), TITLE_MAX_CHARS);
    }

    #[test]
    fn the_project_folder_comes_from_the_first_line_however_long_it_is() {
        // A pasted prompt past the head, and past the wide head, in a session with a title whose
        // agent had moved into another folder long before the tail.
        for bytes in [70 * 1024, 300 * 1024, 2 * 1024 * 1024] {
            let first = user(
                "2026-01-01T10:00:01Z",
                &format!(r#""{}""#, "p".repeat(bytes)),
            );
            let moved = assistant("2026-01-01T11:00:00Z", TEXT, "end_turn", USAGE_1H)
                .replace(r"d:\\Work\\proj", r"d:\\Work\\proj\\sub");
            let (source, _) = store_with(&[
                &first,
                &filler(300 * 1024),
                &moved,
                r#"{"type":"ai-title","aiTitle":"A title"}"#,
            ]);
            let s = only(&source);
            assert_eq!(s.project_dir, "D:/Work/proj", "{bytes}");
            assert_eq!(s.started_at_ms, parse_iso8601_ms("2026-01-01T10:00:01Z"));
            assert_eq!(s.title.as_deref(), Some("A title"));
        }
    }

    #[test]
    fn the_project_folder_comes_from_the_first_line_that_names_one_however_far_in() {
        let big_prompt = |bytes: usize| {
            user(
                "2026-01-01T10:00:01Z",
                &format!(r#""{}""#, "p".repeat(bytes)),
            )
        };
        let queued = format!(
            r#"{{"type":"queue-operation","timestamp":"2026-01-01T10:00:00Z","content":"{}"}}"#,
            "q".repeat(1536 * 1024)
        );
        let moved = assistant("2026-01-01T11:00:00Z", TEXT, "end_turn", USAGE_1H)
            .replace(r"d:\\Work\\proj", r"d:\\Work\\proj\\sub");
        for (head, started) in [
            (vec![queued.clone(), big_prompt(1536 * 1024)], "10:00:00"),
            (
                vec![queued.clone(), filler(2 * 1024 * 1024), big_prompt(10)],
                "10:00:00",
            ),
            (vec![big_prompt(17 * 1024 * 1024)], "10:00:01"),
        ] {
            let pad = filler(300 * 1024);
            let mut lines: Vec<&str> = head.iter().map(String::as_str).collect();
            lines.extend([pad.as_str(), moved.as_str()]);
            lines.push(r#"{"type":"ai-title","aiTitle":"A title"}"#);
            let (source, path) = store_with(&lines);
            let s = only(&source);
            assert_eq!(s.project_dir, "D:/Work/proj");
            assert_eq!(
                s.started_at_ms,
                parse_iso8601_ms(&format!("2026-01-01T{started}Z"))
            );
            let _ = fs::remove_file(path);
        }
    }

    #[test]
    fn a_head_is_never_read_past_its_limit() {
        // Lines are handed over one by one; `stop` is the one after which no more are wanted.
        let head = |file: &mut File, max, stop: &str| {
            let mut lines = String::new();
            read_first_lines(file, max, |line| {
                let line = std::str::from_utf8(line).unwrap();
                lines.push_str(line);
                line != stop
            })
            .unwrap();
            lines
        };

        // No newline in reach: what was read holds no whole line, and reading stopped.
        let path = tmp().join("endless.jsonl");
        fs::write(&path, vec![b'x'; 300]).unwrap();
        let mut file = File::open(&path).unwrap();
        assert_eq!(head(&mut file, 100, ""), "");
        assert!(file.stream_position().unwrap() <= 100);

        // A line is read to its end, and no further.
        fs::write(&path, "aaaa\nbbbbbbbbbbbbbbbbbbbb\ncccc\n").unwrap();
        let mut file = File::open(&path).unwrap();
        let b = "bbbbbbbbbbbbbbbbbbbb\n";
        assert_eq!(head(&mut file, 100, b), "aaaa\nbbbbbbbbbbbbbbbbbbbb\n");
        assert_eq!(head(&mut file, 20, b), "aaaa\n");
        assert_eq!(head(&mut file, 100, "aaaa\n"), "aaaa\n");
        assert_eq!(
            head(&mut file, 1000, ""),
            "aaaa\nbbbbbbbbbbbbbbbbbbbb\ncccc\n"
        );
        // The last line of a file needs no newline.
        fs::write(&path, "aaaa\nbb").unwrap();
        assert_eq!(head(&mut File::open(&path).unwrap(), 100, ""), "aaaa\nbb");
    }

    /// Nobody else can read `path` while this is held. On Unix the file becomes unopenable, which
    /// root would not notice, so those tests then skip.
    struct Unreadable {
        path: PathBuf,
        #[cfg(windows)]
        _handle: File,
    }

    impl Unreadable {
        fn new(path: &Path) -> Self {
            #[cfg(windows)]
            let _handle = {
                use std::os::windows::fs::OpenOptionsExt;
                fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(path)
                    .unwrap()
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
            }
            Self {
                path: path.to_owned(),
                #[cfg(windows)]
                _handle,
            }
        }
        fn works(&self) -> bool {
            File::open(&self.path).is_err()
        }
    }

    impl Drop for Unreadable {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600));
            }
        }
    }

    fn set_mtime(path: &Path, seconds: u64) {
        let f = fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn a_file_that_cannot_be_read_is_omitted_and_retried_by_the_next_poll() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""first""#)]);
        set_mtime(&path, 1_800_000_000);
        let lock = Unreadable::new(&path);
        if !lock.works() {
            return;
        }
        assert_eq!(source.scan(None), [], "never a blank row");
        assert_eq!(source.scan(Some(1_900_000_000_000)), []);
        drop(lock);

        // The poll asks only for files newer than this one; it owes the file a read.
        let back = source.scan(Some(1_900_000_000_000));
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].title.as_deref(), Some("first"));
        assert_eq!(back[0].project_dir, "D:/Work/proj");
        // Once read, the file is an ordinary old one again.
        assert_eq!(source.scan(Some(1_900_000_000_000)), []);
    }

    #[test]
    fn a_file_that_cannot_be_read_keeps_its_last_good_summary() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""first""#)]);
        set_mtime(&path, 1_800_000_000);
        let good = only(&source);
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let reply = assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H);
        writeln!(f, "{reply}").unwrap();
        drop(f);
        set_mtime(&path, 1_800_000_100);

        let lock = Unreadable::new(&path);
        if !lock.works() {
            return;
        }
        let polled = source.scan(Some(1_800_000_050_000));
        assert_eq!(polled, std::slice::from_ref(&good));
        assert_eq!(source.scan(None), [good], "a full scan keeps it too");
        drop(lock);
        let back = source.scan(Some(1_900_000_000_000));
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(source.scan(Some(1_900_000_000_000)), []);

        // A session deleted while it was owed a read is forgotten.
        set_mtime(&path, 1_800_000_200);
        let lock = Unreadable::new(&path);
        assert_eq!(source.scan(None).len(), 1);
        drop(lock);
        fs::remove_file(&path).unwrap();
        assert_eq!(source.scan(None), []);
        assert!(source.unread.lock().unwrap().is_empty());
    }

    #[test]
    fn subagent_files_at_the_top_of_a_store_are_not_sessions() {
        let (source, path) = store_with(&[&user("2026-01-01T10:00:01Z", r#""hi""#)]);
        let sidechain = user("2026-01-01T10:00:01Z", r#""sub""#)
            .replace(r#""isSidechain":false"#, r#""isSidechain":true"#);
        let store = path.parent().unwrap();
        fs::write(store.join("agent-7f3e2a11.jsonl"), sidechain + "\n").unwrap();
        assert_eq!(only(&source).id, ID);
        assert_eq!(source.scan(Some(0)).len(), 1);
    }

    #[test]
    fn the_cache_was_last_touched_at_the_later_of_the_request_and_the_reply() {
        let touch = |lines: &[&str]| only(&store_with(lines).0).cache.unwrap().last_touch_ms;
        let at = |ts: &str| parse_iso8601_ms(ts).unwrap();
        let request = |ts: &str, source: &str| {
            format!(r#"{{"type":"api-request","timestamp":"{ts}","querySource":"{source}"}}"#)
        };
        let reply = assistant("2026-01-01T10:00:05Z", TEXT, "end_turn", USAGE_1H);
        // Requests were recorded by the entrypoint that ran the session two hours ago, and are
        // not by the one running it now.
        for source in ["sdk", "something_new"] {
            assert_eq!(
                touch(&[&request("2026-01-01T08:00:00Z", source), &reply]),
                at("2026-01-01T10:00:05Z"),
                "{source}"
            );
            assert_eq!(
                touch(&[&reply, &request("2026-01-01T10:30:00Z", source)]),
                at("2026-01-01T10:30:00Z"),
                "{source}"
            );
        }

        // What Claude Code wrote itself (an API error notice) is no request.
        let synthetic = r#"{"type":"assistant","message":{"model":"<synthetic>","stop_reason":"stop_sequence","content":[{"type":"text","text":"API Error"}],"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}},"timestamp":"2026-01-01T14:00:00Z"}"#;
        assert_eq!(touch(&[&reply, synthetic]), at("2026-01-01T10:00:05Z"));
        assert_eq!(
            touch(&[
                &request("2026-01-01T10:00:00Z", "sdk"),
                &reply,
                &synthetic.replace(r#","usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}"#, "")
            ]),
            at("2026-01-01T10:00:05Z")
        );
        assert_eq!(
            touch(&[&request("2026-01-01T10:00:00Z", "sdk"), &reply, synthetic]),
            at("2026-01-01T10:00:05Z")
        );
    }

    #[test]
    fn a_cwd_with_control_or_line_separator_characters_is_not_a_folder() {
        let in_dir = |dir: &str| {
            user("2026-01-01T10:00:01Z", r#""hi""#).replace(
                r"d:\\Work\\proj",
                &serde_json::to_string(dir).unwrap().replace('"', ""),
            )
        };
        for bad in [
            "D:/proj\r\nStart-Process calc\r\n",
            "/home/me/a\nb",
            "/home/me/a\u{0}b",
            "/home/me/a\u{1b}[2Jb",
            "/home/me/a\u{7f}b",
            "/home/me/a\u{85}b",
            "/home/me/a\u{2028}b",
            "/home/me/a\u{2029}b",
        ] {
            let (source, _) = store_with(&[&in_dir(bad)]);
            assert_eq!(only(&source).project_dir, "", "{bad:?}");
            // Neither the head nor the tail's word is taken for it.
            let good = assistant("2026-01-01T10:00:02Z", TEXT, "end_turn", USAGE_1H);
            let (source, _) = store_with(&[&in_dir(bad), &good]);
            assert_eq!(only(&source).project_dir, "D:/Work/proj", "{bad:?}");
        }
        for good in [
            "/home/me/a b & 100% ^!(x)'",
            "/home/me/日本 é\u{a0}x",
            "/home/me/👩\u{200d}💻",
        ] {
            let (source, _) = store_with(&[&in_dir(good)]);
            assert_eq!(only(&source).project_dir, good);
        }
    }

    #[test]
    fn a_transcript_of_tiny_blocks_stays_cheap_to_render() {
        let many = |ts: &str, count: usize| {
            let block = r#"{"type":"text","text":"a"}"#;
            assistant(ts, &vec![block; count].join(","), "end_turn", USAGE_1H)
        };
        let line = many("2026-01-01T10:00:01Z", 20_000);
        let (source, _) = store_with(&[&line]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all[0].blocks.len(), 501);
        assert_eq!(
            text_of(&all[0].blocks[500]),
            "[… truncated: 19500 more blocks]"
        );
        // Exactly the limit is kept whole.
        let (source, _) = store_with(&[&many("2026-01-01T10:00:01Z", 500)]);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        assert_eq!(all[0].blocks.len(), 500);

        // And a reply holds a bounded number of blocks, the newest entries of them.
        let lines: Vec<String> = (0..100)
            .map(|i| many(&format!("2026-01-01T10:{:02}:{:02}Z", i / 60, i % 60), 300))
            .collect();
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (source, _) = store_with(&refs);
        let all = source.transcript("d--proj", ID, 400).unwrap();
        let blocks: usize = all.iter().map(|e| e.blocks.len()).sum();
        assert_eq!((all.len(), blocks), (6, 1800));
        assert_eq!(all[5].uuid, "a-2026-01-01T10:01:39Z");
    }

    /// Reads the last turns of the real store's newest sessions and prints counts only.
    #[test]
    #[ignore = "reads this machine's real Claude Code store"]
    fn real_store_last_turns_counts_and_timing() {
        let source = ClaudeCodeSource::new(default_claude_projects_dir());
        let mut kinds = HashMap::<String, usize>::new();
        let (mut turns, mut whole, mut longest, mut slowest) = (0, 0, 0, 0);
        for session in source.scan(None).iter().take(500) {
            let t = std::time::Instant::now();
            let Ok(turn) = source.last_turn(&session.store_key, &session.id) else {
                continue;
            };
            slowest = slowest.max(t.elapsed().as_millis());
            turns += 1;
            longest = longest.max(turn.len());
            let starts = turn.first().and_then(|entry| entry.user_kind);
            whole += usize::from(starts == Some(UserLineKind::Operator));
            for entry in turn {
                let kind = format!("{} {:?}", entry.role, entry.user_kind);
                *kinds.entry(kind).or_default() += 1;
            }
        }
        println!(
            "{turns} turns, {whole} with their start, longest {longest}, slowest {slowest} ms"
        );
        println!("{kinds:#?}");
    }

    /// Scans the real `~/.claude/projects` and prints counts and timing. Not part of the
    /// normal run: `cargo test real_store -- --ignored --nocapture`.
    #[test]
    #[ignore = "reads this machine's real Claude Code store"]
    fn real_store_scan_counts_and_timing() {
        let root = default_claude_projects_dir();
        let source = ClaudeCodeSource::new(root.clone());

        let t = std::time::Instant::now();
        let cold = source.scan(None);
        let cold_ms = t.elapsed().as_millis();
        let parsed = source.parse_count();

        let t = std::time::Instant::now();
        let warm = source.scan(None);
        let warm_ms = t.elapsed().as_millis();

        let newest = cold.first().map(|s| s.last_activity_ms).unwrap_or(0);
        let t = std::time::Instant::now();
        let recent = source.scan(Some(newest - 24 * 3600 * 1000));
        let incremental_ms = t.elapsed().as_millis();

        let stores: HashSet<&str> = cold.iter().map(|s| s.store_key.as_str()).collect();
        let projects: HashSet<&str> = cold.iter().map(|s| s.project_dir.as_str()).collect();
        let count = |f: &dyn Fn(&SessionSummary) -> bool| cold.iter().filter(|s| f(s)).count();
        let bytes: u64 = cold.iter().map(|s| s.file_size_bytes).sum();

        println!("store root          {}", root.display());
        println!("sessions            {}", cold.len());
        println!("stores with sessions {}", stores.len());
        println!("distinct projectDir {}", projects.len());
        println!("total bytes on disk {:.1} MB", bytes as f64 / 1e6);
        println!("cold scan           {cold_ms} ms ({parsed} files read)");
        println!(
            "warm scan           {warm_ms} ms ({} more files read)",
            source.parse_count() - parsed
        );
        println!(
            "modifiedSince 24h   {incremental_ms} ms ({} sessions)",
            recent.len()
        );
        println!("with title          {}", count(&|s| s.title.is_some()));
        println!(
            "with projectDir     {}",
            count(&|s| !s.project_dir.is_empty())
        );
        println!("with cache          {}", count(&|s| s.cache.is_some()));
        println!(
            "  ttl 3600 / 300    {} / {}",
            count(&|s| s.cache.as_ref().is_some_and(|c| c.ttl_seconds == 3600)),
            count(&|s| s.cache.as_ref().is_some_and(|c| c.ttl_seconds == 300))
        );
        println!(
            "with cost           {}",
            count(&|s| s.total_cost_usd.is_some())
        );
        println!(
            "with startedAtMs    {}",
            count(&|s| s.started_at_ms.is_some())
        );
        for kind in [
            LastEntryKind::User,
            LastEntryKind::AssistantText,
            LastEntryKind::ToolUse,
            LastEntryKind::ToolResult,
            LastEntryKind::Other,
        ] {
            println!(
                "lastEntry {kind:?}: {}",
                count(&|s| s.last_entry == Some(kind))
            );
        }
        println!("lastEntry none      {}", count(&|s| s.last_entry.is_none()));

        // The store is live — this very test run may be a session writing to it — so a few
        // transcripts can change between the two scans. Nearly all must come from the cache.
        let reread = source.parse_count() - parsed;
        assert!(
            reread <= 5 + cold.len() / 50,
            "the warm scan read {reread} of {} transcripts again",
            warm.len()
        );
        assert!(cold
            .windows(2)
            .all(|w| w[0].last_activity_ms >= w[1].last_activity_ms));

        if let Some(first) = cold.first() {
            let t = std::time::Instant::now();
            let entries = source.transcript(&first.store_key, &first.id, 400).unwrap();
            println!(
                "transcript of newest {} entries in {} ms ({:.1} MB file)",
                entries.len(),
                t.elapsed().as_millis(),
                first.file_size_bytes as f64 / 1e6
            );
        }
    }
}
