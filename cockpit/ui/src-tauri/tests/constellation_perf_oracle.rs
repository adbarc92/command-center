//! Frozen whole-pipeline performance benchmark oracle for Constellation sidecar & external
//! source pollers (Neon perf-audit).
//!
//! Run with:
//! `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --release --test constellation_perf_oracle -- --nocapture`

use std::time::Instant;

use app_lib::constellation_sidecar::{ConstellationClient, LoopbackConstellationClient};
use axum::{extract::Request, Router};
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn constellation_sidecar_100x_poll_latency_oracle() {
    let server = Router::new().fallback(|req: Request| async move {
        assert_eq!(req.headers()["authorization"], "Bearer bench-token");
        match req.uri().path() {
            "/health" => json!({"online": true}).to_string(),
            "/api/constellation" => {
                let efforts: Vec<_> = (0..50)
                    .map(|i| {
                        json!({
                            "id": format!("effort-{i}"),
                            "title": format!("Ship vertical slice {i}"),
                            "status": "active",
                            "starving": i % 5 == 0,
                            "active_ai": i % 2 == 0
                        })
                    })
                    .collect();
                json!({
                    "online": true,
                    "starving_count": 10,
                    "active_ai_count": 25,
                    "efforts": efforts
                })
                .to_string()
            }
            _ => panic!("unexpected path"),
        }
    });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, server).await;
    });

    let client = LoopbackConstellationClient::new(port, "bench-token".into()).unwrap();
    // Warm up 2 calls
    assert!(client.health().online);
    assert_eq!(client.constellation_snapshot().efforts.len(), 50);

    let iters = 100usize;
    let start = Instant::now();
    for _ in 0..iters {
        let snap = client.constellation_snapshot();
        assert!(snap.online);
        assert_eq!(snap.efforts.len(), 50);
    }
    let elapsed = start.elapsed();
    let per_poll_us = elapsed.as_micros() / iters as u128;
    eprintln!(
        "[PERF_ORACLE] constellation_snapshot x{iters}: total={}ms ({}us/poll)",
        elapsed.as_millis(),
        per_poll_us
    );
    // Regression ratchet: baseline was 42,321 us/poll (4,232ms for 100 polls) before pooled
    // keep-alive transport; optimized floor is ~727 us/poll (58.8x faster). Fail closed if
    // per-poll latency regresses past 5,000 us/poll (~8.5x faster than baseline).
    assert!(
        per_poll_us < 5_000,
        "constellation_snapshot perf regression: {per_poll_us}us/poll exceeded 5000us ceiling"
    );
    handle.abort();
}
