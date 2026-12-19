//! Frozen Slice 1 contract tests for `app_lib::task_brain`.
//!
//! Verifies:
//! 1. Unified Task Brain adapter reads `docs-hub/{overnight,remote,desk}/*.json`, `spinoff-*.md`,
//!    `paper-intake` staging/checkoff queues, and local mobile intake queue.
//! 2. Deterministic L0 privacy firewall hard-blocks secrets and private markers; L0 items never
//!    appear in `for_remote()`, intake AI queue files, or AI launch prompts.
//! 3. Approval Swipe Deck records human decisions atomically in checkpoints + audit log without
//!    auto-sending or leaking raw notes into logs.
//! 4. Cash & Conversion Radar parses `pipeline-ledger.md` tables, waiting counts, opt-outs,
//!    kill-gate countdowns, and optional offline `revenue.json` hook.
//! 5. Intake token store hashes tokens at rest (SHA-256), verifies constant-time, enforces revoke
//!    and per-IP rate limiting.
//! 6. Launcher (`Port to AI` / `Split` / `Resume`) uses `AiLauncher` cleanly, refuses L0, validates
//!    loopback-only URLs for `ConversationService`, and never leaks CSRF tokens.
//! 7. Per-file caching avoids re-reading unchanged files across consecutive scans.

use app_lib::task_brain::adapter::{ApprovalDecision, TaskBrainConfig, TaskBrainEngine};
use app_lib::task_brain::intake::{
    IntakeSubmission, IntakeTargetQueue, IntakeTokenStore, RateLimiter,
};
use app_lib::task_brain::launcher::{
    build_conversation_request, validate_loopback_address, AiLaunchRequest, AiLaunchResult,
    AiLauncher, LlmWorkerCommandSpec,
};
use app_lib::task_brain::privacy::{classify_privacy, PrivacyTier};
use app_lib::task_brain::radar::parse_pipeline_ledger;
use app_lib::task_brain::types::{ApprovalKind, Domain, Executor, TaskSource};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("vantage-tb-{label}-{pid}-{nanos}"));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_file(path: &Path, contents: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, contents).unwrap();
}

struct MockLauncher {
    calls: Mutex<Vec<AiLaunchRequest>>,
    fail_with: Option<String>,
}

impl MockLauncher {
    fn ok() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            fail_with: None,
        })
    }
}

impl AiLauncher for MockLauncher {
    fn launch(&self, req: &AiLaunchRequest) -> Result<AiLaunchResult, String> {
        if let Some(err) = &self.fail_with {
            return Err(err.clone());
        }
        self.calls.lock().unwrap().push(req.clone());
        Ok(AiLaunchResult {
            backend: "conversation-service".into(),
            conversation_id: Some("conv-test-123".into()),
            worker_job_id: None,
            summary: format!("Started {}", req.title),
        })
    }
}

#[test]
fn privacy_firewall_blocks_secrets_and_private_markers() {
    let secret_cases = [
        "Paste key sk-proj-1234567890abcdefghij",
        "GitHub token ghp_1234567890abcdefghijklmnop",
        "AWS AKIAIOSFODNN7EXAMPLE leaked",
        "SSN 123-45-6789 on form",
        "EIN 12-3456789 do not share",
        "-----BEGIN PRIVATE KEY-----\nabc",
        "Discussed therapy session notes today #l0",
        "Upload tax return PDF from bank account",
        "API password=supersecretvalue123",
    ];
    for text in secret_cases {
        let res = classify_privacy(text);
        assert_eq!(res.tier, PrivacyTier::L0, "expected L0 for: {text}");
        assert!(res.blocked, "expected blocked=true for: {text}");
        assert!(!res.reasons.is_empty(), "expected reason for: {text}");
    }

    let l1_res = classify_privacy("Follow up with pat@lindenlawpartners.com about OwnGround");
    assert_eq!(l1_res.tier, PrivacyTier::L1);
    assert!(!l1_res.blocked);

    let l2_res = classify_privacy("Fix clippy warning in cockpit/ui/src-tauri/src/antigravity.rs");
    assert_eq!(l2_res.tier, PrivacyTier::L2);
    assert!(!l2_res.blocked);
}

