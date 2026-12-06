# The owner approves each security design when its spec lands

## Current state

Status: decided 2026-12-05. No spec covered by it has been written yet.

**Decision:** three designs touch security, and each needs the owner's approval of its written spec before
any building starts: the **session daemon** (O4: who may connect to a process that can type into
sessions), **provider key storage** (O9: keys never in `config.json` or logs), and **Remote Control** (R).
Agents write the specs; agents do not decide these designs themselves, and a merge review does not stand
in for the design approval.

**Open questions:**

- None about the rule. Each approval is asked when its spec lands (graph gates G-O4, G-O9, G-R).

## History

### 2026-12-05 — options: who approves the security designs

- Who: an agent session proposed, on the owner's rulings sheet (outside this repository); the owner
  decided by a blanket instruction (below).
- What: the question put: "Vantage security designs, specs not yet written: the session daemon (who may
  connect to a process that can type into sessions), provider key storage (never in config.json or logs),
  and Remote Control. Approve each design when its spec lands?" Options offered: **Approve each design**
  (you approve each spec as it lands), recommended; **Agents decide, review merge** (no separate design
  approval); **Hold** (not now). Surfaced to the owner because it sets the security posture for remote
  control and API keys. Evidence offered: roadmap items O4, O9 and R; no spec written yet.
- Evidence: see the next entry.

### 2026-12-05 — decided: Approve each design (by blanket instruction)

- Who: the owner decided; the orchestrating agent session read the instruction as covering this question.
- What: after a summary that listed the remaining questions, each with a recommended option, the owner
  wrote the words quoted below. The orchestrating session read them as taking the recommended option on
  every remaining question, which gives **Approve each design** here. That this instruction covers this
  question is the session's reading of a blanket instruction: the owner did not see this question on its
  own in that session (it was on the rulings sheet).
- Evidence: the owner's words, 2026-12-05: "Go with your recommendations. I'm stepping away for the
  evening. Work to completion".
