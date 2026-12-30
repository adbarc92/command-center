//! Admission limits are shared across regimes. Only the queue ordering changes.

use serde::{Deserialize, Serialize};

pub const MAX_ACTIVE_LEASES: usize = 5;
pub const MAX_PENDING_TIER2_DECISIONS: usize = 10;
pub const EXPEDITE_SLOTS: usize = 1;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OperatingRegime {
    #[default]
    Runway,
    Sovereign,
}

impl OperatingRegime {
    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "sovereign" => Self::Sovereign,
            _ => Self::Runway,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Runway => "runway",
            Self::Sovereign => "sovereign",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SubmissionKind {
    Tier1CodePr,
    ExecutionLease,
    Tier2OwnerDecision { expedite: bool },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum HumanQueueDisposition {
    NeverEntersHumanQueue,
    EntersTier2Queue,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionState {
    pub regime: OperatingRegime,
    pub active_leases: usize,
    pub pending_tier2_decisions: usize,
    pub active_expedite_decisions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdmissionDecision {
    AutoRouteCrossFamilyReview { human_queue: HumanQueueDisposition },
    Admitted,
    AdmittedExpedite,
    DeferredLeaseCap { active: usize, max: usize },
    DeferredTier2Cap { pending: usize, max: usize },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueuedJob {
    pub id: String,
    pub repo_key: String,
    pub cash_proximity_score: f64,
    pub directional_priority: f64,
    pub kind: SubmissionKind,
}

pub fn admit_submission(state: &AdmissionState, kind: &SubmissionKind) -> AdmissionDecision {
    use AdmissionDecision::*;
    match kind {
        SubmissionKind::Tier1CodePr => AutoRouteCrossFamilyReview {
            human_queue: HumanQueueDisposition::NeverEntersHumanQueue,
        },
        SubmissionKind::ExecutionLease if state.active_leases >= MAX_ACTIVE_LEASES => {
            DeferredLeaseCap {
                active: state.active_leases,
                max: MAX_ACTIVE_LEASES,
            }
        }
        SubmissionKind::ExecutionLease => Admitted,
        SubmissionKind::Tier2OwnerDecision { expedite } => {
            if state.pending_tier2_decisions < MAX_PENDING_TIER2_DECISIONS {
                Admitted
            } else if *expedite && state.active_expedite_decisions < EXPEDITE_SLOTS {
                AdmittedExpedite
            } else {
                DeferredTier2Cap {
                    pending: state.pending_tier2_decisions,
                    max: MAX_PENDING_TIER2_DECISIONS,
                }
            }
        }
    }
}

pub fn rank_admission_queue(regime: OperatingRegime, jobs: &[QueuedJob]) -> Vec<QueuedJob> {
    let mut ranked = jobs.to_vec();
    ranked.sort_by(|a, b| {
        let cash = match regime {
            OperatingRegime::Runway => b.cash_proximity_score.total_cmp(&a.cash_proximity_score),
            OperatingRegime::Sovereign => std::cmp::Ordering::Equal,
        };
        cash.then_with(|| b.directional_priority.total_cmp(&a.directional_priority))
            .then_with(|| a.id.cmp(&b.id))
    });
    ranked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sovereign_breaks_ties_by_id_even_when_cash_differs() {
        let job = |id: &str, cash, priority| QueuedJob {
            id: id.to_owned(),
            repo_key: "repo".to_owned(),
            cash_proximity_score: cash,
            directional_priority: priority,
            kind: SubmissionKind::ExecutionLease,
        };
        let jobs = [job("c", 2.0, 1.0), job("b", 2.0, 3.0), job("a", 1.0, 3.0)];
        let ids = |regime| {
            rank_admission_queue(regime, &jobs)
                .into_iter()
                .map(|j| j.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(OperatingRegime::Runway), ["b", "c", "a"]);
        assert_eq!(ids(OperatingRegime::Sovereign), ["a", "b", "c"]);
    }
}
