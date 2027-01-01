//! Frozen Red Acceptance Oracle — Zero-Token Strategy & Intel View (`intel_view`).

use app_lib::intel_view::{
    scan_with, DriftStatus, IntelViewCache, IntelViewConfig, INTEL_CARD_SCHEMA,
};
use serde_json::json;
use std::fs;
use std::path::Path;
use std::time::Instant;
use tempfile::TempDir;

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

#[test]
fn unconfigured_returns_empty_and_quiet() {
    let mut cache = IntelViewCache::default();
    let snap = scan_with(&mut cache, &IntelViewConfig::default(), 1_700_000_000_000);
    assert!(!snap.configured);
    assert!(snap.charter.is_none());
    assert!(snap.drift.is_none());
    assert!(snap.cards.is_empty());
    assert!(snap.funnel_summary.is_none());
    assert!(snap.digests.is_empty());
    assert!(snap.warnings.is_empty());
}

fn write_card(
    dir: &Path,
    id: &str,
    verdict: &str,
    stage: Option<&str>,
    metrics: serde_json::Value,
) {
    write_file(
        &dir.join(format!("{id}.json")),
        &json!({
            "schema": INTEL_CARD_SCHEMA, "id": id, "verdict": verdict,
            "stage": stage, "metrics": metrics
        })
        .to_string(),
    );
}

#[test]
fn intel_view_funnel_counts_stages_and_tracks_active_minutes() {
    let dir = TempDir::new().unwrap();
    let cfg = IntelViewConfig {
        scorecards_dir: Some(dir.path().display().to_string()),
        ..Default::default()
    };
    let mut cache = IntelViewCache::default();
    assert!(scan_with(&mut cache, &cfg, 0).funnel_summary.is_none());
    write_card(
        dir.path(),
        "a",
        " go ",
        Some(" Stage   0 "),
        json!({"vault_fed": true, "founder_minutes_logged": 120.9}),
    );
    write_card(
        dir.path(),
        "b",
        "Watch",
        Some("STAGE_0"),
        json!({"vault_fed": "true", "founder_minutes_logged": 60.8}),
    );
    write_card(
        dir.path(),
        "c",
        " kill ",
        Some("stage-1"),
        json!({"vault_fed": true, "founder_minutes_logged": 25}),
    );
    write_card(
        dir.path(),
        "d",
        "Other",
        None,
        json!({"founder_minutes_logged": -5}),
    );
    write_card(
        dir.path(),
        "e",
        "Other",
        Some(" "),
        json!({"founder_minutes_logged": "30"}),
    );

    let snap = scan_with(&mut cache, &cfg, 0);
    assert!(snap.warnings.is_empty());
    assert_eq!(
        serde_json::to_value(&snap).unwrap()["funnelSummary"],
        json!({
            "totalCards": 5, "goCount": 1, "watchCount": 1, "killCount": 1,
            "stageCounts": {"stage-0": 2, "stage-1": 1}, "vaultFedCount": 2,
            "loggedMinutesTotal": 205, "activeLoggedMinutes": 180,
            "budgetMinutes": 195, "reserveMinutes": 180,
            "budgetWarning": true, "budgetExceeded": false
        })
    );
}

