---
stage: Build
readiness: "session organizer only; first build and the Workbench design merged to main (#100), reviewed by automated passes; CI passed; a trial by the owner on Windows is next; not released"
updated: "2026-12-05"
name: "Command Center"
base_branch: "main"
test_cmd: "cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml"
---

# Command Center — Status

_Canonical, living status. The **State summary** below is rewritten in place each session; the
**Session log** is appended newest-first. Supersedes the scattered `docs/handoff/*` snapshots (those
are frozen history). The front-matter above was read by the Projects board, which was removed on
2026-11-29; nothing in this repository reads it now._

## State summary

<!-- repo-state:summary — rewritten by `repo-state wrap`; delete this line to keep a hand-written summary -->

- **Updated:** 2026-12-06 (evening)
- **Branch:** `main`
- **Focus:** fan-out under the speed policy (decision 0011): landed O5b (#152), O13c (#155), O9b (#153), R-probe
  (#160) and the read-while-hidden fix (#163); Remote Control is being built (R1 lane).
- **Active handoff:** [`handoffs/31fabd3c-e361-43f1-a4ff-81322e0da77a.md`](handoffs/31fabd3c-e361-43f1-a4ff-81322e0da77a.md)
  (R1, closing pass 3). Perf work (decision 0013, `feat/perf-foundation`, worktree `vantage-wt/perf`): its handoff
  is outside git at `%TEMP%\vantage-lanes\perf\HANDOFF.md`.
- **In flight:** R1 listener, pairing and sign-in (`feat/r1-remote-listener`; decision 0011 item 7 lets agents
  merge clean off-by-default security builds, to be confirmed by the owner directly); #156 O4b, #154 O2b checklist,
  o2c-pkg packaging fix (session 8da77011's lanes); perf foundation (decision 0013).
- **Next steps:**
  - Finish R1, Gemini + Opus security review, merge per 0011 item 7; then R2, R3, R4, and the owner's phone smoke.
  - O2b watched Windows run once the packaging fix lands (decision 0012: fix packaging first).
  - Agent-runnable after that: O13d (steering follow-ups), queued behind O9b, O8b and O10.
- **Open questions:** see `node tools/owner-inbox.mjs inbox`. New: LEDGER-q (two low-stakes ledger follow-ups);
  still open: publish `workgraph.mjs` (decision 0012 item 3); O17-q; O14-q.

## Session log

### 2026-12-06 — Successor of the fan-out (session 31fabd3c): O5b, R split and probes, guard and kit fixes
- **Branch:** `docs/closing-2026-12-06`
- Merged: #151 (Spinoff nodes), #152 O5b (one Opus review, 2 should-fix applied; Neon's 8 blockers fixed by the
  worker), #157 decision 0012 records the owner's O2b answers, #158 R-build split into R-probe, R1-R4 and the phone
  smoke gate, #159 guards read the coordinator label live, #160 R-probe results. Issue #57 rewritten in place.
- claude-kit: #75 (K10 conflict hint; workgraph tests now in CI), #76 (attribution rule removed per 0011), #78
  (critique gate says one review).
- Dropped by measurement: a pre-push type check (CI 22 s; locally 341 s under load, and stale node_modules gave
  110 false errors). Graph: O5b, O13c, R-probe done; K10 edges moved off them; O13d and LEDGER-q added.

### 2026-12-06 — Spinoff named and merged (O17+O21, decision 0010); spinoff skill in claude-kit; work graph refreshed
- **Branch:** `docs/work-graph-spinoff`
- Decision 0010 (#144)
- claude-kit spinoff skill (#59)
- work graph O17-q, O17b, O21 (#151)

### 2026-12-06 — Fan-out, wave 2, and the evaluation
- **Branch:** `docs/fanout-2-results`
- Owner: "work on the graph until you run out of work or context fills ... then evaluate".
- Wave 2: O8a (#141, merged by an agent after Neon found 5 blockers, all fixed, and a Claude review found none) and R-spec (#140, security design, left for the owner).
- Stopped because every remaining node waits on an owner answer, a gate, a paid benchmark or the watched run.
- Evaluation, with automation proposals for each snag: [`runs/2026-12-06-fanout.md`](runs/2026-12-06-fanout.md). Graph constraint K10 learned.

_Older entries are in `git log -- <this file>`._
