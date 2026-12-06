# Overnight run: run log (2026-12-05 → 06)

Kept outside git during the run (K8); committed here as the morning packet. Owner (2026-12-05, then away):
"Run overnight. Work as aggressively as you can to accomplish all work graph items using subagents."
Rules the workers followed: one worktree per lane from `origin/main`, PRs never merged by the worker, review by
undo tier (decision 0005), hidden-desktop GUI test for UI changes, Gemini 4 Neon as the cross-family reviewer.

**Headline: 10 PRs merged by agents, 0 owner interruptions.**

## What the graph allowed without the owner

Every open node but these waits on an owner decision, a gate, an external event or a watched run (O2-build/O2b,
O14-q, O8-q, O10-q, S2, S6E, Certs, G-*), or sits behind one. Agent-doable: O13b (steering design), O17a
(spawn-into-tabs design), O6a and C7a (research, pulled ahead of their soft O2b/O5a dependencies: research only,
cheap to redo), O14a (this log and packet). Off the graph: O23 icon options, the chat-view quirks in STATUS, and
review advisories left on #110, #113 and #114.

## Lanes

| Lane | Node | Tier | PR | Review | CI | Merged |
|---|---|---|---|---|---|---|
| brief header | owner request | cheap | #119 | 1 Claude: MERGE, 0 blockers | pass | 6e070cb |
| app icon | O23 | cheap | #120 | 1 Claude: MERGE, 0 blockers (option D weakest at 16 px) | pass | 515ceda |
| research | O6a, C7a | cheap | #121 | 1 Claude: MERGE, privacy clean; 2 advisories fixed by the orchestrator | pass | ca94b0d |
| steering design | O13b | cheap | #124 | 3 critique rounds by fresh subagents (repo hook) | pass | 7e65855 |
| spawn into tabs design | O17a | cheap | #126 | 3 critique rounds by fresh subagents; proposes an always-allowed `spawn_session` tool (owner to rule) | pass | a36e311 |
| review advisories | #113/#110 advisories | cheap | #125 | Neon: 0 blockers, 5 advisories taken; 1 Claude: MERGE | pass | ddea339 |
| chat-view quirks | STATUS known gaps | wide | #122 | Neon r1: 2 blockers, fixed (fecc7e5); Claude spec + correctness: MERGE; revert clean; 6 advisories fixed (e8c8e9b); Neon r2: 0 blockers; hidden desktop pass x2 | pass | 7655271 |
| graph-pane polish | #114 advisories | wide | #123 | Neon r1: 0 blockers; orchestrator sent back a divider regression; Neon r2-r4: 3 blockers, fixed; Claude spec + correctness: MERGE; revert clean; hidden desktop pass x2 | fail (rustfmt), fixed by `cargo fmt` (95461bc), pass | b23d14d |
| chat follow-ups | #122 leftovers, older bugs | wide | #132 | main checked green with #122 + #125; Neon: 0 blockers (2 advisories taken); Claude correctness found the 3 s wait widened a closed-tab race, fixed (e66fdda); Neon r2: 0 blockers; revert clean; hidden desktop pass | pass | 3edb7c6 |
| chat profiles | bugs found tonight | wide | #133 | Neon: 0 blockers (1 advisory taken); Claude spec (each fix reverted makes its test fail) + correctness: MERGE; revert clean; hidden desktop pass | pass | 33a0b80 |
| claude-kit | work-graph skill symlink bug | cheap | claudekit#55 | CI green | pass | no: other repo, the owner's |

Merged in the same window outside this table: #128 (graph statuses O11b, O11c, O13a), #129 (O13a probe
recordings), #130 (the unmerged session branch's history), #131 (C5 options for the owner). Still open: #127
(the owner's 2026-12-05 rulings as decisions 0006-0009).

## Owner interruptions

0 (owner away).

## Result

- **Merged by agents:** 10 PRs from the lane table, each after CI and automated review. Nodes done: O13b, O17a,
  O6a, C7a, O14a (this packet); `docs/work-graph.json` refreshed to match.
- **Review yield:** the 6 cheap lanes had no blocking finding. Of the 4 wide lanes, 3 had blockers, all fixed
  before merge:
  - **Gemini 4 Neon (cross-family) caught 5:** on #122, a context window cached under the wrong model after a
    model change, and a new chat's explorer row reading "Untitled session"; on #123, 3 divider and shown-width
    blockers over rounds 2-4.
  - **The Claude correctness reviewer caught 1 Neon missed:** on #132, a 3 s wait widened a race when a tab is
    closed during its first send.
  - **The orchestrator caught 1:** a divider regression on #123 that its own conversation-width floor introduced.
- **Owner questions raised, not settled:** O23 icon, C5, O13b's five questions, O17a's eight, C7a/O6a, and on #123
  whether dragging one divider should save the other pane's squeezed width. See `docs/handoffs/latest.md`.

## Mechanics notes

- **Shared scratch diff file:** the brief told every worker to write its Neon diff to `<scratch>\diff.patch`.
  With lanes in parallel, one lane's diff could overwrite another's before Neon read it. Next time: name the
  file per lane.
- **git-config race:** concurrent `git worktree add -b` from the same checkout race on `.git/config` (each writes
  its branch's upstream), and one of them fails. Next time: start worktrees one at a time.
- **CI rustfmt miss:** #123 failed CI on formatting; the brief's test list had no `cargo fmt --check`. Add it.
- **Load-induced test timeouts:** with several lanes building and testing at once, some tests timed out and
  passed on a re-run. Treat a timeout under load as unconfirmed until re-run alone.
