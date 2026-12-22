//! Session discovery for Google Antigravity (`agy` CLI and desktop app).
//!
//! Reads the plain-JSON metadata cache (`~/.gemini/antigravity-cli/cache/conversation_metadata.json`
//! and `last_conversations.json`) alongside each conversation's JSONL transcript at
//! `~/.gemini/<store>/brain/<id>/.system_generated/logs/transcript.jsonl`.
//!
//! Strictly read-only, zero SQLite/protobuf dependencies, and fail-soft on missing or evolved
//! fields.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::de::{Error as DeError, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::agents::SessionAgent;
use crate::metrics::{ModelUsage, SessionMetrics};
use crate::sessions::{
    is_session_id, mtime_ms, normalise_dir, parse_iso8601_ms, tool_kind, tool_target,
    truncate_chars, LastEntryKind, SessionSource, SessionSummary, TranscriptBlock, TranscriptEntry,
    UserLineKind, LABEL_MAX_CHARS, TEXT_MAX_CHARS,
};

/// The `source` value on every session [`AntigravitySource`] returns.
pub const ANTIGRAVITY: &str = "antigravity";

const STORE_CLI: &str = "antigravity-cli";
const STORE_APP: &str = "antigravity";
const TITLE_MAX_CHARS: usize = 120;
const PREVIEW_MAX_CHARS: usize = 2000;
const META_MAX_BYTES: u64 = 16 * 1024 * 1024;
const TRANSCRIPT_MAX_BYTES: u64 = 32 * 1024 * 1024;
/// Transcripts above this size are summarised from a bounded head + tail window.
const SUMMARY_FULL_READ_MAX: u64 = 192 * 1024;
const SUMMARY_HEAD_BYTES: u64 = 64 * 1024;
const SUMMARY_TAIL_BYTES: u64 = 128 * 1024;
const SUMMARY_TAIL_WIDE_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Default, Hash)]
struct MetaEntry {
    title: Option<String>,
    preview: Option<String>,
    project_dir: Option<String>,
    updated_ms: Option<i64>,
    is_internal: bool,
}

/// Hash of one conversation's own metadata, so unrelated metadata edits don't invalidate it.
fn meta_entry_hash(meta: Option<&MetaEntry>) -> u64 {
    let mut h = DefaultHasher::new();
    meta.hash(&mut h);
    h.finish()
}

struct CachedSummary {
    mtime_ms: i64,
    size: u64,
    meta_hash: u64,
    /// Metadata-file mtime at which this conversation's `MetaEntry` last changed (for
    /// `modified_since_ms` detection).
    meta_changed_ms: i64,
    summary: SessionSummary,
}

/// Parsed contents of one metadata file.
enum MetaFile {
    Conversations(HashMap<String, MetaEntry>),
    /// `(id, project_dir)` pairs in file order.
    Last(Vec<(String, String)>),
}

type MetaParser = fn(&Value) -> MetaFile;

struct CachedMetaFile {
    mtime_ms: i64,
    size: u64,
    parsed: Arc<MetaFile>,
}

struct CachedBrainDir {
    // Preserve sub-millisecond changes between polls.
    modified: std::time::SystemTime,
    entries: Arc<Vec<(String, PathBuf)>>,
}

/// Reads Antigravity CLI (and optionally desktop app) conversation logs from disk.
pub struct AntigravitySource {
    /// Named stores (`"antigravity-cli"`, `"antigravity"`), in preference order.
    stores: Vec<(String, PathBuf)>,
    cache: Mutex<HashMap<PathBuf, CachedSummary>>,
    brain_dir_cache: Mutex<HashMap<PathBuf, CachedBrainDir>>,
    meta_cache: Mutex<HashMap<PathBuf, CachedMetaFile>>,
}

impl AntigravitySource {
    pub fn new(stores: Vec<(String, PathBuf)>) -> Self {
        Self {
            stores,
            cache: Mutex::new(HashMap::new()),
            brain_dir_cache: Mutex::new(HashMap::new()),
            meta_cache: Mutex::new(HashMap::new()),
        }
    }