#[test]
fn intel_view_budget_limits_and_fallback() {
    let dir = TempDir::new().unwrap();
    let mut cache = IntelViewCache::default();
    let mut cfg: IntelViewConfig = serde_json::from_value(json!({
        "scorecardsDir": dir.path(), "weeklyFocusBudgetMinutes": 195, "focusReserveMinutes": 240
    }))
    .unwrap();
    write_card(
        dir.path(),
        "a",
        "GO",
        None,
        json!({"founder_minutes_logged": 195}),
    );
    let at_limit = scan_with(&mut cache, &cfg, 0).funnel_summary.unwrap();
    assert_eq!(at_limit.reserve_minutes, 195);
    assert!(at_limit.budget_warning);
    assert!(!at_limit.budget_exceeded);

    write_card(
        dir.path(),
        "b",
        "Other",
        None,
        json!({"founder_minutes_logged": 1}),
    );
    let over = scan_with(&mut cache, &cfg, 0).funnel_summary.unwrap();
    assert_eq!(over.active_logged_minutes, 196);
    assert!(over.budget_warning && over.budget_exceeded);
    for invalid in [0, 10_081] {
        cfg.weekly_focus_budget_minutes = Some(invalid);
        let snap = scan_with(&mut cache, &cfg, 0);
        assert_eq!(snap.funnel_summary.unwrap().budget_minutes, 195);
        assert!(snap.warnings.iter().any(|w| w.contains("195")));
    }
    cfg.weekly_focus_budget_minutes = Some(10_080);
    let snap = scan_with(&mut cache, &cfg, 0);
    assert!(snap.warnings.is_empty());
    let summary = snap.funnel_summary.unwrap();
    assert_eq!(summary.budget_minutes, 10_080);
    assert_eq!(summary.reserve_minutes, 240);
    assert!(!summary.budget_warning);

    write_card(
        dir.path(),
        "c",
        "GO",
        None,
        json!({"founder_minutes_logged": u64::MAX}),
    );
    let summary = scan_with(&mut cache, &cfg, 0).funnel_summary.unwrap();
    assert_eq!(summary.logged_minutes_total, u64::MAX);
    assert_eq!(summary.active_logged_minutes, u64::MAX);
}

