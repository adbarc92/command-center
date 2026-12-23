//! Task Brain wire types, mirrored field-for-field by `src/remote/tasks/types.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::privacy::{classify_privacy, PrivacyTier};
use super::radar::{CashRadarSnapshot, PipelineCounts};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Domain {
    Life,
    Ops,
    Code,
    Outreach,
}

/// Who moves the task forward next.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Executor {
    Human,
    AiReady,
    AiRunning,
    BlockedHuman,
}

/// Which card the Approval Swipe Deck shows for the task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalKind {
    EmailDraft,
    SocialPost,
    Tier2Deploy,
    AdminPacket,
    LedgerChoice,
    Checkoff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskSource {
    DocsHubDesk,
    DocsHubRemote,
    DocsHubOvernight,
    SpinoffMd,
    PaperIntakeStaging,
    PaperIntakeCheckoff,
    MobileIntake,
}

/// What an executor (human or AI) needs to pick the task up without re-reading its source.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ContextBundle {
    pub source_path: Option<String>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub pillar: Option<String>,
    pub block: Option<String>,
    pub gates: Vec<String>,
    pub est_min: Option<u32>,
    pub graph_node: Option<String>,
    pub parent_id: Option<String>,
    pub summary: Option<String>,
    pub notes: Option<String>,
    pub goal: Option<String>,
    pub done_when: Option<String>,
    pub options: Option<BTreeMap<String, String>>,
    pub default_choice: Option<String>,
    pub blast_radius: Option<String>,
    /// True when sensitive context was trimmed before the bundle left the desk.
    pub redacted: bool,
}

/// Where a task stands between sessions and devices.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CheckpointState {
    /// e.g. `approved-pending-execution`, `deferred`, `rejected`, `ai-running`, `split`.
    pub phase: String,
    pub last_action: Option<String>,
    pub updated_at_ms: i64,
    pub human_approved: bool,
    pub device: Option<String>,
    pub conversation_id: Option<String>,
    pub worker_job_id: Option<String>,
    pub decision: Option<String>,
    pub note: Option<String>,
    pub child_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    #[serde(default, rename = "mention_count")]
    pub mention_count: u32,
    #[serde(default, rename = "ai_prep", skip_serializing_if = "Option::is_none")]
    pub ai_prep: Option<String>,
    pub id: String,
    pub title: String,
    pub domain: Domain,
    pub executor: Executor,
    pub privacy_tier: PrivacyTier,
    pub status: String,
    pub priority: Option<String>,
    pub order: i64,
    pub repo: Option<String>,
    pub source: TaskSource,
    pub context_bundle: ContextBundle,
    pub checkpoint: Option<CheckpointState>,
    pub updated_at_ms: i64,
    pub due_date: Option<String>,
    pub approval_kind: Option<ApprovalKind>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBrainStats {
    pub total: usize,
    pub ai_ready: usize,
    pub human: usize,
    pub blocked_human: usize,
    pub ai_running: usize,
    pub approvals_pending: usize,
    /// L0 items kept on the desk; their titles never reach the phone.
    pub l0_redacted_count: usize,
}

impl TaskBrainStats {
    pub fn tally(items: &[TaskItem], approvals_pending: usize, l0_redacted_count: usize) -> Self {
        let count = |executor: Executor| items.iter().filter(|i| i.executor == executor).count();
        Self {
            total: items.len(),
            ai_ready: count(Executor::AiReady),
            human: count(Executor::Human),
            blocked_human: count(Executor::BlockedHuman),
            ai_running: count(Executor::AiRunning),
            approvals_pending,
            l0_redacted_count,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBrainSnapshot {
    pub generated_at_ms: i64,
    pub items: Vec<TaskItem>,
    pub approvals: Vec<TaskItem>,
    pub radar: CashRadarSnapshot,
    pub stats: TaskBrainStats,
    pub warnings: Vec<String>,
}

impl TaskBrainSnapshot {
    /// The authenticated phone sees personal tasks. Remove secrets and recount what is left,
    /// and the L0 count kept so the phone can say how many stayed on the desk.
    pub fn for_remote(&self) -> Self {
        let shareable = |list: &[TaskItem]| -> Vec<TaskItem> {
            list.iter()
                .filter(|i| i.privacy_tier != PrivacyTier::L0Secret)
                .map(|i| {
                    let mut item = i.clone();
                    if let Some(cp) = item.checkpoint.as_mut() {
                        cp.note = None;
                    }
                    item
                })
                .collect()
        };
        let items = shareable(&self.items);
        let approvals = shareable(&self.approvals);
        let stripped = self.items.len() - items.len();
        let is_l0 = |text: &str| classify_privacy(text).blocked;
        let opt_clean = |opt: &Option<String>| opt.clone().filter(|s| !is_l0(s));
        let threads: Vec<_> = self
            .radar
            .threads
            .iter()
            .filter(|t| {
                !is_l0(&format!(
                    "{}\n{}\n{}\n{}",
                    t.pillar,
                    t.target,
                    t.contact.as_deref().unwrap_or(""),
                    t.stage
                ))
            })
            .cloned()
            .collect();
        let kill_gates: Vec<_> = self
            .radar
            .kill_gates
            .iter()
            .filter(|g| {
                !is_l0(&format!(
                    "{}\n{}",
                    g.label,
                    g.pillar.as_deref().unwrap_or("")
                ))
            })
            .cloned()
            .collect();
        let counts = if threads.len() == self.radar.threads.len() {
            self.radar.counts
        } else {
            let mut c = PipelineCounts {
                drafts_ready: self.radar.counts.drafts_ready,
                ..PipelineCounts::default()
            };
            for t in &threads {
                let s = t.stage.to_ascii_lowercase();
                if t.opted_out {
                    c.opted_out += 1;
                } else if s.contains("sent") {
                    c.active_sent += 1;
                    if s.contains("awaiting") {
                        c.awaiting_reply += 1;
                    }
                } else if s.contains("queued") {
                    c.queued_batch += 1;
                }
            }
            c.follow_ups_due_now = kill_gates
                .iter()
                .filter(|g| g.days_remaining.is_some_and(|d| d <= 0))
                .count();
            c
        };
        let apps: Vec<_> = self
            .radar
            .revenue
            .apps
            .iter()
            .filter(|a| !is_l0(&a.name))
            .cloned()
            .collect();
        let revenue = super::radar::RevenueTelemetry {
            configured: self.radar.revenue.configured,
            mrr_cents: self.radar.revenue.mrr_cents,
            stripe_last30d_cents: self.radar.revenue.stripe_last30d_cents,
            source: opt_clean(&self.radar.revenue.source),
            stale: self.radar.revenue.stale,
            apps,
        };
        let radar = CashRadarSnapshot {
            target_summary: opt_clean(&self.radar.target_summary),
            last_updated: opt_clean(&self.radar.last_updated),
            threads,
            counts,
            kill_gates,
            revenue,
        };
        let warnings: Vec<_> = self
            .warnings
            .iter()
            .filter(|w| !is_l0(w))
            .cloned()
            .collect();
        let l0 = self.stats.l0_redacted_count.max(stripped);
        Self {
            generated_at_ms: self.generated_at_ms,
            stats: TaskBrainStats::tally(&items, approvals.len(), l0),
            items,
            approvals,
            radar,
            warnings,
        }
    }
}
