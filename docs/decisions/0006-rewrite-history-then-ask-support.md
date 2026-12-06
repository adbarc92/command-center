# Rewrite the repository's history, then ask GitHub Support to purge the old objects

## Current state

Status: decided 2026-12-05; not carried out. Both actions are ready for the owner's go.

**Decision:** run the one-time history rewrite (roadmap **History**, which force-pushes `main`), and after
it file one GitHub Support request that covers both the objects named in issue #52 and those the rewrite
leaves unreachable. Agents draft the request; the owner sends it. Nothing has been rewritten, pushed or
sent.

**Open questions:**

- What exactly is removed, and the check that shows it is gone: the graph's gate G-history asks the owner
  to state both before the rewrite (raised 2026-12-05).
- The roadmap runs the rewrite only when no other branches are open. On 2026-12-05 `git ls-remote` listed
  50 branches besides `main` on the remote, among them `feat/daily-driver` and `feat/vantage-rename`, and four
  pull requests (#122 to #125) were open. Which are closed or deleted first? (raised 2026-12-05)
- The owner's go for the force-push itself, and for sending the Support request (raised 2026-12-05).

## History

### 2026-12-05 — options: rewrite now and ask Support together, or hold both

- Who: an agent session proposed, on the owner's rulings sheet (outside this repository); the owner
  decided by a blanket instruction (below).
- What: the question put: "Rewrite Vantage's git history now (it force-pushes main; feat/daily-driver and
  feat/vantage-rename still exist on the remote), then ask GitHub Support to purge the old objects (#52)
  together with it? Agents draft the request; you send it." Options offered: **Rewrite, then ask Support**
  (both together), recommended; **Hold** (neither yet). It was surfaced to the owner because a force-push
  cannot be undone and the Support request is a message to GitHub. Evidence offered: the roadmap's
  "Requires your attention" table (History row); `git ls-remote`; issue #52.
- Evidence: see the next entry.

### 2026-12-05 — decided: Rewrite, then ask Support (by blanket instruction)

- Who: the owner decided; the orchestrating agent session read the instruction as covering this question.
- What: after a summary that listed the remaining questions, each with a recommended option, the owner
  wrote the words quoted below. The orchestrating session read them as taking the recommended option on
  every remaining question, which gives **Rewrite, then ask Support** here. That this instruction covers
  this question is the session's reading of a blanket instruction: the owner did not see this question on
  its own in that session (it was on the rulings sheet). The decision approves the two actions; it does
  not carry them out. Under the standing rule that hard-to-undo or security-sensitive changes wait for the
  owner (decision 0005), the force-push and the message to GitHub each wait for the owner's go. The force-push of `main` is an owner-gated exception to 0005's "no force-push" and "changes reach `main` only through a merged PR"; it happens only on the owner's explicit go.
- Evidence: the owner's words, 2026-12-05: "Go with your recommendations. I'm stepping away for the
  evening. Work to completion". Recorded by an agent on 2026-12-05; no rewrite, push or Support request
  was made.
