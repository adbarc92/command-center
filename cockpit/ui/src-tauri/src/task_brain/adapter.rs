//! Task Brain adapter: scans docs-hub queues, spinoff briefs, paper intake and mobile intake into
//! one item list, with a per-file `(mtime_ms, size)` cache, persisted checkpoints, an approval
//! audit log that never holds note text, and AI launch/split that refuse L0.
//!
//! Each folder is checked with `reach::stays_here` before it is listed; files in it are read only
//! when they are plain files (never links or junctions) under the size cap.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::intake::{IntakeReceipt, IntakeSubmission, IntakeTargetQueue};
use super::launcher::{AiLaunchRequest, AiLaunchResult, AiLauncher};
use super::privacy::{classify_privacy, PrivacyTier};
use super::radar::{parse_pipeline_ledger, CashRadarSnapshot};
use super::types::*;
use crate::handoffs::parse_front_matter;
use crate::reach;
use crate::remote::perms::{make_user_only_dir, write_private};

const BRAIN_DIR: &str = "task_brain";
const INTAKE_DIR: &str = "intake";
const CHECKPOINTS_FILE: &str = "checkpoints.json";
const APPROVALS_LOG: &str = "approvals.log";
const MAX_FILES_PER_DIR: usize = 1000;
const TASK_MAX_BYTES: u64 = 256 * 1024;
const LEDGER_MAX_BYTES: u64 = 512 * 1024;
const CHECKPOINTS_MAX_BYTES: u64 = 4 * 1024 * 1024;
const INTAKE_MAX_BYTES: usize = 32 * 1024;
const MAX_SUBTASKS: usize = 20;
const TITLE_MAX: usize = 200;
const TEXT_MAX: usize = 2_000;
const DEFAULT_ORDER: i64 = 1_000_000;
const PHASE_APPROVED: &str = "approved-pending-execution";
const PHASE_REJECTED: &str = "rejected";
const PHASE_AI_RUNNING: &str = "ai-running";
const CLOSED: &[&str] = &[
    "done",
    "closed",
    "dropped",
    "archived",
    "cancelled",
    "applied",
];
const OUTREACH_HINTS: &[&str] = &["outreach", "email", "linkedin", "newsletter", "follow up"];
const LIFE_HINTS: &[&str] = &[
    "life",
    "dentist",
    "doctor",
    "appointment",
    "errand",
    "family",
];

#[derive(Debug, Clone, Default)]
pub struct TaskBrainConfig {
    pub docs_hub_dir: Option<PathBuf>,
    pub paper_intake_staging_dir: Option<PathBuf>,
    pub paper_intake_checkoffs_dir: Option<PathBuf>,
    pub spinoff_dirs: Vec<PathBuf>,
    pub data_dir: PathBuf,
    pub today_ymd: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheStats {
    pub hits: u64,
    pub misses: u64,
    pub entries: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub enum ApprovalDecision {
    Approve { note: Option<String> },
    Defer { note: Option<String> },
    Reject { note: Option<String> },
    Edit { note: String },
}

impl ApprovalDecision {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Approve { .. } => "approve",
            Self::Defer { .. } => "defer",
            Self::Reject { .. } => "reject",
            Self::Edit { .. } => "edit",
        }
    }

