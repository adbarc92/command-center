# Handoff — Run the project-mode pilot: refresh the work graph, then O11b and O11c stacked with a steering/fork probe beside them

**Written:** 2026-12-05T21:45Z  ·  **Branch:** `docs/handoff-pilot-ready`  ·  **Session:** `n/a`

## Goal
Run the project-mode pilot through the work graph, with automated review by undo tier and agent merges,
logging the measures. Headline number: changes merged per owner interruption.
Design: [`docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](../superpowers/specs/2026-12-05-project-mode-orchestration-design.md)
(sections "Automated review" and "Open questions" A1-A5).

## State
- **Done (all on `main`, each after CI green and one fresh-context reviewer; each had one blocking finding, fixed and passed in round 2):**
  - #108 project-mode design, decision 0005, roadmap O20-O22 → `87404af`
  - #106 work-graph gap patches, graph file format ruling → `f6181b6`
  - #110 archive as in Copilot, amber only for the cache warning → `0d68d94` (hidden-desktop tested in all 7 palettes, dark and light)
  - #109 O11a graph parser and node states → `d0b6615`
- **Run log (outside git, A4):** `E:/MajorProjects/INFRASTRUCTURE/vantage-wt/pilot-run-log.md`. Owner interruptions so far: 0.
- **Working tree:** clean. Merged worktrees left to prune: `vantage-wt/graph-parser`, `vantage-wt/graph-gaps`,
  `vantage-wt/project-mode-design`, `D:/MajorProjects/INFRASTRUCTURE/command-center-wt/chat-view`.

## Successor autonomy
autonomous

## Successor next action
1. **Refresh `docs/work-graph.json` from `main`** (A5, work-graph skill): mark O11a and PR104 done; add the
   steering/fork probe node (writes `cockpit/ui/agent-host/src/probe/`; verify: probe cases pass on SDK
   0.3.336, confirming `priority`, `forkSession`, `shouldQuery:false`); change O11b/O11c `done_when` from
   "the sample graph" to `docs/work-graph.json` (decision 0001-graph-view); drop the G-O7/K6 text saying
   push and merge happen only on the owner's word. Check with the **real path**:
   `node C:/Users/barclay/repos/claude-kit/skills/work-graph/workgraph.mjs check docs/work-graph.json`
   (through the `~/.claude/skills` symlink it prints nothing and exits 0). PR, one reviewer, merge.
2. **Pilot:** O11b then O11c stacked, probe in parallel; worktrees in `E:/MajorProjects/INFRASTRUCTURE/vantage-wt/<node>`.
   O11b and O11c are `undo: wide`: three separate fresh-context reviewers (one of them Gemini 4 Neon through
   `agy`, see open questions) and a revert tested on a scratch branch, then agent merge. Probe: cheap tier. Log each node.
3. Report the headline number.
4. Rebuild the owner's daily copy (`scripts/vantage-daily.ps1`) only after they quit it.

**Mechanics learned:** no force-push (owner, 2026-12-05; decision 0005), so update a pushed branch by
merging `origin/main`, not rebasing. Branch protection requires PRs up to date with `main`: after each
merge, merge `main` into the next PR and wait for CI (~10 min). The chat-view worktree belongs to a separate
clone (`D:/MajorProjects/INFRASTRUCTURE/command-center`); fetch there separately. `repo-state wrap`
splits list items on `;` and `, `, so write long items by hand.

## Live decisions (settled)
- Agents commit, push and merge after CI and automated review; hard-to-undo or security-sensitive changes wait for the owner (decision 0005).
- Group A answered: A1 graph-view set; A3 allowlist and sibling `vantage-wt` worktrees; A4 one run log outside git (on decision 0001-graph-view); A5 refresh the graph first.
- Graph file format is the existing `work-graph.json` schema (decision 0001-graph-view).
- Cache warning is amber, the only amber (decision 0004). Archive: auto-unarchive kept, cap 1000 (decision 0003).

## Open questions (unresolved)
- Groups B (before the first overnight run) and C of the design doc.
- Has the owner turned off "Require branches to be up to date before merging" on `main`? (Approved for the pilot; the agent's API call was refused.) If not, keep merging `main` into each PR before its merge.
- (resolved) Cross-family reviewer: Gemini 4 Neon via the Antigravity CLI, installed and tried: `agy -p "<review prompt>" --model gemini-4-neon-high --mode plan --print-timeout 600s` from the node's worktree (plan mode reads, does not edit). Decision 0005.
- adbarc92/claudekit#54 (the global push-and-merge rule) waits for the owner to merge.
- Fix the work-graph skill's symlink no-op in claude-kit?
- Review advisories left: #110 per-tick `standing()` over up to 1000 archived ids, Archived fold not virtualised, idle live rows lack an Archive button; two decision files numbered 0001.
