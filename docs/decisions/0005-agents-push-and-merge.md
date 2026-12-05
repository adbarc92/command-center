# Agents push and merge their own work after automated review

## Current state

Status: decided 2026-12-05; not yet implemented. Design:
[`../superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](../superpowers/specs/2026-12-05-project-mode-orchestration-design.md)
(open question A2, and the section "Automated review").

**Decision:** agents working through the work graph push their branches and merge their pull requests
once CI and an automated review pass. The owner no longer gives the word for each push or merge, and the
review itself is automated. Standing rule K6 of the work graph ("Push and merge only on the owner's word")
is withdrawn. Changes still reach `main` through a merged pull request, not a direct push.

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