    // Logs can appear under existing IDs without changing the brain directory.
    fn brain_entries(
        &self,
        brain: PathBuf,
        incremental: bool,
    ) -> Option<Arc<Vec<(String, PathBuf)>>> {
        let mut dirs = self
            .brain_dir_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let modified = std::fs::metadata(&brain).and_then(|m| m.modified()).ok();
        if incremental {
            if let Some(hit) = dirs.get(&brain).filter(|d| Some(d.modified) == modified) {
                return Some(Arc::clone(&hit.entries));
            }
        }

        dirs.remove(&brain);
        let mut complete = true;
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&brain).ok()? {
            let Ok(entry) = entry else {
                complete = false;
                continue;
            };
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| is_session_id(id)) else {
                continue;
            };
            let path = entry
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            entries.push((id.to_owned(), path));
        }
        let entries = Arc::new(entries);
        if let Some(modified) = modified.filter(|_| complete) {
            dirs.insert(
                brain,
                CachedBrainDir {
                    modified,
                    entries: Arc::clone(&entries),
                },
            );
        }
        Some(entries)
    }

    /// Default `~/.gemini/antigravity-cli` and `~/.gemini/antigravity` stores.
    pub fn default_local() -> Self {
        let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let gemini = std::env::var_os(home_var)
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(".gemini");
        Self::new(vec![
            (STORE_CLI.into(), gemini.join(STORE_CLI)),
            (STORE_APP.into(), gemini.join(STORE_APP)),
        ])
    }

    fn store_root(&self, store_key: &str) -> Result<&Path, String> {
        self.stores
            .iter()
            .find(|(key, _)| key == store_key)
            .map(|(_, path)| path.as_path())
            .ok_or_else(|| format!("unknown Antigravity store: {store_key:?}"))
    }

    fn transcript_path(&self, store_key: &str, id: &str) -> Result<PathBuf, String> {
        if !is_session_id(id) {
            return Err(format!("invalid id: {id:?}"));
        }
        let root = self.store_root(store_key)?;
        Ok(root
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"))
    }

    /// Loads `conversation_metadata.json` and `last_conversations.json` from the CLI store.
    /// Unchanged files (same `(mtime_ms, size)`) are served from `meta_cache` without re-reading.
    fn load_metadata(&self) -> (HashMap<String, MetaEntry>, i64) {
        let mut map: HashMap<String, MetaEntry> = HashMap::new();
        let mut newest_meta_ms: i64 = 0;

        for (_, root) in &self.stores {
            let cache_dir = root.join("cache");
            let files: [(PathBuf, MetaParser); 2] = [
                (cache_dir.join("conversation_metadata.json"), |json| {
                    let mut m = HashMap::new();
                    parse_conversation_metadata(json, &mut m);
                    MetaFile::Conversations(m)
                }),
                (cache_dir.join("last_conversations.json"), |json| {
                    MetaFile::Last(parse_last_conversations(json))
                }),
            ];
            for (path, parse) in files {
                let (file_ms, parsed) = self.load_meta_file(&path, parse);
                newest_meta_ms = newest_meta_ms.max(file_ms);
                match parsed.as_deref() {
                    Some(MetaFile::Conversations(entries)) => {
                        for (id, e) in entries {
                            map.entry(id.clone()).or_insert_with(|| e.clone());
                        }
                    }
                    Some(MetaFile::Last(pairs)) => {
                        for (id, dir) in pairs {
                            let entry = map.entry(id.clone()).or_default();
                            if entry.project_dir.is_none() {
                                entry.project_dir = Some(dir.clone());
                            }
                        }
                    }
                    None => {}
                }
            }
        }
        (map, newest_meta_ms)
    }

    /// Returns the file's mtime (0 when absent) and its parsed contents, re-parsing only when
    /// `(mtime_ms, size)` changed.
    fn load_meta_file(&self, path: &Path, parse: MetaParser) -> (i64, Option<Arc<MetaFile>>) {
        let Ok(meta) = std::fs::metadata(path) else {
            return (0, None);
        };
        let file_ms = mtime_ms(&meta);
        let size = meta.len();
        if !meta.is_file() || size > META_MAX_BYTES {
            return (file_ms, None);
        }
        let mut cache = self.meta_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(path) {
            if hit.mtime_ms == file_ms && hit.size == size {
                return (file_ms, Some(Arc::clone(&hit.parsed)));
            }
        }
        let parsed = std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .map(|json| Arc::new(parse(&json)));
        match &parsed {
            Some(p) => {
                cache.insert(
                    path.to_path_buf(),
                    CachedMetaFile {
                        mtime_ms: file_ms,
                        size,
                        parsed: Arc::clone(p),
                    },
                );
            }
            None => {
                cache.remove(path);
            }
        }
        (file_ms, parsed)
    }
}

fn parse_conversation_metadata(json: &Value, out: &mut HashMap<String, MetaEntry>) {
    let Some(convs) = json.get("conversations").and_then(Value::as_object) else {
        return;
    };
    for (id, entry) in convs {
        if !is_session_id(id) {
            continue;
        }
        let summary = entry.get("summary").unwrap_or(&Value::Null);
        let is_internal = entry
            .get("is_internal")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || summary
                .get("Internal")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let title = summary
            .get("Title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| truncate_chars(t, TITLE_MAX_CHARS));
        let preview = summary
            .get("Preview")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| truncate_chars(t, TITLE_MAX_CHARS));
        let project_dir = summary
            .get("WorkspaceURIs")
            .and_then(Value::as_array)
            .and_then(|uris| {
                uris.iter()
                    .filter_map(Value::as_str)
                    .find_map(decode_file_uri)
            });
        let updated_ms = summary
            .get("UpdatedAt")
            .and_then(Value::as_str)
            .and_then(parse_iso8601_ms)
            .or_else(|| {
                entry
                    .get("last_modified_time")
                    .and_then(Value::as_str)
                    .and_then(parse_iso8601_ms)
            });

        out.entry(id.clone()).or_insert(MetaEntry {
            title,
            preview,
            project_dir,
            updated_ms,
            is_internal,
        });
    }
}