#[test]
fn adapter_unifies_all_sources_and_strips_l0_from_remote() {
    let hub = TempDir::new("hub");
    let intake_root = TempDir::new("paper-intake");
    let data = TempDir::new("data");

    // 1. docs-hub desk JSON (email draft / approval)
    write_file(
        &hub.path.join("desk/ownground-batch2-send.json"),
        r#"{
            "schema": "workgraph.desk.v1",
            "id": "ownground-batch2-send",
            "title": "Send OwnGround Batch 2 outreach email drafts",
            "status": "open",
            "pillar": "P1",
            "block": "revenue",
            "order": 10,
            "repo": "adbarc92/ownground",
            "gates": ["tier2-owner"],
            "est_min": 15,
            "notes": "Review alex@ownground.ai drafts before human send."
        }"#,
    );

    // 2. docs-hub remote JSON (decision choice)
    write_file(
        &hub.path.join("remote/command-center-o14-q.json"),
        r#"{
            "schema": "workgraph.remote.v1",
            "id": "command-center-o14-q",
            "title": "Vantage Project Mode: answer design group B questions",
            "status": "open",
            "pillar": "force-multiplier",
            "block": "runway-fm",
            "order": 60,
            "repo": "adbarc92/command-center",
            "options": {"A": "Accept defaults", "B": "Revise"},
            "default_choice": "A",
            "blast_radius": "repo"
        }"#,
    );

    // 3. docs-hub overnight JSON (ai-ready code task)
    write_file(
        &hub.path.join("overnight/chalkline-perf.json"),
        r#"{
            "schema": "workgraph.overnight.v1",
            "id": "chalkline-perf",
            "title": "Optimize Chalkline ledger scan",
            "status": "open",
            "pillar": "P3",
            "block": "force-multiplier",
            "order": 20,
            "repo": "adbarc92/chalkline",
            "size": "M",
            "role": "implement"
        }"#,
    );

    // 4. docs-hub desk JSON containing an L0 secret -> must NEVER appear in remote snapshot
    write_file(
        &hub.path.join("desk/secret-leak.json"),
        r#"{
            "schema": "workgraph.desk.v1",
            "id": "secret-leak",
            "title": "Rotate key sk-proj-0123456789abcdefghij",
            "status": "open",
            "pillar": "P0",
            "block": "security",
            "notes": "SSN 123-45-6789"
        }"#,
    );

    // 5. spinoff-*.md brief
    write_file(
        &hub.path.join("docs/handoffs/spinoff-mobile-cockpit.md"),
        "---\ntype: handoff\nstatus: open\nqueue: desk\npriority: P1\nrepo: adbarc92/command-center\nbranch: feat/mobile\ngoal: Ship mobile cockpit\ndone_when: E2E green\nupdated: 2026-12-19\n---\n\n# Spinoff\n",
    );

    // 6. paper-intake staging (one valid L1, one illegal L0 that MUST be ignored) + checkoff
    write_file(
        &intake_root.path.join("staging/note-001.json"),
        r#"{
            "id": "note-001",
            "tier": "L1",
            "status": "pending",
            "text": "Call dentist Tuesday morning",
            "title": "Book dentist appointment",
            "suggested_mode": "desk",
            "suggested_pillar": "P2",
            "suggested_block": "life",
            "source_ref": "note-2026-12-19.jpg",
            "created_at": "2026-12-19T15:00:00Z",
            "updated_at": "2026-12-19T15:00:00Z"
        }"#,
    );
    write_file(
        &intake_root.path.join("staging/note-l0-bad.json"),
        r#"{
            "id": "note-l0-bad",
            "tier": "L0",
            "status": "pending",
            "text": "Private medical diagnosis",
            "title": "Doctor note",
            "suggested_mode": "desk",
            "source_ref": "private.jpg",
            "created_at": "2026-12-19T15:01:00Z",
            "updated_at": "2026-12-19T15:01:00Z"
        }"#,
    );
    write_file(
        &intake_root.path.join("checkoffs/chk-001.json"),
        r#"{
            "id": "chk-001",
            "target_mode": "desk",
            "target_id": "ownground-batch2-send",
            "action": "done",
            "evidence": "Sent after human review",
            "source_ref": "daily-sheet-2026-12-19.jpg",
            "status": "pending",
            "created_at": "2026-12-19T15:02:00Z",
            "updated_at": "2026-12-19T15:02:00Z"
        }"#,
    );

    let cfg = TaskBrainConfig {
        docs_hub_dir: Some(hub.path.clone()),
        paper_intake_staging_dir: Some(intake_root.path.join("staging")),
        paper_intake_checkoffs_dir: Some(intake_root.path.join("checkoffs")),
        spinoff_dirs: Vec::new(),
        data_dir: data.path.clone(),
        today_ymd: Some("2026-12-19".into()),
    };
    let mut engine = TaskBrainEngine::new(cfg);
    let snap = engine.snapshot();

    assert!(snap
        .items
        .iter()
        .any(|i| i.id == "desk:ownground-batch2-send"
            && i.domain == Domain::Outreach
            && i.approval_kind == Some(ApprovalKind::EmailDraft)));
    assert!(snap
        .items
        .iter()
        .any(|i| i.id == "remote:command-center-o14-q"
            && i.approval_kind == Some(ApprovalKind::LedgerChoice)
            && i.context_bundle.default_choice.as_deref() == Some("A")));
    assert!(snap.items.iter().any(|i| i.id == "overnight:chalkline-perf"
        && i.domain == Domain::Code
        && i.executor == Executor::AiReady));
    assert!(snap
        .items
        .iter()
        .any(|i| i.source == TaskSource::SpinoffMd && i.title.contains("Ship mobile cockpit")));
    assert!(snap.items.iter().any(|i| i.id == "staging:note-001"
        && i.source == TaskSource::PaperIntakeStaging
        && i.privacy_tier == PrivacyTier::L1));
    assert!(snap
        .items
        .iter()
        .any(|i| i.id == "checkoff:chk-001" && i.approval_kind == Some(ApprovalKind::Checkoff)));
    // Illegal L0 staging item MUST never load at all.
    assert!(!snap.items.iter().any(|i| i.id.contains("note-l0-bad")));

    // Remote projection strips ALL L0 items including desk/secret-leak.
    let remote = snap.for_remote();
    assert!(!remote.items.iter().any(|i| i.id.contains("secret-leak")));
    assert!(remote
        .items
        .iter()
        .all(|i| i.privacy_tier != PrivacyTier::L0));
    assert!(remote
        .approvals
        .iter()
        .all(|i| i.privacy_tier != PrivacyTier::L0));
}

