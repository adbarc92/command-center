//! Admission limits are shared across regimes. Only the queue ordering changes.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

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

fn clean_score(value: f64) -> f64 {
    if !value.is_finite() {
        f64::NEG_INFINITY
    } else if value == 0.0 {
        0.0
    } else {
        value
    }
}

pub fn rank_admission_queue(regime: OperatingRegime, jobs: &[QueuedJob]) -> Vec<QueuedJob> {
    let mut ranked = jobs.to_vec();
    ranked.sort_by(|a, b| {
        let cash = match regime {
            OperatingRegime::Runway => {
                clean_score(b.cash_proximity_score).total_cmp(&clean_score(a.cash_proximity_score))
            }
            OperatingRegime::Sovereign => std::cmp::Ordering::Equal,
        };
        cash.then_with(|| {
            clean_score(b.directional_priority).total_cmp(&clean_score(a.directional_priority))
        })
        .then_with(|| a.id.cmp(&b.id))
    });
    ranked
}

/// Stateful admission controller shared across live worker dispatch and queue routing.
#[derive(Debug, Clone)]
pub struct WorkerAdmissionGate {
    state: Arc<Mutex<AdmissionState>>,
}

impl Default for WorkerAdmissionGate {
    fn default() -> Self {
        Self::new(OperatingRegime::default())
    }
}

#[derive(Debug)]
pub struct AdmissionLeaseGuard {
    state: Arc<Mutex<AdmissionState>>,
}

impl Drop for AdmissionLeaseGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.active_leases = guard.active_leases.saturating_sub(1);
        }
    }
}

impl WorkerAdmissionGate {
    pub fn new(regime: OperatingRegime) -> Self {
        Self {
            state: Arc::new(Mutex::new(AdmissionState {
                regime,
                ..AdmissionState::default()
            })),
        }
    }

    pub fn snapshot(&self) -> AdmissionState {
        self.state.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn set_regime(&self, regime: OperatingRegime) {
        if let Ok(mut guard) = self.state.lock() {
            guard.regime = regime;
        }
    }

    pub fn try_acquire_lease(&self) -> Result<AdmissionLeaseGuard, AdmissionDecision> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| AdmissionDecision::DeferredLeaseCap {
                active: MAX_ACTIVE_LEASES,
                max: MAX_ACTIVE_LEASES,
            })?;
        match admit_submission(&guard, &SubmissionKind::ExecutionLease) {
            AdmissionDecision::Admitted => {
                guard.active_leases += 1;
                Ok(AdmissionLeaseGuard {
                    state: Arc::clone(&self.state),
                })
            }
            denied => Err(denied),
        }
    }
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
