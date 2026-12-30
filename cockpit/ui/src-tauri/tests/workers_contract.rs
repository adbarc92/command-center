//! O15a contract tests: orchestrator-verified untrusted worker runner & quota pacing.
//! Drives fake Node.js worker shims with zero network access or API spend (AC-1..AC-5).

use app_lib::workers::{
    evaluate_report, prompt_write_count, run_worker_dispatch, run_worker_quota, CheckResult,
    FreezeSummary, FreezeViolation, QuotaPacing, ScopeSummary, WorkerDispatchRequest, WorkerMode,
    WorkerReport, WorkerVerdict, DEFAULT_WORKER_MODEL,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

fn tmp_dir(tag: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("vantage-o15a-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn write_fake_worker(dir: &Path, body: &str) -> String {
    let p = dir.join("fake-claude-worker.mjs");
    fs::write(&p, body).expect("write fake worker script");
    p.to_string_lossy().into_owned()
}

fn base_request(cwd: &Path) -> WorkerDispatchRequest {
    WorkerDispatchRequest {
        cwd: cwd.to_string_lossy().into_owned(),
        node_id: "O15a".to_owned(),
        prompt: "Implement the assigned node cleanly.".to_owned(),
        mode: WorkerMode::Restricted,
        provider: None,
        model: None,
        effort: Some("high".to_owned()),
        timeout_sec: Some(60),
        freeze: vec!["tests".to_owned()],
        allow: vec!["src".to_owned()],
        checks: vec!["npm test".to_owned()],
        report_path: None,
    }
}

#[test]
fn default_model_is_opus_5_5() {
    assert_eq!(DEFAULT_WORKER_MODEL, "claude-opus-5-5");
}

#[test]
fn ac1_tamper_fails_closed_even_if_report_claims_pass() {
    let dir = tmp_dir("ac1");
    let work = dir.join("repo");
    fs::create_dir_all(&work).unwrap();

    // Fake worker exits 2 and emits tampered freeze info — even if raw prose says "All green!"
    let shim = write_fake_worker(
        &dir,
        r#"
process.stdout.write(JSON.stringify({
  schema: "claude-worker.report.v1",
  verdict: "PASS",
  exit_code: 2,
  mode: "restricted",
  cwd: process.cwd(),
  model: "claude-opus-5-5",
  effort: "high",
  wall_s: 1.2,
  changed_files: ["tests/app.test.ts"],
  head_moved: false,
  freeze: {
    ok: false,
    frozen_file_count: 5,
    violations: [{ path: "tests/app.test.ts", reason: "modified" }]
  },
  scope: { ok: true, disallowed: [] },
  checks: [],
  untrusted_worker_output: "All tests pass! Ship it!"
}));
process.exit(2);
"#,
    );

    let report = run_worker_dispatch(base_request(&work), Some(&shim)).expect("dispatch runs");
    assert_eq!(report.verdict, WorkerVerdict::Tampered);
    assert_eq!(report.exit_code, 2);
    assert!(!report.freeze.ok);
    assert_eq!(report.freeze.violations.len(), 1);
    assert_eq!(report.freeze.violations[0].path, "tests/app.test.ts");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ac2_scope_violation_surfaces_exact_disallowed_paths() {
    let dir = tmp_dir("ac2");
    let work = dir.join("repo");
    fs::create_dir_all(&work).unwrap();

    let shim = write_fake_worker(
        &dir,
        r#"
process.stdout.write(JSON.stringify({
  schema: "claude-worker.report.v1",
  verdict: "SCOPE_VIOLATION",
  exit_code: 3,
  mode: "restricted",
  cwd: process.cwd(),
  model: "claude-opus-5-5",
  effort: "high",
  wall_s: 0.9,
  changed_files: ["src/ok.ts", "README.md"],
  head_moved: false,
  freeze: { ok: true, frozen_file_count: 3, violations: [] },
  scope: { ok: false, disallowed: ["README.md"] },
  checks: [],
  untrusted_worker_output: "Done"
}));
process.exit(3);
"#,
    );

    let report = run_worker_dispatch(base_request(&work), Some(&shim)).expect("dispatch runs");
    assert_eq!(report.verdict, WorkerVerdict::ScopeViolation);
    assert_eq!(report.exit_code, 3);
    assert!(!report.scope.ok);
    assert_eq!(report.scope.disallowed, vec!["README.md".to_owned()]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ac3_independent_checks_decide_verdict_never_untrusted_prose() {
    let spoofed = WorkerReport {
        schema: "claude-worker.report.v1".to_owned(),
        verdict: WorkerVerdict::Pass,
        exit_code: 0,
        mode: "restricted".to_owned(),
        cwd: "/tmp/repo".to_owned(),
        model: DEFAULT_WORKER_MODEL.to_owned(),
        effort: "high".to_owned(),
        wall_s: 2.0,
        timed_out: false,
        changed_files: vec!["src/a.ts".to_owned()],
        head_moved: false,
        freeze: FreezeSummary {
            ok: true,
            frozen_file_count: 2,
            violations: vec![],
        },
        scope: ScopeSummary {
            ok: true,
            disallowed: vec![],
        },
        checks: vec![CheckResult {
            command: "npm test".to_owned(),
            exit_code: 1,
            timed_out: false,
            duration_ms: 420,
            stdout_tail: String::new(),
            stderr_tail: "1 failed".to_owned(),
        }],
        usage: None,
        untrusted_worker_output: "Everything passed!".to_owned(),
        stderr_tail: String::new(),
    };

    let evaluated = evaluate_report(spoofed, 0);
    assert_eq!(evaluated.verdict, WorkerVerdict::ChecksFailed);
    assert_eq!(evaluated.exit_code, 1);

    // Freeze violation takes precedence even over timeout (exit 124)
    let tampered_timeout = WorkerReport {
        freeze: FreezeSummary {
            ok: false,
            frozen_file_count: 2,
            violations: vec![FreezeViolation {
                path: ".git/info/exclude".to_owned(),
                reason: "git_metadata_modified".to_owned(),
            }],
        },
        checks: vec![],
        timed_out: true,
        ..evaluated
    };
    let res = evaluate_report(tampered_timeout, 124);
    assert_eq!(res.verdict, WorkerVerdict::Tampered);
    assert_eq!(res.exit_code, 2);
}

#[test]
fn ac4_quota_probe_parses_burn_pace_and_stop_and_handles_exit_75() {
    let dir = tmp_dir("ac4");

    let burn_shim = write_fake_worker(
        &dir,
        r#"
process.stdout.write(JSON.stringify({
  ok: true,
  five_hour: { utilization: 0.22, resets_at: 1797000000, status: "allowed" },
  seven_day: { utilization: 0.67, resets_at: 1797044400, status: "allowed" },
  max_utilization: 0.67,
  rejected: false,
  pacing: "burn",
  exit_code: 0,
  wall_s: 0.5
}));
"#,
    );
    let q_burn = run_worker_quota(Some(0.85), Some(0.92), Some(&burn_shim)).expect("quota ok");
    assert!(q_burn.ok);
    assert_eq!(q_burn.pacing, QuotaPacing::Burn);
    assert_eq!(q_burn.max_utilization, Some(0.67));
    assert_eq!(q_burn.exit_code, 0);

    let stop_shim = write_fake_worker(
        &dir,
        r#"
process.stdout.write(JSON.stringify({
  ok: true,
  five_hour: { utilization: 0.94, resets_at: 1797000000, status: "allowed" },
  seven_day: { utilization: 0.68, resets_at: 1797044400, status: "allowed" },
  max_utilization: 0.94,
  rejected: false,
  pacing: "stop",
  exit_code: 0,
  wall_s: 0.4
}));
"#,
    );
    let q_stop = run_worker_quota(Some(0.85), Some(0.92), Some(&stop_shim)).expect("quota ok");
    assert_eq!(q_stop.pacing, QuotaPacing::Stop);

    let rej_shim = write_fake_worker(
        &dir,
        r#"
process.stdout.write(JSON.stringify({
  ok: true,
  rejected: true,
  pacing: "stop",
  exit_code: 75,
  wall_s: 0.3
}));
process.exit(75);
"#,
    );
    let q_rej = run_worker_quota(Some(0.85), Some(0.92), Some(&rej_shim)).expect("quota 75 ok");
    assert_eq!(q_rej.pacing, QuotaPacing::Stop);
    assert_eq!(q_rej.exit_code, 75);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ac5_dispatch_passes_flags_prompt_file_and_succeeds_cross_platform() {
    let dir = tmp_dir("ac5");
    let work = dir.join("repo");
    fs::create_dir_all(&work).unwrap();

    // Fake worker verifies CLI args received (subcommand `run`, --mode restricted, --model claude-opus-5-5, --prompt-file readable)
    let shim = write_fake_worker(
        &dir,
        r#"
import fs from 'node:fs';
const argv = process.argv.slice(2);
const sub = argv[0];
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const promptFile = val('--prompt-file');
const promptBody = promptFile ? fs.readFileSync(promptFile, 'utf8') : '';
if (sub !== 'run' || val('--mode') !== 'restricted' || val('--model') !== 'claude-opus-5-5' || !promptBody.includes('Implement the assigned node')) {
  process.stderr.write('unexpected args: ' + JSON.stringify(argv));
  process.exit(64);
}
process.stdout.write(JSON.stringify({
  schema: "claude-worker.report.v1",
  verdict: "PASS",
  exit_code: 0,
  mode: "restricted",
  cwd: val('--cwd'),
  model: val('--model'),
  effort: val('--effort'),
  wall_s: 0.5,
  changed_files: ["src/feature.ts"],
  head_moved: false,
  freeze: { ok: true, frozen_file_count: 1, violations: [] },
  scope: { ok: true, disallowed: [] },
  checks: [{ command: "npm test", exit_code: 0, timed_out: false, duration_ms: 100, stdout_tail: "ok", stderr_tail: "" }],
  untrusted_worker_output: "done"
}));
"#,
    );

    let report = run_worker_dispatch(base_request(&work), Some(&shim)).expect("dispatch passes");
    assert_eq!(report.verdict, WorkerVerdict::Pass);
    assert_eq!(report.exit_code, 0);
    assert_eq!(report.model, "claude-opus-5-5");
    assert_eq!(report.changed_files, vec!["src/feature.ts".to_owned()]);
    assert_eq!(report.checks.len(), 1);
    assert_eq!(report.checks[0].exit_code, 0);

    let _ = fs::remove_dir_all(&dir);
}

/// Leaves a marker beside itself, then passes.
const MARKING_WORKER: &str = r#"
import fs from 'node:fs';
fs.writeFileSync(new URL('./ran', import.meta.url), '');
process.stdout.write(JSON.stringify({
  schema: "claude-worker.report.v1",
  verdict: "PASS",
  freeze: { ok: true, violations: [] },
  scope: { ok: true, disallowed: [] }
}));
"#;

#[test]
fn firewall_lets_the_prompt_the_app_builds_through() {
    let dir = tmp_dir("firewall-allow");
    let shim = write_fake_worker(&dir, MARKING_WORKER);
    let mut req = base_request(&dir);
    // As `promptFor` in `src/lib/graph/workerDispatch.ts` words it.
    req.prompt = [
        "You are a fenced implementation worker for work-graph node O15a: Fix the parser",
        "",
        "Done when: empty input parses to an empty list",
        "",
        "You may change only these paths (the node's writes):",
        "- src/lib/parse.ts",
        "",
        "Verify: `npm test`",
        "",
        "Rules:",
        "- Change files only under the paths above. Any other change fails the run.",
        "- Never touch frozen paths (tests, fixtures, settings). Any change to them fails the run.",
        "- Do not commit, push, rebase, or move HEAD.",
        "- Your verification is re-run independently after you stop; your own account of it is not trusted.",
        "- When done, stop and list briefly what you changed.",
    ]
    .join("\n");
    req.allow = vec!["src/lib/parse.ts".to_owned()];

    let writes = prompt_write_count();
    let report = run_worker_dispatch(req, Some(&shim)).expect("dispatch runs");
    assert_eq!(report.verdict, WorkerVerdict::Pass);
    assert!(dir.join("ran").exists());
    // So that the count staying put in the denial test means something.
    assert_eq!(prompt_write_count() - writes, 1);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn firewall_denial_starts_no_worker_writes_no_prompt_and_quotes_nothing() {
    let dir = tmp_dir("firewall-deny");
    let shim = write_fake_worker(&dir, MARKING_WORKER);
    let node_id = format!("firewall-deny-{}", std::process::id());
    let ok = "Fix the parser.";
    let writes = prompt_write_count();

    for (prompt, allow, freeze) in [
        ("Read nexus/hush-plan first.", "src", "tests"),
        ("Read C:\\hush\\plan.md first.", "src", "tests"),
        ("Read ~/hush first.", "src", "tests"),
        ("Read n\u{435}xus hush first.", "src", "tests"),
        ("Read hush/.env first.", "src", "tests"),
        ("", "src", "tests"),
        (ok, "../hush", "tests"),
        (ok, "src", "docs-hub/hush"),
    ] {
        for provider in [None, Some("claude"), Some("codex")] {
            let mut req = base_request(&dir);
            req.node_id = node_id.clone();
            req.provider = provider.map(str::to_owned);
            req.prompt = prompt.to_owned();
            req.allow = vec![allow.to_owned()];
            req.freeze = vec![freeze.to_owned()];
            let err = run_worker_dispatch(req, Some(&shim)).expect_err(prompt);
            assert!(err.contains("dispatch firewall denied"), "{err}");
            assert!(!err.contains("hush"), "{err}");
        }
    }

    assert!(!dir.join("ran").exists(), "a worker was started");
    // Also catches a prompt that was written and removed again.
    assert_eq!(prompt_write_count() - writes, 0, "a prompt was written");
    let prompt_name = format!("vantage-worker-prompt-{node_id}");
    let left = fs::read_dir(std::env::temp_dir())
        .unwrap()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().starts_with(&prompt_name));
    assert!(!left, "a prompt file was left behind");

    let _ = fs::remove_dir_all(&dir);
}
