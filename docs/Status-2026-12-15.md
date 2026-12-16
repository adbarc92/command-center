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

- **Updated:** 2026-12-12
- **Branch:** `main` (`3fcc25d`)
- **Focus:** Merged Antigravity wrapper parity & 5-tab Settings trim (`#194`), Spinoff/Overnight/Work-Day Start Summary decisions & spec (`#195`, Decision 0010 amended + Decision 0015), and the native provider-agnostic Spinoff Registry (`#196`, `O17b` + `O21` with `SpinoffDialog`, `Ctrl+Shift+O`, `/spinoff`, background-tab Start now, disk-backed Start later, `handoff_close`, and `14-native-spinoff.spec.ts`). Reconciled `work-graph.json`, `work-graph.md`, `ROADMAP.md`, and `STATUS.md` (57/85 done, 0 doing, 28 todo — 1 agent-ready task: `O24` Work-Day Start Summary viewer; added `O24`, `G-R5`, and `R5` Remote Control PWA v2).
- **Active handoff:** none (two untracked local spinoff briefs remain in `docs/handoffs/` untouched).
- **Open PRs:** none (once coordinator sync merges).
- **Worktrees / cleanup:** `feat/google-parity-and-settings-trim`, `feat/native-spinoff-registry`, and `docs/spinoff-overnight-decisions-and-spec` are merged and deleted; `vantage-wt/daily` remains at `b7c54cc` (owner's daily copy — ready for rebuild once the owner quits it so they can test Antigravity parity + native Spinoff); locked `vantage-wt/o9b` and 4 legacy `.claude/worktrees/` folders remain for housekeeping.
- **Next steps:**
  - Rebuild `vantage-wt/daily` once the owner quits the running copy (`pwsh scripts/vantage-daily.ps1 build -Source .`) for manual testing via Antigravity.
  - Build `O24` (Work-Day Start Summary viewer in Vantage — now ready in Wave 1) and resolve the 5 open questions in [`docs/superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md) (including `G-R5` and remaining `O14-q` items).
  - Remaining owner smoke/decision gates (`O2b`, `R-build`, `O11-trial`, `O19-watch`, `O14-q`, `O23-q`, `G-HB`, `G-history`, `G-R5`).
  - All PR merges continue to follow the two-stage review gate (`0005`/`0011`): strong cross-provider reviewer + independent specialized reviewer.
- **Open questions:** see `node tools/owner-inbox.mjs inbox`.

## Session log

### 2026-12-12 — Antigravity parity (#194), Overnight/Summary decisions & spec (#195), Native Spinoff Registry (#196), and coordinator sync
- **Branch:** `docs/coordinator-sync-2026-12-12`
- **Merged:** #194 (`feat/google-parity-and-settings-trim` — Antigravity wrapper parity, 5-tab Settings trim with `PlanUsageSettings` under `Providers` and StatusBar deep-links), #195 (`docs/spinoff-overnight-decisions-and-spec` — amended Decision 0010, added Decision 0015 and `2026-12-11-overnight-broadcast-and-workday-summary-design.md`), #196 (`feat/native-spinoff-registry` — `O17b` + `O21` native provider-agnostic Spinoff Registry, `SpinoffDialog`, `Ctrl+Shift+O`, `/spinoff`, background-tab Start now, `handoff_create`/`handoff_close`, immediate chat-idle rescan, and `14-native-spinoff.spec.ts`, 35/35 E2E green).
- Reconciled `work-graph.json`, `work-graph.md`, `ROADMAP.md`, and `STATUS.md`: marked `O17-q`, `O17b`, and `O21` done, updated `O14-q`, and added `O24` (Work-Day Start Summary viewer — ready in Wave 1), `G-R5`, and `R5` (Remote Control PWA v2) — 57/85 done, 0 conflicts.

### 2026-12-11 — Remaining agent-ready work graph closed (#185–#192) and coordinator sync
- **Branch:** `docs/coordinator-sync-2026-12-11`
- **Merged:** #185 (`O15a` fenced untrusted worker lanes & quota pacing), #186 (`O2f` README screenshot), #187 (`C7b` plan-usage panel, off by default), #188 (`O8b` ask-before-spending benchmark runner), #189 (spec status cleanup trimming `owner-inbox` from 77 to 21 genuine items), #190 (`LEDGER-q` worker-lane attribution), #191 (`O5b` external-source carryovers), #192 (`O15a` E2E & `REQUIREMENTS.md` reconciliation).
- Reconciled `work-graph.json`, `ROADMAP.md`, and `STATUS.md` (54/82 done, 0 doing, 28 todo — zero agent-ready tasks remaining) and closed handoff [`handoffs/0b42397d-fb2c-47dc-ae3a-fadbd47e5eea.md`](handoffs/0b42397d-fb2c-47dc-ae3a-fadbd47e5eea.md).

### 2026-12-09 — Remote Control (#175) merged, two-stage review policy recorded, handoff published
- **Branch:** `docs/handoff-finish-work-graph`
- Merged: #175 (Remote Control `R1`–`R4` on owner go-ahead, `4389adb`), #182 (`O15-q` Decision 0014), #183 (Playwright E2E bridge `remote_*` handlers, 29/29 E2E + 2/2 `ipc_contract` green).
- Amended decisions `0005` and `0011` with the owner's two-stage review merge gate; marked `R1`–`R4` done in `work-graph.json` (49/80 done, 0 conflicts); wrote handoff [`handoffs/0b42397d-fb2c-47dc-ae3a-fadbd47e5eea.md`](handoffs/0b42397d-fb2c-47dc-ae3a-fadbd47e5eea.md).

_Older entries are in `git log -- <this file>`._