    fn phase(&self) -> &'static str {
        match self {
            Self::Approve { .. } => PHASE_APPROVED,
            Self::Defer { .. } => "deferred",
            Self::Reject { .. } => PHASE_REJECTED,
            Self::Edit { .. } => "edited-pending-review",
        }
    }

    fn note(&self) -> Option<&str> {
        match self {
            Self::Approve { note } | Self::Defer { note } | Self::Reject { note } => {
                note.as_deref()
            }
            Self::Edit { note } => Some(note),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalReceipt {
    pub task_id: String,
    pub decision: String,
    pub phase: String,
    pub human_approved: bool,
    pub external_send_performed: bool,
    pub updated_at_ms: i64,
}

/// A mobile intake or split child, as stored in `<data>/task_brain/intake/<id>.json`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntakeRecord {
    id: String,
    title: String,
    text: String,
    kind: String,
    domain: Domain,
    target_queue: IntakeTargetQueue,
    tier: PrivacyTier,
    created_at_ms: i64,
    parent_id: Option<String>,
}

type Stamp = (i64, u64);

struct Cached {
    stamp: Stamp,
    generation: u64,
    item: Option<TaskItem>,
    warning: Option<String>,
}

#[derive(Default)]
struct Scan {
    items: Vec<TaskItem>,
    warnings: Vec<String>,
}

impl Scan {
    fn push(&mut self, cached: &Cached) {
        self.items.extend(cached.item.clone());
        self.warnings.extend(cached.warning.clone());
    }
}

pub struct TaskBrainEngine {
    cfg: TaskBrainConfig,
    cache: HashMap<PathBuf, Cached>,
    ledger: Option<(Stamp, String)>,
    radar_cache: Option<(Option<Stamp>, Option<Stamp>, String, CashRadarSnapshot)>,
    generation: u64,
    hits: u64,
    misses: u64,
    checkpoints: BTreeMap<String, CheckpointState>,
    load_warnings: Vec<String>,
}

impl TaskBrainEngine {
    pub fn new(cfg: TaskBrainConfig) -> Self {
        let path = cfg.data_dir.join(BRAIN_DIR).join(CHECKPOINTS_FILE);
        let mut load_warnings = Vec::new();
        let checkpoints = read_capped(&path, CHECKPOINTS_MAX_BYTES)
            .map(|text| serde_json::from_str(&text))
            .transpose()
            .unwrap_or_else(|_| {
                load_warnings.push("task brain: checkpoints.json is unreadable".into());
                None
            })
            .unwrap_or_default();
        Self {
            cfg,
            cache: HashMap::new(),
            ledger: None,
            radar_cache: None,
            generation: 0,
            hits: 0,
            misses: 0,
            checkpoints,
            load_warnings,
        }
    }

    pub fn cache_stats(&self) -> CacheStats {
        CacheStats {
            hits: self.hits,
            misses: self.misses,
            entries: self.cache.len() + usize::from(self.ledger.is_some()),
        }
    }

    pub fn snapshot(&mut self) -> TaskBrainSnapshot {
        let Scan {
            mut items,
            mut warnings,
        } = self.scan();
        for item in &mut items {
            attach(item, &self.checkpoints);
        }
        items.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        let approvals: Vec<TaskItem> = items.iter().filter(|i| awaiting(i)).cloned().collect();
        let l0 = items.iter().filter(|i| i.privacy_tier == PrivacyTier::L0);
        let stats = TaskBrainStats::tally(&items, approvals.len(), l0.count());
        TaskBrainSnapshot {
            generated_at_ms: now_ms(),
            radar: self.radar(&mut warnings),
            items,
            approvals,
            stats,
            warnings,
        }
    }

    pub fn submit_intake(&self, submission: IntakeSubmission) -> Result<IntakeReceipt, String> {
        let text = submission.text.trim();
        if text.is_empty() || text.len() > INTAKE_MAX_BYTES {
            return Err("intake text must be between 1 byte and 32 KiB".into());
        }
        let given = clip(submission.title.as_deref().unwrap_or_default(), TITLE_MAX);
        let title = if given.is_empty() {
            clip(text.lines().next().unwrap_or(text), 80)
        } else {
            given
        };
        let mut check = classify_privacy(&format!("{title}\n{text}"));
        let id = new_id()?;
        if check.blocked {
            return Ok(IntakeReceipt {
                id,
                tier: PrivacyTier::L0,
                blocked: true,
                queue: "private-blocked".into(),
                reasons: check.reasons,
            });
        }
        let hint = text.to_ascii_lowercase();
        let domain = submission
            .domain
            .unwrap_or_else(|| infer_domain(&hint, false));
        if domain == Domain::Life
            || infer_domain(&hint, false) == Domain::Life
            || submission.kind.trim().eq_ignore_ascii_case("life")
        {
            check.tier = PrivacyTier::L0Personal;
        }
        let queue = match submission.target_queue {
            _ if check.tier.blocks_ai() => IntakeTargetQueue::Life,
            IntakeTargetQueue::Auto if domain == Domain::Code => IntakeTargetQueue::Ai,
            IntakeTargetQueue::Auto => IntakeTargetQueue::Life,
            chosen => chosen,
        };
        let kind_raw = submission.kind.trim().to_ascii_lowercase();
        let kind = if kind_raw.is_empty() {
            "note".to_string()
        } else if matches!(kind_raw.as_str(), "note" | "voice" | "task" | "life") {
            kind_raw
        } else {
            return Err("intake kind must be note, voice, task, or life".into());
        };
        let record = IntakeRecord {
            id,
            title,
            text: text.to_string(),
            kind,
            domain,
            target_queue: queue,
            tier: check.tier,
            created_at_ms: now_ms(),
            parent_id: None,
        };
        self.write_intake(&record)?;
        Ok(IntakeReceipt {
            id: record.id,
            tier: record.tier,
            blocked: false,
            queue: queue.as_str().into(),
            reasons: check.reasons,
        })
    }

    /// Check off a human task locally. Never executes an approval or edits its source.
    pub fn check_off(&mut self, task_id: &str) -> Result<(), String> {
        let item = self.find(task_id)?;
        if item.privacy_tier == PrivacyTier::L0Secret
            || item.executor != Executor::Human
            || item.approval_kind.is_some()
            || !item.context_bundle.gates.is_empty()
        {
            return Err("not a human checklist item".into());
        }
        self.update_checkpoint(task_id, |cp| {
            cp.phase = "done".into();
            cp.last_action = Some("checkoff".into());
        })?;
        Ok(())
    }

    /// Records a human decision. Nothing is sent anywhere: approval only stages execution.
    pub fn record_approval(
        &mut self,
        task_id: &str,
        decision: ApprovalDecision,
        device: &str,
    ) -> Result<ApprovalReceipt, String> {
        let item = self.find(task_id)?;
        let device = one_line(device, 64);
        let note = decision.note().map(scrub_note);
        let cp = self.update_checkpoint(&item.id, |cp| {
            cp.phase = decision.phase().into();
            cp.decision = Some(decision.kind().into());
            cp.human_approved = matches!(decision, ApprovalDecision::Approve { .. });
            cp.last_action = Some("approval".into());
            cp.device = Some(device.clone());
            cp.note = note;
        })?;
        let (at, task, kind) = (cp.updated_at_ms, one_line(&item.id, 200), decision.kind());
        self.append_audit(&format!(
            "{at}\tdevice={device}\ttask={task}\tdecision={kind}\n"
        ))?;
        Ok(ApprovalReceipt {
            task_id: item.id,
            decision: kind.into(),
            phase: cp.phase,
            human_approved: cp.human_approved,
            external_send_performed: false,
            updated_at_ms: cp.updated_at_ms,
        })
    }

    pub fn port_to_ai(
        &mut self,
        task_id: &str,
        launcher: &dyn AiLauncher,
    ) -> Result<AiLaunchResult, String> {
        self.launch(task_id, launcher, false)
    }

    pub fn resume_task(
        &mut self,
        task_id: &str,
        launcher: &dyn AiLauncher,
    ) -> Result<AiLaunchResult, String> {
        self.launch(task_id, launcher, true)
    }

    /// Writes one linked intake child per subtask and marks the parent `split`.
    pub fn split_task(
        &mut self,
        task_id: &str,
        subtasks: Vec<String>,
    ) -> Result<Vec<String>, String> {
        let parent = self.find(task_id)?;
        if parent.privacy_tier.blocks_ai() {
            return Err("private tasks cannot be split into AI tasks".into());
        }
        let titles: Vec<String> = subtasks.iter().map(|s| clip(s, TITLE_MAX)).collect();
        if titles.is_empty() || titles.len() > MAX_SUBTASKS || titles.iter().any(String::is_empty) {
            return Err(format!("give 1 to {MAX_SUBTASKS} non-empty subtasks"));
        }
        let tiers: Vec<PrivacyTier> = titles.iter().map(|t| classify_privacy(t).tier).collect();
        if tiers.iter().any(|tier| tier.blocks_ai())
            || titles
                .iter()
                .any(|title| infer_domain(&title.to_ascii_lowercase(), false) == Domain::Life)
        {
            return Err("a subtask looks private (L0); split it on the desk by hand".into());
        }
        let queue = match parent.executor {
            Executor::AiReady | Executor::AiRunning => IntakeTargetQueue::Ai,
            _ => IntakeTargetQueue::Life,
        };
        let mut ids = Vec::with_capacity(titles.len());
        for (title, tier) in titles.into_iter().zip(tiers) {
            let record = IntakeRecord {
                id: new_id()?,
                text: title.clone(),
                title,
                kind: "task".into(),
                domain: parent.domain,
                target_queue: queue,
                tier,
                created_at_ms: now_ms(),
                parent_id: Some(parent.id.clone()),
            };
            self.write_intake(&record)?;
            ids.push(format!("intake:{}", record.id));
        }
        self.update_checkpoint(&parent.id, |cp| {
            cp.phase = "split".into();
            cp.last_action = Some("split".into());
            cp.child_ids = Some(ids.clone());
        })?;
        Ok(ids)
    }

    fn launch(
        &mut self,
        task_id: &str,
        launcher: &dyn AiLauncher,
        resume: bool,
    ) -> Result<AiLaunchResult, String> {
        let item = self.find(task_id)?;
        if item.privacy_tier.blocks_ai() {
            return Err("L0 (private) tasks never go to AI".into());
        }
        let previous = item.checkpoint.and_then(|cp| cp.conversation_id);
        if resume && previous.is_none() {
            return Err("this task has no AI conversation to resume".into());
        }
        let prompt = build_prompt(&item.title, &item.context_bundle, resume);
        if classify_privacy(&prompt).tier.blocks_ai() {
            return Err("the prompt for this task looks private (L0); nothing was sent".into());
        }
        let req = AiLaunchRequest {
            task_id: item.id.clone(),
            title: item.title,
            prompt,
            tags: vec!["task-brain".into()],
            model: "flash".into(),
            project_id: None,
            resume_conversation_id: previous.clone().filter(|_| resume),
            repo: item.repo,
            role: if item.domain == Domain::Code {
                "implement"
            } else {
                "draft"
            }
            .into(),
        };
        let result = launcher.launch(&req)?;
        self.update_checkpoint(&item.id, |cp| {
            cp.phase = PHASE_AI_RUNNING.into();
            cp.last_action = Some(if resume { "resume" } else { "port-to-ai" }.into());
            cp.conversation_id = result.conversation_id.clone().or(previous);
            cp.worker_job_id = result.worker_job_id.clone().or(cp.worker_job_id.take());
        })?;
        Ok(result)
    }

    fn find(&mut self, task_id: &str) -> Result<TaskItem, String> {
        let found = self.scan().items.into_iter().find(|i| i.id == task_id);
        let mut item = found.ok_or_else(|| format!("no task named {task_id}"))?;
        attach(&mut item, &self.checkpoints);
        Ok(item)
    }

    fn scan(&mut self) -> Scan {
        self.generation += 1;
        let mut scan = Scan {
            items: Vec::new(),
            warnings: self.load_warnings.clone(),
        };
        for (home, dir, kind) in self.sources() {
            self.scan_dir(&home, &dir, kind, &mut scan);
        }
        let generation = self.generation;
        self.cache.retain(|_, c| c.generation == generation);
        let mut seen = HashSet::new();
        scan.items.retain(|i| seen.insert(i.id.clone()));
        scan
    }

    /// (folder the operator chose, folder to list, what it holds).
    fn sources(&self) -> Vec<(PathBuf, PathBuf, Kind)> {
        let mut out = Vec::new();
        if let Some(hub) = &self.cfg.docs_hub_dir {
            for kind in [Kind::Desk, Kind::Remote, Kind::Overnight] {
                out.push((hub.clone(), hub.join(kind.folder()), kind));
            }
            out.push((hub.clone(), hub.join("docs/handoffs"), Kind::Spinoff));
        }
        for dir in &self.cfg.spinoff_dirs {
            out.push((dir.clone(), dir.clone(), Kind::Spinoff));
        }
        if let Some(dir) = &self.cfg.paper_intake_staging_dir {
            out.push((dir.clone(), dir.clone(), Kind::Staging));
        }
        if let Some(dir) = &self.cfg.paper_intake_checkoffs_dir {
            out.push((dir.clone(), dir.clone(), Kind::Checkoff));
        }
        let brain = self.cfg.data_dir.join(BRAIN_DIR);
        out.push((brain.clone(), brain.join(INTAKE_DIR), Kind::Intake));
        out
    }

    fn scan_dir(&mut self, home: &Path, dir: &Path, kind: Kind, scan: &mut Scan) {
        let label = kind.label();
        if !reach::stays_here(home, dir) {
            scan.warnings.push(format!(
                "{label}: skipped, the folder leads off this computer"
            ));
            return;
        }
        match fs::symlink_metadata(dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return scan
                    .warnings
                    .push(format!("{label}: skipped, not a plain folder"))
            }
            Err(_) => return,
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        // `DirEntry::metadata` does not follow links, so links and junctions are never `is_file`.
        let mut files: Vec<(String, fs::Metadata)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry
                    .file_name()
                    .into_string()
                    .ok()
                    .filter(|n| kind.wants(n))?;
                let meta = entry.metadata().ok()?;
                meta.is_file().then_some((name, meta))
            })
            .collect();
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        if files.len() > MAX_FILES_PER_DIR {
            scan.warnings.push(format!(
                "{label}: read only the first {MAX_FILES_PER_DIR} files"
            ));
            files.truncate(MAX_FILES_PER_DIR);
        }
        for (name, meta) in files {
            self.load_file(dir.join(&name), &name, &meta, kind, scan);
        }
    }

    fn load_file(
        &mut self,
        path: PathBuf,
        name: &str,
        meta: &fs::Metadata,
        kind: Kind,
        scan: &mut Scan,
    ) {
        let stamp = stamp_of(meta);
        let generation = self.generation;
        if let Some(hit) = self.cache.get_mut(&path).filter(|c| c.stamp == stamp) {
            hit.generation = generation;
            self.hits += 1;
            return scan.push(hit);
        }
        self.misses += 1;
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        let parsed = match read_capped(&path, TASK_MAX_BYTES) {
            Some(text) => kind.parse(stem, &text),
            None => Err(format!(
                "{}: skipped {name}, over 256 KiB or unreadable",
                kind.label()
            )),
        };
        let (mut item, warning) = match parsed {
            Ok(item) => (item, None),
            Err(warning) => (None, Some(warning)),
        };
        if let Some(item) = &mut item {
            item.context_bundle.source_path = Some(format!("{}/{name}", kind.folder()));
            if item.updated_at_ms == 0 {
                item.updated_at_ms = stamp.0;
            }
        }
        let entry = Cached {
            stamp,
            generation,
            item,
            warning,
        };
        scan.push(&entry);
        self.cache.insert(path, entry);
    }

    fn radar(&mut self, warnings: &mut Vec<String>) -> CashRadarSnapshot {
        self.refresh_ledger(warnings);
        let today = self.cfg.today_ymd.clone().unwrap_or_else(today_utc);
        let revenue = self.cfg.data_dir.join(BRAIN_DIR).join("revenue.json");
        let ledger_stamp = self.ledger.as_ref().map(|(s, _)| *s);
        let rev_stamp = fs::symlink_metadata(&revenue)
            .ok()
            .filter(fs::Metadata::is_file)
            .map(|m| stamp_of(&m));
        if let Some((ls, rs, td, cached)) = &self.radar_cache {
            if *ls == ledger_stamp && *rs == rev_stamp && *td == today {
                return cached.clone();
            }
        }
        let text = self.ledger.as_ref().map_or("", |(_, text)| text.as_str());
        let parsed = parse_pipeline_ledger(text, &today, Some(&revenue));
        self.radar_cache = Some((ledger_stamp, rev_stamp, today, parsed.clone()));
        parsed
    }

    fn refresh_ledger(&mut self, warnings: &mut Vec<String>) {
        let Some(hub) = &self.cfg.docs_hub_dir else {
            self.ledger = None;
            return;
        };
        let path = hub.join("pipeline-ledger.md");
        let meta = reach::stays_here(hub, &path)
            .then(|| fs::symlink_metadata(&path).ok())
            .flatten()
            .filter(fs::Metadata::is_file);
        let Some(meta) = meta else {
            self.ledger = None;
            return;
        };
        let stamp = stamp_of(&meta);
        if self.ledger.as_ref().is_some_and(|(s, _)| *s == stamp) {
            self.hits += 1;
            return;
        }
        self.misses += 1;
        self.ledger = read_capped(&path, LEDGER_MAX_BYTES).map(|text| (stamp, text));
        if self.ledger.is_none() {
            warnings.push("pipeline-ledger.md: skipped, over 512 KiB or unreadable".into());
        }
    }

    fn brain_dir(&self, sub: Option<&str>) -> Result<PathBuf, String> {
        let dir = self.cfg.data_dir.join(BRAIN_DIR);
        make_user_only_dir(&dir)?;
        let Some(sub) = sub else {
            return Ok(dir);
        };
        let dir = dir.join(sub);
        make_user_only_dir(&dir)?;
        Ok(dir)
    }

    fn write_intake(&self, record: &IntakeRecord) -> Result<(), String> {
        let dir = self.brain_dir(Some(INTAKE_DIR))?;
        let json = serde_json::to_vec_pretty(record).map_err(|e| e.to_string())?;
        write_private(&dir.join(format!("{}.json", record.id)), &json)
    }

    /// Applies `change`, then saves every checkpoint atomically; restores the old one on failure.
    fn update_checkpoint(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut CheckpointState),
    ) -> Result<CheckpointState, String> {
        let before = self.checkpoints.get(id).cloned();
        let cp = self.checkpoints.entry(id.to_string()).or_default();
        change(cp);
        cp.updated_at_ms = now_ms();
        let after = cp.clone();
        let saved = self.brain_dir(None).and_then(|dir| {
            let json = serde_json::to_vec_pretty(&self.checkpoints).map_err(|e| e.to_string())?;
            write_private(&dir.join(CHECKPOINTS_FILE), &json)
        });
        if let Err(e) = saved {
            match before {
                Some(cp) => self.checkpoints.insert(id.to_string(), cp),
                None => self.checkpoints.remove(id),
            };
            return Err(e);
        }
        Ok(after)
    }

    fn append_audit(&self, line: &str) -> Result<(), String> {
        let path = self.brain_dir(None)?.join(APPROVALS_LOG);
        let mut opts = fs::OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut file = opts
            .open(&path)
            .map_err(|e| format!("cannot open approvals.log: {e}"))?;
        file.write_all(line.as_bytes())
            .map_err(|e| format!("cannot write approvals.log: {e}"))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Desk,
    Remote,
    Overnight,
    Spinoff,
    Staging,
    Checkoff,
    Intake,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Self::Desk => "docs-hub desk",
            Self::Remote => "docs-hub remote",
            Self::Overnight => "docs-hub overnight",
            Self::Spinoff => "spinoff briefs",
            Self::Staging => "paper-intake staging",
            Self::Checkoff => "paper-intake checkoffs",
            Self::Intake => "mobile intake",
        }
    }

    fn folder(self) -> &'static str {
        match self {
            Self::Desk => "desk",
            Self::Remote => "remote",
            Self::Overnight => "overnight",
            Self::Spinoff => "handoffs",
            Self::Staging => "staging",
            Self::Checkoff => "checkoffs",
            Self::Intake => "intake",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Self::Spinoff => "spinoff",
            Self::Checkoff => "checkoff",
            other => other.folder(),
        }
    }

    fn source(self) -> TaskSource {
        match self {
            Self::Desk => TaskSource::DocsHubDesk,
            Self::Remote => TaskSource::DocsHubRemote,
            Self::Overnight => TaskSource::DocsHubOvernight,
            Self::Spinoff => TaskSource::SpinoffMd,
            Self::Staging => TaskSource::PaperIntakeStaging,
            Self::Checkoff => TaskSource::PaperIntakeCheckoff,
            Self::Intake => TaskSource::MobileIntake,
        }
    }

    fn wants(self, name: &str) -> bool {
        match self {
            _ if name.starts_with('.') => false,
            Self::Spinoff => name.starts_with("spinoff-") && name.ends_with(".md"),
            _ => name.ends_with(".json"),
        }
    }

    /// `Ok(None)` for a file that is valid but not an open task.
    fn parse(self, stem: &str, text: &str) -> Result<Option<TaskItem>, String> {
        match self {
            Self::Spinoff => parse_spinoff(stem, text),
            Self::Staging | Self::Checkoff => parse_paper(self, stem, text),
            Self::Intake => parse_intake(stem, text),
            _ => parse_hub(self, stem, text),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct HubTask {
    mention_count: u32,
    ai_prep: Option<String>,
    #[serde(alias = "privacyTier", alias = "tier")]
    privacy_tier: Option<String>,
    id: String,
    title: String,
    status: String,
    priority: Option<String>,
    pillar: Option<String>,
    block: Option<String>,
    order: Option<i64>,
    repo: Option<String>,
    branch: Option<String>,
    gates: Vec<String>,
    est_min: Option<u32>,
    graph_node: Option<String>,
    summary: Option<String>,
    notes: Option<String>,
    goal: Option<String>,
    done_when: Option<String>,
    options: Option<BTreeMap<String, Value>>,
    default_choice: Option<String>,
    blast_radius: Option<String>,
    due_date: Option<String>,
}

fn parse_hub(kind: Kind, stem: &str, text: &str) -> Result<Option<TaskItem>, String> {
    let t: HubTask = serde_json::from_str(text).map_err(|e| bad_json(kind, stem, &e))?;
    if is_closed(&t.status) {
        return Ok(None);
    }
    let id = non_empty(&t.id).unwrap_or(stem);
    let title = non_empty(&t.title).unwrap_or(id);
    let mut item = base_item(kind, id, title, text);
    item.mention_count = t.mention_count;
    item.ai_prep = t.ai_prep.map(|s| clip(&s, TEXT_MAX));
    match t.privacy_tier.as_deref() {
        Some("L0" | "L0Secret") => item.privacy_tier = PrivacyTier::L0Secret,
        Some("L0Personal") => item.privacy_tier = item.privacy_tier.min(PrivacyTier::L0Personal),
        _ => {}
    }
    let extra = [&t.notes, &t.summary, &t.block].map(or_empty).join(" ");
    let hint = format!("{title} {extra}").to_ascii_lowercase();
    let choice = t.options.is_some() || t.default_choice.is_some();
    item.approval_kind = match kind {
        Kind::Overnight => None,
        Kind::Remote if choice => Some(ApprovalKind::LedgerChoice),
        _ => infer_approval(&hint, &t.gates),
    };
    (item.domain, item.executor) = match (kind, item.approval_kind) {
        (Kind::Overnight, _) => (Domain::Code, Executor::AiReady),
        (_, Some(_)) => (
            infer_domain(&hint, t.repo.is_some()),
            Executor::BlockedHuman,
        ),
        _ => (infer_domain(&hint, t.repo.is_some()), Executor::Human),
    };
    if let Some(status) = non_empty(&t.status) {
        item.status = status.to_string();
    }
    item.priority = t
        .priority
        .or_else(|| t.pillar.clone().filter(|p| is_priority(p)));
    item.order = t.order.unwrap_or(DEFAULT_ORDER);
    item.repo = t.repo.clone();
    item.due_date = t.due_date;
    item.context_bundle = ContextBundle {
        repo: t.repo,
        branch: t.branch,
        pillar: t.pillar,
        block: t.block,
        gates: t.gates,
        est_min: t.est_min,
        graph_node: t.graph_node,
        summary: t.summary.map(|s| clip(&s, TEXT_MAX)),
        notes: t.notes.map(|s| clip(&s, TEXT_MAX)),
        goal: t.goal.map(|s| clip(&s, TEXT_MAX)),
        done_when: t.done_when.map(|s| clip(&s, TEXT_MAX)),
        options: t.options.map(|o| {
            o.into_iter()
                .map(|(k, v)| (clip(&k, 64), clip(&value_text(v), TEXT_MAX)))
                .collect()
        }),
        default_choice: t.default_choice,
        blast_radius: t.blast_radius,
        ..ContextBundle::default()
    };
    Ok(Some(item))
}

fn parse_spinoff(stem: &str, text: &str) -> Result<Option<TaskItem>, String> {
    let fm = parse_front_matter(text)
        .ok_or_else(|| format!("spinoff briefs: skipped {stem}.md, no front matter"))?;
    let get = |key: &str| fm.get(key).map(|v| v.trim()).filter(|v| !v.is_empty());
    if get("status").is_some_and(is_closed) {
        return Ok(None);
    }
    let title = get("goal").or_else(|| get("title")).unwrap_or(stem);
    let mut item = base_item(Kind::Spinoff, stem, title, text);
    let owned = |key: &str| get(key).map(str::to_string);
    if get("queue") == Some("overnight") {
        (item.domain, item.executor) = (Domain::Code, Executor::AiReady);
    } else {
        item.domain = infer_domain(&title.to_ascii_lowercase(), get("repo").is_some());
    }
    item.priority = get("priority")
        .filter(|p| is_priority(p))
        .map(str::to_string);
    item.repo = owned("repo");
    item.context_bundle = ContextBundle {
        repo: owned("repo"),
        branch: owned("branch"),
        goal: owned("goal"),
        done_when: owned("done_when"),
        ..ContextBundle::default()
    };
    Ok(Some(item))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct PaperNote {
    id: String,
    tier: String,
    status: String,
    title: String,
    text: String,
    suggested_mode: Option<String>,
    suggested_pillar: Option<String>,
    suggested_block: Option<String>,
    target_mode: String,
    target_id: String,
    action: String,
    evidence: Option<String>,
}

/// Paper-intake staging notes and checkoffs. A note marked L0, or whose id is not its file name,
/// is refused outright.
fn parse_paper(kind: Kind, stem: &str, text: &str) -> Result<Option<TaskItem>, String> {
    let n: PaperNote = serde_json::from_str(text).map_err(|e| bad_json(kind, stem, &e))?;
    if matches!(
        n.tier.trim().to_ascii_lowercase().as_str(),
        "l0" | "l0secret"
    ) || n.id != stem
    {
        return Err(format!(
            "{}: skipped a note marked L0 or misnamed",
            kind.label()
        ));
    }
    if is_closed(&n.status) {
        return Ok(None);
    }
    let mut item = if kind == Kind::Checkoff {
        let action = non_empty(&n.action).unwrap_or("done");
        let title = format!("Check off {}:{} as {action}", n.target_mode, n.target_id);
        let mut item = base_item(kind, &n.id, &title, text);
        item.approval_kind = Some(ApprovalKind::Checkoff);
        item.executor = Executor::BlockedHuman;
        item.context_bundle.graph_node = Some(format!("{}:{}", n.target_mode, n.target_id));
        item.context_bundle.summary = n.evidence.map(|e| clip(&e, TEXT_MAX));
        item
    } else {
        let fallback = clip(&n.text, 80);
        let mut item = base_item(kind, &n.id, non_empty(&n.title).unwrap_or(&fallback), text);
        let hint = format!("{} {} {}", n.title, n.text, or_empty(&n.suggested_block));
        if n.suggested_mode.as_deref() == Some("overnight") {
            (item.domain, item.executor) = (Domain::Code, Executor::AiReady);
        } else {
            item.domain = infer_domain(&hint.to_ascii_lowercase(), false);
        }
        item.context_bundle.pillar = n.suggested_pillar;
        item.context_bundle.block = n.suggested_block;
        item.context_bundle.summary = Some(clip(&n.text, TEXT_MAX));
        item
    };
    let declared = if n.tier.trim().eq_ignore_ascii_case("l0personal") {
        PrivacyTier::L0Personal
    } else if n.tier.trim().eq_ignore_ascii_case("l1") {
        PrivacyTier::L1
    } else {
        PrivacyTier::L2
    };
    item.privacy_tier = item.privacy_tier.min(declared);
    if let Some(status) = non_empty(&n.status) {
        item.status = status.to_string();
    }
    Ok(Some(item))
}

fn parse_intake(stem: &str, text: &str) -> Result<Option<TaskItem>, String> {
    let r: IntakeRecord =
        serde_json::from_str(text).map_err(|e| bad_json(Kind::Intake, stem, &e))?;
    if r.tier == PrivacyTier::L0 || r.id != stem {
        return Err("mobile intake: skipped a file marked L0 or misnamed".into());
    }
    let mut item = base_item(Kind::Intake, &r.id, &r.title, text);
    item.privacy_tier = item.privacy_tier.min(r.tier);
    item.domain = r.domain;
    item.executor = match r.target_queue {
        IntakeTargetQueue::Ai => Executor::AiReady,
        IntakeTargetQueue::Auto if r.domain == Domain::Code => Executor::AiReady,
        _ => Executor::Human,
    };
    item.updated_at_ms = r.created_at_ms;
    item.context_bundle.parent_id = r.parent_id;
    item.context_bundle.summary = (r.text != r.title).then(|| clip(&r.text, TEXT_MAX));
    item.context_bundle.notes = Some(format!("{} via mobile intake", r.kind));
    Ok(Some(item))
}

/// The tier comes from the whole raw file, so a secret anywhere in it makes the item L0.
fn base_item(kind: Kind, id: &str, title: &str, raw: &str) -> TaskItem {
    TaskItem {
        mention_count: 0,
        ai_prep: None,
        id: format!("{}:{id}", kind.prefix()),
        title: clip(title, TITLE_MAX),
        domain: Domain::Ops,
        executor: Executor::Human,
        privacy_tier: classify_privacy(raw).tier,
        status: "open".into(),
        priority: None,
        order: DEFAULT_ORDER,
        repo: None,
        source: kind.source(),
        context_bundle: ContextBundle::default(),
        checkpoint: None,
        updated_at_ms: 0,
        due_date: None,
        approval_kind: None,
    }
}

fn infer_domain(hint: &str, has_repo: bool) -> Domain {
    let has = |words: &[&str]| words.iter().any(|w| hint.contains(w));
    if has(OUTREACH_HINTS) {
        Domain::Outreach
    } else if has(LIFE_HINTS) {
        Domain::Life
    } else if has_repo {
        Domain::Code
    } else {
        Domain::Ops
    }
}

fn infer_approval(hint: &str, gates: &[String]) -> Option<ApprovalKind> {
    let has = |words: &[&str]| words.iter().any(|w| hint.contains(w));
    let tier2_gate = gates
        .iter()
        .any(|g| g.to_ascii_lowercase().starts_with("tier2"));
    if has(&["email", "outreach"]) && has(&["draft", "send", "reply"]) {
        Some(ApprovalKind::EmailDraft)
    } else if has(&["social post", "tweet", "linkedin post"]) {
        Some(ApprovalKind::SocialPost)
    } else if tier2_gate || has(&["tier-2", "tier2", "prod deploy"]) {
        Some(ApprovalKind::Tier2Deploy)
    } else if has(&["admin packet", "paperwork"]) {
        Some(ApprovalKind::AdminPacket)
    } else {
        None
    }
}

/// What the AI sees: the task's curated context and house rules, never its source path.
fn build_prompt(title: &str, b: &ContextBundle, resume: bool) -> String {
    let mut lines = vec![format!("Task: {title}")];
    let fields = [
        ("Repository", &b.repo),
        ("Branch", &b.branch),
        ("Pillar", &b.pillar),
        ("Goal", &b.goal),
        ("Done when", &b.done_when),
        ("Summary", &b.summary),
        ("Notes", &b.notes),
        ("Parent task", &b.parent_id),
    ];
    for (label, value) in fields {
        if let Some(value) = value {
            lines.push(format!("{label}: {}", clip(value, TEXT_MAX)));
        }
    }
    if !b.gates.is_empty() {
        lines.push(format!("Human gates: {}", b.gates.join(", ")));
    }
    lines.push(
        "Rules: work locally; do not send email, publish, deploy or spend money; \
         stop and ask a human at every gate."
            .into(),
    );
    if resume {
        lines.push("Resume the earlier conversation for this task from where it stopped.".into());
    }
    lines.join("\n")
}

fn attach(item: &mut TaskItem, checkpoints: &BTreeMap<String, CheckpointState>) {
    if item.domain == Domain::Life && item.privacy_tier == PrivacyTier::L2 {
        item.privacy_tier = PrivacyTier::L0Personal;
    }
    if let Some(cp) = checkpoints.get(&item.id) {
        if cp.phase == "done" {
            item.status = "done".into();
        }
        if cp.phase == PHASE_AI_RUNNING {
            item.executor = Executor::AiRunning;
        }
        item.checkpoint = Some(cp.clone());
    }
    if item.privacy_tier.blocks_ai() {
        item.ai_prep = None;
        if matches!(item.executor, Executor::AiReady | Executor::AiRunning) {
            item.executor = Executor::Human;
        }
    }
}

fn awaiting(item: &TaskItem) -> bool {
    let phase = item.checkpoint.as_ref().map_or("", |cp| cp.phase.as_str());
    let decided = phase == PHASE_APPROVED || phase == PHASE_REJECTED;
    item.approval_kind.is_some() && !decided && !is_closed(&item.status)
}

/// An operator note as kept in a checkpoint: L0 spans redacted. It never reaches the audit log.
fn scrub_note(note: &str) -> String {
    let note = clip(note, TEXT_MAX);
    classify_privacy(&note).redacted_text.unwrap_or(note)
}

/// A plain file (not a link) of at most `max` bytes, as text.
fn read_capped(path: &Path, max: u64) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max {
        return None;
    }
    let mut text = String::new();
    let file = fs::File::open(path).ok()?;
    file.take(max + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= max).then_some(text)
}

fn stamp_of(meta: &fs::Metadata) -> Stamp {
    (meta.modified().map_or(0, ms_since_epoch), meta.len())
}

fn ms_since_epoch(time: SystemTime) -> i64 {
    let since = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

fn now_ms() -> i64 {
    ms_since_epoch(SystemTime::now())
}

fn new_id() -> Result<String, String> {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers: {e}"))?;
    Ok(format!("{}-{:08x}", now_ms(), u32::from_be_bytes(bytes)))
}

/// Today in UTC as `YYYY-MM-DD` (Howard Hinnant's `civil_from_days`).
fn today_utc() -> String {
    let z = now_ms().div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn bad_json(kind: Kind, stem: &str, err: &serde_json::Error) -> String {
    format!(
        "{}: skipped {stem}, not valid JSON (line {})",
        kind.label(),
        err.line()
    )
}

fn is_closed(status: &str) -> bool {
    CLOSED.iter().any(|c| status.trim().eq_ignore_ascii_case(c))
}

fn is_priority(p: &str) -> bool {
    matches!(p, "P0" | "P1" | "P2" | "P3")
}

fn non_empty(s: &str) -> Option<&str> {
    let s = s.trim();
    (!s.is_empty()).then_some(s)
}

fn or_empty(s: &Option<String>) -> &str {
    s.as_deref().unwrap_or_default()
}

fn value_text(v: Value) -> String {
    match v {
        Value::String(s) => s,
        other => other.to_string(),
    }
}

fn clip(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

/// `text` without control characters (so no line or field breaks), clipped.
fn one_line(text: &str, max_chars: usize) -> String {
    let clean: String = text.chars().filter(|c| !c.is_control()).collect();
    clip(&clean, max_chars)
}
