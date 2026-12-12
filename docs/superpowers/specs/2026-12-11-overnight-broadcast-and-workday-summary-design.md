# Overnight Broadcast, Work-Day Start Summary, and Remote Control PWA v2 — Design

**Date:** 2026-12-11 · **Status:** proposed (direction decided 2026-12-11 in [Decision 0015](../../decisions/0015-overnight-work-and-workday-start-summary.md) and [Decision 0010](../../decisions/0010-spinoff-start-now-or-later.md)) · **Roadmap / Work Graph:** `O14b`, `O22`, `O24` (new: Work-Day Start Summary viewer), `R5` (new: Remote Control PWA v2).

**Builds on:**
- Provider-agnostic **Spinoff Registry** (`O17b` + `O21`, `docs/handoffs/spinoff-*.md`, `queue: overnight`)
- **Plan Usage** (`C7b`, PR `#187`) & **Untrusted Worker Lanes / Quota Pacing** (`O15a`, PR `#185`)
- **Remote Control** (`R1`–`R4`, PR `#175`, `cockpit/ui/src/remote/RemoteApp.svelte` + `cockpit/ui/src-tauri/src/remote/`)
- **Owner Inbox** (`tools/owner-inbox.mjs`) & **Work Graph** (`docs/work-graph.json`)

---

## 1. The End-to-End Daily Loop

Vantage operates as a continuous **Day ↔ Night** cycle across all pinned repositories:

1. **During the day (Spinoff & Pre-Flight):**
   - Whenever a separate task or follow-up emerges in *any* provider (Antigravity, Claude Code, Codex, terminal), the operator or `/spinoff` skill writes a fire-and-forget brief to `<repo>/docs/handoffs/spinoff-*.md`.
   - Items intended for unattended execution carry `queue: overnight` (set via SpinoffDialog or `/spinoff`).
   - Before stepping away, a **Pre-Flight Decision Sweep** inspects queued overnight items + ready work-graph nodes across pinned repos, surfaces any open ambiguities in one compact checklist, and records the operator's rulings so overnight runs stay largely autonomous with minimal provisional decisions.
