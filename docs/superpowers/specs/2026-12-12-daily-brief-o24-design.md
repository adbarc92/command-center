# Daily Brief (`O24` — Work-Day Start Summary Viewer) — Design

**Date:** 2026-12-12 · **Status:** proposed (owner approved 2026-12-12 for O24 implementation) · **Work Graph:** `O24` · **Decisions:** [Decision 0015](../../decisions/0015-overnight-work-and-workday-summary.md), [Decision 0010](../../decisions/0010-spinoff-start-now-or-later.md)

**Builds on:**
- [Overnight Broadcast & Work-Day Start Summary Design (2026-12-11)](./2026-12-11-overnight-broadcast-and-workday-summary-design.md) §3
- Native Spinoff Registry (`O17b` + `O21`, `docs/handoffs/spinoff-*.md`)
- Plan Usage (`C7b`, `cockpit/ui/src/lib/usage/store.svelte.ts`)
- Work Graph reader (`cockpit/ui/src-tauri/src/graph.rs`)

---

## 1. Intent & Why

The **primary purpose of the Daily Brief is morning acceleration**: when the operator sits down at the start of the day, they should orient across every pinned repository in under 2 minutes, resolve blocking open questions in one pass, and loose agents onto ready work immediately.

The **primary purpose of provisional decisions is auditability**: overnight runs record non-critical choices (`provisional`) so the operator can go back and inspect or reverse them when needed. In the Daily Brief, provisional decisions are a **small, optional, collapsible audit strip** — never a loud wall that slows down morning momentum.

This view ships before the Overnight Broadcast engine (`O22` / `O14b`). It is immediately useful on day 1 for cross-project workspace status, existing `docs/runs/*.md` logs, and decision-consolidated Spinoff cards, while defining the canonical `<app_config_dir>/overnight/runs/*.json` schema that `O22`/`O14b` will write into later.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Sub-second local-first load:** Initial render reads only local files, local git metadata, and cached in-memory `C7b` usage — zero network calls or slow CLI helpers block first paint.
- **Two-category ultra-brief top digest:**
  - **Category 1 — Overnight Runs:** 1–2 lines per lane (repo, PR/checks, outcome, spend vs. budget, parked blocker link), with a compact, collapsed-by-default **provisional decisions audit pill** (`▸ N provisional decisions (audit)`).
  - **Category 2 — Cross-Project Workspace Status:** Active pinned repos only (commits since window start, open PRs / red CI once async enrichment arrives, open decision gates, top 1–2 ready work-graph nodes). Quiet repos collapse to a single expandable line.
- **Decision-consolidated Spinoff cards ("Ready to Loose"):** Parses open questions from open spinoff/handoff briefs, presents inline answer controls (pre-filled with recommended defaults when present), writes recorded decisions back to the brief on disk, and launches agents in background tabs via `store.pickUp`.
- **Clean extension point for optional AI narrative:** Deterministic local data powers the brief; the header/store exposes a clean, inactive hook slot so an opt-in "Summarize with AI" narrative pass can be added later without changing the core data pipeline.
- **Zero collision with parallel Spinoff work:** Isolated in its own Rust module (`daily_brief.rs`) and UI folder (`src/lib/brief/` + `src/views/DailyBrief.svelte`), without editing `SpinoffDialog.svelte`, `HandoffDialog.svelte`, or `handoffs.rs`.
- **Reusable snapshot for Remote Control PWA v2 (`R5`):** The Rust `DailyBriefLocal` / `DailyBriefRemote` structs are bounded and directly serializable for future `/api/ws` streaming.

### Non-Goals
- Implementing the Overnight Broadcast orchestrator (`O22` / `O14b`).
- Calling an LLM automatically or shipping the optional AI narrative generator in this PR.
- Adding Remote Control PWA v2 (`R5`) routes or WebAuthn mutation gates (`G-R5`).
- Automated one-click `git revert` for provisional decisions (reversal uses **Spin off fix**).
- Modifying `SpinoffDialog`, `HandoffDialog`, or `handoffs.rs`.

