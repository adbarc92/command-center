# Daily Brief (`O24` — Work-Day Start Summary Viewer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the local-first, acceleration-oriented Daily Brief (`O24`) viewer in Vantage with a dedicated Rust aggregator (`daily_brief.rs`), two-category digest, small collapsible provisional-decision audit strip, decision-consolidated Spinoff cards, and full unit + Playwright E2E coverage.

**Architecture:** Adds `'brief'` as a third top-level `Destination` in `App.svelte` / `workbench.svelte.ts` (keeping `Sessions` mounted underneath) backed by an isolated Rust module `cockpit/ui/src-tauri/src/daily_brief.rs` exposing four `async` Tauri commands (`daily_brief_local`, `daily_brief_remote`, `daily_brief_record_decisions`, `daily_brief_ack_provisional`). The frontend reads local data and cached `C7b` usage first, enriches PR/CI checks asynchronously via `gh`, and writes answered decisions back to briefs atomically before launching via existing `store.pickUp`.

**Tech Stack:** Rust (`tauri`, `serde`, `serde_json`, `tokio`), Svelte 5 (`$state`, `$derived`, `$effect`), TypeScript, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-12-daily-brief-o24-design.md`

## Global Constraints

- Never edit `SpinoffDialog.svelte`, `HandoffDialog.svelte`, or `handoffs.rs` (parallel Spinoff agent boundary).
- Never edit `docs/work-graph.{json,md}`, `docs/ROADMAP.md`, `docs/STATUS.md`, or `docs/handoffs/*` on this feature PR (`K8`).
- Every `#[tauri::command]` MUST be `pub async fn` (`tests/tauri_command_threading.rs`) and registered in `tauri::generate_handler![]` (`tests/ipc_contract.rs`).
- Every filesystem path validated with `reach::stays_here`; writes reject symlinks/junctions and use atomic temp-file + `sync_all` + rename.
- Subprocesses (`git`, `gh`) use fixed argv arrays (no shell), `--no-optional-locks` for `git`, bounded timeouts (3s `git` / 5s `gh`), and `CREATE_NO_WINDOW` on Windows.
- Default keyboard shortcut for `dailyBrief` is unbound (`''`), never `Ctrl+Shift+U` (`K5`).
- Never auto-trigger `plan_usage_read` when `C7b` is off; read cached in-memory `planUsage` rows only.
- Never silently commit `*(Rec: ...)*` defaults; **Launch all ready** launches only disk-ready (`unansweredCount === 0`) open unclaimed cards up to cap `4`.
- Provisional decisions render as a small, collapsed-by-default optional audit strip.

## Review Focus

- **Path traversal & symlink escape on `daily_brief_record_decisions`:** `file` containing `../` or pointing through a symlinked `docs/handoffs/` must be rejected without touching disk — pinned in Task 1 Rust unit tests.
- **Idempotent decision updates & reconciliation:** Re-saving edited answers on a brief that already has `## Decisions (YYYY-MM-DD)` updates bullets in place instead of duplicating sections, and `daily_brief_local` matches answers back to `## Open questions` case-insensitively — pinned in Task 1 Rust unit tests.
- **Malformed/corrupt overnight JSON or `state.json`:** One broken `.json` file under `overnight/runs/` or an unreadable `state.json` must never fail the whole `daily_brief_local` scan — pinned in Task 1 Rust unit tests.
- **Refresh preserves active morning window:** Clicking Refresh during a morning session must not advance `since_ms` to "now" and wipe out the digest — pinned in Task 2 Vitest store tests.
- **Non-blocking local render when `gh` fails or `C7b` is off:** Local digest renders immediately while `daily_brief_remote` is still pending or fails with `gh_unavailable`, and `planUsage.running === false` shows quiet `"Plan usage off"` without calling `planUsage.refresh()` — pinned in Task 3 Vitest & Task 4 Playwright E2E tests.

---

### Task 1: Rust `daily_brief` Backend Module & Command Registration

**Files:**
- Create: `cockpit/ui/src-tauri/src/daily_brief.rs`
- Modify: `cockpit/ui/src-tauri/src/lib.rs` (declare `mod daily_brief;` and register the 4 commands in `generate_handler![]`)

**Interfaces:**
- Consumes: `crate::reach`, `crate::config` (`app_config_dir`), `tauri::AppHandle`, `tauri::Manager`
- Produces:
  - `pub async fn daily_brief_local(app: AppHandle, project_folders: Vec<String>, handoff_folders: Vec<String>, since_ms: Option<i64>) -> Result<DailyBriefLocal, String>`
  - `pub async fn daily_brief_remote(project_folders: Vec<String>) -> Result<DailyBriefRemote, String>`
  - `pub async fn daily_brief_record_decisions(req: RecordDecisionsRequest) -> Result<RecordDecisionsResult, String>`
  - `pub async fn daily_brief_ack_provisional(app: AppHandle, run_id: String, decision_id: String) -> Result<(), String>`
  - `pub async fn daily_brief_mark_viewed(app: AppHandle, viewed_at_ms: i64) -> Result<(), String>` (persists `lastViewedMs` cleanly when leaving or marking caught up)

- [ ] **Step 1: Write `daily_brief.rs` core structs, parsers, state persistence, git/gh runners, and comprehensive unit tests**
  - Structs (`#[serde(rename_all = "camelCase")]`): `DailyBriefLocal`, `DailyBriefRemote`, `OvernightRunSummary`, `OvernightLane`, `ProvisionalDecision`, `ProjectStatusSummary`, `CommitSummary`, `WorkGraphSummary`, `ReadyNodeSummary`, `SpinoffDecisionCard`, `DecisionQuestion`, `RecordDecisionsRequest`, `DecisionAnswerInput`, `RecordDecisionsResult`, `RemoteRepoStatus`, `RemotePrSummary`, `BriefState`.
  - Pure testable core functions (`build_local_with`, `record_decisions_with`, `ack_provisional_in`, `mark_viewed_in`, `parse_open_questions`, `parse_recorded_decisions`, `parse_md_provisional_decisions`, `summarize_work_graph`, `merge_decisions_section`).
  - Unit tests covering: JSON run-log loading + corrupt file tolerance, markdown run-log `provisional_decisions` YAML extraction, numbered/bulleted `## Open questions` + `*(Rec: ...)*` parsing, `## Decisions` label reconciliation, idempotent `record_decisions_with` + `updated` front-matter bump + traversal/symlink rejection, `ack_provisional_in` + `mark_viewed_in` state persistence, `summarize_work_graph` hard-dep filtering for `readyCount` and `openGateCount`, and active vs. quiet repo classification.
- [ ] **Step 2: Register module and all 5 `#[tauri::command]` functions in `cockpit/ui/src-tauri/src/lib.rs`**
- [ ] **Step 3: Run Rust tests (`cargo test`) including `daily_brief`, `ipc_contract`, and `tauri_command_threading`**
  - Run: `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml daily_brief`
  - Run: `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --test tauri_command_threading`
  - Expected: All pass.
- [ ] **Step 4: Commit Task 1**

---

### Task 2: Daily Brief Frontend Types, API, Store, and Shell Wiring

**Files:**
- Create: `cockpit/ui/src/lib/brief/types.ts`
- Create: `cockpit/ui/src/lib/brief/api.ts`
- Create: `cockpit/ui/src/lib/brief/store.svelte.ts`
- Create: `cockpit/ui/src/lib/brief/store.svelte.test.ts`
- Modify: `cockpit/ui/src/lib/sessions/keys.ts` (add `'dailyBrief'` command, unbound default chord `''`, `scope: 'app'`)
- Modify: `cockpit/ui/src/lib/sessions/store.svelte.ts` (expose read-only `handoffFolders: readonly string[]` getter delegating to `#handoffFolders.list`)
- Modify: `cockpit/ui/src/lib/shell/workbench.svelte.ts` (extend `Destination = 'sessions' | 'brief' | 'settings'`)
- Modify: `cockpit/ui/src/lib/shell/TopBar.svelte` (add quiet **Daily Brief** button with passive/exact attention dot)
- Modify: `cockpit/ui/src/lib/shell/StatusBarView.svelte` (show back-to-sessions arrow when `workbench.view === 'brief'`)
- Modify: `cockpit/ui/src/App.svelte` (register `'dailyBrief'` command and mount `DailyBrief` inside `<svelte:boundary>` when `view === 'brief'`)

**Interfaces:**
- Consumes: Tauri commands from Task 1, `SessionsStore` (`workspaces`, `handoffFolders`, `resumable`, `profiles`, `pickUp`, `refreshHandoffs`, `selectedTab`), `planUsage` (`running`, `rows`), `workbench`.
- Produces: `dailyBrief` singleton (`DailyBriefStore`), `defaultDailyBriefApi`, `Destination = 'sessions' | 'brief' | 'settings'`, `CommandId` `'dailyBrief'`.

- [ ] **Step 1: Create `types.ts`, `api.ts`, and `store.svelte.ts`**
  - `DailyBriefStore`: `load(opts)`, `refresh()` (preserves `activeWindowStartMs`), `setWindowPreset(preset)`, `setAnswer(handoffId, questionId, value)`, `fillRecommended(handoffId)`, `saveDecisions(card)`, `applyAndLaunch(card, profileId)`, `launchAllReady(profileId)` (hard cap 4, disk-ready only), `ackProvisional(runId, decisionId)`, `markViewed()`, `attentionCount(store)`.
  - Includes inactive `narrative` slot (`string | null`) reserved for optional future AI summary pass.
- [ ] **Step 2: Write `store.svelte.test.ts` covering local-first render while remote is pending, refresh window preservation, `Launch all ready` disk-ready-only + cap 4, idempotent save/apply, provisional ack, and `attentionCount` passive vs. loaded transition**
- [ ] **Step 3: Wire `keys.ts`, `store.svelte.ts` (`handoffFolders`), `workbench.svelte.ts`, `TopBar.svelte`, `StatusBarView.svelte`, and `App.svelte`** (with placeholder/stub import resolved in Task 3 or together before running full Vitest).

---

### Task 3: Daily Brief View & Subcomponents + Component Tests

**Files:**
- Create: `cockpit/ui/src/lib/brief/ProvisionalAuditStrip.svelte`
- Create: `cockpit/ui/src/lib/brief/OvernightBand.svelte`
- Create: `cockpit/ui/src/lib/brief/ProjectStatusBand.svelte`
- Create: `cockpit/ui/src/lib/brief/SpinoffDecisionCard.svelte`
- Create: `cockpit/ui/src/views/DailyBrief.svelte`
- Create: `cockpit/ui/src/views/DailyBrief.test.ts`

**Interfaces:**
- Consumes: `DailyBriefStore`, `SessionsStore`, `PlanUsageStore`, `workbench`.
- Produces: `DailyBrief.svelte` view mounted by `App.svelte`.

- [ ] **Step 1: Build `ProvisionalAuditStrip.svelte`, `OvernightBand.svelte`, `ProjectStatusBand.svelte`, `SpinoffDecisionCard.svelte`, and `DailyBrief.svelte`**
  - Uses existing `app.css` tokens (`--surface-0`, `--surface-1`, `--surface-2`, `--border`, `--accent`, `--fg`, `--fg-muted`, `ui-btn`, `ui-input`, `ui-select`, `ui-badge`, `ui-num`).
  - Acceleration-first layout: compact header (window selector + cached `C7b` chips or quiet `"Plan usage off"` link + **Mark caught up** + **Refresh**), 2-column top digest (Category 1 Overnight Runs with collapsed optional `ProvisionalAuditStrip`; Category 2 Workspace Status with active repos + collapsed `"N repos quiet ▸"`), main Ready-to-Loose section with **Launch all ready** + `SpinoffDecisionCard` list.
  - `Spin off fix` on an expanded provisional decision opens `workbench.spinoff` pre-filled with goal & folder.
  - `Escape` outside inputs returns to `'sessions'`.
- [ ] **Step 2: Write `DailyBrief.test.ts` testing rendering, collapsed provisional audit expand/Accept/Spin-off-fix, quiet repos expand, disabled `C7b` non-blocking, inline answer + Use rec + Apply & Launch, Launch all ready, and TopBar/StatusBar navigation**
- [ ] **Step 3: Run `npm test` and `npm run check` in `cockpit/ui`**
  - Expected: All Vitest tests and svelte-check pass cleanly.
- [ ] **Step 4: Commit Tasks 2 & 3**

---

### Task 4: Playwright E2E Harness Support & `15-daily-brief.spec.ts` + Full Verification

**Files:**
- Modify: `cockpit/ui/e2e/harness/tauri-bridge.ts` (add `dailyBrief` fixture state and handlers for `daily_brief_local`, `daily_brief_remote`, `daily_brief_record_decisions`, `daily_brief_ack_provisional`, `daily_brief_mark_viewed`)
- Create: `cockpit/ui/e2e/specs/15-daily-brief.spec.ts`

- [ ] **Step 1: Add Daily Brief IPC mock handlers and fixtures to `cockpit/ui/e2e/harness/tauri-bridge.ts`**
- [ ] **Step 2: Create `cockpit/ui/e2e/specs/15-daily-brief.spec.ts`**
  - Verifies opening Daily Brief from TopBar & Command Palette (`> Daily Brief`) while keeping live sessions mounted.
  - Verifies two-category digest (Overnight Runs + active/collapsed quiet repos + async remote PR/CI badges) and disabled `C7b` non-blocking behavior.
  - Verifies collapsed provisional audit strip expands on click, supports **Accept** (`daily_brief_ack_provisional`) and **Spin off fix** (pre-filled `SpinoffDialog`).
  - Verifies inline decision answering (**Use rec** + custom input) → **Apply & Launch** (`daily_brief_record_decisions` + background tab launch), and **Launch all ready** strictly skipping unanswered cards while launching disk-ready cards.
- [ ] **Step 3: Build production UI bundle and run full local verification suite**
  - `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml` (including `ipc_contract` & `tauri_command_threading`)
  - `npm run check` and `npm test` in `cockpit/ui`
  - `npm run build` and `npx playwright test` in `cockpit/ui`
- [ ] **Step 4: Commit Task 4 and run independent review check on the diff**
