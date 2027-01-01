//! Strategy and intel view: a strategy charter, checks for drift from it, scorecards and digests.
//!
//! A scan reads the local files the operator configured, and nothing else: no process, network or
//! model. Paths written inside a drift rule are not trusted: each has to be on the allowlist the
//! configuration makes, and a rule that cannot be checked is `Indeterminate`, never `Clean`.

use crate::reach::stays_here;
use serde::de::IgnoredAny;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::iter::Peekable;
use std::path::{Component, Path, PathBuf};
use std::str::Chars;
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_INTEL_FILE_BYTES: u64 = 1024 * 1024;
pub const DEFAULT_TRIGGER_HEADING_PATTERN: &str = r"(?i)^falsification\s+triggers\b";
pub const INTEL_CARD_SCHEMA: &str = "vantage.intel-card.v1";

const MAX_FILES_PER_DIR: usize = 1000;
const MAX_DIGEST_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const DIGEST_STALE_HOURS: i64 = 48;
const CARD_STALE_DAYS: i64 = 30;
const DEFAULT_WEEKLY_FOCUS_BUDGET: u32 = 195;
const DEFAULT_FOCUS_RESERVE: u32 = 180;
const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;
/// A file changed this recently can change again without its time changing (FAT keeps two seconds).
const UNSETTLED: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelViewConfig {
    pub charter_path: Option<String>,
    pub scorecards_dir: Option<String>,
    pub digests_dir: Option<String>,
    pub drift_rules_path: Option<String>,
    #[serde(default)]
    pub drift_watch_paths: Vec<String>,
    pub trigger_heading_pattern: Option<String>,
    #[serde(default)]
    pub weekly_focus_budget_minutes: Option<u32>,
    #[serde(default)]
    pub focus_reserve_minutes: Option<u32>,
    pub pillars_path: Option<String>,
    pub docs_hub_dir: Option<String>,
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelCacheStats {
    pub hits: usize,
    pub misses: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelCharter {
    pub path: String,
    pub title: Option<String>,
    pub updated: Option<String>,
    pub freeze_until: Option<String>,
    /// Whole UTC days; negative once the freeze is over.
    pub freeze_days_remaining: Option<i64>,
    pub triggers_heading: Option<String>,
    pub triggers_markdown: Option<String>,
    pub raw_markdown: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DriftStatus {
    Clean,
    Drift,
    #[default]
    Indeterminate,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftCheckResult {
    pub id: String,
    pub description: Option<String>,
    pub status: DriftStatus,
    pub target_path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftSummary {
    pub status: DriftStatus,
    pub total_rules: usize,
    pub clean_count: usize,
    pub drift_count: usize,
    pub indeterminate_count: usize,
    pub results: Vec<DriftCheckResult>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelCard {
    pub schema: String,
    pub id: String,
    pub title: String,
    pub updated: Option<String>,
    pub stage: Option<String>,
    pub verdict: String,
    pub grade: Option<String>,
    pub domain: Option<String>,
    #[serde(default)]
    pub scores: BTreeMap<String, f64>,
    #[serde(default)]
    pub metrics: BTreeMap<String, serde_json::Value>,
    pub summary: Option<String>,
    pub dissent: Option<String>,
    pub next_gate: Option<String>,
    /// As the card states it. Never read.
    pub source_path: Option<String>,
    pub card_path: String,
    pub mtime_ms: i64,
    pub stale: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FunnelHealthSummary {
    pub total_cards: usize,
    pub go_count: usize,
    pub watch_count: usize,
    pub kill_count: usize,
    pub stage_counts: BTreeMap<String, usize>,
    pub vault_fed_count: usize,
    pub logged_minutes_total: u64,
    pub active_logged_minutes: u64,
    pub budget_minutes: u32,
    pub reserve_minutes: u32,
    pub budget_warning: bool,
    pub budget_exceeded: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelDigest {
    pub filename: String,
    pub path: String,
    pub date_label: Option<String>,
    pub mtime_ms: i64,
    pub age_hours: i64,
    pub stale: bool,
    pub markdown: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntelViewSnapshot {
    pub configured: bool,
    pub generated_at_ms: i64,
    pub elapsed_ms: u64,
    pub cache_stats: IntelCacheStats,
    pub charter: Option<IntelCharter>,
    pub drift: Option<DriftSummary>,
    pub cards: Vec<IntelCard>,
    pub funnel_summary: Option<FunnelHealthSummary>,
    pub digests: Vec<IntelDigest>,
    pub warnings: Vec<String>,
}

struct CachedFile {
    modified: SystemTime,
    size: u64,
    /// Read long enough after its last change that another change would show in `modified`.
    settled: bool,
    /// The last scan that used it.
    generation: u64,
    text: Arc<str>,
}

/// File contents by path. What the last scan did not use is dropped.
#[derive(Default)]
pub struct IntelViewCache {
    files: HashMap<PathBuf, CachedFile>,
    generation: u64,
}

#[derive(Default)]
pub struct IntelViewState(pub std::sync::Mutex<IntelViewCache>);

// ---- Scan ----

pub fn scan_with(
    cache: &mut IntelViewCache,
    config: &IntelViewConfig,
    now_ms: i64,
) -> IntelViewSnapshot {
    let started = Instant::now();
    let charter_path = given(&config.charter_path);
    let rules_path = given(&config.drift_rules_path);
    let scorecards_dir = given(&config.scorecards_dir);
    let digests_dir = given(&config.digests_dir);
    let mut snapshot = IntelViewSnapshot {
        configured: [charter_path, rules_path, scorecards_dir, digests_dir]
            .iter()
            .any(Option::is_some),
        generated_at_ms: now_ms,
        ..Default::default()
    };
    let budget = match config.weekly_focus_budget_minutes {
        None => DEFAULT_WEEKLY_FOCUS_BUDGET,
        Some(minutes @ 1..=10_080) => minutes,
        Some(_) => {
            snapshot.warnings.push(format!(
                "Weekly focus budget must be 1–10080 minutes. Using {DEFAULT_WEEKLY_FOCUS_BUDGET} minutes."
            ));
            DEFAULT_WEEKLY_FOCUS_BUDGET
        }
    };
    if !snapshot.configured {
        return snapshot;
    }

    cache.generation = cache.generation.wrapping_add(1);
    let mut scan = Scan {
        cache,
        force: config.force == Some(true),
        now_ms,
        stats: IntelCacheStats::default(),
        warnings: snapshot.warnings,
    };
    snapshot.charter =
        charter_path.and_then(|path| scan.charter(path, config.trigger_heading_pattern.as_deref()));
    snapshot.drift = rules_path.map(|path| scan.drift(path, config));
    snapshot.cards = scorecards_dir.map_or_else(Vec::new, |dir| scan.cards(dir));
    if !snapshot.cards.is_empty() {
        let reserve = config
            .focus_reserve_minutes
            .unwrap_or(DEFAULT_FOCUS_RESERVE)
            .min(budget);
        snapshot.funnel_summary = Some(summarize_funnel(&snapshot.cards, budget, reserve));
    }
    snapshot.digests = digests_dir.map_or_else(Vec::new, |dir| scan.digests(dir));
    snapshot.cache_stats = scan.stats;
    snapshot.warnings = scan.warnings;

    let generation = cache.generation;
    cache.files.retain(|_, file| file.generation == generation);
    snapshot.elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    snapshot
}

fn summarize_funnel(cards: &[IntelCard], budget: u32, reserve: u32) -> FunnelHealthSummary {
    let mut summary = FunnelHealthSummary {
        total_cards: cards.len(),
        budget_minutes: budget,
        reserve_minutes: reserve,
        ..Default::default()
    };
    for card in cards {
        let verdict = card.verdict.trim().to_ascii_uppercase();
        match verdict.as_str() {
            "GO" => summary.go_count += 1,
            "WATCH" => summary.watch_count += 1,
            "KILL" => summary.kill_count += 1,
            _ => {}
        }
        if let Some(stage) = &card.stage {
            let label = stage
                .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("-")
                .to_lowercase();
            if !label.is_empty() {
                *summary.stage_counts.entry(label).or_default() += 1;
            }
        }
        if card.metrics.get("vault_fed") == Some(&Value::Bool(true)) {
            summary.vault_fed_count += 1;
        }
        if let Some(value) = card.metrics.get("founder_minutes_logged") {
            // Preserve integer precision. The float cast truncates and saturates at u64::MAX.
            let minutes = value.as_u64().unwrap_or_else(|| {
                value
                    .as_f64()
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .unwrap_or(0.0) as u64
            });
            summary.logged_minutes_total = summary.logged_minutes_total.saturating_add(minutes);
            if verdict != "KILL" {
                summary.active_logged_minutes =
                    summary.active_logged_minutes.saturating_add(minutes);
            }
        }
    }
    summary.budget_warning = summary.active_logged_minutes >= u64::from(reserve);
    summary.budget_exceeded = summary.active_logged_minutes > u64::from(budget);
    summary
}

/// A configured path; blank is not configured.
fn given(path: &Option<String>) -> Option<&Path> {
    let path = path.as_deref()?.trim();
    (!path.is_empty()).then(|| Path::new(path))
}

/// Why a path may not be read at all, decided without following it.
fn refusal(path: &Path) -> Option<String> {
    if path.components().any(|part| part == Component::ParentDir) {
        return Some("refused: the path contains `..`".to_owned());
    }
    (!stays_here(Path::new(""), path))
        .then(|| "refused: the path leads off this computer".to_owned())
}

struct Loaded {
    text: Arc<str>,
    mtime_ms: i64,
}

struct Scan<'a> {
    cache: &'a mut IntelViewCache,
    force: bool,
    now_ms: i64,
    stats: IntelCacheStats,
    warnings: Vec<String>,
}

impl Scan<'_> {
    fn warn(&mut self, path: &Path, why: &str) {
        self.warnings.push(format!("{}: {why}", path.display()));
    }

    fn open(&mut self, path: &Path) -> Result<Loaded, String> {
        match refusal(path) {
            Some(why) => Err(why),
            None => self.load(path),
        }
    }

    /// Reads a file through the cache. The caller has already checked the path with `refusal`.
    fn load(&mut self, path: &Path) -> Result<Loaded, String> {
        let unreadable = |e: std::io::Error| format!("could not be read: {e}");
        let too_large = || format!("skipped: larger than {MAX_INTEL_FILE_BYTES} bytes");
        let meta = std::fs::metadata(path).map_err(unreadable)?;
        if !meta.is_file() {
            return Err("skipped: not a file".to_owned());
        }
        let size = meta.len();
        if size > MAX_INTEL_FILE_BYTES {
            return Err(too_large());
        }
        let modified = meta.modified().map_err(unreadable)?;
        let mtime_ms = modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));

        let generation = self.cache.generation;
        let mut known = None;
        if let Some(file) = self.cache.files.get_mut(path) {
            if !self.force && file.modified == modified && file.size == size {
                if file.settled {
                    file.generation = generation;
                    self.stats.hits += 1;
                    let text = Arc::clone(&file.text);
                    return Ok(Loaded { text, mtime_ms });
                }
                known = Some(Arc::clone(&file.text));
            }
        }

        // Taken before the read, so that a change during it is not missed.
        let settled = SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age >= UNSETTLED);
        let mut text = String::new();
        std::fs::File::open(path)
            .and_then(|file| {
                file.take(MAX_INTEL_FILE_BYTES + 1)
                    .read_to_string(&mut text)
            })
            .map_err(unreadable)?;
        if text.len() as u64 > MAX_INTEL_FILE_BYTES {
            return Err(too_large());
        }
        let text: Arc<str> = Arc::from(text.strip_prefix('\u{feff}').unwrap_or(&text));
        // What was cached is still what the file says: a hit, checked the long way.
        if known.is_some_and(|known| known == text) {
            self.stats.hits += 1;
        } else {
            self.stats.misses += 1;
        }
        let file = CachedFile {
            modified,
            size,
            settled,
            generation,
            text: Arc::clone(&text),
        };
        self.cache.files.insert(path.to_owned(), file);
        Ok(Loaded { text, mtime_ms })
    }

    /// The files in `dir` with one of `extensions`, last name first. Not hidden ones, nor those in
    /// folders below it.
    fn list(&mut self, dir: &Path, extensions: &[&str]) -> Vec<PathBuf> {
        if let Some(why) = refusal(dir) {
            self.warn(dir, &why);
            return Vec::new();
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) => {
                self.warn(dir, &format!("could not be listed: {e}"));
                return Vec::new();
            }
        };
        let mut files = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let wanted = path.extension().is_some_and(|found| {
                extensions
                    .iter()
                    .any(|wanted| found.eq_ignore_ascii_case(wanted))
            });
            if !wanted || entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            // The folder was checked above; only a link can lead anywhere else.
            if kind.is_symlink() {
                if let Some(why) = refusal(&path) {
                    self.warn(&path, &why);
                    continue;
                }
            }
            if !kind.is_dir() {
                files.push(path);
            }
        }
        files.sort_unstable_by(|a, b| b.cmp(a));
        if files.len() > MAX_FILES_PER_DIR {
            let why = format!("only {MAX_FILES_PER_DIR} of {} files read", files.len());
            self.warn(dir, &why);
            files.truncate(MAX_FILES_PER_DIR);
        }
        files
    }

    fn charter(&mut self, path: &Path, pattern: Option<&str>) -> Option<IntelCharter> {
        let loaded = match self.open(path) {
            Ok(loaded) => loaded,
            Err(why) => {
                self.warn(path, &why);
                return None;
            }
        };
        let custom = pattern.filter(|p| !p.trim().is_empty()).map(Pattern::parse);
        let pattern = match custom {
            Some(Ok(pattern)) => Some(pattern),
            other => {
                if let Some(Err(why)) = other {
                    self.warnings.push(format!(
                        "Trigger heading pattern: {why}. The default is used instead."
                    ));
                }
                Pattern::parse(DEFAULT_TRIGGER_HEADING_PATTERN).ok()
            }
        };

        let (mut fields, body) = split_frontmatter(&loaded.text);
        let headings = headings(body);
        let trigger = pattern.and_then(|pattern| {
            headings
                .iter()
                .position(|h| pattern.is_match(strip_number(h.text)))
        });
        let (triggers_heading, triggers_markdown) = match trigger {
            Some(at) => {
                let heading = &headings[at];
                let end = headings[at + 1..]
                    .iter()
                    .find(|next| next.level <= heading.level)
                    .map_or(body.len(), |next| next.start);
                let section = body[heading.end..end].trim();
                (
                    Some(heading.text.to_owned()),
                    (!section.is_empty()).then(|| section.to_owned()),
                )
            }
            None => (None, None),
        };
        let freeze_until = fields.remove("freeze_until");
        let today = self.now_ms.div_euclid(DAY_MS);
        Some(IntelCharter {
            path: path.display().to_string(),
            title: fields.remove("title").or_else(|| first_title(&headings)),
            updated: fields.remove("updated"),
            freeze_days_remaining: freeze_until
                .as_deref()
                .and_then(day_number)
                .map(|day| day - today),
            freeze_until,
            triggers_heading,
            triggers_markdown,
            raw_markdown: loaded.text.to_string(),
        })
    }

    fn drift(&mut self, path: &Path, config: &IntelViewConfig) -> DriftSummary {
        let rules = match self.open(path).and_then(|file| parse_rules(&file.text)) {
            Ok(rules) => rules,
            Err(why) => {
                self.warn(path, &why);
                return DriftSummary::default();
            }
        };
        let allowed = Allowlist::new(config);
        let mut summary = DriftSummary {
            total_rules: rules.len(),
            ..Default::default()
        };
        for (i, rule) in rules.into_iter().enumerate() {
            let result = self.check(i, rule, &allowed);
            match result.status {
                DriftStatus::Clean => summary.clean_count += 1,
                DriftStatus::Drift => summary.drift_count += 1,
                DriftStatus::Indeterminate => summary.indeterminate_count += 1,
            }
            summary.results.push(result);
        }
        summary.status = if summary.indeterminate_count > 0 || summary.total_rules == 0 {
            DriftStatus::Indeterminate
        } else if summary.drift_count > 0 {
            DriftStatus::Drift
        } else {
            DriftStatus::Clean
        };
        summary
    }

    fn check(&mut self, index: usize, rule: Value, allowed: &Allowlist) -> DriftCheckResult {
        let text = |key: &str| rule.get(key).and_then(Value::as_str).map(str::to_owned);
        let mut result = DriftCheckResult {
            id: text("id").unwrap_or_else(|| format!("rule-{}", index + 1)),
            description: text("description"),
            target_path: text("path"),
            ..Default::default()
        };
        let found = serde_json::from_value::<DriftRule>(rule)
            .map_err(|e| format!("invalid rule: {e}"))
            .and_then(|rule| self.mismatch(&rule, allowed));
        (result.status, result.message) = match found {
            Ok(None) => (DriftStatus::Clean, "matches".to_owned()),
            Ok(Some(mismatch)) => (DriftStatus::Drift, mismatch),
            Err(why) => (DriftStatus::Indeterminate, why),
        };
        result
    }

    /// How a rule's target differs from what the rule expects; `Err` when that cannot be told.
    fn mismatch(
        &mut self,
        rule: &DriftRule,
        allowed: &Allowlist,
    ) -> Result<Option<String>, String> {
        let blank = |text: &Option<String>| text.as_deref() == Some("");
        if blank(&rule.contains) || blank(&rule.not_contains) {
            return Err("invalid rule: nothing to search for".to_owned());
        }
        if rule.json_pointer.is_some() != rule.equals.is_some() {
            return Err("invalid rule: `jsonPointer` and `equals` go together".to_owned());
        }
        let path = Path::new(&rule.path);
        if let Some(why) = refusal(path) {
            return Err(why);
        }
        // Links are followed first, so that one in an allowed folder cannot lead out of it.
        let real = path
            .canonicalize()
            .map_err(|e| format!("could not be read: {e}"))?;
        if !allowed.permits(&real) {
            return Err("refused: the path is not on the allowlist".to_owned());
        }
        // Always verify read access on the live file even when cached by metadata.
        if let Err(e) = std::fs::File::open(&real) {
            self.cache.files.remove(&real);
            return Err(format!("could not be read: {e}"));
        }
        let text = self.load(&real)?.text;

        if let Some(wanted) = &rule.contains {
            if !text.contains(wanted.as_str()) {
                return Ok(Some(format!("does not contain {wanted:?}")));
            }
        }
        if let Some(unwanted) = &rule.not_contains {
            if text.contains(unwanted.as_str()) {
                return Ok(Some(format!("contains {unwanted:?}")));
            }
        }
        if let (Some(pointer), Some(wanted)) = (&rule.json_pointer, &rule.equals) {
            if !pointer.is_empty() && !pointer.starts_with('/') {
                return Err("invalid rule: `jsonPointer` has to start with `/`".to_owned());
            }
            let json: Value =
                serde_json::from_str(&text).map_err(|e| format!("is not valid JSON: {e}"))?;
            let Some(found) = json.pointer(pointer) else {
                return Ok(Some(format!("has nothing at {pointer:?}")));
            };
            if !same_json(found, wanted) {
                let (found, wanted) = (brief(found), brief(wanted));
                return Ok(Some(format!("{pointer:?} is {found}, not {wanted}")));
            }
        }
        Ok(None)
    }

    fn cards(&mut self, dir: &Path) -> Vec<IntelCard> {
        let mut cards = Vec::new();
        for path in self.list(dir, &["json", "md"]) {
            match self.load(&path).and_then(|file| self.card(&path, &file)) {
                Ok(card) => cards.push(card),
                Err(why) => self.warn(&path, &why),
            }
        }
        // Ids are unique in a snapshot. A JSON card is kept over a Markdown one, then the newest.
        cards.sort_by_cached_key(|card: &IntelCard| {
            let markdown = !card.card_path.to_ascii_lowercase().ends_with(".json");
            let updated = Reverse(card.updated.clone());
            (markdown, updated, card.card_path.clone())
        });
        let mut seen = HashSet::new();
        let mut kept = Vec::with_capacity(cards.len());
        for card in cards {
            if seen.insert(card.id.clone()) {
                kept.push(card);
            } else {
                let why = format!("skipped: another card has the id {:?}", card.id);
                self.warn(Path::new(&card.card_path), &why);
            }
        }
        kept.sort_by(|a, b| (Reverse(&a.updated), &a.id).cmp(&(Reverse(&b.updated), &b.id)));
        kept
    }

    fn card(&self, path: &Path, file: &Loaded) -> Result<IntelCard, String> {
        let is_json = path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
        let card: CardFile = if is_json {
            serde_json::from_str(&file.text).map_err(|e| format!("is not an intel card: {e}"))?
        } else {
            markdown_card(&file.text)
        };
        if card.schema != INTEL_CARD_SCHEMA {
            return Err(format!("skipped: its schema is not {INTEL_CARD_SCHEMA}"));
        }
        let filled = |text: Option<String>| text.filter(|text| !text.trim().is_empty());
        let verdict = filled(card.verdict).ok_or("skipped: it has no verdict")?;
        let id = filled(card.id).unwrap_or_else(|| {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        let day = card
            .updated
            .as_deref()
            .and_then(day_number)
            .unwrap_or(file.mtime_ms.div_euclid(DAY_MS));
        Ok(IntelCard {
            schema: card.schema,
            title: filled(card.title).unwrap_or_else(|| id.clone()),
            id,
            updated: card.updated,
            stage: card.stage,
            verdict,
            grade: card.grade,
            domain: card.domain,
            scores: card.scores,
            metrics: card.metrics,
            summary: card.summary,
            dissent: card.dissent,
            next_gate: card.next_gate,
            source_path: card.source_path,
            card_path: path.display().to_string(),
            mtime_ms: file.mtime_ms,
            stale: self.now_ms.div_euclid(DAY_MS) - day > CARD_STALE_DAYS,
        })
    }

    fn digests(&mut self, dir: &Path) -> Vec<IntelDigest> {
        let mut digests = Vec::new();
        let mut total_bytes = 0usize;
        for path in self.list(dir, &["md"]) {
            let file = match self.load(&path) {
                Ok(file) => file,
                Err(why) => {
                    self.warn(&path, &why);
                    continue;
                }
            };
            if file.text.trim().is_empty() {
                continue;
            }
            if total_bytes.saturating_add(file.text.len()) > MAX_DIGEST_TOTAL_BYTES {
                self.warn(
                    dir,
                    &format!(
                        "digests truncated at {} MiB budget; older digests omitted",
                        MAX_DIGEST_TOTAL_BYTES / (1024 * 1024)
                    ),
                );
                break;
            }
            total_bytes += file.text.len();
            let filename = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let dated = date_in(&filename);
            // A digest with no date in its name goes where its last change puts it.
            let day = dated
                .as_ref()
                .map_or(file.mtime_ms.div_euclid(DAY_MS), |(day, _)| *day);
            let age_hours = self.now_ms.saturating_sub(file.mtime_ms).max(0) / HOUR_MS;
            let digest = IntelDigest {
                path: path.display().to_string(),
                date_label: dated.map(|(_, label)| label),
                mtime_ms: file.mtime_ms,
                age_hours,
                stale: age_hours > DIGEST_STALE_HOURS,
                markdown: file.text.to_string(),
                filename,
            };
            digests.push((day, digest));
        }
        digests.sort_by(|(a_day, a), (b_day, b)| {
            (b_day, &b.filename, b.mtime_ms).cmp(&(a_day, &a.filename, a.mtime_ms))
        });
        digests.into_iter().map(|(_, digest)| digest).collect()
    }
}

// ---- Drift rules ----

/// Tells `null` from a field that is not there: a check written as `null` is a mistake, and must
/// not turn the rule into one that only asks whether the file exists.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Every check a rule names has to hold. With none, the file only has to exist. An unknown field
/// is an error, since it may be a check with its name misspelled.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriftRule {
    #[serde(rename = "id", default)]
    _id: IgnoredAny,
    #[serde(rename = "description", default)]
    _description: IgnoredAny,
    path: String,
    #[serde(default, deserialize_with = "present")]
    contains: Option<String>,
    #[serde(default, deserialize_with = "present")]
    not_contains: Option<String>,
    #[serde(default, deserialize_with = "present")]
    json_pointer: Option<String>,
    #[serde(default, deserialize_with = "present")]
    equals: Option<Value>,
}

fn parse_rules(text: &str) -> Result<Vec<Value>, String> {
    let json: Value = serde_json::from_str(text).map_err(|e| format!("is not valid JSON: {e}"))?;
    let rules = match json {
        Value::Object(mut object) => object.remove("rules"),
        other => Some(other),
    };
    match rules {
        Some(Value::Array(rules)) => Ok(rules),
        _ => Err("has no list of rules".to_owned()),
    }
}

/// What drift rules may read, with links followed.
struct Allowlist {
    files: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
}

impl Allowlist {
    fn new(config: &IntelViewConfig) -> Self {
        let real = |path: &Path| match refusal(path) {
            Some(_) => None,
            None => path.canonicalize().ok(),
        };
        let watched = config
            .drift_watch_paths
            .iter()
            .map(|path| path.trim())
            .filter(|path| !path.is_empty())
            .map(Path::new);
        let files = [&config.charter_path, &config.pillars_path]
            .into_iter()
            .filter_map(given)
            .chain(watched)
            .filter_map(real)
            .collect();
        let dirs = [
            &config.docs_hub_dir,
            &config.scorecards_dir,
            &config.digests_dir,
        ]
        .into_iter()
        .filter_map(given)
        .filter_map(real)
        .collect();
        Self { files, dirs }
    }

    fn permits(&self, real: &Path) -> bool {
        self.files.iter().any(|file| file == real)
            || self
                .dirs
                .iter()
                .any(|dir| real != dir.as_path() && real.starts_with(dir))
    }
}

/// `1` and `1.0` are the same number, without lossy float rounding on large integers.
fn same_json(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            let int_of = |n: &serde_json::Number| {
                n.as_i64()
                    .map(i128::from)
                    .or_else(|| n.as_u64().map(i128::from))
            };
            let eq_fi = |f: f64, i: i128| {
                f.is_finite()
                    && f.fract() == 0.0
                    && f >= (i128::MIN as f64)
                    && f < -(i128::MIN as f64)
                    && (f as i128) == i
            };
            if let (Some(f), Some(i)) = (na.as_f64().filter(|_| na.is_f64()), int_of(nb)) {
                return eq_fi(f, i);
            }
            if let (Some(f), Some(i)) = (nb.as_f64().filter(|_| nb.is_f64()), int_of(na)) {
                return eq_fi(f, i);
            }
            false
        }
        (Value::Array(la), Value::Array(lb)) => {
            la.len() == lb.len() && la.iter().zip(lb).all(|(x, y)| same_json(x, y))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, va)| ob.get(k).is_some_and(|vb| same_json(va, vb)))
        }
        _ => false,
    }
}

