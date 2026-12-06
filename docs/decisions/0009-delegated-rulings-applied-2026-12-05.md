# Delegated rulings applied 2026-12-05

## Current state

Status: proposed-applied 2026-12-05. Each ruling below is an agent's pick of the recommended option, applied
under the owner's OK of the delegation rule; the owner can reverse any of them.

**Decision:** the low-stakes questions in the work graph take their recommended option:

| Graph node | Question | Option applied | Why it is low-stakes |
|---|---|---|---|
| O2-build | Which build does the watched smoke run use, and is it a guided run against written criteria? | **main, guided run**: the pass criteria are written first (O2a) | The daily-use stack (#107) is on `main` since 2026-12-05, so `main` is the build in use; writing criteria first is what the roadmap's O2 already asks. Nothing is spent or published. |
| O8-q | Which questions must metrics and benchmarks answer? | **Cost and cache per session**, as a narrow first view | Reads saved transcripts only; the roadmap's O8 says a benchmark that starts agents must ask first, and this choice starts none. |
| S3-conn | What test shows the claude.ai connector is reliable enough for Tier 2 offload? | **One week, no failures**, logged by an agent | It only names a test; Tier 2 stays blocked until the test passes. |
| G-S3 | Approve syncing repository documents to a claude.ai project over the authenticated connector? | **Approve** | This repository is public, so its documents are already public; the roadmap's item 3 keeps git as the source and the project a one-way copy. It still waits on S3-conn. |
| S6B-ext | Keep budget rule 6B waiting on ContextCurator's evict/pin API, or drop it? | **Keep waiting**: no work until it ships | No change: the roadmap's item 6 already marks 6B as waiting. |
| O10-q | Which session hooks are still wanted now the app shows cache time, and should the app report a failing hook? | **Report failures only**: build no new hooks yet | Narrows O10; adds no work beyond reporting a failing hook. |
| S2 | Swarm Handoff: the skill exists and the engine form moved away. Close item 2? | **Close item 2** | The roadmap's item 2 already records the skill form as shipped and the engine form moved out of this repository. |
| S6E | Mark budget rule 6E (cache-window pacing) done, moot, or open? | **Mark done**: `tools/cache-countdown/PACING.md` is the rule | The rule is written down in that file; marking it done changes no code. |

**Skipped (already resolved):** G-O7, "Merge the conversation view (PR #102)?": the graph already shows
G-O7, O7, C8 and P-rename done (PR #102 merged as `4980f78`, landed with #107 on the owner's word).

**Open questions:**

- Any of the rulings above, if the owner reverses it (raised 2026-12-05).

## History

### 2026-12-05 — applied (proposed): the delegation rule, and the recommended option on each item

- Who: the owner gave the instruction quoted below; an agent applied each recommended option (proposed by
  agents on the owner's rulings sheet, outside this repository).
- What: after a summary that listed the remaining questions and the still-open "delegation rule" (agents
  apply the recommended option on low-stakes items, recorded as proposed-applied), the owner wrote the
  words quoted below. The orchestrating session read them as OK'ing the delegation rule, so each item in
  the table takes its recommended option. That this instruction covers each item is the session's reading
  of a blanket instruction: the owner did not see these questions one by one in that session. The work
  graph was updated the same day: O2-build, O8-q, O10-q, S2, S6E and G-S3 are done; S3-conn and S6B-ext
  stay open until their test passes or their API ships.
- Evidence: the owner's words, 2026-12-05: "Go with your recommendations. I'm stepping away for the
  evening. Work to completion".
