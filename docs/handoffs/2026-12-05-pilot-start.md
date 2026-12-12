---
type: handoff
status: closed
repo: adbarc92/command-center
branch: docs/resume-and-chat-view-design
session: n/a
updated: 2026-12-05
---

# Handoff — Run the project-mode pilot: orchestrate O11b, O11c and a steering/fork probe through the work graph with automated review and agent merges, logging the measures

**Written:** 2026-12-05T21:00:14.614Z  ·  **Branch:** `docs/resume-and-chat-view-design`  ·  **Session:** `n/a`

## Goal
Run the project-mode pilot: orchestrate O11b, O11c and a steering/fork probe through the work graph with automated review and agent merges, logging the measures

## State
- **Done:** #107 merged to main (75c2470): conversation view, rename, resume (now O19), notifications, chat view
- **Done:** #102 closed with it. O11a graph parser done on feat/graph-parser (7c77b15, 9e97e9a
- **Done:** worktree E:/MajorProjects/INFRASTRUCTURE/vantage-wt/graph-parser
- **Done:** not pushed). Archive-as-Copilot and yellow-only-for-cache-risk done on feat/chat-view (6371b3e, 256a70e, d891fee
- **Done:** worktree D:/MajorProjects/INFRASTRUCTURE/command-center-wt/chat-view
- **Done:** npm test 2269/2269
- **Done:** hidden-tested
- **Done:** not pushed). Design draft + decision 0005 + roadmap O20-O22 + STATUS in PR #108 (branch docs/project-mode-design). Global rule changed in ~/repos/claude-kit/AGENTS.global.md (uncommitted
- **Done:** that repo is on feat/cross-provider-agent-kit with an unrelated dirty bin/repo-state.mjs).
- **Working tree:** 2 modified/untracked path(s)

## Successor autonomy
autonomous

## Successor next action
- 1) Read docs/superpowers/specs/2026-12-05-project-mode-orchestration-design.md (PR #108
- group A answered, Automated review section). 2) Merge PR #108 once CI passes. 3) Rebase feat/chat-view's 3 fix commits onto main, push, PR, automated review, merge
- same for feat/graph-parser (O11a). 4) Refresh docs/work-graph.json from main (A5) adding the probe node. 5) Run the pilot per A1/A3/A4: O11b then O11c stacked, probe in parallel, worktrees in E:/MajorProjects/INFRASTRUCTURE/vantage-wt/<node>, run log outside git, automated review tiers by undo, agents merge. 6) Report the headline number (changes merged per owner interruption). Rebuild the owner's daily copy only after they quit it.

## Live decisions (settled)
- Agents commit, push and merge after CI and automated review
- K6 withdrawn
- global (docs/decisions/0005). Hard-to-undo or security-sensitive changes still wait for the owner to merge, monitored for necessity. A1 graph-view set, A3 allowlist + worktrees in sibling vantage-wt, A4 one run log outside git, A5 refresh graph first: approved. Project mode distinct from session mode. Owner: iterate fast
- test invisibly on the hidden desktop before asking them to try anything.

## Open questions (unresolved)
- Group B (before first overnight run) and C in the design doc. From the fix agent: keep cache-risk colour as coral --urgent or switch to amber
- keep auto-unarchive when a session continues
- remove unused palette amber tokens
- 1000 archived-session cap. From O11a: failed source, soft deps and ready, dropped state, node-to-session field. Commit the claude-kit AGENTS.global.md change on its own branch?