fn brief(value: &Value) -> String {
    const MAX: usize = 80;
    let text = value.to_string();
    match text.char_indices().nth(MAX) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text,
    }
}

// ---- Cards ----

/// A card as written, in JSON or as Markdown frontmatter.
#[derive(Deserialize)]
struct CardFile {
    #[serde(default)]
    schema: String,
    id: Option<String>,
    title: Option<String>,
    updated: Option<String>,
    stage: Option<String>,
    verdict: Option<String>,
    grade: Option<String>,
    domain: Option<String>,
    #[serde(default)]
    scores: BTreeMap<String, f64>,
    #[serde(default)]
    metrics: BTreeMap<String, Value>,
    summary: Option<String>,
    dissent: Option<String>,
    #[serde(alias = "nextGate")]
    next_gate: Option<String>,
    #[serde(alias = "sourcePath")]
    source_path: Option<String>,
}

/// A Markdown card may leave out the schema, and state its verdict on a `Verdict:` line.
fn markdown_card(text: &str) -> CardFile {
    let (mut fields, body) = split_frontmatter(text);
    let mut scores = BTreeMap::new();
    let mut metrics = BTreeMap::new();
    for (key, value) in &fields {
        if let Some(name) = key.strip_prefix("scores.") {
            if let Some(score) = value.parse::<f64>().ok().filter(|score| score.is_finite()) {
                scores.insert(name.to_owned(), score);
            }
        } else if let Some(name) = key.strip_prefix("metrics.") {
            let value = serde_json::from_str(value).unwrap_or_else(|_| Value::from(value.as_str()));
            metrics.insert(name.to_owned(), value);
        }
    }
    let mut take = |key: &str| fields.remove(key);
    CardFile {
        schema: take("schema").unwrap_or_else(|| INTEL_CARD_SCHEMA.to_owned()),
        id: take("id"),
        title: take("title").or_else(|| first_title(&headings(body))),
        updated: take("updated"),
        stage: take("stage"),
        verdict: take("verdict").or_else(|| body.lines().find_map(verdict_line)),
        grade: take("grade"),
        domain: take("domain"),
        scores,
        metrics,
        summary: take("summary"),
        dissent: take("dissent"),
        next_gate: take("next_gate"),
        source_path: take("source_path"),
    }
}