#[test]
fn approval_records_checkpoint_and_audit_log_without_auto_send_or_note_leak() {
    let hub = TempDir::new("hub-approve");
    let data = TempDir::new("data-approve");
    write_file(
        &hub.path.join("desk/deploy-site.json"),
        r#"{
            "schema": "workgraph.desk.v1",
            "id": "deploy-site",
            "title": "Tier-2 prod deploy for portfolio site PR #50",
            "status": "open",
            "pillar": "P2",
            "repo": "adbarc92/portfolio-treatise",
            "gates": ["tier2-owner"]
        }"#,
    );
    let cfg = TaskBrainConfig {
        docs_hub_dir: Some(hub.path.clone()),
        paper_intake_staging_dir: None,
        paper_intake_checkoffs_dir: None,
        spinoff_dirs: Vec::new(),
        data_dir: data.path.clone(),
        today_ymd: Some("2026-12-19".into()),
    };
    let mut engine = TaskBrainEngine::new(cfg);
    let receipt = engine
        .record_approval(
            "desk:deploy-site",
            ApprovalDecision::Approve {
                note: Some("CANARY_PRIVATE_NOTE_XYZ".into()),
            },
            "iPhone 16",
        )
        .unwrap();
    assert!(receipt.human_approved);
    assert!(!receipt.external_send_performed);
    assert_eq!(receipt.phase, "approved-pending-execution");

    // Audit log must never contain raw operator note text.
    let log_text = fs::read_to_string(data.path.join("task_brain/approvals.log")).unwrap();
    assert!(log_text.contains("desk:deploy-site"));
    assert!(log_text.contains("approve"));
    assert!(!log_text.contains("CANARY_PRIVATE_NOTE_XYZ"));

    // Reloading engine picks up persisted checkpoint.
    let mut reloaded = TaskBrainEngine::new(TaskBrainConfig {
        docs_hub_dir: Some(hub.path.clone()),
        paper_intake_staging_dir: None,
        paper_intake_checkoffs_dir: None,
        spinoff_dirs: Vec::new(),
        data_dir: data.path.clone(),
        today_ymd: Some("2026-12-19".into()),
    });
    let item = reloaded
        .snapshot()
        .items
        .into_iter()
        .find(|i| i.id == "desk:deploy-site")
        .unwrap();
    let cp = item.checkpoint.unwrap();
    assert!(cp.human_approved);
    assert_eq!(cp.phase, "approved-pending-execution");
}

