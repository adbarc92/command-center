# Handoff — Run the project-mode pilot: refresh the work graph, then O11b and O11c stacked with a steering/fork probe beside them, automated review by undo tier, agents merge, measures logged

**Written:** 2026-12-05T21:43:07.718Z  ·  **Branch:** `docs/handoff-pilot-ready`  ·  **Session:** `n/a`

## Goal
Run the project-mode pilot: refresh the work graph, then O11b and O11c stacked with a steering/fork probe beside them, automated review by undo tier, agents merge, measures logged

## State
- **Done:** #108 project-mode design, decision 0005, O20-O22 merged (87404af)|#106 work-graph gap patches and graph file format ruling merged (f6181b6)|#110 archive as in Copilot and amber only for the cache warning merged (0d68d94)
- **Done:** hidden-desktop tested in all 7 palettes, dark and light|#109 O11a graph parser and node states merged (d0b6615)|each PR: CI green plus one fresh-context reviewer
- **Done:** each had one blocking finding, fixed and passed in round 2|run log started outside git: E:/MajorProjects/INFRASTRUCTURE/vantage-wt/pilot-run-log.md (owner interruptions so far: 0)
- **Working tree:** clean

## Successor autonomy
autonomous

## Successor next action
- 1) Refresh docs/work-graph.json from main per the work-graph skill (A5): mark O11a, PR104 done
- add the steering/fork probe node (writes cockpit/ui/agent-host/src/probe/, verify: probe cases pass on SDK 0.3.336, confirming priority, forkSession, shouldQuery:false)
- update O11b/O11c done_when to read docs/work-graph.json (no hand-written sample, decision 0001)
- drop G-O7/K6 lines saying push and merge only on the owner's word. Run the checker by its real path: node C:/Users/barclay/repos/claude-kit/skills/work-graph/workgraph.mjs check docs/work-graph.json (the ~/.claude/skills symlink path prints nothing and exits 0). PR, one reviewer, merge. 2) Pilot: O11b then O11c stacked, probe in parallel, worktrees in E:/MajorProjects/INFRASTRUCTURE/vantage-wt/<node>. O11b and O11c are undo=wide: three separate fresh-context reviewers (one cross-family, e.g. Codex, if available) and a revert tested on a scratch branch, then agent merge. Probe: cheap tier. Log every node in the run log. 3) Report the headline number: changes merged per owner interruption. 4) Rebuild the owner's daily copy (scripts/vantage-daily.ps1) only after they quit it.

## Live decisions (settled)
- Agents commit, push and merge after CI and automated review (decision 0005)
- hard-to-undo or security-sensitive changes wait for the owner|Group A of the design answered: A1 graph-view set, A3 allowlist and sibling vantage-wt worktrees, A4 one run log outside git (recorded on decision 0001-graph-view), A5 refresh the graph first|Graph file format is the existing work-graph.json schema (decision 0001-graph-view)|Cache warning is amber, the only amber (decision 0004)|Archive: auto-unarchive kept, cap 1000 (decision 0003)

## Open questions (unresolved)
- Groups B (before the first overnight run) and C of the design doc|Force-pushing a rebased branch is refused by this session's permission classifier
- branches already on origin are updated by merging main instead. Fine, or allow force-push to feature branches?|Branch protection requires PRs up to date with main, so each merge costs the others another CI run (~10 min): keep, or relax strict up-to-date for the pilot?|No cross-family reviewer has been used yet
- is Codex available on this machine for the wide-tier reviews?|Commit the claude-kit AGENTS.global.md change (C:/Users/barclay/repos/claude-kit, on feat/cross-provider-agent-kit, uncommitted) on its own branch?|work-graph skill bug: the symlinked path makes check a silent no-op
- fix in claude-kit?|Advisories left from review: #110 per-tick standing() over up to 1000 archived ids, Archived fold not virtualised, idle live rows lack the Archive button
- #106 two decision files numbered 0001
