---
type: handoff
status: open
session: n/a
claimed_by:
repo: adbarc92/command-center
branch: main
goal: "After the project-mode pilot: the owner's C5 ruling, the graph-view trial, then a new app icon"
updated: 2026-12-05
---

# Handoff — After the project-mode pilot: the owner's C5 ruling, then the graph-view trial

**Written:** 2026-12-05  ·  **Branch:** `docs/app-icon-handoff`  ·  **Session:** `n/a`

## Goal
Use what the pilot built. The owner rules on how a graph node names its session (design C5) and tries the
graph view (O11-trial). Then plan the next run (groups B and C of the design) from the run log.

## State
- **Done (all on `main`, merged by agents after CI and automated review):** #112 graph refresh (`fad7a80`),
  #113 O13a steering/fork probe (`4963f7d`), #114 O11b graph pane (`2154b17`), #115 O11c select a node to open
  its session (`b7c54cc`); #116 pilot results (`1fdd1d3`); earlier the same day #108, #106, #110, #109, #111.
- **Run log:** [`docs/runs/2026-12-05-project-mode-pilot.md`](../runs/2026-12-05-project-mode-pilot.md).
  Headline: 9 merged for 3 owner interruptions; the pilot nodes needed none.
- **Working tree:** clean. Worktrees to prune (all merged): `E:/MajorProjects/INFRASTRUCTURE/vantage-wt/`
  `graph-parser`, `graph-gaps`, `project-mode-design`, `handoff`, `graph-refresh`, `o13a`, `o11b`, `o11c`,
  `o11c-fix`, `pilot-results`, and `app-icon-handoff` once #117 merges; `daily` (keep until the owner is done with this build);
  `~/repos/claude-kit-wt/agents-push-and-merge`; on D: (unavailable at the end of
  the session) the old `command-center-wt/*`.

## Successor autonomy
autonomous for merges under decision 0005; C5 needs the owner's word.

## Successor next action
1. Ask the owner about C5: a node names its session with an optional `session` field (a session id),
   built in O11c and recorded as *proposed* in the design. Record the answer on decision
   0001-graph-view-three-pane-layout with `tracking-decision-history`.
2. For O11-trial, tell the owner that a node needs a `session` field before selecting it opens anything
   (agents never edit `docs/work-graph.json`, K8).
3. The daily copy is already rebuilt from `b7c54cc` (`scripts/vantage-daily.ps1 build -Source <worktree>`;
   its default source is on D:, which was unavailable). Fix what the owner's use of it turns up.
4. O23, a new app icon (owner: "We need a new app icon."): put design options to the owner, then regenerate
   every size in `cockpit/ui/src-tauri/icons/` from one source image (`npx tauri icon <png>`).

**How the pilot ran (reuse it):** workers in `vantage-wt/<node>` worktrees from `origin/main`, opening PRs
and never merging; reviews by tier (cheap: one fresh Claude reviewer; wide: spec and correctness Claude
reviewers plus Gemini 4 Neon); revert tested on a detached scratch worktree; hidden-desktop GUI test with
the hidden-smoke tooling (launch, stop, a CDP driver) kept in a session scratchpad on the owner's machine; it is temporary, so rebuild it if it is gone (its design is in the 2026-12-04 hidden-smoke report).
Neon: `agy -p "<prompt>" --model gemini-4-neon-high --mode plan --print-timeout 900s` from the worktree;
the prompt must say to use only file-reading tools (headless mode refuses shell tools), and give it the diff
as a file. Merge by merging `main` in, never force-push; strict up-to-date checks are off.

## Live decisions (settled)
- Decision 0005: agents push and merge after CI and automated review; no force-push; strict checks off;
  the cross-family reviewer is Gemini 4 Neon through `agy`.
- Graph file format: the existing `work-graph.json` schema (decision 0001-graph-view).

## Open questions (unresolved)
- C5: the node-to-session link (proposed: optional `session` field).
- Groups B (before the first overnight run) and C of the design.
- claudekit#54 (the global push-and-merge rule) waits for the owner to merge.
- O23: what the new app icon should look like.
- Review advisories not fixed: on #114, no floor on the conversation's width with both side panes wide, the
  old graph stays on screen while a new one loads, a folder outside a repo searches up to the drive root, and
  focus is lost on fold/open; on #113, the probe's `later` verdict does not check the first reply and there is
  no `try/finally` close; on #110, per-tick `standing()` over up to 1000 archived ids.
- The work-graph skill's symlink no-op in claude-kit.
