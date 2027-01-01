//! Frozen Red Acceptance Oracle — Zero-Token External Widget Feeds (`vantage.widget.v1`).

use app_lib::daily_brief::{load_widget_feeds, WidgetFeedCard, WIDGET_FEED_SCHEMA};
use serde_json::json;
use std::fs;
use std::path::Path;
use tempfile::TempDir;

const NOW_MS: i64 = 1_798_819_200_000; // 2027-01-01T16:00:00Z

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

#[test]
fn missing_or_unc_feeds_dir_returns_empty_without_error() {
    let tmp = TempDir::new().unwrap();
    let missing = tmp.path().join("does-not-exist");
    assert!(load_widget_feeds(&[], Some(&missing.to_string_lossy()), NOW_MS).is_empty());
    assert!(load_widget_feeds(&[], Some(r"\\unc-host\share\vantage-feeds"), NOW_MS).is_empty());
}

#[test]
fn parses_valid_widget_skips_unrelated_and_malformed_and_caps_collections() {
    let tmp = TempDir::new().unwrap();
    let feeds = tmp.path().join("vantage-feeds");

    let many_metrics: Vec<_> = (0..12)
        .map(|i| json!({"label": format!("M{i}"), "value": format!("{i}")}))
        .collect();
    let many_items: Vec<_> = (0..15)
        .map(|i| json!({"title": format!("Item {i}"), "tag": "waiting", "detail": "ctx"}))
        .collect();

    write_file(
        &feeds.join("bearings.json"),
        &json!({
            "schema": WIDGET_FEED_SCHEMA,
            "id": "bearings",
            "source": "bearings",
            "title": "Bearings Focus",
            "generatedAtMs": NOW_MS - 60_000,
            "staleAfterSec": 3600,
            "status": "ok",
            "summary": "1 focus · 2 waiting · 1 #fleet-probe",
            "primary": { "label": "Next action", "title": "Ask Sam for figures", "detail": "Due Friday" },
            "metrics": many_metrics,
            "items": many_items
        })
        .to_string(),
    );
    // Non-widget JSON and malformed JSON must be silently skipped
    write_file(&feeds.join("seen.json"), r#"{"seen": [1, 2, 3]}"#);
    write_file(&feeds.join("broken.json"), "{not-valid-json");
    // Oversized (>128 KiB) JSON must be silently skipped
    let huge = format!(
        r#"{{"schema":"vantage.widget.v1","id":"huge","source":"x","title":"Huge","generatedAtMs":{NOW_MS},"summary":"{}"}}"#,
        "x".repeat(140 * 1024)
    );
    write_file(&feeds.join("huge.json"), &huge);

    let cards: Vec<WidgetFeedCard> = load_widget_feeds(&[], Some(&feeds.to_string_lossy()), NOW_MS);
    assert_eq!(cards.len(), 1);
    let card = &cards[0];
    assert_eq!(card.schema, "vantage.widget.v1");
    assert_eq!(card.id, "bearings");
    assert_eq!(card.source, "bearings");
    assert_eq!(card.title, "Bearings Focus");
    assert!(!card.stale);
    assert_eq!(
        card.primary.as_ref().map(|p| p.title.as_str()),
        Some("Ask Sam for figures")
    );
    assert_eq!(
        card.metrics.len(),
        8,
        "metrics must retain exactly 8 entries"
    );
    assert_eq!(card.metrics[0].label, "M0");
    assert_eq!(card.items.len(), 10, "items must retain exactly 10 entries");
    assert_eq!(card.items[0].title, "Item 0");

    // Verify camelCase wire serialization
    let wire = serde_json::to_value(card).unwrap();
    assert_eq!(wire["generatedAtMs"], NOW_MS - 60_000);
    assert_eq!(wire["stale"], false);
}

#[test]
fn detects_staleness_and_auto_discovers_ancestor_state_vantage_feeds() {
    let tmp = TempDir::new().unwrap();
    let project = tmp.path().join("INFRASTRUCTURE").join("vantage");
    fs::create_dir_all(&project).unwrap();
    let feeds = tmp.path().join("state").join("vantage-feeds");

    write_file(
        &feeds.join("stale-hermes.json"),
        &json!({
            "schema": "vantage.widget.v1",
            "id": "hermes-morning",
            "source": "hermes",
            "title": "Morning Baker",
            "generatedAtMs": NOW_MS - (90_000 * 1000),
            "status": "ok",
            "summary": "Baked yesterday"
        })
        .to_string(),
    );
    write_file(
        &feeds.join("future-clock.json"),
        &json!({
            "schema": "vantage.widget.v1",
            "id": "bearings",
            "source": "bearings",
            "title": "Bearings Focus",
            "generatedAtMs": NOW_MS + 30_000,
            "status": "ok",
            "summary": "Fresh"
        })
        .to_string(),
    );

    let folders = vec![project.to_string_lossy().into_owned()];
    let cards = load_widget_feeds(&folders, None, NOW_MS);
    assert_eq!(cards.len(), 2);
    // Deterministic sort by id: bearings before hermes-morning
    assert_eq!(cards[0].id, "bearings");
    assert!(!cards[0].stale);
    assert_eq!(cards[1].id, "hermes-morning");
    assert!(cards[1].stale);
}
