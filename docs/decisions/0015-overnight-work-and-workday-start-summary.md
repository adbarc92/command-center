# Overnight work broadcast, usage budgeting, and Work-Day Start Summary

## Current state

Status: decided in part 2026-12-11 (settles Work-Day Start Summary structure & viewer, simultaneous overnight broadcast direction, daily-share weekly usage budget default, provisional-decision severity rule, and Remote Control PWA expansion direction; leaves Project Mode Group B items `B2` subscription-vs-API-key, `B3` failure/retry limits, and `B5` interruption counting open). Design spec: [`docs/superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](../superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md).

**Decision:**
1. **Work-Day Start Summary (in-app viewer in Vantage):**
   - Contains **two distinct top-level categories** in one cross-project digest: (a) overnight orchestrator work and (b) workspace/project status & next steps across pinned repos.
   - Kept **extremely brief** at the top to orient quickly, followed by **Spinoff-type contexts that consolidate all open decisions up front** so agents can be loosed again immediately.
   - Lives in an **in-app viewer in Vantage** first; later expands into Vantage's **Remote Control PWA** (to be fleshed out and added to the work graph).
2. **Overnight Broadcast & Daily-Share Weekly Usage Budget:**
   - Vantage broadcasts the start signal to agents **simultaneously**, bounded by a **configurable usage allocation** whose default is **the percentage allocated to that day relative to the remaining usage for the week**.
   - Requires up-front planning so overnight runs stay mostly autonomous and limit provisional decisions.
3. **Unexpected Questions Overnight (Severity + Provisional Tagging):**
   - Governed by severity: **non-critical** decisions may be made overnight, **marked `provisional`**, and highlighted the next day; critical questions wait for the operator.

**Open questions:**
- Remaining Project Mode Group B items (`B2`: subscription vs API key; `B3`: per-node time/turn/retry limits; `B5`: what counts as an interruption; raised 2026-12-05).
- Whether Overnight Broadcast drains all unblocked ready work-graph nodes automatically or only explicitly tagged items (raised 2026-12-11).
- Provisional-decision reversal UX in the Work-Day Start Summary and Remote Control PWA v2 (`R5`) security gate (`G-R5`) (raised 2026-12-11).

## History

### 2026-12-05 — raised: overnight strategy (`O22`) and Project Mode Group B (`O14-q`)

- Who: owner raised `O22`; agent drafted Group B questions (`B0`–`B5`) in `docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md`.
- What: requested a consistent strategy to organize overnight work while managing usage so daytime questions remain resolvable.
- Evidence: owner's words quoted in `docs/ROADMAP.md` §O22: *"a concrete and consistent strategy for how to organize work so that we are always working overnight as long as we manage our usage properly to allow for any questions to be resolved during the day time."*; `docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md` §B.

### 2026-12-11 — decided: Work-Day Start Summary, simultaneous overnight broadcast, daily-share weekly budget, and provisional-decision handling

- Who: agent asked 5 scoping questions with options; owner decided.
- What:
  - **Question 2.1 (First 2 minutes at the desk):** asked what the owner currently pieces together manually in the morning and what decisions they want to knock out from the summary. Owner chose an extremely brief cross-project digest of completed work + next steps, followed by Spinoff-type contexts consolidating all decisions up front so agents can be loosed again.
  - **Question 2.2 (Scope — overnight-only vs whole workspace):** offered overnight-orchestrator-only vs synthesizing everything across pinned repos since yesterday. Owner chose **both as two separate categories** on the same digest.
  - **Question 2.3 (Where it lives):** offered an in-app viewer in Vantage, a markdown packet in `docs/runs/`, and/or phone digest via Remote Control. Owner chose an **in-app viewer in Vantage** for now, and asked to flesh out and add Remote Control PWA functionality to the work graph.
  - **Question 2.4 (How to queue overnight work):** offered explicitly tagging specific nodes/spinoffs into an overnight queue vs auto-draining ready nodes. Owner chose **broadcasting the start signal simultaneously to all agents**, bounded by an allocated portion of usage, plus planning work up front to stay autonomous and limit provisional decisions. (Auto-drain vs explicit tag remains an open detail.)
  - **Question 2.5 (Usage budget & unexpected questions overnight):** asked which providers to use, what utilization ceiling reserves daytime capacity (offered 65–75% example), and whether unexpected questions should follow the undo rule vs always park. Owner specified a **configurable budget defaulting to today's share of remaining weekly usage**, and a **severity rule** where non-critical decisions are made, marked provisional, and highlighted the next day.
- Evidence: owner's words, 2026-12-11:
  - 2.1: *"What work was actually completed and what are next steps. I want a digest across all of the projects so that I can quickly get up to speed. Ideally, I want an extremely brief digest in order to get oriented, and then a series of 'spinoff'-type contexts that consolidate all decisions up front so that agents could be loosed again."*
  - 2.2: *"These should be two separate categories, both on the digest. The purpose of the document is quickly orienting so that work can begin and decisions can be made intelligently."*
  - 2.3: *"Viewer in Vantage. Eventually, I want Vantage to have its own remote-control functionality via a PWA, which we should also flesh out and add to the graph. For now, this will do."*
  - 2.4: *"I would like to broadcast the signal to all agents, simultaneously. But to do this truly effectively, I want would to allocate a certain portion of usage that should be consumed. And we also need to think then about how to plan work correctly so that overnight work is mostly autonomously and limit provisional decisions where possible."*
  - 2.5: *"This is covered in 2.4, mostly. As to specifics, I would like the amount consumed to be configurable but default to the percentage allocated to that day relative to the remaining usage for the week. If there are unexpected questions, it depends on the severity of the question. Anything non-critical can be made, marked provisional, and then highlighted the next day."*
