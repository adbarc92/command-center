//! Frozen Neon `perf-audit` scale & idle-poller benchmark oracle for Vantage
//! (`vantage-perf-cpu-isolation`).
//!
//! Marked `#[ignore]` so regular CI stays fast; run explicitly with:
//! `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --release --test perf_cpu_isolation_bench -- --ignored --nocapture`

use app_lib::{AntigravitySource, ClaudeCodeSource, SessionSource};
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
        let p = std::env::temp_dir().join(format!("vantage-perf-iso-{label}-{nanos}"));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_file(p: &Path, s: &str) {
    if let Some(par) = p.parent() {
        fs::create_dir_all(par).unwrap();
    }
    fs::write(p, s).unwrap();
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    values[values.len() / 2]
}

#[test]
#[ignore]
fn bench_session_pollers_800_transcripts_idle_cpu() {
    let claude_root = TempDir::new("claude");
    let ag_root = TempDir::new("antigravity");

    // 20 project stores x 20 Claude transcripts = 400 transcripts (~10x-20x typical load).
    for store_idx in 0..20 {
        let store_dir = claude_root.0.join(format!("project-store-{store_idx:02}"));
        for s_idx in 0..20 {
            let id = format!("sess-{store_idx:02}-{s_idx:03}");
            let line = format!(
                "{{\"type\":\"user\",\"timestamp\":\"2026-12-20T10:00:00Z\",\"cwd\":\"/workspace/project-{store_idx:02}\",\"message\":{{\"role\":\"user\",\"content\":\"Check status of task {s_idx}\"}}}}\n\
                 {{\"type\":\"assistant\",\"timestamp\":\"2026-12-20T10:00:05Z\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"All checks passed for task {s_idx}.\"}}]}}}}\n"
            );
            write_file(&store_dir.join(format!("{id}.jsonl")), &line);
        }
    }

    // 400 Antigravity brain directories.
    let ag_store = ag_root.0.join("antigravity-cli");
    for idx in 0..400 {
        let id = format!("ag-conv-{idx:04}");
        let path = ag_store
            .join("brain")
            .join(&id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let line = format!(
            "{{\"type\":\"USER_INPUT\",\"timestamp\":\"2026-12-20T10:00:00Z\",\"content\":\"Audit module {idx}\"}}\n\
             {{\"type\":\"PLANNER_RESPONSE\",\"timestamp\":\"2026-12-20T10:00:04Z\",\"content\":\"Audit complete for module {idx}.\",\"model\":\"gemini-4-neon\",\"input_tokens\":1200,\"output_tokens\":400,\"cache_read_tokens\":800}}\n"
        );
        write_file(&path, &line);
    }

    let claude = ClaudeCodeSource::new(claude_root.0.clone());
    let ag = AntigravitySource::new(vec![("antigravity-cli".into(), ag_store.clone())]);

    // 1. Cold full scan.
    let t0 = Instant::now();
    let claude_cold = claude.scan(None);
    let claude_cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(claude_cold.len(), 400, "claude cold scan count");

    let t1 = Instant::now();
    let ag_cold = ag.scan(None);
    let ag_cold_ms = t1.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(ag_cold.len(), 400, "antigravity cold scan count");

    let since = claude_cold
        .iter()
        .chain(ag_cold.iter())
        .map(|s| s.file_mtime_ms)
        .max()
        .unwrap_or(0)
        + 10_000;

    // 2. 50 warm incremental idle polls (simulating 150s of 3s polling).
    const WARM_ITERS: usize = 50;
    let mut claude_warm = Vec::with_capacity(WARM_ITERS);
    let mut ag_warm = Vec::with_capacity(WARM_ITERS);

    for _ in 0..WARM_ITERS {
        let tc = Instant::now();
        let c_inc = claude.scan(Some(since));
        claude_warm.push(tc.elapsed().as_secs_f64() * 1000.0);
        assert!(
            c_inc.is_empty(),
            "idle claude incremental scan should be empty"
        );

        let ta = Instant::now();
        let a_inc = ag.scan(Some(since));
        ag_warm.push(ta.elapsed().as_secs_f64() * 1000.0);
        assert!(
            a_inc.is_empty(),
            "idle antigravity incremental scan should be empty"
        );
    }

    let claude_warm_med = median(claude_warm.clone());
    let ag_warm_med = median(ag_warm.clone());
    let combined_warm_med = claude_warm_med + ag_warm_med;
    // Equivalent idle CPU core % at 3,000 ms foreground polling cadence.
    let idle_core_pct_3s = (combined_warm_med / 3000.0) * 100.0;

    // 3. Correctness check: modifying 1 file is picked up on incremental scan.
    let touched_claude = claude_root
        .0
        .join("project-store-00")
        .join("sess-00-000.jsonl");
    let before_mtime = claude_cold
        .iter()
        .find(|s| s.id == "sess-00-000")
        .unwrap()
        .file_mtime_ms;
    write_file(
        &touched_claude,
        "{\"type\":\"user\",\"timestamp\":\"2026-12-22T12:00:00Z\",\"cwd\":\"/workspace/project-00\",\"message\":{\"role\":\"user\",\"content\":\"Updated prompt\"}}\n",
    );
    let delta = claude.scan(Some(before_mtime.saturating_sub(2_000)));
    assert!(
        delta.iter().any(|s| s.id == "sess-00-000"),
        "modified claude transcript must be detected"
    );

    // 4. Correctness check: deleting 1 file is pruned on full scan (bounded memory).
    fs::remove_file(&touched_claude).unwrap();
    let after_del = claude.scan(None);
    assert_eq!(
        after_del.len(),
        399,
        "deleted claude transcript must be pruned"
    );

    println!(
        "BENCH perf_cpu_isolation: claude_cold={claude_cold_ms:.2}ms ag_cold={ag_cold_ms:.2}ms \
         claude_warm_med={claude_warm_med:.2}ms ag_warm_med={ag_warm_med:.2}ms \
         combined_warm_med={combined_warm_med:.2}ms idle_core_pct_3s={idle_core_pct_3s:.3}%"
    );

    // Ratcheted ceilings (~3x above verified release floor on 800 transcripts, well under <5% idle CPU).
    assert!(
        idle_core_pct_3s < 3.0,
        "idle poller CPU budget exceeded: {idle_core_pct_3s:.3}% (combined_warm_med={combined_warm_med:.2}ms)"
    );
    assert!(
        claude_warm_med < 15.0,
        "claude warm scan regression: {claude_warm_med:.2}ms"
    );
    assert!(
        ag_warm_med < 75.0,
        "antigravity warm scan regression: {ag_warm_med:.2}ms"
    );
}
