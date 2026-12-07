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

- **Updated:** 2026-12-06
- **Branch:** `docs/work-graph-spinoff`
- **Focus:** Spinoff named and merged (O17+O21, decision 0010); spinoff skill in claude-kit; work graph refreshed
- **Next steps:**
  - Owner answers the O17 spec's eight questions (node O17-q)
  - then O17b builds Start now
- **Open questions:**
  - Start later items kept as handoff briefs on disk (recommended) or in app config?

## Session log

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

### 2026-12-06 — Fan-out by the work graph
- **Branch:** `docs/fanout-2026-12-06`
- Owner: "Today, we are fanning out agents according to the work graph."
- #127 landed first (main merged in, a reviewer found no blockers, 3 advisories fixed). The ready set was then O2a and O9a; O4a and O5a (cheap specs whose dependencies are only soft) were pulled ahead, as O6a and C7a were overnight.
- Four lanes, each a worktree from `a3b82f8`; workers opened PRs and never merged. Every PR had a fresh-context Claude review: 0 blockers in 4. Advisories went back to the workers on #136, #137 and #138 and to the orchestrator on #135.
- Merged by agents: #135 (O5a), #136 (O2a). Left for the owner to merge: #137 (O9a) and #138 (O4a), security designs; an attempt to merge #137 was refused by the session's permission check, in line with the global rule.
- Housekeeping: 13 merged worktrees removed, 15 stale D: worktree entries pruned, 43 contained local branches deleted.

_Older entries are in `git log -- <this file>`._