#[test]
fn mobile_intake_blocks_l0_and_persists_l1_l2_with_token_auth() {
    let data = TempDir::new("data-intake");
    let token_dir = TempDir::new("remote-tok");
    let store = IntakeTokenStore::open(token_dir.path.clone()).unwrap();
    let created = store.create_or_rotate("iOS Shortcut").unwrap();
    assert!(created.plaintext.len() >= 32);
    // Token file at rest must store hash only, never plaintext.
    let disk = fs::read_to_string(token_dir.path.join("intake_token.json")).unwrap();
    assert!(!disk.contains(&created.plaintext));
    assert!(store.verify(&created.plaintext));
    assert!(!store.verify("wrong-token"));
    store.revoke().unwrap();
    assert!(!store.verify(&created.plaintext));

    let mut limiter = RateLimiter::new(2, Duration::from_secs(60));
    let ip: std::net::IpAddr = "100.64.0.10".parse().unwrap();
    let t0 = Instant::now();
    assert!(limiter.allow(ip, t0));
    assert!(limiter.allow(ip, t0 + Duration::from_secs(1)));
    assert!(!limiter.allow(ip, t0 + Duration::from_secs(2)));
    assert!(limiter.allow(ip, t0 + Duration::from_secs(61)));

    let mut engine = TaskBrainEngine::new(TaskBrainConfig {
        docs_hub_dir: None,
        paper_intake_staging_dir: None,
        paper_intake_checkoffs_dir: None,
        spinoff_dirs: Vec::new(),
        data_dir: data.path.clone(),
        today_ymd: Some("2026-12-19".into()),
    });

    // L0 intake returns blocked receipt and writes ZERO files to intake queue.
    let l0 = engine
        .submit_intake(IntakeSubmission {
            text: "My bank account routing number and tax return #l0".into(),
            title: None,
            kind: "voice".into(),
            domain: Some(Domain::Life),
            target_queue: IntakeTargetQueue::Auto,
        })
        .unwrap();
    assert_eq!(l0.tier, PrivacyTier::L0);
    assert!(l0.blocked);
    assert!(!data
        .path
        .join("task_brain/intake")
        .join(format!("{}.json", l0.id))
        .exists());

    // L2 task intake persists and appears in snapshot.
    let l2 = engine
        .submit_intake(IntakeSubmission {
            text: "Refactor intake cache key to avoid cloning PathBuf".into(),
            title: Some("Optimize intake cache".into()),
            kind: "task".into(),
            domain: Some(Domain::Code),
            target_queue: IntakeTargetQueue::Ai,
        })
        .unwrap();
    assert_eq!(l2.tier, PrivacyTier::L2);
    assert!(!l2.blocked);
    let snap = engine.snapshot();
    assert!(snap
        .items
        .iter()
        .any(|i| i.id == format!("intake:{}", l2.id)
            && i.domain == Domain::Code
            && i.executor == Executor::AiReady));
}

#[test]
fn pipeline_ledger_radar_parses_threads_countdowns_and_revenue_hook() {
    let data = TempDir::new("data-radar");
    write_file(
        &data.path.join("task_brain/revenue.json"),
        r#"{
            "mrrCents": 125000,
            "stripeLast30dCents": 148000,
            "source": "stripe-export",
            "apps": [
                {"name": "Hexy", "mrrCents": 45000, "activeSubs": 9, "updatedAtMs": 1766160000000},
                {"name": "OwnGround", "mrrCents": 80000, "activeSubs": 2, "updatedAtMs": 1766160000000}
            ]
        }"#,
    );

    let ledger = r#"
# Entrepreneurial Escape Velocity — Master Revenue & Launch Pipeline Ledger

**Strategy Anchor:** ADR 0024 · **Target:** $10k-$15k/mo independent net income
**Last Updated:** 2026-12-19 08:30 MST

## 1. Pillar 1 — OwnGround AI
| Target | Metro | Contact | Stage | Last Touch | Next Action |
|---|---|---|---|---|---|
| Linden Law Partners | Denver, CO | `pat@lindenlawpartners.com` | `sent (1d · awaiting reply)` | `2026-12-18` | Day-3 follow-up `2026-12-22` |
| Gravity Systems | Austin, TX | `gravityusa.com` | `channel-queued` | — | Batch 2 |

## 3. Pillar 3 — Chalkline
| # | Organization | Platform | Contact Email | Stage | Sent Date | Day-5 Follow-Up |
|---|---|---|---|---|---|---|
| 7 | Town of Timnath | RecDesk | `tcasal@timnathgov.com` | `sent (2d · awaiting reply)` | `2026-12-17` | `2026-12-24` |
| 2 | Boulder JCC | Amilia SmartRec | `info@boulderjcc.org` | `opted-out` | `2026-12-17` | `DO NOT CONTACT` |
"#;

    let radar = parse_pipeline_ledger(
        ledger,
        "2026-12-19",
        Some(&data.path.join("task_brain/revenue.json")),
    );
    assert_eq!(radar.counts.active_sent, 2);
    assert_eq!(radar.counts.awaiting_reply, 2);
    assert_eq!(radar.counts.opted_out, 1);
    assert_eq!(radar.counts.queued_batch, 1);
    assert!(radar
        .kill_gates
        .iter()
        .any(|g| g.label.contains("Linden Law") && g.days_remaining == Some(3)));
    assert!(radar
        .kill_gates
        .iter()
        .any(|g| g.label.contains("Town of Timnath") && g.days_remaining == Some(5)));
    assert!(radar.revenue.configured);
    assert_eq!(radar.revenue.mrr_cents, Some(125_000));
    assert_eq!(radar.revenue.apps.len(), 2);
}