/// Returns `(id, project_dir)` pairs from `last_conversations.json`, in file order.
fn parse_last_conversations(json: &Value) -> Vec<(String, String)> {
    let Some(obj) = json.as_object() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (cwd, id_val) in obj {
        let Some(id) = id_val.as_str().filter(|id| is_session_id(id)) else {
            continue;
        };
        let dir = normalise_dir(cwd);
        if dir.is_empty() {
            continue;
        }
        out.push((id.to_owned(), dir));
    }
    out
}

/// Decodes a `file:///` URI (including `%3A` for Windows drive colons and `%20` for spaces) into
/// a normalised forward-slash path.
pub(crate) fn decode_file_uri(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let decoded = percent_decode(rest);
    // Strip the leading `/` before a Windows drive letter (`/E:/...` or `/d:/...`).
    let bytes = decoded.as_bytes();
    let trimmed = if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    let norm = normalise_dir(trimmed);
    (!norm.is_empty()).then_some(norm)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Extracts the human-written prompt from Antigravity's `<USER_REQUEST>...</USER_REQUEST>` wrapper
/// (falling back to the raw text when no wrapper is present).
pub(crate) fn clean_user_prompt(raw: &str) -> String {
    const START: &str = "<USER_REQUEST>";
    const END: &str = "</USER_REQUEST>";
    if let Some(s) = raw.find(START) {
        let after = &raw[s + START.len()..];
        let inner = match after.find(END) {
            Some(e) => &after[..e],
            None => after,
        };
        let trimmed = inner.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    raw.trim().to_owned()
}

/// Parses an Antigravity `tool_calls[].args` object where values may be JSON-encoded strings.
fn parse_tool_args(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return raw.cloned().unwrap_or(Value::Null);
    };
    let mut map = serde_json::Map::with_capacity(obj.len());
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                map.insert(k.clone(), parsed);
                continue;
            }
        }
        map.insert(k.clone(), v.clone());
    }
    Value::Object(map)
}

/// A JSON value reduced to what the summariser needs; any other shape (objects, bools, floats,
/// null) is skipped without building a DOM, so evolved fields never fail the whole line.
#[derive(Default)]
enum Loose {
    #[default]
    Other,
    Str(String),
    U64(u64),
    /// An array; `true` when non-empty.
    Seq(bool),
}

