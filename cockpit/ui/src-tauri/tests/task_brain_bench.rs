//! Frozen Neon `perf-audit` scale benchmark oracle for `app_lib::task_brain`.
//!
//! Marked `#[ignore]` so regular CI stays fast; run explicitly with:
//! `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --release --test task_brain_bench -- --ignored --nocapture`

use app_lib::task_brain::adapter::{TaskBrainConfig, TaskBrainEngine};
use app_lib::task_brain::radar::parse_pipeline_ledger;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct TempDir(PathBuf);
impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let p = std::env::temp_dir().join(format!("vantage-tb-bench-{label}-{nanos}"));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write(p: &Path, s: &str) {
    if let Some(par) = p.parent() {
        fs::create_dir_all(par).unwrap();
    }
    fs::write(p, s).unwrap();
}

#[test]
#[ignore]
fn bench_task_brain_scale_1000_items_and_large_ledger() {
    let hub = TempDir::new("hub");
    let data = TempDir::new("data");

    // 400 desk + 300 remote + 200 overnight + 100 spinoffs = 1,000 files (~20x production load).
    for i in 0..400 {
        write(
            &hub.0.join(format!("desk/item-{i:04}.json")),
            &format!(
                r#"{{"schema":"workgraph.desk.v1","id":"item-{i:04}","title":"Follow up outreach draft #{i}","status":"open","pillar":"P1","block":"revenue","order":{i},"repo":"adbarc92/ownground","gates":["tier2-owner"],"notes":"Draft email waiting for human approval."}}"#
            ),
        );
    }
    for i in 0..300 {
        write(
            &hub.0.join(format!("remote/rem-{i:04}.json")),
            &format!(
                r#"{{"schema":"workgraph.remote.v1","id":"rem-{i:04}","title":"Decision #{i}","status":"open","pillar":"P2","order":{i},"options":{{"A":"Accept","B":"Revise"}},"default_choice":"A"}}"#
            ),
        );
    }
    for i in 0..200 {
        write(
            &hub.0.join(format!("overnight/ov-{i:04}.json")),
            &format!(
                r#"{{"schema":"workgraph.overnight.v1","id":"ov-{i:04}","title":"Optimize module #{i}","status":"open","pillar":"P3","order":{i},"repo":"adbarc92/command-center","role":"implement","size":"S"}}"#
            ),
        );
    }
    for i in 0..100 {
        write(
            &hub.0.join(format!("docs/handoffs/spinoff-{i:04}.md")),
            &format!(
                "---\ntype: handoff\nstatus: open\nqueue: desk\npriority: P2\nrepo: adbarc92/command-center\ngoal: Ship spinoff #{i}\nupdated: 2026-12-19\n---\n\n# Spinoff {i}\n"
            ),
        );
    }

    // ~150 KB pipeline-ledger.md (1,000 table rows).
    let mut ledger = String::with_capacity(180_000);
    ledger.push_str("# Pipeline Ledger\n**Target:** $10k-$15k/mo\n**Last Updated:** 2026-12-19\n\n## 1. Pillar 1 — OwnGround AI\n| Target | Metro | Contact | Stage | Last Touch | Next Action |\n|---|---|---|---|---|---|\n");
    for i in 0..1000 {
        let _ = writeln!(
            ledger,
            "| Firm {i} | Denver, CO | contact{i}@example.test | `sent (1d · awaiting reply)` | `2026-12-18` | Day-3 follow-up `2026-12-22` |"
        );
    }
    write(&hub.0.join("pipeline-ledger.md"), &ledger);

    let cfg = TaskBrainConfig {
        docs_hub_dir: Some(hub.0.clone()),
        paper_intake_staging_dir: None,
        paper_intake_checkoffs_dir: None,
        spinoff_dirs: Vec::new(),
        data_dir: data.0.clone(),
        today_ymd: Some("2026-12-19".into()),
    };
    let mut engine = TaskBrainEngine::new(cfg);

    let t0 = Instant::now();
    let cold = engine.snapshot();
    let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(cold.items.len(), 1000);

    let mut warm_times = Vec::with_capacity(10);
    for _ in 0..10 {
        let t = Instant::now();
        let warm = engine.snapshot();
        warm_times.push(t.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(warm.items.len(), 1000);
    }
    warm_times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let warm_med = warm_times[warm_times.len() / 2];

    let t_radar = Instant::now();
    let radar = parse_pipeline_ledger(&ledger, "2026-12-19", None);
    let radar_ms = t_radar.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(radar.counts.active_sent, 1000);

    let stats = engine.cache_stats();
    println!(
        "BENCH task_brain: cold={cold_ms:.2}ms warm_median={warm_med:.2}ms radar_1000rows={radar_ms:.2}ms cache_hits={} cache_misses={}",
        stats.hits, stats.misses
    );

    // Ratcheted ceilings (~2.5x-3x above verified debug floor on 1,000 items + 1,000-row ledger).
    assert!(cold_ms < 2500.0, "cold scan too slow: {cold_ms:.2}ms");
    assert!(warm_med < 200.0, "warm scan too slow: {warm_med:.2}ms");
    assert!(radar_ms < 80.0, "radar parse too slow: {radar_ms:.2}ms");
}