#[test]
fn numbered_heading_extraction_matches_default_trigger_pattern() {
    let dir = TempDir::new().unwrap();
    let charter = dir.path().join("strategy.md");
    write_file(
        &charter,
        "---\nupdated: 2027-01-02\nfreeze_until: 2027-03-30\n---\n\n# Strategy Charter\n\n```markdown\n## 4. Falsification Triggers (Ignored Code Fence)\n- Not a real trigger\n```\n\n## 1. Overview\nSteady execution.\n\n## 4. Falsification Triggers (Early Course Change)\n1. **Runway shock:** immediate budget change.\n2. **Gate failure:** six consecutive misses.\n\n## 5. References\n- Appendix A\n",
    );

    let mut cache = IntelViewCache::default();
    // 2027-03-20T00:00:00Z = 1805500800000 ms (10 days before 2027-03-30)
    let now_ms = 1_805_500_800_000_i64;
    let config = IntelViewConfig {
        charter_path: Some(charter.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let snap = scan_with(&mut cache, &config, now_ms);
    assert!(snap.configured);
    let parsed = snap.charter.expect("charter parsed");
    assert_eq!(parsed.updated.as_deref(), Some("2027-01-02"));
    assert_eq!(parsed.freeze_until.as_deref(), Some("2027-03-30"));
    assert_eq!(parsed.freeze_days_remaining, Some(10));
    assert_eq!(
        parsed.triggers_heading.as_deref(),
        Some("4. Falsification Triggers (Early Course Change)")
    );
    let body = parsed.triggers_markdown.expect("triggers body extracted");
    assert!(body.contains("Runway shock"));
    assert!(body.contains("Gate failure"));
    assert!(!body.contains("Ignored Code Fence"));
    assert!(!body.contains("Appendix A"));
}

#[test]
fn drift_rules_fail_closed_as_indeterminate_when_unauthorized_or_missing() {
    let dir = TempDir::new().unwrap();
    let charter = dir.path().join("charter.md");
    let watched = dir.path().join("status.md");
    let secret = dir.path().join("unlisted.md");
    let rules = dir.path().join("drift-rules.json");

    write_file(&charter, "# Charter\nfreeze_until: 2027-03-30\n");
    write_file(&watched, "Status: ACTIVE\n");
    write_file(&secret, "Should not be readable without allowlist\n");

    // 1) All rules authorized & matching -> CLEAN (0 drift)
    write_file(
        &rules,
        &json!({
            "rules": [
                { "id": "r1", "path": charter, "contains": "2027-03-30" },
                { "id": "r2", "path": watched, "contains": "ACTIVE" }
            ]
        })
        .to_string(),
    );
    let mut cache = IntelViewCache::default();
    let base_cfg = IntelViewConfig {
        charter_path: Some(charter.to_string_lossy().into_owned()),
        drift_rules_path: Some(rules.to_string_lossy().into_owned()),
        drift_watch_paths: vec![watched.to_string_lossy().into_owned()],
        ..Default::default()
    };
    let clean_snap = scan_with(&mut cache, &base_cfg, 1_700_000_000_000);
    let drift = clean_snap.drift.expect("drift summary");
    assert_eq!(drift.status, DriftStatus::Clean);
    assert_eq!(drift.drift_count, 0);
    assert_eq!(drift.indeterminate_count, 0);

    // 2) Mismatch on authorized file -> DRIFT
    write_file(
        &rules,
        &json!({
            "rules": [
                { "id": "r1", "path": charter, "contains": "2027-03-30" },
                { "id": "r2", "path": watched, "contains": "PAUSED" }
            ]
        })
        .to_string(),
    );
    let mismatch_snap = scan_with(&mut cache, &base_cfg, 1_700_000_001_000);
    let drift = mismatch_snap.drift.expect("drift summary");
    assert_eq!(drift.status, DriftStatus::Drift);
    assert_eq!(drift.drift_count, 1);

    // 3) Unauthorized file (not in charter/pillars/docsHub/driftWatchPaths) -> INDETERMINATE
    write_file(
        &rules,
        &json!({
            "rules": [
                { "id": "r1", "path": charter, "contains": "2027-03-30" },
                { "id": "r_unauth", "path": secret, "contains": "Should not" }
            ]
        })
        .to_string(),
    );
    let unauth_snap = scan_with(&mut cache, &base_cfg, 1_700_000_002_000);
    let drift = unauth_snap.drift.expect("drift summary");
    assert_eq!(drift.status, DriftStatus::Indeterminate);
    assert_eq!(drift.indeterminate_count, 1);

    // 4) Parent traversal (`..`) -> INDETERMINATE
    let traversal = dir.path().join("sub").join("..").join("status.md");
    write_file(
        &rules,
        &json!({
            "rules": [
                { "id": "r_trav", "path": traversal, "contains": "ACTIVE" }
            ]
        })
        .to_string(),
    );
    let trav_snap = scan_with(&mut cache, &base_cfg, 1_700_000_003_000);
    assert_eq!(trav_snap.drift.unwrap().status, DriftStatus::Indeterminate);

    // 5) Missing target file -> INDETERMINATE
    let missing = dir.path().join("missing.md");
    let mut cfg_with_missing = base_cfg.clone();
    cfg_with_missing
        .drift_watch_paths
        .push(missing.to_string_lossy().into_owned());
    write_file(
        &rules,
        &json!({
            "rules": [
                { "id": "r_missing", "path": missing, "contains": "anything" }
            ]
        })
        .to_string(),
    );
    let miss_snap = scan_with(&mut cache, &cfg_with_missing, 1_700_000_004_000);
    assert_eq!(miss_snap.drift.unwrap().status, DriftStatus::Indeterminate);
}

#[test]
fn parses_intel_card_v1_rejects_oversized_and_sorts_digests() {
    let dir = TempDir::new().unwrap();
    let cards_dir = dir.path().join("cards");
    let digests_dir = dir.path().join("digests");

    write_file(
        &cards_dir.join("probe-alpha.json"),
        &json!({
            "schema": INTEL_CARD_SCHEMA,
            "id": "probe-2027-01-alpha",
            "title": "Invoice Variance Report",
            "updated": "2027-01-04",
            "stage": "stage-0",
            "verdict": "GO",
            "grade": "P2",
            "domain": "b2b-ops",
            "scores": {
                "distribution_defensibility": 4,
                "deflation_immunity": 4,
                "revenue_per_gtm_hour": 5,
                "compression_survival": 4
            },
            "metrics": {
                "paid_comparables": 4,
                "independent_pain_signals": 26,
                "estimated_cap_usd": 10
            },
            "summary": "Read-only variance report.",
            "dissent": "Two existing entrants.",
            "next_gate": "5 paying buyers from 200 visitors."
        })
        .to_string(),
    );

    // Oversized file (> 1 MiB) must be skipped with warning, never crash
    let huge = "x".repeat(1024 * 1024 + 64);
    write_file(&cards_dir.join("huge.json"), &huge);

    write_file(&digests_dir.join("2027-01-01-digest.md"), "# Day 1\nOld");
    write_file(&digests_dir.join("2027-01-05-digest.md"), "# Day 5\nNew");

    let mut cache = IntelViewCache::default();
    let cfg = IntelViewConfig {
        scorecards_dir: Some(cards_dir.to_string_lossy().into_owned()),
        digests_dir: Some(digests_dir.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let snap = scan_with(&mut cache, &cfg, 1_800_000_000_000);
    assert_eq!(snap.cards.len(), 1);
    assert_eq!(snap.cards[0].id, "probe-2027-01-alpha");
    assert_eq!(snap.cards[0].verdict, "GO");
    assert!(!snap.warnings.is_empty());

    assert_eq!(snap.digests.len(), 2);
    assert_eq!(snap.digests[0].filename, "2027-01-05-digest.md");
    assert_eq!(snap.digests[1].filename, "2027-01-01-digest.md");
}

#[test]
fn fifty_file_fixture_loads_under_150ms_and_hits_cache_on_rescan() {
    let dir = TempDir::new().unwrap();
    let charter = dir.path().join("charter.md");
    let cards_dir = dir.path().join("cards");
    let digests_dir = dir.path().join("digests");

    write_file(
        &charter,
        "---\nupdated: 2027-01-04\nfreeze_until: 2027-03-30\n---\n# Charter\n## 4. Falsification Triggers\n- Trigger 1\n",
    );
    for i in 0..25 {
        write_file(
            &cards_dir.join(format!("card-{i:02}.json")),
            &json!({
                "schema": INTEL_CARD_SCHEMA,
                "id": format!("probe-{i:02}"),
                "title": format!("Probe {i}"),
                "updated": "2027-01-04",
                "stage": if i % 2 == 0 { "stage-0" } else { "stage-1" },
                "verdict": if i % 3 == 0 { "GO" } else { "WATCH" },
                "summary": "Generic probe summary."
            })
            .to_string(),
        );
    }
    for i in 0..24 {
        write_file(
            &digests_dir.join(format!("2027-01-{:02}-digest.md", i + 1)),
            &format!("# Digest {i}\n- Signal {i}\n"),
        );
    }

    let cfg = IntelViewConfig {
        charter_path: Some(charter.to_string_lossy().into_owned()),
        scorecards_dir: Some(cards_dir.to_string_lossy().into_owned()),
        digests_dir: Some(digests_dir.to_string_lossy().into_owned()),
        ..Default::default()
    };

    let mut cache = IntelViewCache::default();
    let t0 = Instant::now();
    let first = scan_with(&mut cache, &cfg, 1_800_000_000_000);
    let first_ms = t0.elapsed().as_millis();
    assert!(first_ms < 150, "cold 50-file scan took {first_ms}ms");
    assert_eq!(first.cards.len(), 25);
    assert_eq!(first.digests.len(), 24);
    assert!(first.cache_stats.misses >= 50);

    let t1 = Instant::now();
    let second = scan_with(&mut cache, &cfg, 1_800_000_001_000);
    let second_ms = t1.elapsed().as_millis();
    assert!(second_ms < 150, "cached 50-file scan took {second_ms}ms");
    assert_eq!(second.cache_stats.misses, 0);
    assert!(second.cache_stats.hits >= 50);
}