### Anti-Goals
- **Blocking render on network or disabled `C7b`:** Opening Daily Brief must never wait on `gh` or trigger `plan_usage_read` when `C7b` is off.
- **Slowing down the morning with audit noise:** Provisional decisions must stay collapsed behind a small optional pill; inactive repos must stay collapsed.
- **Interrupting live work:** Opening Daily Brief never auto-steals focus on app startup and never unmounts `Sessions` (all live terminals and chats stay mounted underneath).
- **Unsafe filesystem/process access:** Never follow symlinks/junctions on write, never cross UNC/network roots (`reach::stays_here`), never invoke shell interpolation for `git`/`gh`, and never flash console windows on Windows (`CREATE_NO_WINDOW`).

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs |
|----------|---------|------------|
| **1. Dedicated `DailyBrief` top-level view + Rust `daily_brief` local aggregator *(Chosen)*** | Adds `'brief'` to `Destination` in `App.svelte` / `workbench.svelte.ts`, triggered by a quiet **Daily Brief** button on the right side of `TopBar` + Command Palette (`> Daily Brief`). New Rust module `src-tauri/src/daily_brief.rs` handles local scanning, decision writing, provisional ack persistence, and async `gh` enrichment. | Clean isolation from active Spinoff work; calm full-width space for multi-project scanning and inline decisions; Rust snapshot structs directly reusable by future `R5` PWA. Slightly more shell wiring (`Destination`, `TopBar`, `StatusBar` back button) than an overlay. |
| **2. Slide-over `Cover` sheet inside `Sessions` + TypeScript-composed scan** | Opens as an overlay over `Sessions` composing existing frontend stores with small Rust helpers. | Smaller shell diff, but cramped for multi-project digests + inline decision cards, and scatters aggregation in TypeScript where Rust-served `R5` cannot reuse it. |
| **3. Pinned special tab inside `GroupFrame` tab strip** | Adds a `'brief'` tab kind alongside chat/terminal tabs. | Allows split-view beside a session, but cuts across tab layout, persistence, drag-and-drop, and switcher internals in `store.svelte.ts` — high blast radius and collision risk with Spinoff background-tab work. |

**Why Approach 1 was picked:** It directly serves morning acceleration with full-width clarity, stays completely out of the Spinoff agent's files, keeps live sessions untouched underneath, and establishes a Rust-side snapshot model reusable by `R5`.

---

## 4. Detailed Design

### 4.1 Shell Entry & Navigation

- **`workbench.svelte.ts`:**
  - Extend `Destination = 'sessions' | 'brief' | 'settings'`.
  - Keep `Sessions` mounted (`hidden={view !== 'sessions'}`) in `cockpit/ui/src/App.svelte:185` (`App.svelte`); mount `DailyBrief` inside an error boundary when `view === 'brief'` (matching `Settings`).
- **`keys.ts` & Command Palette:**
  - Add `CommandId` `'dailyBrief'` (`label: 'Daily Brief'`, `scope: 'app'`, `chord: { mac: '', other: '' }` — unbound by default and customizable in Settings → Keyboard; never `Ctrl+Shift+U` per `K5`).
  - Registered in `App.svelte` alongside `'settings'`; running it toggles `workbench.show('brief')` (or returns to `'sessions'` if already on `'brief'`).
- **`TopBar.svelte` & `StatusBarView.svelte`:**
  - Right slot of `TopBar.svelte` (currently an empty `<div class="side"></div>`) hosts a quiet **Daily Brief** button (`data-testid="nav-daily-brief"`, `aria-pressed={workbench.view === 'brief'}`).
  - **Attention dot (`attentionCount`, agent call):** Zero `git`/`gh` subprocesses run on cold start. Before Daily Brief has been opened in the current session, the dot reflects a passive count from existing `store.resumable` (open, unclaimed spinoff/handoff briefs). Once `daily_brief_local` has run, `attentionCount` updates to the exact count of `(unclaimed briefs with unansweredCount > 0) + (overnight runs with parked/failed blockers whose timestamp > lastViewedMs)`. Viewing Daily Brief and leaving (or clicking **Mark caught up**) advances `lastViewedMs`, clearing seen overnight blockers.
  - In `StatusBarView.svelte`, when `workbench.view === 'brief'`, the bottom-left icon shows the **Back to sessions** arrow (same pattern as `inSettings`), and `Escape` in `DailyBrief` (when not focused in an input/textarea) returns to `'sessions'`.

### 4.2 Backend Module (`cockpit/ui/src-tauri/src/daily_brief.rs`)

Registered in `lib.rs` (4 commands) and mirrored in `cockpit/ui/src/lib/brief/types.ts`:

#### Commands
1. `daily_brief_local(project_folders: Vec<String>, handoff_folders: Vec<String>, since_ms: Option<i64>) -> Result<DailyBriefLocal, String>`
2. `daily_brief_remote(project_folders: Vec<String>) -> Result<DailyBriefRemote, String>`
3. `daily_brief_record_decisions(req: RecordDecisionsRequest) -> Result<RecordDecisionsResult, String>`
4. `daily_brief_ack_provisional(run_id: String, decision_id: String) -> Result<(), String>`