impl Loose {
    fn as_str(&self) -> Option<&str> {
        match self {
            Loose::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        match self {
            Loose::U64(n) => Some(*n),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for Loose {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Loose;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E: DeError>(self, _: bool) -> Result<Loose, E> {
                Ok(Loose::Other)
            }
            fn visit_i64<E: DeError>(self, v: i64) -> Result<Loose, E> {
                Ok(u64::try_from(v).map_or(Loose::Other, Loose::U64))
            }
            fn visit_u64<E: DeError>(self, v: u64) -> Result<Loose, E> {
                Ok(Loose::U64(v))
            }
            fn visit_f64<E: DeError>(self, _: f64) -> Result<Loose, E> {
                Ok(Loose::Other)
            }
            fn visit_str<E: DeError>(self, v: &str) -> Result<Loose, E> {
                Ok(Loose::Str(v.to_owned()))
            }
            fn visit_string<E: DeError>(self, v: String) -> Result<Loose, E> {
                Ok(Loose::Str(v))
            }
            fn visit_unit<E: DeError>(self) -> Result<Loose, E> {
                Ok(Loose::Other)
            }
            fn visit_none<E: DeError>(self) -> Result<Loose, E> {
                Ok(Loose::Other)
            }
            fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Loose, D2::Error> {
                Loose::deserialize(d)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Loose, A::Error> {
                let non_empty = seq.next_element::<IgnoredAny>()?.is_some();
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(Loose::Seq(non_empty))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Loose, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(Loose::Other)
            }
        }
        d.deserialize_any(V)
    }
}

/// The subset of a transcript step the summariser reads; `thinking`, tool args, etc. are skipped.
#[derive(Deserialize)]
struct SummaryStep {
    #[serde(default, rename = "type")]
    step_type: Loose,
    #[serde(default)]
    status: Loose,
    #[serde(default)]
    created_at: Loose,
    #[serde(default)]
    content: Loose,
    #[serde(default)]
    model: Loose,
    #[serde(default)]
    input_tokens: Loose,
    #[serde(default)]
    cache_read_tokens: Loose,
    #[serde(default)]
    tool_calls: Loose,
}

#[derive(Clone)]
struct SummaryState {
    started_at_ms: Option<i64>,
    last_activity_ms: i64,
    first_prompt: Option<String>,
    last_prompt: Option<String>,
    model: Option<String>,
    context_tokens: Option<u64>,
    last_entry: Option<LastEntryKind>,
    last_stop_reason: Option<String>,
    /// Steps parsed / `USER_INPUT` steps seen (used to decide whether to widen the tail).
    steps: usize,
    user_steps: usize,
}

impl SummaryState {
    fn apply_line(&mut self, line: &[u8]) {
        // serde_json skips surrounding JSON whitespace (incl. `\r`); blank lines fail to parse.
        let Ok(v) = serde_json::from_slice::<SummaryStep>(line) else {
            return;
        };
        self.steps += 1;
        if let Some(t) = v.created_at.as_str().and_then(parse_iso8601_ms) {
            if self.started_at_ms.is_none() {
                self.started_at_ms = Some(t);
            }
            self.last_activity_ms = self.last_activity_ms.max(t);
        }

        let status = v.status.as_str().unwrap_or_default();
        match v.step_type.as_str().unwrap_or_default() {
            "USER_INPUT" => {
                self.user_steps += 1;
                if let Some(content) = v.content.as_str() {
                    let clean = clean_user_prompt(content);
                    if !clean.is_empty() {
                        if self.first_prompt.is_none() {
                            self.first_prompt = Some(truncate_chars(&clean, TITLE_MAX_CHARS));
                        }
                        self.last_prompt = Some(truncate_chars(&clean, TITLE_MAX_CHARS));
                    }
                }
                self.last_entry = Some(LastEntryKind::User);
                self.last_stop_reason = None;
            }
            "PLANNER_RESPONSE" => {
                if let Some(m) = v.model.as_str().filter(|s| !s.is_empty()) {
                    self.model = Some(truncate_chars(m, LABEL_MAX_CHARS));
                }
                let input = v.input_tokens.as_u64();
                let cache_read = v.cache_read_tokens.as_u64();
                if input.is_some() || cache_read.is_some() {
                    self.context_tokens = Some(input.unwrap_or(0) + cache_read.unwrap_or(0));
                }
                if matches!(v.tool_calls, Loose::Seq(true)) {
                    self.last_entry = Some(LastEntryKind::ToolUse);
                    self.last_stop_reason = Some("tool_use".into());
                } else {
                    self.last_entry = Some(LastEntryKind::AssistantText);
                    self.last_stop_reason = Some(if status == "ERROR" {
                        "error".into()
                    } else {
                        "end_turn".into()
                    });
                }
            }
            "GENERIC" => {
                self.last_entry = Some(LastEntryKind::ToolResult);
                self.last_stop_reason = None;
            }
            _ => {}
        }
    }
}

/// Reads `len` bytes at `offset` (short reads at EOF are fine).
fn read_range(file: &mut File, offset: u64, len: u64) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = Vec::with_capacity(len as usize);
    file.by_ref().take(len).read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Applies the complete lines of the tail window starting at `start` (dropping the leading
/// partial line unless `start` is already a line boundary).
fn apply_tail(state: &mut SummaryState, file: &mut File, start: u64, len: u64, aligned: bool) {
    let Some(buf) = read_range(file, start, len) else {
        return;
    };
    let body = if aligned {
        &buf[..]
    } else {
        match buf.iter().position(|&b| b == b'\n') {
            Some(nl) => &buf[nl + 1..],
            None => return,
        }
    };
    for line in body.split(|&b| b == b'\n') {
        state.apply_line(line);
    }
}

fn summarise_transcript(
    path: &Path,
    store_key: &str,
    id: &str,
    file_mtime_ms: i64,
    file_size_bytes: u64,
    meta: Option<&MetaEntry>,
) -> Option<SessionSummary> {
    let mut file = File::open(path).ok()?;
    let mut st = SummaryState {
        started_at_ms: None,
        last_activity_ms: meta.and_then(|m| m.updated_ms).unwrap_or(file_mtime_ms),
        first_prompt: None,
        last_prompt: None,
        model: None,
        context_tokens: None,
        last_entry: None,
        last_stop_reason: None,
        steps: 0,
        user_steps: 0,
    };

    if file_size_bytes <= SUMMARY_FULL_READ_MAX {
        for line in BufReader::new(file).split(b'\n').take(20_000).flatten() {
            st.apply_line(&line);
        }
    } else {
        // Head: complete lines only (start time, first prompt).
        let head = read_range(&mut file, 0, SUMMARY_HEAD_BYTES)?;
        let head_end = head.iter().rposition(|&b| b == b'\n').map_or(0, |p| p + 1);
        for line in head[..head_end].split(|&b| b == b'\n') {
            st.apply_line(line);
        }
        // Tail: latest state; widen once if it held no complete step or no user prompt.
        let after_head = st.clone();
        let head_end = head_end as u64;
        let tails = [SUMMARY_TAIL_BYTES, SUMMARY_TAIL_WIDE_BYTES];
        for (i, tail_len) in tails.into_iter().enumerate() {
            if i > 0 {
                st = after_head.clone();
            }
            let start = file_size_bytes.saturating_sub(tail_len).max(head_end);
            let (steps, users) = (st.steps, st.user_steps);
            apply_tail(
                &mut st,
                &mut file,
                start,
                file_size_bytes - start,
                start == head_end,
            );
            let tail_ok = st.steps > steps && st.user_steps > users;
            if tail_ok || start == head_end {
                break;
            }
        }
    }

    let title = meta
        .and_then(|m| m.title.clone())
        .or(st.first_prompt)
        .or_else(|| meta.and_then(|m| m.preview.clone()));
    let project_dir = meta.and_then(|m| m.project_dir.clone()).unwrap_or_default();

    Some(SessionSummary {
        id: id.to_owned(),
        source: ANTIGRAVITY.into(),
        store_key: store_key.to_owned(),
        project_dir,
        title,
        last_prompt: st.last_prompt,
        git_branch: None,
        model: st.model,
        permission_mode: None,
        started_at_ms: st.started_at_ms,
        last_activity_ms: st.last_activity_ms,
        file_mtime_ms,
        file_size_bytes,
        last_entry: st.last_entry,
        last_stop_reason: st.last_stop_reason,
        cache: None,
        context_tokens: st.context_tokens,
        total_cost_usd: None,
    })
}

fn read_antigravity_transcript(
    path: &Path,
    id: &str,
    max_entries: Option<usize>,
) -> Result<Vec<TranscriptEntry>, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("cannot read Antigravity transcript {}: {e}", path.display()))?;
    if meta.len() > TRANSCRIPT_MAX_BYTES {
        return Err(format!(
            "transcript {} is too large to read",
            path.display()
        ));
    }
    let file = File::open(path)
        .map_err(|e| format!("cannot open Antigravity transcript {}: {e}", path.display()))?;
    let reader = BufReader::new(file);
    let mut entries = Vec::new();

    for (line_idx, line) in reader.lines().enumerate() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let step_idx = v
            .get("step_index")
            .and_then(Value::as_u64)
            .unwrap_or(line_idx as u64);
        let uuid = format!("ag:{id}:{step_idx}");
        let ts = v
            .get("created_at")
            .and_then(Value::as_str)
            .and_then(parse_iso8601_ms);
        let step_type = v.get("type").and_then(Value::as_str).unwrap_or_default();
        let status = v.get("status").and_then(Value::as_str).unwrap_or_default();

        match step_type {
            "USER_INPUT" => {
                let raw = v.get("content").and_then(Value::as_str).unwrap_or_default();
                let clean = clean_user_prompt(raw);
                if clean.is_empty() {
                    continue;
                }
                entries.push(TranscriptEntry {
                    uuid: uuid.clone(),
                    timestamp_ms: ts,
                    role: "user",
                    model: None,
                    blocks: vec![TranscriptBlock::Text {
                        text: truncate_chars(&clean, TEXT_MAX_CHARS),
                    }],
                    stop_reason: None,
                    user_kind: Some(UserLineKind::Operator),
                    api_error: false,
                    key: Some(uuid),
                });
            }
            "PLANNER_RESPONSE" => {
                let model = v
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_chars(s, LABEL_MAX_CHARS));
                let mut blocks = Vec::new();
                if let Some(thinking) = v.get("thinking").and_then(Value::as_str) {
                    if !thinking.trim().is_empty() {
                        blocks.push(TranscriptBlock::Thinking {
                            text: truncate_chars(thinking, TEXT_MAX_CHARS),
                        });
                    }
                }
                if let Some(content) = v.get("content").and_then(Value::as_str) {
                    if !content.trim().is_empty() {
                        blocks.push(TranscriptBlock::Text {
                            text: truncate_chars(content, TEXT_MAX_CHARS),
                        });
                    }
                }
                let mut has_tools = false;
                if let Some(calls) = v.get("tool_calls").and_then(Value::as_array) {
                    for (ci, call) in calls.iter().enumerate() {
                        let name = call.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let input = parse_tool_args(call.get("args"));
                        let kind = tool_kind(name);
                        has_tools = true;
                        blocks.push(TranscriptBlock::ToolUse {
                            id: Some(format!("ag:{id}:{step_idx}:call:{ci}")),
                            name: truncate_chars(name, LABEL_MAX_CHARS),
                            input_preview: truncate_chars(&input.to_string(), PREVIEW_MAX_CHARS),
                            tool: kind,
                            target: tool_target(name, kind, &input),
                            questions: Vec::new(),
                        });
                    }
                }
                if let Some(err) = v
                    .get("error")
                    .and_then(Value::as_str)
                    .filter(|e| !e.is_empty())
                {
                    blocks.push(TranscriptBlock::Text {
                        text: truncate_chars(err, TEXT_MAX_CHARS),
                    });
                }
                if blocks.is_empty() {
                    continue;
                }
                let stop_reason = if has_tools {
                    Some("tool_use".into())
                } else if status == "ERROR" {
                    Some("error".into())
                } else {
                    Some("end_turn".into())
                };
                entries.push(TranscriptEntry {
                    uuid: uuid.clone(),
                    timestamp_ms: ts,
                    role: "assistant",
                    model,
                    blocks,
                    stop_reason,
                    user_kind: None,
                    api_error: status == "ERROR",
                    key: Some(uuid),
                });
            }
            "GENERIC" => {
                let preview = v
                    .get("content")
                    .and_then(Value::as_str)
                    .or_else(|| v.get("error").and_then(Value::as_str))
                    .unwrap_or_default();
                entries.push(TranscriptEntry {
                    uuid: uuid.clone(),
                    timestamp_ms: ts,
                    role: "user",
                    model: None,
                    blocks: vec![TranscriptBlock::ToolResult {
                        tool_use_id: None,
                        preview: truncate_chars(preview, PREVIEW_MAX_CHARS),
                        is_error: status == "ERROR",
                    }],
                    stop_reason: None,
                    user_kind: None,
                    api_error: false,
                    key: Some(uuid),
                });
            }
            _ => {}
        }
    }

