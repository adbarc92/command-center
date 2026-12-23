use app_lib::constellation_adapters::{
    build_workgraph_done_argv, evaluate_auto_dispatch, AutoDispatchPolicy, DispatchCandidate,
    DispatchDecision,
};
use app_lib::constellation_sidecar::{ConstellationClient, DegradedConstellationClient};

#[test]
fn review_focus_4_degraded_sidecar_reports_offline_without_panicking() {
    let client = DegradedConstellationClient::new("constellation-server binary not found");
    let health = client.health();
    assert!(!health.online);
    assert!(health.detail.contains("not found"));

    let snap = client.constellation_snapshot();
    assert!(!snap.online);
    assert!(snap.efforts.is_empty());
}

#[test]
fn workgraph_done_argv_uses_fixed_arguments_and_rejects_shell_metacharacters() {
    let argv = build_workgraph_done_argv("my-desk-item-1", "completed via Constellation")
        .expect("valid id");
    assert_eq!(argv[0], "workgraph");
    assert_eq!(argv[1], "desk");
    assert_eq!(argv[2], "done");
    assert_eq!(argv[3], "my-desk-item-1");
    assert_eq!(argv[4], "--evidence");
    assert_eq!(argv[5], "completed via Constellation");

    assert!(build_workgraph_done_argv("bad; rm -rf /", "ok").is_err());
    assert!(build_workgraph_done_argv("../escape", "ok").is_err());
}

#[test]
fn auto_dispatch_enforces_l0_block_concurrency_cap_and_quota_cutoff() {
    let policy = AutoDispatchPolicy {
        max_concurrent: 2,
        quota_cutoff: 0.90,
        min_confidence: 0.85,
    };
    let base = DispatchCandidate {
        item_id: "i-1".into(),
        privacy_tier: "L2".into(),
        effort_autonomy: "auto_dispatch".into(),
        confidence: 0.92,
        target_repo: Some("adbarc92/certsprint".into()),
    };

    assert_eq!(
        evaluate_auto_dispatch(&base, 0, 0.53, &policy),
        DispatchDecision::DispatchHeadlessLlmWorker
    );

    // Concurrency cap reached -> stage instead of spawning
    assert_eq!(
        evaluate_auto_dispatch(&base, 2, 0.53, &policy),
        DispatchDecision::FallbackToStaged {
            reason: "concurrency_cap_reached".into()
        }
    );

    // Quota >= 0.90 -> stage instead of spawning
    assert_eq!(
        evaluate_auto_dispatch(&base, 0, 0.90, &policy),
        DispatchDecision::FallbackToStaged {
            reason: "quota_cutoff_reached".into()
        }
    );

    // L0Personal or L0Secret -> strictly refused
    let l0_personal = DispatchCandidate {
        privacy_tier: "L0Personal".into(),
        ..base.clone()
    };
    assert_eq!(
        evaluate_auto_dispatch(&l0_personal, 0, 0.53, &policy),
        DispatchDecision::RefusedPrivacy
    );
}