/// `GO` in `**Verdict:** GO` or `## Verdict: GO`.
fn verdict_line(line: &str) -> Option<String> {
    const LABEL: &str = "verdict";
    let line = line.trim_start_matches([' ', '#', '*', '_', '-', '>']);
    let label = line.get(..LABEL.len())?;
    if !label.eq_ignore_ascii_case(LABEL) {
        return None;
    }
    let value = line[LABEL.len()..]
        .trim_start_matches(['*', '_', ' '])
        .strip_prefix(':')?
        .trim_matches(['*', '_', ' ', '\t']);
    (!value.is_empty()).then(|| value.to_owned())
}

// ---- Markdown ----

/// The frontmatter's fields and the text after it. This is the part of YAML that notes use:
/// `key: value`, one level of nesting (as `parent.key`), and `|` or `>` text.
fn split_frontmatter(text: &str) -> (BTreeMap<String, String>, &str) {
    let mut fields: BTreeMap<String, String> = BTreeMap::new();
    let mut lines = text.split_inclusive('\n');
    let first = lines.next().unwrap_or_default();
    if first.trim_end() != "---" {
        return (fields, text);
    }
    let mut offset = first.len();
    let mut parent = String::new();
    // What joins the lines of the `|` or `>` text being read.
    let mut joiner: Option<&str> = None;
    for line in lines {
        offset += line.len();
        let line = line.trim_end();
        if line == "---" || line == "..." {
            return (fields, &text[offset..]);
        }
        let content = line.trim_start();
        let nested = content.len() < line.len();
        if let (true, Some(joiner)) = (nested, joiner) {
            let value = fields.entry(parent.clone()).or_default();
            if !value.is_empty() {
                value.push_str(joiner);
            }
            value.push_str(content);
            continue;
        }
        if content.is_empty() || content.starts_with('#') {
            continue;
        }
        let Some((key, value)) = content.split_once(':') else {
            continue;
        };
        let (mut key, value) = (scalar(key).to_owned(), value.trim());
        if nested {
            key = format!("{parent}.{key}");
        } else {
            parent.clone_from(&key);
            joiner = match value.chars().next() {
                Some('|') => Some("\n"),
                Some('>') => Some(" "),
                _ => None,
            };
            if joiner.is_some() {
                continue;
            }
        }
        let value = scalar(value);
        if !matches!(value, "" | "~" | "null") {
            fields.insert(key, value.to_owned());
        }
    }
    // Never closed, so it was not frontmatter.
    (BTreeMap::new(), text)
}