All filesystem and process work executes inside `tokio::task::spawn_blocking`. Every path is validated with `reach::stays_here`.
- **`project_folders` vs. `handoff_folders` (agent call):**
  - `project_folders`: pinned non-hidden workspaces (`workspaces.filter(w => w.pinned && !w.hidden)`), falling back to all non-hidden `workspaces` when zero workspaces are pinned; deduplicated by canonical git repo root (capped at 50) for `git log`, `work-graph.json`, `docs/runs/*.md`, and `gh pr list`.
  - `handoff_folders`: the full folder set that `SessionsStore` scans for `store.resumable` (all workspaces + known session `projectDir`s, including sibling worktrees, capped at 400), scanned per-worktree and deduplicated by `repo_key|filename` (picking the newest copy) so `card.handoffId` always matches `store.pickUp(card.handoffId)`.

#### Persisted State (`<app_config_dir>/daily-brief/state.json`)
Atomic temp-file + rename JSON file under `app.path().app_config_dir()`:
```json
{
  "version": 1,
  "lastViewedMs": 1797110400000,
  "acknowledgedProvisionals": ["run-2026-12-12-01:prov-001"]
}
```
- `since_ms`: If omitted by caller, uses `lastViewedMs` when within the past 7 days, otherwise defaults to `now - 24h`. `daily_brief_local` returns the resolved `windowStartMs` and updates `lastViewedMs` only when explicitly marked (or when the user refreshes/closes — builder call: updating on explicit "Mark seen" or storing previous `lastViewedMs` for the session so Refresh within the same morning doesn't wipe out the window!). **Required invariant:** Clicking Refresh during the same morning session must preserve the active time window rather than advancing `since_ms` to "now".

#### Category 1: Overnight Runs Schema & Sources
Reads two local sources:
1. **Structured JSON runs (canonical contract for future `O22`/`O14b`):** `<app_config_dir>/overnight/runs/*.json` (up to 20 newest files, max 512 KiB each, filtered by `startedAtMs >= windowStartMs || finishedAtMs >= windowStartMs`). Schema:
   ```ts
   interface OvernightRunFile {
     runId: string;
     startedAtMs: number;
     finishedAtMs?: number | null;
     usagePct?: number | null;
     budgetPct?: number | null;
     lanes: OvernightLane[];
   }
   interface OvernightLane {
     laneId: string;
     repo: string;          // e.g. "owner/repo" or folder name
     folder?: string | null;
     branch?: string | null;
     pr?: number | null;
     prUrl?: string | null;
     outcome: 'completed' | 'parked' | 'failed';
     summary: string;       // 1-line outcome
     checks?: string | null; // e.g. "CI ✓ · S1 ✓ · S2 ✓"
     blocker?: string | null;
     briefFile?: string | null;
     provisionalDecisions?: ProvisionalDecision[];
   }
   interface ProvisionalDecision {
     id: string;
     repo: string;
     pr?: number | null;
     summary: string;
     rationale?: string | null;
     category?: string | null;
     undo?: string | null;
     acknowledged?: boolean; // hydrated from state.json
   }
   ```
2. **Markdown run-log fallback:** Scans `<repo>/docs/runs/*.md` (max 10 newest files per repo modified at or after `windowStartMs`, max 256 KiB each) to extract a compact summary entry and any fenced YAML block containing `provisional_decisions:` so existing manual/pilot overnight runs surface immediately before `O22` ships.

#### Category 2: Cross-Project Workspace Status (Local + Async Remote)
- **Local phase (`daily_brief_local`):** For each folder in `project_folders` (deduplicated by canonical repo root, up to 50, bounded worker parallelism 4):
  - `git log --since=<unix_secs> --max-count=15 --format=%H%x1f%s%x1f%ct` (3s timeout, `CREATE_NO_WINDOW` on Windows, `--no-optional-locks` so it never blocks another agent's git index).
  - Current branch (`git rev-parse --abbrev-ref HEAD` or `.git/HEAD` read).
  - `docs/work-graph.json` (if present, reusing `reach`-safe read, max 4 MiB): evaluates **hard dependencies** (`dep.hard !== false`, satisfied when dep status is `done | dropped`) to match `cockpit/ui/src/lib/graph/state.ts` and `GraphPane` exactly (agent call):
    - `readyCount`: `status == "todo"` task nodes (`kind != "decision" && kind != "gate"`) with all hard deps satisfied.
    - `doingCount`: `status == "doing"` nodes.
    - `openGateCount`: `status == "todo"` gate/decision nodes (`kind == "decision" || kind == "gate"`) with all hard deps satisfied (i.e. `waiting`, excluding future-phase `blocked` gates).
    - `topReady: { id, title }[]`: first 2 ready task nodes in graph order.
  - `active` flag (agent call): `true` if `commits.length > 0 || openSpinoffCount > 0 || openGateCount > 0` (plus upgraded to `true` if remote enrichment finds open PRs or red CI). Quiet repos (zero recent commits, PRs, spinoffs, or unblocked gates — even if they have a static backlog of `readyCount` tasks) collapse under a single expandable `"N repos quiet ▸"` line that still displays their ready counts when expanded.
- **Async remote phase (`daily_brief_remote`):**
  - Invoked by the frontend immediately *after* `daily_brief_local` renders, passing only `project_folders`.
  - Checks if `gh` is available on PATH; if missing, returns `{ status: 'gh_unavailable', repos: [] }` immediately.
  - Otherwise runs `gh pr list --state open --json number,title,url,isDraft,statusCheckRollup --limit 10` per repo (5s timeout, bounded parallelism 4, `CREATE_NO_WINDOW` on Windows).
  - Summarizes `statusCheckRollup` per PR into `'passing' | 'failing' | 'pending' | 'unknown'`. Failures in individual repos never fail the batch (`status: 'partial'`).

#### Decision-Consolidated Spinoff Cards ("Ready to Loose")
- **Parsing (`daily_brief_local`):** Reads open/active briefs in `<worktree>/docs/handoffs/*.md` across `handoff_folders` (same front-matter filter as `handoffs.rs`: `status` in `open | active`, `type` absent or `handoff`, max 200 files/folder, max 256 KiB/file, deduped across worktrees by `repo_key|filename`, picking the newest copy).
- **Question extraction & reconciliation (agent call):**
  - Scans `## Open questions` or `## Decisions needed` (case-insensitive, up to the next `## ` heading) for top-level numbered (`1. ...`) or bulleted (`- ` / `* `) items:
    - `id`: stable index (`q1`, `q2`, …)
    - `label`: leading `**Bold title:**` or first clause
    - `prompt`: full question text (plain text, sanitized)
    - `recommended`: extracted from trailing `*(Rec: ...)*` or `Recommend: ...` when present
    - `recordedAnswer: string | null`: matched from any existing `## Decisions` / `## Decisions (YYYY-MM-DD)` section in the same file by normalized `label` (case-insensitive trimmed match, stripping trailing colons/punctuation).
  - `unansweredCount` equals the number of extracted questions with `recordedAnswer === null`.
- **Recording answers (`daily_brief_record_decisions` — idempotent update-in-place, agent call):**
  - Input: `{ folder, file, answers: { label, prompt, answer }[] }`.
  - Validates `folder` (absolute, local via `reach::stays_here`, no symlink) and `file` (strict `docs/handoffs/<single-normal-filename>.md`, no symlink on `docs/`, `docs/handoffs/`, or target file, existing valid handoff brief ≤ 256 KiB).
  - If a `## Decisions` (or `## Decisions (...)`) section already exists, updates matching `- **<label>:** ...` bullets in place (and updates the section heading date to today) and appends only new labels, so edits and retries after launch errors never create duplicate sections. Otherwise appends a new `## Decisions (YYYY-MM-DD)` section at the end of the file.
  - Updates `updated: YYYY-MM-DD` in YAML front matter so worktree deduplication selects the edited copy.
  - Writes atomically via temp file + `sync_all` + rename.

### 4.3 Frontend Architecture (`cockpit/ui/src/lib/brief/` & `cockpit/ui/src/views/DailyBrief.svelte`)

- **Files:**
  - `cockpit/ui/src/lib/brief/types.ts` — TypeScript mirror of Rust contracts.
  - `cockpit/ui/src/lib/brief/api.ts` — Tauri `invoke` wrappers + Playwright E2E mock bridge support (`window.__vantageMockBrief` / existing mock pattern in `e2e/`).
  - `cockpit/ui/src/lib/brief/store.svelte.ts` — `DailyBriefStore`: holds `local`, `remote`, `windowPreset` (`'since_last' | '24h' | '48h' | '7d'`), `loadingLocal`, `loadingRemote`, `answersByBrief`, `launching`, `error`, plus an optional `narrative` slot (`string | null`) reserved for a future AI summary pass.
  - `cockpit/ui/src/views/DailyBrief.svelte` — Main destination view, composed of:
    - `OvernightBand.svelte` (Category 1 + `ProvisionalAuditStrip.svelte`)
    - `ProjectStatusBand.svelte` (Category 2, active repos + collapsed quiet repos)
    - `SpinoffDecisionCard.svelte` (Ready to Loose cards + inline decision inputs + **Apply & Launch**)
- **User Flows:**
  1. **Orient (< 2 min):** Open Daily Brief → local digest renders immediately; cached `C7b` usage chips display in header if `planUsage.running` (otherwise quiet `"Plan usage off"` link to Settings → Providers); async PR/CI badges stream into Project Status when `daily_brief_remote` resolves.
  2. **Optional Provisional Audit:** If any unacknowledged provisional decisions exist, a compact muted pill (`▸ 2 provisional decisions (audit)`) sits at the foot of the Overnight band. Expanding it shows summary, repo/PR, rationale, **Accept** (calls `daily_brief_ack_provisional`, clears item), and **Spin off fix** (opens `workbench.spinoff` pre-filled with goal `"Revisit provisional decision: <summary>"` and folder).
  3. **Answer & Launch (never silently settling decisions, agent call):**
     - Question inputs initialize from `recordedAnswer` (or blank when unanswered) — **never pre-committed with `*(Rec: ...)*`**. When a question has a `recommended` default, a one-click **Use rec** chip fills the input explicitly (and a card-level **Fill recommended** convenience action populates the draft inputs for review without saving yet).
     - Cards with open questions offer **Save decisions** (persists any non-empty answers, allowing partial saves) and **Apply & Launch** (enabled once every open question on that card has a non-empty answer — saves via `daily_brief_record_decisions`, refreshes handoffs if needed, and invokes `store.pickUp(card.handoffId, { profileId, afterTab: store.selectedTab })` in a background tab). Cards with zero unanswered questions show **Launch** directly.
  4. **Launch all ready (strict disk-ready boundary, agent call):**
     - Launches only open, unclaimed cards that already have `unansweredCount === 0` **on disk** (i.e., zero open questions or all decisions explicitly saved — never silently auto-committing unsaved edits or `*(Rec: ...)*` defaults), sequentially up to a hard concurrency cap of **4** per click, showing inline per-card status/errors without halting remaining launches on a single failure.

### 4.4 Verification Plan (High-Level)

- **Rust unit tests (`cargo test`):**
  - `daily_brief.rs`: JSON run-log parsing, markdown run-log + `provisional_decisions` YAML parsing, `## Open questions` parser (numbered, bulleted, `Rec:` extraction), `daily_brief_record_decisions` atomic write + `updated` front-matter bump + path-traversal & symlink rejection, `daily_brief_ack_provisional` persistence, `work-graph.json` ready/gate computation, quiet vs. active repo classification.
- **Vitest (`npm test`):**
  - `DailyBriefStore` local-first load while remote is pending, refresh preserving active window, `C7b` off non-blocking behavior, provisional Accept / Spin off fix, inline answer + Apply & Launch, Launch all ready concurrency cap (4), TopBar & Command Palette navigation.
- **Playwright E2E (`15-daily-brief.spec.ts`):**
  - Fixture overnight run (with 1 completed lane, 1 parked lane, 2 provisional decisions), 3 pinned repos (2 active + 1 quiet), and 2 spinoff briefs (1 with open questions + recommended default, 1 ready to launch). Verifies < 2 min scannable hierarchy, collapsed provisional audit expand/accept/spin-off-fix, inline answer + Apply & Launch, and Launch all ready.

---

## 5. What Is Left to the Builder

- Exact CSS spacing, grid breakpoints, and badge styling using existing `app.css` design tokens (a dedicated UI polish pass follows as Project #3).
- Internal helper decomposition within `daily_brief.rs` and Svelte subcomponents.
- Exact copy and fixture payloads in `15-daily-brief.spec.ts`.
- How `lastViewedMs` is persisted across `windowPreset === 'since_last'` (e.g., capturing `previousViewedMs` when the view opens and updating `lastViewedMs` on unmount/leave or explicit "Mark caught up", so repeated Refresh clicks keep the same morning window).

---

## Open questions for the owner

1. **Optional AI narrative trigger (future follow-up):** Should the optional AI narrative summary hook stay strictly manual (on-demand button using a fast model) or auto-generate once per morning after an overnight run completes? **Recommend:** strictly manual on-demand button so morning load stays zero-token and sub-second by default.
2. **Batch launch concurrency cap:** Should the `Launch all ready` concurrency cap stay fixed at 4 per click or become configurable in Settings once real multi-repo mornings are measured? **Recommend:** keep fixed at 4 in v1 and only add a setting if empirical usage hits the cap routinely.

