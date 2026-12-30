//! Frozen Red Acceptance Oracle — Two-Regime Admission Gate (`runway | sovereign`),
//! Zero Human Engineering Review (`0%` Tier-1 PR routing), and Zero-Token Skopos Burn Join.

use app_lib::launch_radar::{scan_with_options, ScanOptions};
use app_lib::workers::admission::{
    admit_submission, rank_admission_queue, AdmissionDecision, AdmissionState,
    HumanQueueDisposition, OperatingRegime, QueuedJob, SubmissionKind, EXPEDITE_SLOTS,
    MAX_ACTIVE_LEASES, MAX_PENDING_TIER2_DECISIONS,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

fn temp_fixture_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("vantage-regime-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create fixture dir");
    dir
}

#[test]
fn constants_and_default_regime_match_adr_0043() {
    assert_eq!(MAX_ACTIVE_LEASES, 5);
    assert_eq!(MAX_PENDING_TIER2_DECISIONS, 10);
    assert_eq!(EXPEDITE_SLOTS, 1);
    assert_eq!(OperatingRegime::default(), OperatingRegime::Runway);
}

#[test]
fn tier1_code_prs_never_enter_human_approval_queue() {
    let state = AdmissionState {
        regime: OperatingRegime::Runway,
        active_leases: MAX_ACTIVE_LEASES,
        pending_tier2_decisions: MAX_PENDING_TIER2_DECISIONS,
        active_expedite_decisions: EXPEDITE_SLOTS,
    };

    let decision = admit_submission(&state, &SubmissionKind::Tier1CodePr);
    assert_eq!(
        decision,
        AdmissionDecision::AutoRouteCrossFamilyReview {
            human_queue: HumanQueueDisposition::NeverEntersHumanQueue,
        }
    );
}

#[test]
fn enforces_five_lease_cap_and_ten_tier2_decision_cap_plus_one_expedite_slot() {
    let mut state = AdmissionState {
        regime: OperatingRegime::Runway,
        active_leases: 4,
        pending_tier2_decisions: 9,
        active_expedite_decisions: 0,
    };

    // 5th lease admitted; 6th lease deferred/rejected
    assert_eq!(
        admit_submission(&state, &SubmissionKind::ExecutionLease),
        AdmissionDecision::Admitted
    );
    state.active_leases = 5;
    assert_eq!(
        admit_submission(&state, &SubmissionKind::ExecutionLease),
        AdmissionDecision::DeferredLeaseCap {
            active: 5,
            max: MAX_ACTIVE_LEASES,
        }
    );

    // 10th Tier-2 decision admitted; 11th standard Tier-2 blocked
    assert_eq!(
        admit_submission(
            &state,
            &SubmissionKind::Tier2OwnerDecision { expedite: false }
        ),
        AdmissionDecision::Admitted
    );
    state.pending_tier2_decisions = 10;
    assert_eq!(
        admit_submission(
            &state,
            &SubmissionKind::Tier2OwnerDecision { expedite: false }
        ),
        AdmissionDecision::DeferredTier2Cap {
            pending: 10,
            max: MAX_PENDING_TIER2_DECISIONS,
        }
    );

    // Single expedite slot still admits 1 urgent Tier-2 decision, then blocks the 2nd expedite
    assert_eq!(
        admit_submission(
            &state,
            &SubmissionKind::Tier2OwnerDecision { expedite: true }
        ),
        AdmissionDecision::AdmittedExpedite
    );
    state.active_expedite_decisions = 1;
    assert_eq!(
        admit_submission(
            &state,
            &SubmissionKind::Tier2OwnerDecision { expedite: true }
        ),
        AdmissionDecision::DeferredTier2Cap {
            pending: 10,
            max: MAX_PENDING_TIER2_DECISIONS,
        }
    );
}

#[test]
fn runway_sorts_by_cash_proximity_while_sovereign_sorts_strictly_by_directional_priority() {
    let jobs = vec![
        QueuedJob {
            id: "game-primamateria".to_owned(),
            repo_key: "adbarc92/primamateria".to_owned(),
            cash_proximity_score: 5.0,
            directional_priority: 95.0,
            kind: SubmissionKind::ExecutionLease,
        },
        QueuedJob {
            id: "cash-ownground".to_owned(),
            repo_key: "adbarc92/ownground".to_owned(),
            cash_proximity_score: 92.0,
            directional_priority: 60.0,
            kind: SubmissionKind::ExecutionLease,
        },
        QueuedJob {
            id: "ml-spinorbrain".to_owned(),
            repo_key: "adbarc92/spinorbrain".to_owned(),
            cash_proximity_score: 15.0,
            directional_priority: 88.0,
            kind: SubmissionKind::ExecutionLease,
        },
    ];

    let runway_order: Vec<String> = rank_admission_queue(OperatingRegime::Runway, &jobs)
        .into_iter()
        .map(|j| j.id)
        .collect();
    assert_eq!(
        runway_order,
        vec!["cash-ownground", "ml-spinorbrain", "game-primamateria"]
    );

    let sovereign_order: Vec<String> = rank_admission_queue(OperatingRegime::Sovereign, &jobs)
        .into_iter()
        .map(|j| j.id)
        .collect();
    assert_eq!(
        sovereign_order,
        vec!["game-primamateria", "ml-spinorbrain", "cash-ownground"]
    );
}