/// A YAML value without its quotes or the comment after it.
fn scalar(value: &str) -> &str {
    let value = value.trim();
    for quote in ['"', '\''] {
        if let Some(rest) = value.strip_prefix(quote) {
            return rest.split(quote).next().unwrap_or(rest);
        }
    }
    if value.starts_with('#') {
        return "";
    }
    value.split(" #").next().unwrap_or(value).trim_end()
}

struct Heading<'a> {
    level: usize,
    text: &'a str,
    /// Where its line starts, and where the line after it does.
    start: usize,
    end: usize,
}

/// The `#` headings, leaving out those in fenced code.
fn headings(markdown: &str) -> Vec<Heading<'_>> {
    let mut found = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut end = 0;
    for line in markdown.split_inclusive('\n') {
        let start = end;
        end += line.len();
        let content = line.trim_start_matches(' ');
        if line.len() - content.len() > 3 {
            continue;
        }
        let content = content.trim_end();
        let mark = content.chars().next().unwrap_or(' ');
        let rest = content.trim_start_matches(mark);
        let run = content.len() - rest.len();
        if let Some((open, length)) = fence {
            if mark == open && run >= length && rest.is_empty() {
                fence = None;
            }
            continue;
        }
        match mark {
            '~' if run >= 3 => fence = Some((mark, run)),
            '`' if run >= 3 && !rest.contains('`') => fence = Some((mark, run)),
            '#' if run <= 6 && (rest.is_empty() || rest.starts_with([' ', '\t'])) => {
                let text = rest.trim();
                // `## Title ##` is closed; `## C#` is not.
                let open = text.trim_end_matches('#');
                let closed = open.is_empty() || open.ends_with([' ', '\t']);
                found.push(Heading {
                    level: run,
                    text: if closed { open.trim_end() } else { text },
                    start,
                    end,
                });
            }
            _ => {}
        }
    }
    found
}

