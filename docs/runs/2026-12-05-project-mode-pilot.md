# Project-mode pilot: run log (2026-12-05)

Kept outside git during the run (design A4); committed here afterwards, as the morning packet. Design:
`docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md` (on main since #108, 87404af).

Headline: changes merged per owner interruption.

## Owner interruptions

| # | When (UTC) | What was asked | Node |
|---|---|---|---|
| 1 | ~21:50 | Four questions after landing: force-push? relax strict checks? cross-family reviewer? commit claude-kit rule? | before pilot |
| 2 | ~22:00 | Antigravity has no CLI: use the gemini CLI? (owner: whatever CLI offers Neon, else install AGY) | before pilot |
| 3 | ~22:10 | Agent's branch-protection change refused by the classifier; owner gave permission, strict now off | before pilot |

## Before the pilot: landing what was done

Review tier by undo (design, Automated review §4). Reviewer: fresh-context Claude subagent (before the pilot nodes, no cross-family reviewer was set up; the
pilot nodes used Gemini 4 Neon).

| Change | PR | Undo | Rounds | Blocking found → fixed | CI | Merged | Owner asked? |
|---|---|---|---|---|---|---|---|
| Project-mode design, decision 0005, O20-O22 | #108 | cheap | 2 | STATUS said group A unanswered; A4 not on decision 0001 → ca4ed0c | pass | 87404af | no |
| Archive as in Copilot; amber only for cache warning | #110 | cheap | 2 | archived provisional session shown nowhere → 547abf3 | pass | 0d68d94 | no |
| O11a graph parser and node states | #109 | cheap | 2 | layers depended on file order in mixed cycles → bab2cfc | pass | d0b6615 | no |
| Work-graph gap patches; format ruling | #106 | cheap | 2 | ROADMAP O11 still listed the format as open → 9e80f2d | pass | f6181b6 | no |
| STATUS and handoff | #111 | cheap | 2 | STATUS links pointed at docs/docs/ → 70c320f | pass | 1731b2f | no |
| Work-graph refresh (A5), probe node O13a | #112 | cheap | 2 | K10 contradicted A1; O11b not ready (soft edge on O2c) → 99e02c9 | pass | fad7a80 | no |

Notes:
- Force-pushing a rebased branch was refused by the session's permission classifier; branches already on
  origin were brought up to date by merging main instead (trees checked identical to the tested rebases).
- Branch protection requires PRs to be up to date with main, so each merge puts the others behind and
  costs another CI run (~10 min). Merging in order, refreshing the rest once each.
- `~/.claude/skills/work-graph/workgraph.mjs` is reached through a symlink; its main-guard compares the
  resolved path, so calling it by the symlinked path prints nothing and exits 0 (a silent "pass"). Call
  `~/repos/claude-kit/skills/work-graph/workgraph.mjs`. Skill bug, not fixed here.
- Hidden-desktop test of #110's colours: build com.vantage.chattest, all 7 palettes in dark and light.


## Pilot nodes

| Node | Worktree | done_when first try | Rework | Interruptions | Gate wait | Usage | Merged |
|---|---|---|---|---|---|---|---|
| O11b | vantage-wt/o11b | CI green first try; review found 1 blocker | 1 (bc0f4a5: network folder read without consent, found ONLY by the cross-family reviewer, Gemini 4 Neon; both Claude reviewers said MERGE) | 0 | 0 | worker ~22 min; reviews 3 + Neon round 2; hidden-desktop 7/7 PASS; revert clean | #114 → 2154b17 |
| O11c | vantage-wt/o11c | CI green first try; review: 2 blockers (scan race: Neon only; unrounded row: Neon + Claude spec) | 1 (59cdd06) | 0 | 0 | worker ~13 min; hidden-desktop 5/5 PASS; revert clean | #115 → b7c54cc |
| O13a (probe) | vantage-wt/o13a | yes (all 6 answered, none ERROR) | 0 (review round 1: MERGE; 6 advisories) | 0 | 0 | worker ~11 min | #113 → 4963f7d |

Decision made inside O11c, NOT yet the owner's: the node-to-session link (design C5) is an optional
`session` field (a session id) on a node. Proposed; to be put to the owner. No node in docs/work-graph.json
has one yet, so the owner's trial (O11-trial) finds nothing to open until one is added.

## Result

- **Merged today by agents:** 9 PRs (#108, #106, #110, #109, #111, #112, #113, #114, #115), each after CI
  and automated review; 3 of them are the pilot's nodes (O13a, O11b, O11c).
- **Owner interruptions:** 3, all before the pilot nodes started (policy questions and one permission the
  classifier refused). During the pilot nodes: 0.
- **Headline: 3 changes merged per owner interruption** (9 / 3); the pilot nodes alone: 3 merged, 0 interruptions.
- **Review yield:** every PR but #113 had a blocking finding, all fixed in one round. On the two wide nodes the
  cross-family reviewer (Gemini 4 Neon via `agy`) found what both Claude reviewers missed: a network-share
  read without consent (#114) and a scan race (#115).
- **Mechanics cost:** strict up-to-date checks cost a CI run per merge until the owner relaxed them;
  `agy` in headless mode refuses shell tools, so the prompt must say to use only file-reading tools.
- **Not tested:** steering a node mid-run, the map, keeping the orchestrator lean (design: "What today's run
  cannot test"). The orchestrator's own context grew past 300k tokens.