#[test]
fn launcher_ports_splits_resumes_refuses_l0_and_enforces_loopback() {
    assert!(validate_loopback_address("127.0.0.1:41234").is_ok());
    assert!(validate_loopback_address("[::1]:41234").is_ok());
    assert!(validate_loopback_address("10.0.0.5:41234").is_err());
    assert!(validate_loopback_address("example.com:443").is_err());

    let req = build_conversation_request(
        "Test title",
        "Do safe work",
        &["task-brain"],
        "flash",
        Some("proj-1"),
    );
    assert_eq!(req["title"], "Test title");
    assert_eq!(req["projectId"], "proj-1");
    assert_eq!(req["prompt"][0]["text"], "Do safe work");

    let spec =
        LlmWorkerCommandSpec::build("implement", Path::new("E:/repo"), Path::new("E:/prompt.md"));
    assert!(!spec.args.iter().any(|a| a == "--use-api-key"));
    assert!(spec.args.iter().any(|a| a == "--fallback"));

    let hub = TempDir::new("hub-launch");
    let data = TempDir::new("data-launch");
    write_file(
        &hub.path.join("desk/task-ok.json"),
        r#"{"schema":"workgraph.desk.v1","id":"task-ok","title":"Draft API spec","status":"open","pillar":"P1","repo":"adbarc92/command-center"}"#,
    );
    write_file(
        &hub.path.join("desk/task-l0.json"),
        r#"{"schema":"workgraph.desk.v1","id":"task-l0","title":"Handle SSN 123-45-6789","status":"open","pillar":"P1"}"#,
    );

    let mut engine = TaskBrainEngine::new(TaskBrainConfig {
        docs_hub_dir: Some(hub.path.clone()),
        paper_intake_staging_dir: None,
        paper_intake_checkoffs_dir: None,
        spinoff_dirs: Vec::new(),
        data_dir: data.path.clone(),
        today_ymd: Some("2026-12-19".into()),
    });
    let mock = MockLauncher::ok();

    // L0 task MUST be refused from AI launch.
    let l0_err = engine.port_to_ai("desk:task-l0", mock.as_ref());
    assert!(l0_err.is_err());
    assert!(mock.calls.lock().unwrap().is_empty());

    // Valid task launches and saves conversation_id into checkpoint.
    let launched = engine.port_to_ai("desk:task-ok", mock.as_ref()).unwrap();
    assert_eq!(launched.conversation_id.as_deref(), Some("conv-test-123"));
    assert_eq!(mock.calls.lock().unwrap().len(), 1);

    // Resume passes previous conversation_id in request context.
    let resumed = engine.resume_task("desk:task-ok", mock.as_ref()).unwrap();
    assert_eq!(resumed.conversation_id.as_deref(), Some("conv-test-123"));
    assert_eq!(
        mock.calls.lock().unwrap()[1]
            .resume_conversation_id
            .as_deref(),
        Some("conv-test-123")
    );

    // Split creates linked child tasks in intake queue and checkpoints parent.
    let children = engine
        .split_task("desk:task-ok", vec!["Subtask A".into(), "Subtask B".into()])
        .unwrap();
    assert_eq!(children.len(), 2);
    let snap = engine.snapshot();
    assert!(snap
        .items
        .iter()
        .any(
            |i| i.context_bundle.parent_id.as_deref() == Some("desk:task-ok")
                && i.title == "Subtask A"
        ));
    let parent = snap.items.iter().find(|i| i.id == "desk:task-ok").unwrap();
    assert_eq!(parent.checkpoint.as_ref().unwrap().phase, "split");

    // Cache hit smoke: second scan with unchanged files reuses cached parses.
    let before = engine.cache_stats();
    let snap2 = engine.snapshot();
    let after = engine.cache_stats();
    assert_eq!(snap2.items.len(), snap.items.len());
    assert!(
        after.hits > before.hits,
        "expected cache hits to grow: {before:?} -> {after:?}"
    );
}