fn first_title(headings: &[Heading]) -> Option<String> {
    let title = headings
        .iter()
        .find(|h| h.level == 1 && !h.text.is_empty())?;
    Some(title.text.to_owned())
}

/// `4.2) Title` as `Title`.
fn strip_number(text: &str) -> &str {
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let mut at = digits(text);
    if at == 0 {
        return text;
    }
    while text[at..].starts_with('.') {
        let more = digits(&text[at + 1..]);
        if more == 0 {
            break;
        }
        at += 1 + more;
    }
    let rest = &text[at..];
    rest.strip_prefix(['.', ')']).unwrap_or(rest).trim_start()
}

// ---- Dates ----

/// Days since 1970-01-01 for text that starts with a real `YYYY-MM-DD`.
fn day_number(text: &str) -> Option<i64> {
    let date = text.get(..10)?;
    let shaped = date.bytes().enumerate().all(|(i, b)| match i {
        4 | 7 => b == b'-',
        _ => b.is_ascii_digit(),
    });
    if !shaped || text[10..].starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let number = |from: usize, to: usize| date[from..to].parse::<i64>().ok();
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    if !(1..=12).contains(&month) || day < 1 {
        return None;
    }
    let next_month = match month {
        12 => days_from_civil(year + 1, 1, 1),
        _ => days_from_civil(year, month + 1, 1),
    };
    let found = days_from_civil(year, month, day);
    (found < next_month).then_some(found)
}

/// Howard Hinnant's `days_from_civil`: proleptic Gregorian date to days since the Unix epoch.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The first date in a file name, as a day number and as written.
fn date_in(name: &str) -> Option<(i64, String)> {
    name.char_indices().find_map(|(at, _)| {
        let day = day_number(&name[at..])?;
        Some((day, name[at..at + 10].to_owned()))
    })
}

// ---- Heading patterns ----

/// The part of regular expression syntax a heading needs, so that no crate is added for it:
/// `(?i)` at the start, `^ $ .`, `\s \d \w \b` and their opposites, `[...]`, groups, `|`, and
/// `* + ?`. Anything else is an error rather than a different meaning.
///
/// It keeps the set of places a match can have reached, so there is no backtracking to blow up.
struct Pattern {
    root: Node,
    ignore_case: bool,
}

const MAX_PATTERN_CHARS: usize = 256;
const MAX_HEADING_CHARS: usize = 256;
const MAX_GROUP_DEPTH: usize = 4;

enum Node {
    Start,
    End,
    Any,
    /// `\b`, or `\B` when false.
    Boundary(bool),
    Class {
        items: Vec<Item>,
        negated: bool,
    },
    Seq(Vec<Node>),
    Alt(Vec<Node>),
    Repeat {
        node: Box<Node>,
        optional: bool,
        many: bool,
    },
}

enum Item {
    Range(char, char),
    /// `s`, `d` or `w`; in upper case, everything else.
    Kind(char),
}