    match max_entries {
        Some(max) if entries.len() > max => Ok(entries.split_off(entries.len() - max)),
        None => {
            if let Some(pos) = entries
                .iter()
                .rposition(|e| e.role == "user" && e.user_kind == Some(UserLineKind::Operator))
            {
                Ok(entries.split_off(pos))
            } else {
                Ok(entries)
            }
        }
        _ => Ok(entries),
    }
}

fn read_antigravity_metrics(path: &Path) -> Result<SessionMetrics, String> {
    let file = File::open(path)
        .map_err(|e| format!("cannot open Antigravity transcript {}: {e}", path.display()))?;
    let reader = BufReader::new(file);
    let mut by_model: HashMap<String, ModelUsage> = HashMap::new();

    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) != Some("PLANNER_RESPONSE") {
            continue;
        }
        let input = v.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
        let output = v.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        let cache_read = v
            .get("cache_read_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if input == 0 && output == 0 && cache_read == 0 {
            continue;
        }
        let model = v
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let entry = by_model.entry(model.clone()).or_insert(ModelUsage {
            model,
            fast: false,
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
        });
        entry.requests += 1;
        entry.input_tokens += input;
        entry.output_tokens += output;
        entry.cache_read_tokens += cache_read;
    }

    let mut models: Vec<ModelUsage> = by_model.into_values().collect();
    models.sort_by(|a, b| {
        let total = |m: &ModelUsage| m.input_tokens + m.output_tokens + m.cache_read_tokens;
        total(b).cmp(&total(a)).then_with(|| a.model.cmp(&b.model))
    });
    Ok(SessionMetrics {
        models,
        agent_files: 0,
    })
}