2. **At night (Simultaneous Overnight Broadcast):**
   - One action — **Broadcast Overnight** — releases all queued/ready write-disjoint lanes across pinned projects simultaneously, subject to a **per-provider usage budget** (defaulting to today's proportional share of remaining weekly quota) and two-stage automated review (`Decision 0005` / `0011`).
   - Non-critical surprises are resolved autonomously, **tagged `provisional`**, and recorded in the run log; critical / hard-to-undo questions park cleanly.
3. **Start of the workday (Work-Day Start Summary):**
   - Opening Vantage presents (or lets the operator open via top-bar / `Ctrl+Shift+U` or switcher) the **Work-Day Start Summary** viewer:
     - **Top half — Ultra-brief 2-category orientation digest** (< 2 minutes to scan):
       - **Category A: Overnight Runs** (completed PRs, checks/review state, usage spent vs budget, **Provisional decisions** highlighted, parked/failed lanes).
       - **Category B: Cross-Project Workspace Status** (all pinned repos: non-overnight merges/commits since yesterday, open PRs / red CI, remaining weekly & 5-hour quota, top next steps).
     - **Bottom half — Decision-Consolidated Spinoff Contexts:**
       - All pending decisions, provisional rulings needing review, and next unblocked streams are grouped into **ready-to-launch Spinoff contexts** ("decision packets") with every required decision consolidated up front — click **Confirm / Decide** inline, then **Launch** (or **Launch all ready**) to loose agents immediately.

---

## 2. Overnight Broadcast & Daily-Share Weekly Budget (`O22` / `O14b`)

### 2.1 Usage Budget Formula (Default + Override)

The operator configures a **Usage Budget** per provider (in Settings → Providers / Overnight), defaulting to **today's fair share of remaining weekly quota**:

```text
remaining_week_pct = clamp(100 - weekly_used_pct, 0, 100)
days_remaining     = max(1, ceil((weekly_reset_ms - now_ms) / 86_400_000))
daily_share_pct    = remaining_week_pct / days_remaining
```

- **Default overnight allocation:** `daily_share_pct` (configurable as either a percentage of remaining weekly quota, a fixed weekly-% delta like `+12%`, or a hard ceiling like `stop when weekly >= X%`).
- **Daytime reserve safety floor:** Even if `daily_share_pct` is large (e.g., final day before reset), a configurable **5-hour window stop ceiling** (default `85%`, reusing `O15a` pacing defaults) prevents locking out immediate morning interactive work unless the operator overrides it.
- **Multi-provider awareness:**
  - Claude Code / `claude-worker`: reads `C7b` (`plan_usage_read` 5-hour & 7-day windows) + `O15a` quota pacing.
  - Antigravity (Neon / Gemini): reads `agy usage` (or tracks session/token ledger when CLI window percentages are unavailable) and respects the same budget gate.
- **Stop behavior:** Once an overnight broadcast's spent delta hits the allocated budget (or a provider enters `pace`/`stop`), the broadcast halts new lane dispatches while allowing already-running lanes to finish their current PR/commit cleanly (or checkpoint to a handoff brief).

### 2.2 Pre-Flight Planning (Limiting Provisional Decisions)

To avoid waking up to 15 half-guesses or parked branches, **Overnight Pre-Flight** runs a fast static + read-only check over the queued items before broadcasting:
1. **Write-disjointness check:** Verifies queued work-graph nodes (`writes` globs) and spinoff briefs don't collide on the same files; assigns each lane an isolated sibling worktree (`<repo>-wt/<lane>`).
2. **Ambiguity / missing-oracle check:** Flags any queued spinoff or node lacking a clear `done-when` check, or carrying an unresolved `## Open questions` section, so the operator can answer them in 60 seconds before hitting **Broadcast**.
3. **Undo-tier & severity tagging:** Each queued item carries an expected severity (`cheap` / `wide` / `hard`).

### 2.3 Simultaneous Broadcast & Provisional Decision Contract

- **Broadcast signal:** Dispatches all pre-flighted, write-disjoint lanes simultaneously (up to a configurable concurrency cap per machine, default `4` across repos / `3` per repo to avoid git/disk thrash).
- **Severity rule for unexpected questions overnight:**
  - **Non-critical (`cheap` / reversible — naming, minor layout, test structure, standard defaults):** Agent decides, records a structured block in the run log & PR description:
    ```yaml
    provisional_decisions:
      - id: prov-001
        repo: adbarc92/command-center
        pr: 198
        summary: "Placed Overnight toggle under Sessions tab"
        rationale: "Matches Notification & Guard controls; 1-line move if undesired"
        undo: cheap
    ```
  - **Critical (`wide` / `hard` — security boundaries, destructive data/git operations, paid APIs, architectural splits):** Agent **parks** the lane cleanly, writes an open spinoff/handoff brief with the exact question and options, and frees its slot for the next queued item.

---

## 3. Work-Day Start Summary Viewer in Vantage (`O24`)

### 3.1 Placement & Trigger
- Accessible as a dedicated view/sheet in Vantage (**Start Summary** button in the top bar / Explorer header, plus `Ctrl+Shift+U` and Command Palette `> Work-Day Start Summary`).
- Optional toggle (on by default after an overnight run completes): opens automatically on the first morning launch when an unacknowledged overnight run exists.

### 3.2 Structure (Strictly Brief Top → Actionable Spinoff Queue Below)

1. **Header bar:** Time window (`Since yesterday 21:30`), **Refresh**, and per-provider quota chips (`Claude: 38% wk · 12% 5h`, `Antigravity: ...`).
2. **Category 1 — Overnight Runs** *(collapsed to 1–2 lines per lane, expandable)*:
   - **Completed:** Repo · PR `#N` · one-line outcome · checks (`CI ✓`, `Stage 1 ✓`, `Stage 2 ✓`).
   - **Usage:** Spent vs allocated budget (`+9.2% / 11.4% daily share`).
   - **Provisional Decisions (highlighted badge):** Each non-critical decision made overnight with one-click **Accept** (clears highlight) or **Spin off reversal** (creates a targeted fix spinoff pre-filled with the PR + diff context).
   - **Parked / Failed:** Exact blocker line + **Open brief / Retry**.
3. **Category 2 — Cross-Project Workspace Status (All Pinned Repos):**
   - Grouped by pinned repo (skipping repos with zero activity/alerts to keep it ultra-brief):
     - Merged / local commits since last summary (non-overnight).
     - Open PRs & red CI checks.
     - Open `owner-inbox` gates / decisions.
     - Next unblocked work-graph nodes (`ready` count + top 1–2 titles).
4. **Decision-Consolidated Spinoff Contexts ("Ready to Loose"):**
   - Groups open decisions, parked overnight questions, and queued `docs/handoffs/spinoff-*.md` items into **consolidated decision cards** per repo/stream:
     - Shows the consolidated questions up front (with recommended defaults) so you can record answers in one pass.
     - Clicking **Apply & Launch** writes your answers directly into the spinoff brief's `## Decisions` section and launches the agent (with your chosen profile — Antigravity, Claude Code, etc.), or queues it for the next overnight broadcast.

### 3.3 Backend Data Sources (Read-Only Aggregation + Local Run Logs)
- Reads locally first (zero slow network calls blocking render):
  - Overnight run logs (`<appData>/overnight/runs/*.json` and `<repo>/docs/runs/*.md`)
  - `handoffs_scan` (open spinoffs/handoffs across all pinned folders)
  - `docs/work-graph.json` per repo (ready/blocked/waiting counts)
  - Local `git log --since=...` per pinned repo
  - `C7b` plan usage snapshot
- Enriches asynchronously when `gh` / network is available (open PRs, CI status checks).

---

## 4. Remote Control PWA Expansion (`R5`, Follow-Up to `R1`–`R4`)

Vantage already ships a working Remote Control PWA (`R1`–`R4`, merged in PR `#175`: `cockpit/ui/src/remote/RemoteApp.svelte` over Tailscale/WireGuard HTTPS + WebSocket + WebAuthn Passkeys + Web Push). Today `R1`–`R4` covers watching live sessions and answering permission/question cards (`R-spec#q9` deferred starting sessions and summaries to a follow-up).

**`R5` — Remote Control PWA v2 (Summary, Spinoffs & Overnight Control):**
1. **Morning Digest tab in the PWA:** Serves the exact same **Work-Day Start Summary** JSON over the authenticated Remote WebSocket/HTTPS endpoint (plain-text sanitized, respecting project-name push privacy settings), letting the operator scan overnight results and **Accept / Flag** provisional decisions from their phone before reaching the desk.
2. **Spinoff Queue tab in the PWA:** Read open `docs/handoffs/spinoff-*.md` briefs, toggle `queue: overnight`, or create a new **Start later** spinoff brief from the phone (safe: writes only a markdown brief under an already-pinned repo's `docs/handoffs/`).
3. **Passkey-gated Launch & Overnight Broadcast (security-sensitive — requires `G-R5` owner gate):**
   - Starting a live agent session from a Spinoff or triggering **Broadcast Overnight** / **Pause Overnight** from the phone requires a fresh WebAuthn **user-verification re-check** (same pattern as `R3` tool approvals) and obeys the desk's configured usage budget cap.
4. **Work-graph placement:** `R5` depends on `R-build` (phone smoke of `R1`–`R4`), `O17b`/`O21` (Native Spinoff Registry), and `O24` (Work-Day Start Summary), gated by a security review + `G-R5` approval per Decision 0008.

---

## 5. Proposed Implementation Sequence

1. **Now (`O17b` + `O21`):** Build the provider-agnostic **Native Spinoff Registry** (`handoff_create` / `handoff_close`, `SpinoffDialog`, `/spinoff` + `Ctrl+Shift+O`, `Start now` background tab + `Start later` queue + `Overnight` tag).
2. **Next (`O24`):** Build the **Work-Day Start Summary** viewer in Vantage (two-category brief digest + provisional-decision cards + decision-consolidated Spinoff launcher).
3. **Then (`O22` + `O14b`):** Build the **Overnight Broadcast** engine (pre-flight decision sweep, daily-share weekly usage budget enforcement, simultaneous multi-repo dispatch, provisional decision logging).
4. **Follow-up (`R5`):** Expose the Work-Day Start Summary, Spinoff queue, and Passkey-gated Overnight controls in the existing **Remote Control PWA** after `R-build` phone smoke.

---

## Open questions for the owner

1. **Provisional-decision reversal UX in the Work-Day Start Summary.** Recommend: each provisional decision card offers **Accept** (clears highlight) and **Spin off fix** (creates a targeted spinoff pre-filled with the PR & rationale), rather than automated `git revert`.
2. **Remote Control PWA v2 (`R5`) action boundary.** Recommend: read-only digest + **Accept/Flag** provisional decisions + creating **Start later** spinoff briefs work with normal Passkey sign-in; launching live agents or triggering **Broadcast Overnight** from the phone requires a fresh WebAuthn user-verification re-check (matching `R3` tool approvals) and waits on `G-R5`.

