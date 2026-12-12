---
type: spec
status: proposed
updated: 2026-12-11
---

# Overnight Broadcast, Work-Day Start Summary, and Remote Control PWA v2 — Design

**Date:** 2026-12-11 · **Status:** proposed (direction decided 2026-12-11 in [Decision 0015](../../decisions/0015-overnight-work-and-workday-start-summary.md) and [Decision 0010](../../decisions/0010-spinoff-start-now-or-later.md)) · **Roadmap / Work Graph:** `O14b`, `O22`, plus follow-up coordinator graph additions `O24` (Work-Day Start Summary viewer), `G-R5` (security gate), and `R5` (Remote Control PWA v2).

**Security-sensitive (§4 `R5`):** under [Decision 0008](../../decisions/0008-owner-approves-each-security-design.md), all new Remote Control mutation capabilities in §4 require explicit owner approval at gate `G-R5` before building.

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
   - Items intended for unattended execution carry `queue: overnight` (set via `SpinoffDialog` or `/spinoff`).
   - Before stepping away, a **Pre-Flight Decision Sweep** inspects eligible overnight items across pinned repos, surfaces any open ambiguities in one compact checklist, and records the operator's rulings so overnight runs stay mostly autonomous and limit provisional decisions.
2. **At night (Simultaneous Overnight Broadcast):**
   - One action — **Broadcast Overnight** — releases eligible write-disjoint lanes across pinned projects simultaneously, subject to a **per-provider usage budget** (defaulting to today's proportional share of remaining weekly quota) and two-stage automated review (`Decision 0005` / `0011`).
   - Non-critical surprises are resolved autonomously, **tagged `provisional`**, and recorded in the run log; critical, security, money, or hard-to-undo questions park cleanly.
3. **Start of the workday (Work-Day Start Summary):**
   - Opening Vantage lets the operator open the **Work-Day Start Summary** viewer (top-bar button, Command Palette `> Work-Day Start Summary`, unbound default shortcut customizable in Settings — never `Ctrl+Shift+U`, which is forbidden on Linux per `keys.ts:7-8` and `K5`):
     - **Top half — Ultra-brief 2-category orientation digest** (< 2 minutes to scan):
       - **Category A: Overnight Runs** (completed PRs, checks/review state, usage spent vs budget, **Provisional decisions** highlighted, parked/failed lanes).
       - **Category B: Cross-Project Workspace Status** (all pinned repos: non-overnight merges/commits since yesterday, open PRs / red CI, remaining weekly & 5-hour quota, top next steps).
     - **Bottom half — Decision-Consolidated Spinoff Contexts:**
       - All pending decisions, provisional rulings needing review, and next unblocked streams are grouped into **ready-to-launch Spinoff contexts** ("decision packets") with every required decision consolidated up front — record answers inline, then click **Apply & Launch** (or **Launch all ready**, still bounded by the concurrency cap and usage budget) to loose agents immediately.

---

## 2. Overnight Broadcast & Daily-Share Weekly Budget (`O22` / `O14b`)

### 2.1 Usage Budget Formula (Default + Override, Fail-Closed)

The operator configures a **Usage Budget** per provider, defaulting to **today's remaining fair share of remaining weekly quota**:

```text
// Snapshot taken at start of the local day (or when the broadcast window begins if no day-start baseline exists):
remaining_week_pct      = clamp(100 - weekly_used_at_day_start_pct, 0, 100)
days_remaining          = max(1, ceil((weekly_reset_ms - day_start_ms) / 86_400_000))
daily_share_pct         = remaining_week_pct / days_remaining
overnight_available_pct = max(0, daily_share_pct - today_spent_pct)
```

- **No day + night double-spend:** Subtracting `today_spent_pct` (spend since local day start) ensures daytime + overnight combined stay within the fair daily share rather than spending 2× on active days. (Operators can override with an explicit weekly-% delta or hard weekly ceiling.)
- **Final-day morning reserve (proposed default: `15%` weekly reserve):** Define the effective budget `overnight_budget_pct = min(overnight_available_pct, max(0, remaining_week_pct - today_spent_pct - morning_reserve_pct))` when `< 24 h` remain before weekly reset (`days_remaining == 1`) and the reset occurs *after* the next workday starts, and `overnight_available_pct` otherwise.
- **5-hour pacing & hard stop (`O15a` alignment):**
  - Reuses `O15a`'s pacing model (`cockpit/ui/src-tauri/src/workers/mod.rs` / Decision 0014): `pace_at = 0.85` stops launching *new* overnight lanes once the 5-hour window reaches 85%, while `stop_at = 0.92` acts as a **hard stop** on the 5-hour window that interrupts in-flight lanes.
  - For the weekly budget, new launches stop at `overnight_budget_pct`, and a weekly hard stop interrupts in-flight lanes at `overnight_budget_pct + 3%` (capped at `overnight_budget_pct` on the final day so `morning_reserve_pct` is strictly preserved).
- **Fail-closed when readings are missing/stale:**
  - Because `C7b` (`plan_usage_read`) ships **off by default** (`PlanUsageReading::Off`) and can return `NoPlanLimits`, `Unavailable`, or `resets_at_ms = None`, Overnight Broadcast **fails closed** (refuses unattended dispatch with an actionable prompt) whenever the selected provider has no fresh quota reading — unless the operator explicitly enables a fixed token-ledger cap override.
  - **Antigravity (`agy`):** Probe whether `agy usage` exposes machine-readable weekly/5h windows; until verified, Antigravity overnight runs require an explicit token-ledger cap or operator confirmation (fail closed by default).

### 2.2 Pre-Flight Planning & Failure Limits (Limiting Provisional Decisions)

Before broadcasting, **Overnight Pre-Flight** runs a read-only check over eligible items:
1. **Write-disjointness check:** Verifies queued work-graph nodes (`writes` globs) and spinoff briefs do not collide on the same files; assigns each lane an isolated sibling worktree (`<repo>-wt/<lane>`).
2. **Ambiguity / missing-oracle check:** Flags any queued spinoff or node lacking a clear `done-when` check, or carrying an unresolved `## Open questions` section, so the operator can resolve them before hitting **Broadcast**.
3. **Per-node failure & retry limits (proposed `B3` defaults):** Maximum 1 initial attempt + 2 bounded repair retries (`maxRepairTurns = 2`, matching `O15a`), 25-minute wall-clock timeout per lane; repeated failure parks the lane with the failure summary and frees its slot.

### 2.3 Simultaneous Broadcast & Severity Rule (Category Wins Over Undo Tier)

- **Broadcast signal:** Dispatches all pre-flighted, write-disjoint lanes simultaneously up to a configurable concurrency cap (proposed default: 4 lanes across repos, 3 per repo).
- **Severity rule for unexpected questions overnight:**
  - **Category always overrides undo tier (Decision 0011 item 3):** Any question touching **security boundaries, credentials/keys, money/paid APIs, destructive git/data ops, or public releases** is ALWAYS critical and **parks immediately**, even if nominally cheap to revert.
  - **Non-critical (`cheap` / reversible — naming, minor layout, test structure, standard defaults):** Agent decides, records a structured block in the run log & PR description:
    ```yaml
    provisional_decisions:
      - id: prov-001
        repo: adbarc92/command-center
        pr: 198
        summary: "Placed Overnight toggle under Sessions tab"
        rationale: "Matches Notification & Guard controls; 1-line move if undesired"
        category: ux
        undo: cheap
    ```
  - **Critical (`wide` / `hard` or excluded category):** Agent parks the lane cleanly, writes an open spinoff/handoff brief with the exact question and options, and frees its slot.

---

## 3. Work-Day Start Summary Viewer in Vantage (`O24`)

### 3.1 Placement & Trigger
- Accessible as a dedicated view/sheet in Vantage (**Start Summary** button in the top bar / Explorer header, plus Command Palette `> Work-Day Start Summary`; shortcut unbound by default and user-bindable in Settings).
- Optional toggle (off until enabled, or auto-open once after an unacknowledged overnight run completes).

### 3.2 Structure (Strictly Brief Top → Actionable Spinoff Queue Below)

1. **Header bar:** Time window (`Since yesterday 21:30`), **Refresh**, and per-provider quota chips (showing cached in-memory reading when `C7b` is enabled, or `"Plan usage off"` / **Check now** without blocking render).
2. **Category 1 — Overnight Runs** *(1–2 lines per lane, expandable)*:
   - **Completed:** Repo · PR `#N` · one-line outcome · checks (`CI ✓`, `Stage 1 ✓`, `Stage 2 ✓`).
   - **Usage:** Spent vs allocated budget (`+9.2% / 11.4% daily share`).
   - **Provisional Decisions (highlighted badge):** Each non-critical decision made overnight with two actions: **Accept** (clears highlight) or **Spin off fix** (opens `SpinoffDialog` pre-filled with the PR, rationale, and requested reversal).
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
     - Clicking **Apply & Launch** writes your answers directly into the spinoff brief's `## Decisions` section (bumping `updated` so worktree dedup selects the edited copy) and launches the agent with your chosen profile; **Launch all ready** respects the concurrency cap and usage budget.

### 3.3 Backend Data Sources (Local-First, Non-Blocking)
- Reads locally first (zero slow network calls blocking initial render):
  - Overnight run logs (`<appData>/overnight/runs/*.json` and `<repo>/docs/runs/*.md`)
  - `handoffs_scan` (open spinoffs/handoffs across all pinned folders)
  - `docs/work-graph.json` per repo (ready/blocked/waiting counts)
  - Local `git log --since=...` per pinned repo
  - Last in-memory `C7b` reading when enabled (never auto-spawning the 60 s `plan_usage_read` helper when `planUsage` is off)
- Enriches asynchronously when `gh` / network is available (open PRs, CI status checks).

---

## 4. Remote Control PWA Expansion (`R5`, Follow-Up to `R1`–`R4`)

Vantage already ships a working Remote Control PWA (`R1`–`R4`, merged in PR `#175`: `cockpit/ui/src/remote/RemoteApp.svelte` over Tailscale/WireGuard HTTPS + `/api/ws` WebSocket + WebAuthn Passkeys + Web Push). Today `R1`–`R4` covers watching live sessions and answering permission/question cards (`R-spec#q9` deferred starting sessions and picking up handoffs to a follow-up).

**`R5` — Remote Control PWA v2 (Summary, Spinoffs & Overnight Control) — all mutation routes gated by `G-R5` (Decision 0008):**
1. **Transport (`/api/ws` only, bounded frames):** Serves the Work-Day Start Summary and Spinoff queue exclusively over the existing authenticated `/api/ws` channel (never adding a new unauthenticated or separate HTTP JSON route). Payloads are truncated/paginated to stay well under `server.rs`'s `64 KiB` `MAX_MESSAGE` frame limit (never streaming raw `256 KiB` briefs in one frame). Web Push lock-screen notifications remain strictly Vantage-authored text per `remote/push.rs` (`R4`), separate from the authenticated WS digest.
2. **Read-only Morning Digest & Emergency Brake (normal Passkey sign-in):**
   - View the two-category Work-Day Start Summary and inspect queued spinoffs on the phone.
   - **Pause Overnight** works with normal Passkey sign-in (no WebAuthn re-check), matching `R1`–`R4`'s non-rechecked emergency-brake rule for stop/cancel actions.
3. **Passkey Re-Check for ALL Remote Mutations (under `G-R5`, matching `R3` threat model):**
   - Creating a phone-authored spinoff brief, toggling `queue: overnight`, accepting/spinning off a provisional decision, launching a live session from a Spinoff, or triggering **Broadcast Overnight** all require an action-bound **WebAuthn user-verification re-check** (`AuthLevel::Recheck`), plain-text sanitization (`remote-control-design.md:79`), server-generated slugs (no client-supplied file paths), and a keyed-profile block.
   - Phone-created briefs carry `origin: remote` in front matter so desk-side policies can distinguish or require desk confirmation before unattended overnight execution.
4. **Work-graph placement (to be added in coordinator PR):** `O24` (Work-Day Start Summary viewer), `G-R5` (owner security gate), and `R5` (depends on `R-build`, `O17b`/`O21`, `O24`, and `G-R5`).

---

## 5. Proposed Implementation Sequence

1. **Now (`O17b` + `O21`):** Provider-agnostic **Native Spinoff Registry** (`PR #196`).
2. **Next (`O24`):** **Work-Day Start Summary** viewer in Vantage (two-category brief digest + provisional-decision cards + decision-consolidated Spinoff launcher).
3. **Then (`O22` + `O14b`):** **Overnight Broadcast** engine (pre-flight decision sweep, daily-share weekly budget with morning reserve & fail-closed gating, simultaneous multi-repo dispatch, provisional decision logging).
4. **Follow-up (`G-R5` → `R5`):** Expose the Work-Day Start Summary, Spinoff queue, and Passkey-rechecked Overnight controls in the existing **Remote Control PWA** after `R-build` phone smoke.

---

## Open questions for the owner

1. **What Overnight Broadcast pulls automatically.** Options: only explicitly tagged items (`queue: overnight` spinoffs + tagged work-graph nodes); or all unblocked ready work-graph nodes plus tagged spinoffs. Recommend: explicitly tagged items + ready work-graph nodes that pass Pre-Flight with zero open questions.
2. **Final-day morning reserve & `O15a` 5-hour ceiling.** Options: reserve 15% weekly headroom on the final day + stop new overnight launches at 85% 5h (`O15a` `pace_at`) with 92% hard stop (`O15a` `stop_at`); or allow spending down to 92% with no morning reserve. Recommend: 15% final-day reserve + 85% soft / 92% hard stop.
3. **Remaining Project Mode Group B items (`B2`, `B3`, `B5`).** Options: subscription plans only for overnight, 25 min / 2-retry per-node cap, and counting each morning summary batch as 1 interruption; or custom limits. Recommend: subscription plans only, 25 min / 2-retry cap, 1 interruption per morning batch.
4. **Provisional-decision reversal UX in the Work-Day Start Summary.** Options: **Accept** + **Spin off fix** (opens a pre-filled spinoff); or one-click automated `git revert`. Recommend: **Accept** + **Spin off fix**.
5. **Remote Control PWA v2 (`R5`) security boundary (`G-R5`).** Options: approve `/api/ws`-only digest + non-rechecked **Pause Overnight** + action-bound WebAuthn re-check for all remote mutations (brief creation with `origin: remote`, `queue: overnight`, launch, broadcast); or keep `R5` read-only digest + Pause Overnight only. Recommend: full `R5` with WebAuthn re-check on every mutation.