#[test]
fn launch_radar_joins_skopos_worker_ledger_burn_across_repo_and_worktrees_in_both_regimes() {
    let dir = temp_fixture_dir("skopos");
    let cash_repo = dir.join("ownground");
    let game_repo = dir.join("primamateria");
    fs::create_dir_all(cash_repo.join("docs")).unwrap();
    fs::create_dir_all(game_repo.join("docs")).unwrap();

    fs::write(
        cash_repo.join("docs/work-graph.json"),
        r#"{"nodes":[{"id":"N1","title":"Stripe webhook","status":"done"},{"id":"N2","title":"Pricing","status":"ready"}]}"#,
    )
    .unwrap();
    fs::write(
        game_repo.join("docs/work-graph.json"),
        r#"{"nodes":[{"id":"G1","title":"Combat prototype","status":"done"},{"id":"G2","title":"Shader pass","status":"done"}]}"#,
    )
    .unwrap();

    let pillars_path = dir.join("pillars.json");
    let pillars_json = serde_json::json!({
        "schema": "nexus.pillars.v1",
        "weights": { "P1": 45, "low-burn": 3 },
        "excluded_classes": ["archived", "retired", "paused"],
        "repos": {
            "adbarc92/ownground": {
                "class": "P1",
                "path": cash_repo.to_string_lossy(),
                "program": "ownground"
            },
            "adbarc92/primamateria": {
                "class": "low-burn",
                "path": game_repo.to_string_lossy(),
                "program": "games"
            }
        }
    });
    fs::write(
        &pillars_path,
        serde_json::to_string_pretty(&pillars_json).unwrap(),
    )
    .unwrap();

    let docs_hub = dir.join("docs-hub");
    fs::create_dir_all(&docs_hub).unwrap();

    // Skopos / llm-worker.ledger.v1 JSONL including a sibling `<repo>-wt/lane` entry
    let ledger_path = dir.join("worker-ledger.jsonl");
    let wt_cwd = format!("{}-wt/feat-stripe", cash_repo.to_string_lossy());
    let lines = [
        serde_json::json!({
            "schema": "llm-worker.ledger.v1",
            "ts": "2026-12-30T20:00:00Z",
            "provider": "claude",
            "cwd": wt_cwd,
            "verdict": "PASS",
            "exit_code": 0,
            "usage": { "input_tokens": 12000, "output_tokens": 3000, "cost_usd": 0.45 }
        })
        .to_string(),
        serde_json::json!({
            "schema": "llm-worker.ledger.v1",
            "ts": "2026-12-30T21:00:00Z",
            "provider": "codex",
            "cwd": game_repo.to_string_lossy(),
            "verdict": "PASS",
            "exit_code": 0,
            "usage": { "input_tokens": 5000, "output_tokens": 1000, "total_cost_usd": 0.15 }
        })
        .to_string(),
    ];
    fs::write(&ledger_path, lines.join("\n") + "\n").unwrap();

    let snap_runway = scan_with_options(ScanOptions {
        pillars_path: Some(pillars_path.clone()),
        docs_hub_dir: Some(docs_hub.clone()),
        pr_cache_path: None,
        ledger_path: Some(ledger_path.clone()),
        regime: Some("runway".to_owned()),
        force: true,
        now_ms: 1_700_000_000_000,
    });
    assert_eq!(snap_runway.regime, "runway");
    assert_eq!(snap_runway.total_burn_tokens, 21_000);
    assert!((snap_runway.total_burn_usd - 0.60).abs() < 1e-6);

    let ownground = snap_runway
        .projects
        .iter()
        .find(|p| p.repo_key == "adbarc92/ownground")
        .expect("ownground present");
    assert_eq!(ownground.burn_tokens, 15_000);
    assert!((ownground.burn_usd - 0.45).abs() < 1e-6);
    assert_eq!(ownground.burn_runs, 1);

    let prima_runway = snap_runway
        .projects
        .iter()
        .find(|p| p.repo_key == "adbarc92/primamateria")
        .expect("primamateria present");
    assert!(
        prima_runway.quarantined,
        "low-burn game repo quarantined in runway mode"
    );
    assert_eq!(prima_runway.burn_tokens, 6_000);

    // Flipping to `sovereign` unquarantines creative/game repos so Burn -> Shipped Milestones governs
    let snap_sovereign = scan_with_options(ScanOptions {
        pillars_path: Some(pillars_path),
        docs_hub_dir: Some(docs_hub),
        pr_cache_path: None,
        ledger_path: Some(ledger_path),
        regime: Some("sovereign".to_owned()),
        force: true,
        now_ms: 1_700_000_005_000,
    });
    assert_eq!(snap_sovereign.regime, "sovereign");
    let prima_sov = snap_sovereign
        .projects
        .iter()
        .find(|p| p.repo_key == "adbarc92/primamateria")
        .expect("primamateria present");
    assert!(
        !prima_sov.quarantined,
        "creative/game repos are unquarantined in sovereign regime"
    );

    let _ = fs::remove_dir_all(&dir);
}