impl Item {
    fn has(&self, c: char) -> bool {
        match *self {
            Item::Range(from, to) => (from..=to).contains(&c),
            Item::Kind(kind) => {
                let is_kind = match kind.to_ascii_lowercase() {
                    's' => c.is_whitespace(),
                    'd' => c.is_ascii_digit(),
                    _ => is_word(c),
                };
                is_kind != kind.is_ascii_uppercase()
            }
        }
    }
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

impl Pattern {
    fn parse(source: &str) -> Result<Self, String> {
        if source.chars().count() > MAX_PATTERN_CHARS {
            return Err(format!("longer than {MAX_PATTERN_CHARS} characters"));
        }
        let rest = source.strip_prefix("(?i)");
        let mut parser = PatternParser {
            chars: rest.unwrap_or(source).chars().peekable(),
            depth: 0,
        };
        let root = parser.alternatives()?;
        match parser.chars.next() {
            Some(_) => Err("a `)` with no `(`".to_owned()),
            None => Ok(Self {
                root,
                ignore_case: rest.is_some(),
            }),
        }
    }

    fn is_match(&self, text: &str) -> bool {
        let text: Vec<char> = text.chars().take(MAX_HEADING_CHARS).collect();
        !self
            .step(&self.root, &text, &(0..=text.len()).collect())
            .is_empty()
    }

    /// Where `node` can end when it starts at any place in `from`.
    fn step(&self, node: &Node, text: &[char], from: &BTreeSet<usize>) -> BTreeSet<usize> {
        let stay = |keep: &dyn Fn(usize) -> bool| -> BTreeSet<usize> {
            from.iter().copied().filter(|&at| keep(at)).collect()
        };
        let advance = |keep: &dyn Fn(char) -> bool| -> BTreeSet<usize> {
            from.iter()
                .filter(|&&at| text.get(at).is_some_and(|&c| keep(c)))
                .map(|&at| at + 1)
                .collect()
        };
        match node {
            Node::Start => stay(&|at| at == 0),
            Node::End => stay(&|at| at == text.len()),
            Node::Boundary(wanted) => stay(&|at| {
                let before = at > 0 && is_word(text[at - 1]);
                let after = text.get(at).is_some_and(|&c| is_word(c));
                (before != after) == *wanted
            }),
            Node::Any => advance(&|_| true),
            Node::Class { items, negated } => advance(&|c| {
                let has = |c: char| items.iter().any(|item| item.has(c));
                let found = has(c)
                    || (self.ignore_case
                        && (c.to_lowercase().any(has) || c.to_uppercase().any(has)));
                found != *negated
            }),
            Node::Seq(nodes) => nodes
                .iter()
                .fold(from.clone(), |at, node| self.step(node, text, &at)),
            Node::Alt(nodes) => nodes
                .iter()
                .flat_map(|node| self.step(node, text, from))
                .collect(),
            Node::Repeat {
                node,
                optional,
                many,
            } => {
                let mut reached = if *optional {
                    from.clone()
                } else {
                    BTreeSet::new()
                };
                let mut last = from.clone();
                loop {
                    let next = self.step(node, text, &last);
                    last = next.difference(&reached).copied().collect();
                    reached.extend(&last);
                    if last.is_empty() || !many {
                        return reached;
                    }
                }
            }
        }
    }
}

struct PatternParser<'a> {
    chars: Peekable<Chars<'a>>,
    depth: usize,
}

impl PatternParser<'_> {
    fn eat(&mut self, c: char) -> bool {
        self.chars.next_if_eq(&c).is_some()
    }

    fn alternatives(&mut self) -> Result<Node, String> {
        let mut options = vec![self.sequence()?];
        while self.eat('|') {
            options.push(self.sequence()?);
        }
        Ok(Node::Alt(options))
    }

    fn sequence(&mut self) -> Result<Node, String> {
        let mut nodes = Vec::new();
        while !matches!(self.chars.peek().copied(), None | Some('|' | ')')) {
            let node = self.atom()?;
            nodes.push(self.repeated(node)?);
        }
        Ok(Node::Seq(nodes))
    }

    fn repeated(&mut self, node: Node) -> Result<Node, String> {
        let (optional, many) = match self.chars.peek().copied() {
            Some('*') => (true, true),
            Some('+') => (false, true),
            Some('?') => (true, false),
            _ => return Ok(node),
        };
        self.chars.next();
        // Lazy or not, the same headings match.
        self.eat('?');
        Ok(Node::Repeat {
            node: Box::new(node),
            optional,
            many,
        })
    }

    fn atom(&mut self) -> Result<Node, String> {
        let item = match self.chars.next() {
            Some('^') => return Ok(Node::Start),
            Some('$') => return Ok(Node::End),
            Some('.') => return Ok(Node::Any),
            Some('[') => return self.class(),
            Some('(') => return self.group(),
            Some('\\') if self.eat('b') => return Ok(Node::Boundary(true)),
            Some('\\') if self.eat('B') => return Ok(Node::Boundary(false)),
            Some('\\') => self.escaped()?,
            Some(c @ ('*' | '+' | '?' | '{')) => {
                return Err(format!("`{c}` is not supported here"))
            }
            Some(c) => Item::Range(c, c),
            None => return Err("it ends too early".to_owned()),
        };
        Ok(Node::Class {
            items: vec![item],
            negated: false,
        })
    }

    fn group(&mut self) -> Result<Node, String> {
        if self.eat('?') && !self.eat(':') {
            return Err("only `(?:` groups, and `(?i)` at the start, are supported".to_owned());
        }
        self.depth += 1;
        if self.depth > MAX_GROUP_DEPTH {
            return Err(format!("groups more than {MAX_GROUP_DEPTH} deep"));
        }
        let node = self.alternatives()?;
        self.depth -= 1;
        if self.eat(')') {
            Ok(node)
        } else {
            Err("a `(` with no `)`".to_owned())
        }
    }

    /// What follows a `\`.
    fn escaped(&mut self) -> Result<Item, String> {
        match self.chars.next() {
            Some(c @ ('s' | 'S' | 'd' | 'D' | 'w' | 'W')) => Ok(Item::Kind(c)),
            Some('t') => Ok(Item::Range('\t', '\t')),
            Some(c) if !c.is_alphanumeric() => Ok(Item::Range(c, c)),
            Some(c) => Err(format!("`\\{c}` is not supported")),
            None => Err("it ends in `\\`".to_owned()),
        }
    }

    /// What follows a `[`.
    fn class(&mut self) -> Result<Node, String> {
        let negated = self.eat('^');
        let mut items = Vec::new();
        loop {
            let item = match self.chars.next() {
                None => return Err("a `[` with no `]`".to_owned()),
                Some(']') if !items.is_empty() => return Ok(Node::Class { items, negated }),
                Some('[') => return Err("`[` inside `[...]` is not supported".to_owned()),
                Some('\\') => self.escaped()?,
                Some(c) => Item::Range(c, c),
            };
            let from = match item {
                Item::Range(from, _) if self.eat('-') => from,
                item => {
                    items.push(item);
                    continue;
                }
            };
            if self.chars.peek() == Some(&']') {
                // A `-` at the end is itself.
                items.push(Item::Range(from, from));
                items.push(Item::Range('-', '-'));
                continue;
            }
            let to = match self.chars.next() {
                Some('\\') => self.escaped()?,
                Some(c) => Item::Range(c, c),
                None => return Err("a `[` with no `]`".to_owned()),
            };
            match to {
                Item::Range(to, _) if from <= to => items.push(Item::Range(from, to)),
                _ => return Err("a range in `[...]` that is not one".to_owned()),
            }
        }
    }
}

// ---- Command ----