impl SessionSource for AntigravitySource {
    fn id(&self) -> &'static str {
        ANTIGRAVITY
    }

    fn scan(&self, modified_since_ms: Option<i64>) -> Vec<SessionSummary> {
        let (metadata, meta_mtime_ms) = self.load_metadata();
        let mut live_paths = modified_since_ms.is_none().then(HashSet::new);
        let mut out = Vec::new();
        let mut seen_ids = HashSet::new();
        let stores: Vec<_> = self
            .stores
            .iter()
            .filter_map(|(key, root)| {
                self.brain_entries(root.join("brain"), modified_since_ms.is_some())
                    .map(|entries| (key, entries))
            })
            .collect();
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        for (store_key, entries) in &stores {
            for (id, path) in entries.iter() {
                if seen_ids.contains(id) {
                    continue;
                }
                let meta_entry = metadata.get(id);
                if meta_entry.is_some_and(|m| m.is_internal) {
                    continue;
                }
                let Ok(file_meta) = std::fs::metadata(path) else {
                    continue;
                };
                if !file_meta.is_file() {
                    continue;
                }
                let f_mtime = mtime_ms(&file_meta);
                let f_size = file_meta.len();
                if let Some(live) = &mut live_paths {
                    live.insert(path);
                }
                seen_ids.insert(id);

                let meta_hash = meta_entry_hash(meta_entry);
                let meta_changed_ms = {
                    let same_meta = cache.get(path).filter(|h| h.meta_hash == meta_hash);
                    // Unknown or changed entry: attribute the change to the newest metadata write.
                    let meta_changed_ms = same_meta.map_or(meta_mtime_ms, |h| h.meta_changed_ms);
                    if let Some(since) = modified_since_ms {
                        if f_mtime <= since && meta_changed_ms <= since {
                            continue;
                        }
                    }
                    if let Some(hit) =
                        same_meta.filter(|h| h.mtime_ms == f_mtime && h.size == f_size)
                    {
                        out.push(hit.summary.clone());
                        continue;
                    }
                    meta_changed_ms
                };

                if let Some(summary) =
                    summarise_transcript(path, store_key, id, f_mtime, f_size, meta_entry)
                {
                    let fresh = CachedSummary {
                        mtime_ms: f_mtime,
                        size: f_size,
                        meta_hash,
                        meta_changed_ms,
                        summary: summary.clone(),
                    };
                    if let Some(previous) = cache.get_mut(path) {
                        *previous = fresh;
                    } else {
                        cache.insert(path.clone(), fresh);
                    }
                    out.push(summary);
                }
            }
        }

        if let Some(live) = live_paths {
            cache.retain(|path, _| live.contains(path));
        }
        drop(cache);

        out.sort_by(|a, b| {
            b.last_activity_ms
                .cmp(&a.last_activity_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    fn transcript(
        &self,
        store_key: &str,
        id: &str,
        max_entries: usize,
    ) -> Result<Vec<TranscriptEntry>, String> {
        let path = self.transcript_path(store_key, id)?;
        read_antigravity_transcript(&path, id, Some(max_entries))
    }

    fn last_turn(&self, store_key: &str, id: &str) -> Result<Vec<TranscriptEntry>, String> {
        let path = self.transcript_path(store_key, id)?;
        read_antigravity_transcript(&path, id, None)
    }

    fn agents(&self, store_key: &str, id: &str) -> Result<Vec<SessionAgent>, String> {
        // Subagents live under `brain/<id>/.system_generated/subagents/*.json`; fail soft when absent.
        let root = self.store_root(store_key)?;
        if !is_session_id(id) {
            return Err(format!("invalid id: {id:?}"));
        }
        let dir = root
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("subagents");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            let Some(child_id) = v.get("conversationId").and_then(Value::as_str) else {
                continue;
            };
            let state = v.get("state").and_then(Value::as_str).unwrap_or_default();
            let desc = v
                .pointer("/subagentDescriptor/role")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let kind = v
                .pointer("/subagentDescriptor/typeName")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let finished = match state {
                "IDLE" | "DONE" | "COMPLETED" | "KILLED" | "FAILED" => Some(true),
                "RUNNING" | "WORKING" => Some(false),
                _ => None,
            };
            out.push(SessionAgent {
                id: child_id.to_owned(),
                parent_id: None,
                tool_use_id: None,
                r#type: kind,
                description: desc,
                started_ms: None,
                last_ms: None,
                finished,
                report: None,
                report_cut: false,
            });
        }
        Ok(out)
    }

    fn metrics(&self, store_key: &str, id: &str) -> Result<SessionMetrics, String> {
        let path = self.transcript_path(store_key, id)?;
        read_antigravity_metrics(&path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::ToolKind;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("vantage-ag-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn decodes_file_uris_for_windows_and_posix() {
        assert_eq!(
            decode_file_uri("file:///E:/MajorProjects/vantage"),
            Some("E:/MajorProjects/vantage".into())
        );
        assert_eq!(
            decode_file_uri("file:///d%3A/My%20Projects/app"),
            Some("D:/My Projects/app".into())
        );
        assert_eq!(
            decode_file_uri("file:///home/dev/repo"),
            Some("/home/dev/repo".into())
        );
        assert_eq!(decode_file_uri("https://example.com"), None);
    }

    #[test]
    fn strips_user_request_wrapper_cleanly() {
        let raw = "<USER_REQUEST>\nFix the model picker\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>";
        assert_eq!(clean_user_prompt(raw), "Fix the model picker");
        assert_eq!(clean_user_prompt("plain prompt"), "plain prompt");
    }

    #[test]
    fn scans_reads_transcript_and_computes_metrics() {
        let root = tmp_dir("scan");
        let id = "1546a0bc-a899-4c2a-968f-e6e9b82a1c5e";
        let logs = root
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::create_dir_all(root.join("cache")).unwrap();

        std::fs::write(
            root.join("cache").join("conversation_metadata.json"),
            serde_json::json!({
                "conversations": {
                    id: {
                        "summary": {
                            "ID": id,
                            "Title": "Neon audit test",
                            "WorkspaceURIs": ["file:///E:/MajorProjects/vantage"],
                            "UpdatedAt": "2026-12-07T02:17:19Z"
                        },
                        "is_internal": false
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let lines = [
            serde_json::json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-07T02:16:18Z",
                "content": "<USER_REQUEST>\nRun echo ok\n</USER_REQUEST>"
            })
            .to_string(),
            serde_json::json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-07T02:16:20Z", "model": "gemini-4-neon-high",
                "input_tokens": 13538, "cache_read_tokens": 0, "output_tokens": 86,
                "tool_calls": [{"name": "run_command", "args": {"CommandLine": "\"echo ok\""}}]
            })
            .to_string(),
            serde_json::json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-12-07T02:16:22Z", "content": "ok"
            })
            .to_string(),
            serde_json::json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-07T02:16:25Z", "model": "gemini-4-neon-high",
                "input_tokens": 2173, "cache_read_tokens": 11489, "output_tokens": 39,
                "content": "It printed ok."
            })
            .to_string(),
        ]
        .join("\n");
        std::fs::write(logs.join("transcript.jsonl"), lines).unwrap();

        let source = AntigravitySource::new(vec![(STORE_CLI.into(), root.clone())]);
        let found = source.scan(None);
        assert_eq!(found.len(), 1);
        let s = &found[0];
        assert_eq!(s.id, id);
        assert_eq!(s.source, ANTIGRAVITY);
        assert_eq!(s.store_key, STORE_CLI);
        assert_eq!(s.project_dir, "E:/MajorProjects/vantage");
        assert_eq!(s.title.as_deref(), Some("Neon audit test"));
        assert_eq!(s.model.as_deref(), Some("gemini-4-neon-high"));
        assert_eq!(s.context_tokens, Some(13662));
        assert_eq!(s.last_entry, Some(LastEntryKind::AssistantText));
        assert_eq!(s.last_stop_reason.as_deref(), Some("end_turn"));

        let transcript = source.transcript(STORE_CLI, id, 50).unwrap();
        assert_eq!(transcript.len(), 4);
        assert_eq!(transcript[0].role, "user");
        assert_eq!(transcript[0].user_kind, Some(UserLineKind::Operator));
        if let TranscriptBlock::ToolUse { tool, target, .. } = &transcript[1].blocks[0] {
            assert_eq!(*tool, ToolKind::Command);
            assert_eq!(target.as_deref(), Some("echo ok"));
        } else {
            panic!("expected tool_use block");
        }

        let metrics = source.metrics(STORE_CLI, id).unwrap();
        assert_eq!(metrics.models.len(), 1);
        assert_eq!(metrics.models[0].model, "gemini-4-neon-high");
        assert_eq!(metrics.models[0].requests, 2);
        assert_eq!(metrics.models[0].input_tokens, 15711);
        assert_eq!(metrics.models[0].cache_read_tokens, 11489);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn metadata_update_only_invalidates_its_own_conversation() {
        let root = tmp_dir("meta-inval");
        let (a, b) = (
            "1546a0bc-a899-4c2a-968f-e6e9b82a1c5e",
            "2657b1cd-b9aa-4d3b-a79f-f7fac93b2d6f",
        );
        for id in [a, b] {
            let logs = root
                .join("brain")
                .join(id)
                .join(".system_generated")
                .join("logs");
            std::fs::create_dir_all(&logs).unwrap();
            let line = serde_json::json!({
                "type": "USER_INPUT", "created_at": "2026-12-07T02:16:18Z", "content": "hi"
            });
            std::fs::write(logs.join("transcript.jsonl"), line.to_string()).unwrap();
        }
        std::fs::create_dir_all(root.join("cache")).unwrap();
        let write_meta = |title_a: &str| {
            let meta = serde_json::json!({ "conversations": {
                a: { "summary": { "Title": title_a } },
                b: { "summary": { "Title": "B" } },
            }});
            std::fs::write(
                root.join("cache").join("conversation_metadata.json"),
                meta.to_string(),
            )
            .unwrap();
        };
        write_meta("A");

        let source = AntigravitySource::new(vec![(STORE_CLI.into(), root.clone())]);
        assert_eq!(source.scan(None).len(), 2);

        // Mark B's cached entry so a re-summarise would be observable.
        let b_path = root
            .join("brain")
            .join(b)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let mut cache = source.cache.lock().unwrap();
        cache.get_mut(&b_path).unwrap().summary.title = Some("cached".into());
        drop(cache);

        write_meta("A renamed"); // size changes, so the metadata file cache is invalidated too
        let found = source.scan(None);
        let title = |id: &str| found.iter().find(|s| s.id == id).unwrap().title.clone();
        assert_eq!(title(a).as_deref(), Some("A renamed"));
        assert_eq!(title(b).as_deref(), Some("cached"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
