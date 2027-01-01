# Overnight Work — Standing Strategy

> Standing playbook for **Work Graph `O22`** and [Decision 0015](../decisions/0015-overnight-work-and-workday-start-summary.md).
> Design spec: [`2026-12-11-overnight-broadcast-and-workday-summary-design.md`](../superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md).
>
> **Where this lives.** Canonical copy in `docs/playbooks/overnight-work.md` (alongside [`budget-discipline.md`](budget-discipline.md) and [`context-offload.md`](context-offload.md)), referenced from global orchestrator instructions when broadcasting unattended work.

---

## 1. Purpose

Keep unattended overnight runs productive across pinned repositories **without exhausting daytime capacity**, leaking mutations past operator gates, or drowning the start of the workday in raw logs. Every morning resolves into one brief digest plus consolidated decision packets so agents can be loosed again immediately.

---

## 2. How work is queued (`Pre-Flight`)

Overnight Broadcast pulls from **two sources**, strictly after Pre-Flight filtering:

1. **Explicitly tagged items** — spinoff briefs carrying `queue: overnight` (authored via `SpinoffDialog` or `/spinoff`) and work-graph nodes tagged for overnight execution.
2. **Clean ready work-graph nodes** — nodes with `status: "todo"`, all hard dependencies `done`, `exec_class: "autonomous"`, and **zero open questions**.

### Pre-Flight exclusions (park with exact reason; never dispatch)

- Any item (explicitly tagged or ready work-graph node) with unfinished hard dependencies.
- Any item with unresolved `open` questions, missing verification command, or ambiguous acceptance criteria.
- Any item touching security/auth/crypto policies, live credentials or production `.env`, permission/guard settings, billing/pricing/spend, DNS/deploys, external sends, destructive history operations, or repository freeze gates.
- Any item whose `writes` globs overlap an active worktree lease or another lane scheduled in the same wave.
- Any item already completed or superseded on the repository's canonical default branch (check live Git state, not cached ledgers).

---

## 3. Concurrency, worktrees, and per-node caps (`Group B`)

- **Max concurrent lanes:** 4 write-disjoint lanes across repositories (max 3 per repository).
- **Isolation:** One sibling worktree outside the repo root per lane (`<repo>-wt/<lane>`), under an explicit cross-session worktree lease. Release leases on exit or handoff.
- **Plans & spend (`B2`):** Subscription plans only overnight. No paid API-key fallback during unattended runs.
- **Per-node limits (`B3`):** 25-minute wall-clock timeout and at most **2 bounded repair retries** per node. If a node still fails checks or hits timeout, reset partial edits cleanly and park it for daytime review rather than widening timeouts.
- **Verification floor:** Every diff passes frozen acceptance tests (`writer != grader`), local CI checks, and non-author cross-family review before merge. Workers never self-certify or merge their own work.

---

## 4. Usage budgeting & daytime reserve

Overnight execution is bounded so daytime questions, reviews, and interactive work always have headroom:

1. **Daily share allocation:** Configurable per broadcast, defaulting to **today's proportional share of remaining weekly quota** (`remaining_weekly_quota / days_remaining`).
2. **Final-day morning reserve:** Hold **15% weekly headroom** untouched on the final day of the weekly window.
3. **5-hour pacing ceiling (`O15a`):**
   - **85% 5-hour utilization (`pace_at`):** soft stop — launch no new overnight lanes.
   - **92% 5-hour utilization (`stop_at`):** hard stop — finish/checkpoint in-flight lanes cleanly and pause until reset.
4. **Fail-closed pacing:** Unknown or stale quota snapshots pause new launches rather than assuming unlimited capacity.

---

## 5. Handling unexpected questions overnight

Governed by severity (never silently guess on high-blast-radius calls):

| Severity | Examples | Overnight action |
|---|---|---|
| **Non-critical** | Naming, minor refactor layout, cheap-to-undo formatting or test helper choice | Resolve autonomously, **mark `provisional`**, log PR + rationale + exact reversal steps for the morning digest |
| **Critical / gated** | Security boundaries, money/spend/pricing, external communications, production deploys, permission changes, schema/data destruction | **Park cleanly** with exact blocker line and no partial merge; surface in morning decision packets |

---

## 6. Morning handoff (`Work-Day Start Summary`)

One morning summary batch counts as **1 operator interruption** (`B5`), rendered in Vantage's **Work-Day Start Summary** (`O24`, expanding to Remote Control PWA `R5` over `/api/ws` only with action-bound Passkey re-check for every mutation):

1. **Top ultra-brief digest (two distinct categories):**
   - **Category 1 — Overnight Runs:** merged/open PRs, CI & review verdicts, quota spent vs allocated budget, highlighted **`provisional`** decisions, and parked/failed lanes.
   - **Category 2 — Cross-Project Workspace Status:** non-overnight commits/merges since yesterday, open/red PRs, remaining weekly & 5-hour headroom, and top next steps across pinned repos.
2. **Consolidated decision packets ("Ready to Loose"):** group pending questions and unblocked follow-ups into Spinoff-ready cards with inline answers so agents restart immediately.
3. **Provisional-decision controls:**
   - **Accept** — clears the `provisional` highlight.
   - **Spin off fix** — opens a pre-filled `SpinoffDialog` containing the PR, rationale, and requested reversal (no one-click automated `git revert`).

---

## 7. Remote Control safety boundary (`G-R5` -> `R5`)

When accessed from a paired phone via the Remote Control PWA:

- Transport is the existing authenticated `/api/ws` channel only (bounded under 64 KiB per frame; no new HTTP routes).
- Reading the morning digest and triggering **Pause Overnight** require normal Passkey sign-in.
- Every remote mutation (creating `origin: remote` spinoff briefs with server-generated slugs, toggling `queue: overnight`, Accept / Spin off fix on provisionals, launching sessions, and triggering **Broadcast Overnight**) requires an action-bound **WebAuthn Passkey user-verification re-check**. Keyed profiles cannot run remote mutations.
