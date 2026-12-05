# Agents push and merge their own work after automated review

## Current state

Status: implemented 2026-12-05: agents merged #106, #110 and #109 under it; branch protection no longer requires a PR to be up to date with `main`. Design:
[`../superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](../superpowers/specs/2026-12-05-project-mode-orchestration-design.md)
(open question A2, and the section "Automated review").

**Decision:** agents working through the work graph push their branches and merge their pull requests
once CI and an automated review pass. The owner no longer gives the word for each push or merge, and the
review itself is automated. Standing rule K6 of the work graph ("Push and merge only on the owner's word")
is withdrawn. Changes still reach `main` through a merged pull request, not a direct push.

**Mechanics (2026-12-05):** no force-push: a pushed branch is brought up to date by merging `main` into
it. A pull request need not be up to date with `main` to merge (branch protection's strict check is off). The cross-family reviewer is Gemini 4 Neon, run unattended through the
Antigravity CLI: `agy -p "<prompt>" --model gemini-4-neon-high --mode plan --print-timeout 600s`.

**Open questions:**

- None. Hard-to-undo or security-sensitive changes still wait for the owner, to be monitored (below).

## History

### 2026-12-05 — options: how a node passes when only the owner pushes or merges

- Who: a Claude Code session proposed; the owner decided.
- What: the design's question A2 offered (a) local tests stand in for CI and the owner pushes the reviewed
  stack, or (b) agents push feature branches but never merge, recommended. The owner rejected the premise
  of both and revoked the rule.
- Evidence: the owner's words: "A2. I globally revoke the push and merge rule. That completely goes against
  the level of automation we're trying to achieve here. I also want to automate the review process, there
  should be details for that either here or Techne."

### 2026-12-05 — resolved: global, with a tier kept for the owner

- Who: the owner decided.
- What: the revocation applies to all projects; the global instructions (`AGENTS.global.md` in claude-kit,
  linked as `~/.claude/CLAUDE.md`) were changed the same day. The design's automated review keeps
  hard-to-undo or security-sensitive changes for the owner to merge, accepted for now and to be monitored.
- Evidence: "Yes, that's what I meant by 'global'." and "That tiering is fine for now, but we'll want to
  monitor that with verification to ensure that's strictly necessary."

### 2026-12-05 — decided: no force-push; relax up-to-date checks for the pilot; Antigravity reviews; the global rule committed alone

- Who: a Claude Code session asked four questions after landing #108, #106, #110 and #109; the owner decided.
- What: (1) allow force-push to feature branches, or keep merging `main` in? Keep merging `main` in.
  (2) relax branch protection's "up to date with main" for the pilot, to save a CI run per merge? Yes.
  (3) is Codex available for the cross-family review? Use Antigravity. (4) commit the claude-kit
  `AGENTS.global.md` change on its own branch? Yes: adbarc92/claudekit#54, the push-and-merge rule alone,
  waiting for the owner to merge (agent instructions are an excluded path). The session's attempt to turn
  off the strict check through the GitHub API was refused by its permission classifier, so the owner
  changes that setting.
- Evidence: the owner's words: "Not force push, yes, use antigravity, yes".

### 2026-12-05 — resolved: the cross-family reviewer is Gemini 4 Neon through the Antigravity CLI

- Who: the owner decided; the session installed and tried it.
- What: the Antigravity desktop app has no command line, so the session asked whether the `gemini` CLI
  would do. The owner: Gemini is fine, through whichever CLI offers Neon, else install AGY. The `gemini` CLI
  (0.11.2 installed, 0.72.0 latest) has no Neon model; the Antigravity CLI does. It was installed with
  `winget install Google.AntigravityCLI` (1.5.25, `agy`); `agy models` lists `gemini-4-neon-{low,medium,high,xhigh}`;
  an unattended `agy -p ... --model gemini-4-neon-high --mode plan` answered in 38 s, exit 0.
- Evidence: the owner's words: "Gemini is fine, whatever CLI allows us to use Neon. If not, install AGY."

### 2026-12-05 — implemented: agents merged under the rule; the strict check is off

- Who: the session implemented it, with the owner's permission.
- What: agents merged #106 (`f6181b6`), #110 (`0d68d94`) and #109 (`d0b6615`) after CI and a fresh-context
  review, without the owner's word. The session turned off branch protection's "Require branches to be up to
  date before merging" on `main` (required check: `cargo test (workspace)`, `strict: false`).
- Evidence: the owner's words: "I give you permission to relax the branch permission."
