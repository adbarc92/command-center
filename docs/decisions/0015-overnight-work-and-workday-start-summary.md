# Overnight work broadcast, usage budgeting, and Work-Day Start Summary

## Current state

Status: decided 2026-12-11 (resolves `O14-q` Group B direction and defines the Work-Day Start Summary & Remote Control PWA expansion). Design spec: [`docs/superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](../superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md).

**Decision:**
1. **Work-Day Start Summary (in-app viewer in Vantage):**
   - Contains **two distinct top-level categories** in one digest across all pinned projects:
     1. **Overnight orchestrator work** (what actually completed, usage spent, provisional decisions made overnight, parked items).
     2. **Cross-project workspace status & next steps** (non-overnight changes, open PRs / CI, remaining quota, next steps).
   - Kept **extremely brief** at the top so the operator can orient in minutes, followed by a series of **Spinoff-type contexts that consolidate all open decisions up front** so agents can be loosed again immediately.
   - Lives in an **in-app viewer in Vantage** first; later expands into Vantage's **Remote Control PWA** (building on `R1`–`R4`, merged in PR `#175`, with a follow-up work-graph node for PWA summary/spinoff/overnight control).
2. **Overnight Broadcast & Daily-Share Weekly Usage Budget:**
   - Vantage broadcasts a start signal to queued/ready agents **simultaneously**, bounded by a **configurable usage allocation** whose default is **today's proportional share of remaining weekly usage** (`remaining_weekly_pct / days_remaining_in_week`).
   - Up-front planning / pre-flight decision consolidation is used before broadcasting so overnight runs stay largely autonomous and minimize provisional decisions.
3. **Unexpected Questions Overnight (Severity + Provisional Tagging):**
   - Governed by severity: **non-critical** decisions may be made autonomously overnight, **marked `provisional`**, and highlighted in the next day's Work-Day Start Summary; critical or hard-to-undo questions park for the operator.

**Open questions:**
- Exact UX for confirming or reversing a `provisional` decision inside the Work-Day Start Summary viewer (proposed in the spec; raised 2026-12-11).
- Exact scope of phone-initiated actions in Remote Control PWA v2 (read-only digest + confirm provisional decisions vs starting spinoffs/overnight broadcast from phone under WebAuthn re-check; raised 2026-12-11).

## History

### 2026-12-05 — raised: overnight strategy (`O22`) and Project Mode Group B (`O14-q`)

- Who: owner raised `O22`; agent drafted Group B questions (`B0`–`B5`) in `docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md`.
- What: asked how overnight work is queued, how usage is budgeted so daytime questions remain answerable, how unexpected questions are handled overnight, and how the morning hand-off is delivered.
- Evidence: `docs/ROADMAP.md` §O22; `docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md` §B.

### 2026-12-11 — decided: Work-Day Start Summary, simultaneous overnight broadcast, daily-share weekly budget, and provisional-decision handling

- Who: agent asked 5 scoping questions covering morning orientation, digest scope, viewer surface, overnight queuing, and usage/question guardrails; owner decided.
- What:
  - **2.1 (Digest & decision-consolidated spinoffs):** Ultra-brief cross-project digest of completed work + next steps, followed by Spinoff-type contexts consolidating all decisions up front so agents can be loosed again.
  - **2.2 (Two separate categories):** Overnight runs and cross-project workspace status appear as two distinct categories on the same digest.
  - **2.3 (Surface & Remote PWA):** In-app viewer in Vantage now; flesh out and add Remote Control PWA expansion to the work graph.
  - **2.4 (Broadcast & pre-planning):** Broadcast start signal to all queued agents simultaneously, gated by a configured usage allocation, with up-front planning to minimize provisional decisions.
  - **2.5 (Budget default & severity rule):** Configurable usage budget defaulting to today's share of remaining weekly usage; non-critical unexpected questions may be decided overnight, marked provisional, and highlighted the next day.
- Evidence: owner's words, 2026-12-11:
  - 2.1: *"What work was actually completed and what are next steps. I want a digest across all of the projects so that I can quickly get up to speed. Ideally, I want an extremely brief digest in order to get oriented, and then a series of 'spinoff'-type contexts that consolidate all decisions up front so that agents could be loosed again."*
  - 2.2: *"These should be two separate categories, both on the digest. The purpose of the document is quickly orienting so that work can begin and decisions can be made intelligently."*
  - 2.3: *"Viewer in Vantage. Eventually, I want Vantage to have its own remote-control functionality via a PWA, which we should also flesh out and add to the graph. For now, this will do."*
  - 2.4: *"I would like to broadcast the signal to all agents, simultaneously. But to do this truly effectively, I want would to allocate a certain portion of usage that should be consumed. And we also need to think then about how to plan work correctly so that overnight work is mostly autonomously and limit provisional decisions where possible."*
  - 2.5: *"This is covered in 2.4, mostly. As to specifics, I would like the amount consumed to be configurable but default to the percentage allocated to that day relative to the remaining usage for the week. If there are unexpected questions, it depends on the severity of the question. Anything non-critical can be made, marked provisional, and then highlighted the next day."*