#[tauri::command]
pub async fn intel_view_scan(
    state: tauri::State<'_, IntelViewState>,
    config: IntelViewConfig,
) -> Result<IntelViewSnapshot, String> {
    // The cache goes to the blocking pool and comes back. A scan started meanwhile finds it empty
    // and reads everything, which is slower and no less right.
    let mut cache = std::mem::take(&mut *state.0.lock().unwrap_or_else(PoisonError::into_inner));
    let (snapshot, cache) = tauri::async_runtime::spawn_blocking(move || {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
        let snapshot = scan_with(&mut cache, &config, now_ms);
        (snapshot, cache)
    })
    .await
    .map_err(|e| e.to_string())?;
    *state.0.lock().unwrap_or_else(PoisonError::into_inner) = cache;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use tempfile::TempDir;

    /// 2027-01-15.
    const NOW: i64 = 1_800_000_000_000;

    fn text(path: &Path) -> Option<String> {
        Some(path.to_string_lossy().into_owned())
    }

    fn scan(config: &IntelViewConfig) -> IntelViewSnapshot {
        scan_with(&mut IntelViewCache::default(), config, NOW)
    }

    /// The outcome of one rule, with `status.json` watched and `hub` as the docs folder.
    fn outcome(dir: &Path, rule: Value) -> DriftCheckResult {
        let rules = dir.join("rules.json");
        fs::write(&rules, json!([rule]).to_string()).unwrap();
        let config = IntelViewConfig {
            drift_rules_path: text(&rules),
            drift_watch_paths: text(&dir.join("status.json")).into_iter().collect(),
            docs_hub_dir: text(&dir.join("hub")),
            ..Default::default()
        };
        scan(&config).drift.unwrap().results.remove(0)
    }

    #[test]
    fn dates_are_real_days() {
        assert_eq!(day_number("1970-01-01"), Some(0));
        assert_eq!(day_number("2000-03-01T10:00"), Some(11_017));
        assert_eq!(
            day_number("2028-02-29"),
            day_number("2028-03-01").map(|d| d - 1)
        );
        for bad in [
            "2027-02-29",
            "2027-13-01",
            "2027-00-10",
            "2027-01-00",
            "2027-1-1",
            "é",
        ] {
            assert_eq!(day_number(bad), None, "{bad}");
        }
        assert_eq!(
            date_in("weekly-2027-01-05.md").unwrap().1,
            "2027-01-05".to_owned()
        );
    }

    #[test]
    fn heading_numbers_are_left_out() {
        for heading in ["4. Title", "4.2 Title", "4.2.1) Title", "4 Title", "Title"] {
            assert_eq!(strip_number(heading), "Title", "{heading}");
        }
    }

    #[test]
    fn patterns_match_like_regular_expressions() {
        let matches = |pattern: &str, text: &str| Pattern::parse(pattern).unwrap().is_match(text);
        assert!(matches(
            DEFAULT_TRIGGER_HEADING_PATTERN,
            "FALSIFICATION  Triggers (early)"
        ));
        assert!(!matches(
            DEFAULT_TRIGGER_HEADING_PATTERN,
            "Falsification triggersome"
        ));
        assert!(!matches(
            DEFAULT_TRIGGER_HEADING_PATTERN,
            "The falsification triggers"
        ));
        assert!(matches("^(?:Kill|Stop) [a-c]+$", "Stop abc"));
        assert!(!matches("^(?:Kill|Stop) [a-c]+$", "Stop abcd"));
        assert!(matches("exit.*criteria?", "Our exit criteri"));
        assert!(!matches("^Exit", "exit"));
        assert!(matches(r"^[^\d]+\.$", "End."));
        assert!(!matches(r"^[^\d]+\.$", "End 2."));
        assert!(!matches("^(a*)*$", &format!("{}b", "a".repeat(200))));
    }

    #[test]
    fn patterns_that_are_not_supported_are_errors() {
        for bad in [
            "a{2}", "(a", "a)", "[a", "*a", r"\p", r"a\", "(?=a)", "[b-a]",
        ] {
            assert!(Pattern::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_bad_pattern_warns_and_falls_back_to_the_default() {
        let dir = TempDir::new().unwrap();
        let charter = dir.path().join("charter.md");
        fs::write(
            &charter,
            "# T\n## Falsification Triggers\n- One\n### More\n- Two\n# End\n",
        )
        .unwrap();
        let snap = scan(&IntelViewConfig {
            charter_path: text(&charter),
            trigger_heading_pattern: Some("a{2}".to_owned()),
            ..Default::default()
        });
        assert_eq!(snap.warnings.len(), 1);
        let charter = snap.charter.unwrap();
        assert_eq!(charter.title.as_deref(), Some("T"));
        // A smaller heading is part of the section.
        assert_eq!(
            charter.triggers_markdown.as_deref(),
            Some("- One\n### More\n- Two")
        );
    }

    #[test]
    fn headings_in_fences_do_not_count() {
        let markdown = "~~~\n# a\n```\n# b\n~~~\n# c ##\n````\n```\n# d\n````\n## C#\n";
        let found: Vec<&str> = headings(markdown).iter().map(|h| h.text).collect();
        assert_eq!(found, ["c", "C#"]);
    }

    #[test]
    fn frontmatter_reads_quotes_comments_nesting_and_blocks() {
        let (fields, body) = split_frontmatter(
            "---\r\ntitle: \"A: b\" # note\r\nupdated: 2027-01-02 # x\r\nempty:\r\nscores:\r\n  reach: 4\r\nsummary: >\r\n  one\r\n  two\r\n---\r\nBody",
        );
        assert_eq!(fields["title"], "A: b");
        assert_eq!(fields["updated"], "2027-01-02");
        assert_eq!(fields["scores.reach"], "4");
        assert_eq!(fields["summary"], "one two");
        assert!(!fields.contains_key("empty"));
        assert_eq!(body, "Body");
        assert!(split_frontmatter("---\ntitle: x\n").0.is_empty());
    }

    #[test]
    fn every_kind_of_drift_check() {
        let dir = TempDir::new().unwrap();
        let dir = dir.path();
        let status = dir.join("status.json");
        let status = &status;
        fs::write(status, r#"{"a":{"b":1},"gone":null}"#).unwrap();
        let of = |rule: Value| outcome(dir, rule).status;
        use DriftStatus::{Clean, Drift, Indeterminate};

        assert_eq!(of(json!({"path": status})), Clean);
        assert_eq!(of(json!({"path": status, "notContains": "zzz"})), Clean);
        assert_eq!(of(json!({"path": status, "notContains": "gone"})), Drift);
        let at = |pointer: &str, value: Value| {
            of(json!({"path": status, "jsonPointer": pointer, "equals": value}))
        };
        assert_eq!(at("/a/b", json!(1.0)), Clean);
        assert_eq!(at("/a/b", json!(2)), Drift);
        assert_eq!(at("/a/c", json!(1)), Drift);
        assert_eq!(at("/gone", Value::Null), Clean);
        assert_eq!(at("a/b", json!(1)), Indeterminate);

        // Mistakes in a rule never pass for a check that only asks whether the file exists.
        assert_eq!(of(json!({"path": status, "contians": "a"})), Indeterminate);
        assert_eq!(of(json!({"path": status, "contains": null})), Indeterminate);
        assert_eq!(of(json!({"path": status, "contains": ""})), Indeterminate);
        assert_eq!(
            of(json!({"path": status, "jsonPointer": "/a"})),
            Indeterminate
        );
        assert_eq!(of(json!({"contains": "a"})), Indeterminate);
        assert_eq!(of(json!("not a rule")), Indeterminate);
    }

    #[test]
    fn drift_targets_have_to_be_inside_an_allowed_folder_and_small() {
        let dir = TempDir::new().unwrap();
        let dir = dir.path();
        for folder in ["hub/deep", "hub-other"] {
            fs::create_dir_all(dir.join(folder)).unwrap();
        }
        fs::write(dir.join("hub/deep/a.md"), "a").unwrap();
        fs::write(dir.join("hub-other/a.md"), "a").unwrap();
        fs::write(dir.join("hub/huge.md"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
        let of = |path: &str| outcome(dir, json!({"path": dir.join(path)})).status;
        assert_eq!(of("hub/deep/a.md"), DriftStatus::Clean);
        assert_eq!(of("hub-other/a.md"), DriftStatus::Indeterminate);
        assert_eq!(of("hub"), DriftStatus::Indeterminate);
        assert_eq!(of("hub/huge.md"), DriftStatus::Indeterminate);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_does_not_lead_out_of_an_allowed_folder() {
        let dir = TempDir::new().unwrap();
        let dir = dir.path();
        fs::create_dir(dir.join("hub")).unwrap();
        fs::write(dir.join("outside.md"), "a").unwrap();
        std::os::unix::fs::symlink(dir.join("outside.md"), dir.join("hub/in.md")).unwrap();
        let result = outcome(dir, json!({"path": dir.join("hub/in.md")}));
        assert_eq!(result.status, DriftStatus::Indeterminate);
    }

    #[test]
    fn unusable_rules_are_indeterminate() {
        let dir = TempDir::new().unwrap();
        let rules = dir.path().join("rules.json");
        for (content, warnings) in [("{", 1), ("{}", 1), ("[]", 0)] {
            fs::write(&rules, content).unwrap();
            let snap = scan(&IntelViewConfig {
                drift_rules_path: text(&rules),
                ..Default::default()
            });
            assert_eq!(snap.drift.unwrap().status, DriftStatus::Indeterminate);
            assert_eq!(snap.warnings.len(), warnings, "{content}");
        }
    }

    #[test]
    fn configured_paths_with_parent_folders_are_refused() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("charter.md"), "# T\n").unwrap();
        let snap = scan(&IntelViewConfig {
            charter_path: text(&dir.path().join("x").join("..").join("charter.md")),
            digests_dir: text(&dir.path().join("x").join("..")),
            ..Default::default()
        });
        assert!(snap.configured && snap.charter.is_none() && snap.digests.is_empty());
        assert_eq!(snap.warnings.len(), 2);
    }

    #[test]
    fn cards_come_from_json_and_markdown_newest_first() {
        let dir = TempDir::new().unwrap();
        let write = |name: &str, content: &str| fs::write(dir.path().join(name), content).unwrap();
        let card = |id: &str, updated: &str| {
            json!({"schema": INTEL_CARD_SCHEMA, "id": id, "updated": updated, "verdict": "GO"})
                .to_string()
        };
        write("old.json", &card("old", "2026-01-01"));
        write("both.json", &card("both", "2027-01-10"));
        // Newer than the JSON card with its id, and still the one left out.
        write("both.md", "---\nupdated: 2027-01-14\nverdict: KILL\n---\n");
        write(
            "probe.md",
            "---\nupdated: 2027-01-12\nscores:\n  reach: 4\nmetrics:\n  buyers: 3\n---\n# Probe\n**Verdict:** WATCH\n",
        );
        write("wrong.json", r#"{"schema":"other","verdict":"GO"}"#);
        write("notes.md", "# Notes\n");
        write(".hidden.md", "Verdict: GO\n");

        let snap = scan(&IntelViewConfig {
            scorecards_dir: text(dir.path()),
            ..Default::default()
        });
        let ids: Vec<&str> = snap.cards.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["probe", "both", "old"]);
        assert_eq!(snap.warnings.len(), 3);
        let probe = &snap.cards[0];
        assert_eq!(
            (probe.title.as_str(), probe.verdict.as_str()),
            ("Probe", "WATCH")
        );
        assert_eq!(probe.scores["reach"], 4.0);
        assert_eq!(probe.metrics["buyers"], json!(3));
        assert!(!probe.stale && snap.cards[2].stale);
    }

    #[test]
    fn digests_skip_empty_and_hidden_files_and_go_stale_after_two_days() {
        let dir = TempDir::new().unwrap();
        for (name, content) in [
            ("2027-01-01.md", "a"),
            ("2027-01-02.md", " \n"),
            (".2027-01-03.md", "a"),
            ("2027-01-04.txt", "a"),
        ] {
            fs::write(dir.path().join(name), content).unwrap();
        }
        let config = IntelViewConfig {
            digests_dir: text(dir.path()),
            ..Default::default()
        };
        let mut cache = IntelViewCache::default();
        let first = scan_with(&mut cache, &config, NOW).digests.remove(0);
        assert_eq!(first.date_label.as_deref(), Some("2027-01-01"));
        let mut after = |hours: i64| {
            let now = first.mtime_ms + hours * HOUR_MS;
            let mut digests = scan_with(&mut cache, &config, now).digests;
            assert_eq!(digests.len(), 1);
            digests.remove(0)
        };
        assert!(!after(48).stale);
        assert!(after(49).stale);
        assert_eq!(after(-5).age_hours, 0);
    }

    #[test]
    fn a_quick_change_of_the_same_size_is_seen_and_force_reads_again() {
        let dir = TempDir::new().unwrap();
        let charter = dir.path().join("charter.md");
        let mut config = IntelViewConfig {
            charter_path: text(&charter),
            ..Default::default()
        };
        let mut cache = IntelViewCache::default();
        for title in ["One", "Two", "Six"] {
            fs::write(&charter, format!("# {title}\n")).unwrap();
            let snap = scan_with(&mut cache, &config, NOW);
            assert_eq!(snap.charter.unwrap().title.as_deref(), Some(title));
            assert_eq!(snap.cache_stats.misses, 1);
        }
        assert_eq!(scan_with(&mut cache, &config, NOW).cache_stats.hits, 1);
        config.force = Some(true);
        assert_eq!(scan_with(&mut cache, &config, NOW).cache_stats.misses, 1);
    }

    #[test]
    fn the_wire_format_is_camel_case() {
        let config: IntelViewConfig = serde_json::from_value(json!({"charterPath": "a"})).unwrap();
        assert_eq!(config.charter_path.as_deref(), Some("a"));
        let summary = serde_json::to_value(DriftSummary::default()).unwrap();
        assert_eq!(summary["status"], "INDETERMINATE");
        assert_eq!(summary["indeterminateCount"], 0);
    }

    #[test]
    fn same_json_rejects_lossy_large_integer_vs_float_equality() {
        assert!(same_json(&json!(1), &json!(1.0)));
        assert!(!same_json(
            &json!(9007199254740993_i64),
            &json!(9007199254740992.0)
        ));
    }

    #[test]
    fn digests_enforce_aggregate_byte_budget() {
        let dir = TempDir::new().unwrap();
        let chunk = "a".repeat(900 * 1024);
        for i in 0..12 {
            fs::write(dir.path().join(format!("2027-01-{:02}.md", i + 1)), &chunk).unwrap();
        }
        let mut cache = IntelViewCache::default();
        let snap = scan_with(
            &mut cache,
            &IntelViewConfig {
                digests_dir: text(dir.path()),
                ..Default::default()
            },
            NOW,
        );
        assert!(snap.digests.len() < 12);
        assert!(snap
            .warnings
            .iter()
            .any(|w| w.contains("digests truncated")));
    }
}
