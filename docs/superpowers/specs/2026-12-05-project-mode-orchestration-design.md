---
type: spec
status: proposed
updated: 2026-12-05
---

# Project mode: an orchestrator working through a work graph — design (draft)

**Status:** draft, 2026-12-05. Being brainstormed with the owner; nothing here is approved for building
except where marked as the owner's decision. Builds on the graph view brief
([`../../design/graph-view-brief.md`](../../design/graph-view-brief.md)) and roadmap items O11 (graph view),
O13 (steering) and O14 (orchestration harness). O13 and O14 reach `main` with PR #107, which also resolves
a numbering clash: on the daily-use branches O11 meant "Resume from handoffs"; it is renumbered O19 there,
and O11 stays the graph view.

## Why

The owner, 2026-12-05: "the purpose of the graph pattern is to consolidate all questions up front and then
allow the agents to work as autonomously as possible so that I can put my limited attention somewhere else."

So every choice below is judged by one test: **does it reduce how often the system needs the owner, and
batch the moments it does?** Attention comes first; usage is a hard limit to plan around, because the
overnight goal depends on it (below).

Also from the owner, the same day:

- "Getting Vantage into optimally-working order is the most important task to me today."
- "I want to be able to test out the work-graph orchestration pattern by the end of the day."
- "I also want a way of benchmarking or evaluating the efficacy of our work-graph approach so that we can
  course correct as necessary."
- For the week ahead (a separate thread): "a concrete and consistent strategy for how to organize work so
  that we are always working overnight as long as we manage our usage properly to allow for any questions to
  be resolved during the day time."

## What the owner described

In the owner's words, condensed:

- **Two modes: session focus and project focus.** "Session mode is what we've been doing so far. Project
  focus is chatting only with the orchestrator, which is managing subagents working across the work graph."
  The owner holds that they are distinct: "They're not really the same thing to me ... The scale seems
  different."
- **The graph** is UI on the right side of the window that "looks almost like the crystarium from FF13, but
  2D. It should be stylish and wondrous to look at." (Reference for mood only: a lit constellation of nodes
  that unfold outward. Nothing from that game is copied.)
- **Zoom into a node:** "Clicking a particular node allows you to zoom in to chat with it directly. This
  should happen in a Copilot 'steering'-type manner rather than queuing messages."
- **The orchestrator's context is managed dynamically**, learning from ContextCurator, "so that asking it
  clarifying questions while it is working does not permanently influence the context--I don't want to weigh
  it down while it's working."
- **Measurement**, to course-correct (above).

## Session mode and project mode compared (proposal)

| | Session mode | Project mode |
|---|---|---|
| Unit | one conversation | a graph of many bounded jobs |
| Time scale | minutes to hours | a day to a week, overnight included |
| Who the owner talks to | the agent doing the work | the orchestrator; a node's agent only by choice |
| What needs the owner | every reply | gates and questions, ideally batched up front |
| Success | this task got done | the owner looked away and the graph moved |

Proposal: zooming into a node reuses the session chat component, but stays inside project mode (graph still
visible, one step back to the orchestrator), so talking to a node never means switching modes.

## Goals, non-goals, anti-goals (proposal, to confirm)

- **Goals:** a project mode where the owner answers questions in batches and agents otherwise run; a graph
  map that shows at a glance what is passed, running, ready, blocked, failed and waiting on the owner; mid-run
  steering of any node; an orchestrator whose context stays lean through a long run; numbers that say
  whether this beats a single agent.
- **Non-goals (for now):** replacing session mode; multi-user; running agents on remote machines; a
  graph editor (the graph is still built by the work-graph skill and committed to the repo).
- **Anti-goals (failure even if it works):** the owner gets interrupted more than with one agent; the map is
  pretty but the owner still has to read transcripts to know what happened; parallel agents produce work the
  owner would not merge; the orchestrator does the work itself instead of delegating (a known failure of
  Claude Code agent teams).

## What the research found (2026-12-05)

Full sourced notes in the appendix. The findings that bear on the design:

1. **Steering is a primitive in the Claude Agent SDK**, which Vantage's chat view already runs on.
   `SDKUserMessage.priority`: `'next'` (default) is read in the same turn once running tool calls finish;
   `'later'` waits for the end of the turn (a true queue); `'now'` with a human origin backgrounds shell,
   subagent and MCP work and is read at once, otherwise interrupts. Copilot's steer is the same idea:
   injected before the next model request, after the current tool call. So "steering" means injection at a
   step boundary, and the UI should say "read after the current step". **Documented, not yet tried:**
   Vantage pins SDK 0.3.336, and its `cockpit/ui/agent-host/src/channel.ts` sends no `priority` and only has
   `interrupt({cancelQueued:true})`. A probe (the existing `cockpit/ui/agent-host/src/probe/`, on `main` since #107) must confirm `priority`,
   `forkSession` and `shouldQuery:false` on that version. If it does, this replaces O13's premise that
   "Claude Code only queues".

   **Probe result (O13a, 2026-12-05; SDK 0.3.336 driving the installed CLI 2.1.337, haiku model; cases
   `p12-priority`, `p13-fork-session`, `p14-should-query` in `cockpit/ui/agent-host/src/probe/`).** Each
   steering message was sent while a foreground Bash `ping` ran:
   - `'next'`: **confirmed.** Read in the same turn after the running Bash call finished; one result, and
     the transcript stores it as a `queued_command` attachment (under a new uuid, not the one sent).
   - `'later'`: **confirmed.** The turn finished its own reply first; the message then ran as its own turn
     (two results) and is stored as a plain user entry under the uuid sent.
   - `'now'` with `origin: {kind:'human'}`: **confirmed, and the SDK can send it**: the host stamps
     `origin` on the `SDKUserMessage` and the CLI honours it from stdin (the transcript keeps the origin).
     Within a few seconds of the send (2.5-3.5 s in the first run), the Bash call was moved to the background (tool_result: "Command was
     moved to the background ... it was not interrupted"; `background_tasks_changed` fired); the running
     turn ended **without its own final reply**; the message was answered 5-6 s after the send (two runs), long
     before the ping would have ended; when the background ping later finished, a task notification started
     one more turn. So the UI must expect a cut-short turn plus a later notification turn.
   - `'now'` without an origin: **refuted as "interrupts".** The Bash call was not killed or backgrounded;
     it ran to completion, then the running turn ended without its final reply and the message ran as its
     own turn. In effect it is a stop-after-the-current-step: the steering message waits for the tool.
   - `forkSession(id, {dir})` and `Options.forkSession: true` with `resume`: **both confirmed.** Each gives
     a new session id whose model remembers the source's context; the source transcript is unchanged.
   - `shouldQuery: false`: **confirmed, with one caveat.** No model call is made (no assistant output,
     `num_turns: 0`, zero tokens) and the next ordinary message sees the text (it is merged into that
     request). But the CLI still emits a bare `result` frame (`success`, empty `result`) for it, so a host
     must not read that frame as a turn's answer.

   Not tested: `'now'` while subagent or MCP work runs (only shell work), `upToMessageId` on a fork,
   `shouldQuery:false` sent mid-turn or as a session's first message, and other origin kinds (`peer`,
   `channel`).
2. **Side questions have a ready pattern.** Claude Code's `/btw` answers from current context with no tools
   and adds nothing to history; the SDK has `forkSession` and `shouldQuery:false` (append context without a
   turn), so a side discussion can be forked and only its distilled conclusion promoted into the
   orchestrator. Separately, on context editing (not forking), Anthropic reports it alone gave +29% on their agent eval, +39% with the memory
   tool, and 84% fewer tokens over 100 turns.
3. **Parallel coding agents only win with a dependency-aware plan plus verification.** Cognition and a
   Google/MIT study (39-70% worse on sequential tasks; independent agents amplify errors 17x) argue against
   multi-agent coding by default. The exception: CAID (CMU) — a central manager with a dependency-aware plan,
   one git worktree per subtask, integration through tests — beat a single agent by +25.6 points on
   PaperBench and +14.7 on Commit0. That resembles the work-graph pattern, but those benchmarks have
   automatic test suites: the result applies only to nodes whose done-when a machine can check. Many of
   Vantage's nodes end in a gate, a watched run or the owner's word. (Figures are from the papers' abstracts
   and posts as summarised by the research pass; not re-derived.)
4. **OpenAI's Symphony:** engineers could handle only 3-5 concurrent sessions before context-switching hurt;
   rigid state-machine agents worked worse than agents given objectives and tools; losing mid-flight steering
   sometimes "completely missed the mark"; review via proof-of-work packets (videos, smoke tests).
5. **Keep graph state out of the orchestrator's context.** Subagents write results to disk and return short
   references (Anthropic's research system); the plan is saved to memory to survive truncation. For Vantage:
   the graph file is the truth and the orchestrator reads slices of it. With one worktree per node, though,
   every branch carries its own copy of `docs/work-graph.json`, so node status cannot be written there by
   the agents without merge conflicts. Proposal: agents never edit the graph file; only the orchestrator
   records status, either on `main` or in a separate run log beside the graph (open question A4). This
   departs from the brief's "read-only first" and amends decision
   [0001-graph-view-three-pane-layout](../../decisions/0001-graph-view-three-pane-layout.md) (approved with A4).
6. **Measure merged work, not feel.** METR: developers expected AI to save ~20% of their time and were 19%
   slower. About half of SWE-bench Verified PRs that pass tests would not be merged by maintainers.
7. **No surveyed tool ships the map.** T3 Code, Claude Code agent view and agent teams, Conductor, Copilot Mission
   Control, Vibe Kanban (sunsetting) are lists, kanban or panels. The closest graph tool (Gas Town's Mayor
   over the Beads dependency graph) is CLI/tmux and criticised as overcomplicated. Among the tools surveyed (several were not researched), the map is new ground.
8. **ContextCurator** cannot remove anything from a live Claude Code window (the CLI has no hook for it);
   its "evict" and "pin" act on its own store and ranking. Another app can reach it through its MCP tools or
   its Python `Store`. The fit for side questions: fork the side question, store the distilled answer under
   tags, and surface it to the orchestrator only when retrieval judges it relevant or the owner pins it. Its
   relevance ranking missed its own pre-registered bar, so that part is unproven.

## Measuring it (proposal)

The measuring must not itself spend the attention it is meant to save.

- **Today, a pilot:** 3-5 nodes, logging per node to a file beside the graph: done-when passed first try,
  rework count, owner interruptions and steers, minutes waiting at a gate, usage consumed, merged or not.
  Headline number: changes merged per owner interruption.
- **Later, a comparison:** the same real roadmap items done once by a single agent and once through the
  graph, from the same starting commit, with the single agent's interruptions logged the same way, graded
  blind by the owner on "would I merge this". Its size is set by how much review time the owner gives it
  (open question C1). Failed nodes tagged with a failure category (MAST: specification, inter-agent
  misalignment, verification).
- Usage is logged in the unit that limits the owner: plan-window share on a subscription, dollars on an
  API key (open question B2).

## Today's plan (proposal, to confirm)

Use Vantage's own improvement as the test: gather Vantage's open questions now in one batch, refresh its
work graph once PR #107 is on `main` (the current graph was built 2026-12-04 and, by the owner's ruling
K1, leaves out everything then on unmerged branches, chat view included), and orchestrate a pilot through
it from Claude Code, logging the measures above.

What today's run tests: questions batched up front, work done in dependency order by agents in separate
worktrees, done-when checks, the measures. What it cannot test yet: steering a node, zooming into a node,
the map, keeping the orchestrator's context lean. Claude Code's own subagents cannot be steered mid-run.
Those parts are tested once they are built in Vantage, through the same orchestration.

A limit on how much can run unattended: of the current graph's 51 open nodes, 21 need the owner's word or
a watched run to pass. How far a night gets is set mostly by the merge policy (open question A2): if
nothing merges overnight, a night is one wave deep.

Done so far today: the graph parser and node-state rules (O11a, `feat/graph-parser`); the archive and
yellow fixes (in progress).

## Automated review (proposal)

Key: **[A§n]** = Techne `critical review/automation_frontier.md` section n; **[E§n]** = Techne `best practices/evals_and_guardrails.md` section n (A§2 "Automated eval generation…", A§5 "Automated approval and merge", A§8 "Reports of highly automated factories", E§2 "Blind pairwise LLM judging", E§6 "Guardrails without a human"); **(own)** = not from Techne.

Every pass binds to one head commit; a new commit voids them [A§5 Takeaway].

**1. Deterministic checks**, run by the orchestrator, not the worker:
- CI green as a required branch-protection check [A§5, PR Steward: "use branch rules"].
- The node's `verify`, exit code logged (own).
- Changed paths lie inside the node's `writes` [E§6 Inferences].
- Excluded paths park the node whatever its undo: CI, credentials, migrations, dependency manifests, agent instructions, skills, hooks, settings, and this review's own prompts and policy [A§5 Takeaway; A§8 Inferences].

**2. Fresh-context reviewers** see the diff, the head-commit repo and check results, never the worker's summary [E§2 Inferences]. Axes, as in the local `review` skill: *Spec* against `done_when` and the node's spec source; *Standards* against CLAUDE.md, AGENTS.md, `docs/adr/`; *Correctness* via the `code-review` plugin (own mapping). A blocking finding must cite a failing test or a spec/standard line; others are advisory [E§6 Inferences]. Prefer one cross-family reviewer, e.g. Codex [E§6, cross-family study].

**3. Fix loop.** At most 3 rounds; later rounds review only the new diff and may not repeat a finding [A§5, Anthropic's fifty-round incident]. One evidenced rebuttal allowed; the reviewer's verdict stands (own). Still failing: park (branch kept, reason logged); the run continues [A§5 Inferences].

**4. Rigour by `undo`, never by confidence** [A§5 Takeaway; work-graph skill step 6]:

| undo | Review | Merge |
|---|---|---|
| cheap | step 1 + one reviewer (Spec + Standards) | agent |
| wide | step 1 + three separate reviewers, one cross-family; revert tested on a scratch branch [A§5 Inferences] | agent |
| hard or security-sensitive | full review | parks at its `gate`; owner merges [work-graph skill] |

**5. Breaker** [A§5 Inferences]: a revert or red `main` traced to a node drops its tier to park-only until the owner resets; a per-run merge cap; 3 parks in a row stop the run (own, after E§6's Codex breaker).

**6. Run log, per node** (own): head and merge SHAs, CI run, `verify` exit, scope result, each reviewer's model, findings and disposition, rounds, undo tier, park reason, usage.

**7. Owner audit** (own). The morning packet lists every auto-merge; the owner reads all wide merges and a random 1 in 5 cheap ones, blind: "would I merge this?" Each confirmed miss becomes a replay case; a reviewer prompt or model change must pass them [A§2, Anthropic's incident-PR eval set] and then a gate [A§8 Inferences].

**Owner's ruling on the tiers (2026-12-05):** "That tiering is fine for now, but we'll want to monitor that
with verification to ensure that's strictly necessary." So the run log records, for every node held for the
owner to merge, whether the owner merged it unchanged; if held nodes are merged unchanged consistently, the
tier is relaxed.

## Open questions (unanswered unless marked)

Grouped by when they are needed, so the owner answers only the first group to start today.

### A. Needed before today's pilot

A1. **Which nodes the pilot runs.** Only the graph-view set tests dependency order:

| Node | Writes | Verify | Machine-checkable |
|---|---|---|---|
| O11b graph pane (on O11a) | `cockpit/ui/src/`, `src-tauri/` | CI green, a test reading a changed file | yes, plus a look by the owner |
| O11c click a node to open its session (stacked on O11b) | `lib/graph/`, `Sessions.svelte`, the sessions store | CI green, a view test | yes |
| Steering/fork probe (new node) | `cockpit/ui/agent-host/src/probe/` | probe cases pass on SDK 0.3.336 | yes |

O11b then O11c run in series; the probe runs beside them (disjoint writes), so two agents at once. The
alternative, the chat-view quirks (header says "Past session" until the first send; context "of 1M" vs
400000; a chat ran Opus despite the Sonnet setting; diffs cut at 2000 characters), are not graph nodes yet,
share files so run one at a time, and two need a watched run. Proposal: the graph-view set.
A2. **Decided (owner, 2026-12-05): agents push and merge.** The owner revoked the rule that pushes and
merges happen only on their word: "I globally revoke the push and merge rule. That completely goes against
the level of automation we're trying to achieve here. I also want to automate the review process." So a
node passes on CI and an automated review (section "Automated review"), and the agent merges it. Standing
rule K6 is withdrawn.
A3. **What agents may do without asking, today in Claude Code.** Controls there are settings allow/deny
rules and a PreToolUse hook. Proposal: allow edit, test, build and commit inside the node's worktree; allow pushing
the node's branch and merging it once it passes automated review; deny direct pushes to `main` (changes
land through a merged PR), new dependencies, and paths outside the worktree. Worktrees go in sibling folders
`vantage-wt/<node>` (never inside the repository). Later, in the chat view, the same rule sits in its
`canUseTool` callback.
A4. **One run log, outside the repository.** Status and measures in one file, kept out of git (gitignored
or outside the repo) so no branch conflicts and nothing lands on `main` without the owner; it is committed
with the morning packet. It is also the resume point if the orchestrator restarts. Amends the brief's
"read-only first" (decision 0001-graph-view-three-pane-layout, amended 2026-12-05).
A5. **Refresh the graph first?** The current graph predates #107. Proposal: refresh it from `main` now
(it then includes the chat view and the probe node), before the pilot starts.

### B. Needed before the first overnight run

B0. **How many agents at once** overnight. The limit is usage and overlapping writes, not how many the
owner can follow. Proposal: as many as the ready nodes allow without overlapping `writes`, capped at 3
until the measures say otherwise.

B1. **A question nobody asked up front.** At night a node hits something the up-front questions did not
cover. Options: park it and move on; decide and flag it for the morning; or decide by the node's `undo`
field: decide when undo is cheap, park when it is wide or hard. Proposal: the undo rule.
B2. **Usage.** Subscription or API key for overnight runs? When a limit is hit, stop, or wait for the
reset and resume? How much of the daytime window stays free for the owner?
B3. **Failure limits.** Per node: a time and turn limit, and how many retries before it is parked. Where
the orchestrator runs: today a Claude Code session on the owner's machine, which ends if its window closes
or the machine sleeps. Proposal: limits per node, the run log as the resume point, and the machine kept
awake during a run (the chat view's probe `p10-failure-usage` covers usage failures).
B4. **The morning hand-off.** Proposal: one morning packet per run: per node, proof of work (checks run,
diff summary, screenshots where the UI changed), parked questions, PRs ready to review. Which channel: an
OS notification (C8), a file in the repo, the phone?
B5. **What counts as an interruption** for the headline measure. Proposal: any moment the owner must act
during a run (an approval, a steer, an answer); the morning review of the packet counts once per batch.

### C. Later

C1. **Review time for the comparison.** How many blind "would I merge this" reviews will the owner give?
C2. **Side questions.** Fork them (documented in the SDK; the probe in A1 confirms it), and leave
ContextCurator's retrieval for later since its ranking missed its own bar?
C3. **Zooming into a node** reuses the session chat inside project mode: agreed?
C5. **Graph parser details** (from O11a; to be settled with O11b): where "failed" comes from; whether soft
dependencies block "ready"; outside-event nodes sharing "waiting" with gates; "dropped" as a seventh state;
a hard dependency on a dropped node counting as met; a field linking a node to its session.
   *Proposed (agent, 2026-12-05, built in O11c, #115; not the owner's word yet):* the link is an optional
   `session` field on a node holding a session id; a node without one opens nothing. `workgraph.mjs` ignores
   the field. No node in `docs/work-graph.json` has one yet.
C6. **Which Hyperagent** the owner meant.

### Answered

- A1, A3, A4, A5 approved as proposed (owner, 2026-12-05: "The rest are approved"); A3 as amended by A2.
- A2: agents push and merge; review is automated (owner, 2026-12-05, quoted at A2).
- B0–B5 answered across 2026-12-11 and 2026-12-31 in [Decision 0015](../../decisions/0015-overnight-work-and-workday-start-summary.md): simultaneous overnight broadcast pulling tagged items plus clean Pre-Flight ready nodes (`B0`), severity rule with `provisional` tagging and Accept / Spin off fix UX (`B1`), subscription plans only with daily-share weekly budget + 15% final-day morning reserve + `O15a` 85% soft / 92% hard 5h ceiling (`B2`), 25-minute wall-clock timeout and 2 bounded repair retries per node (`B3`), two-category Work-Day Start Summary viewer in Vantage (`O24`) + Remote Control PWA v2 (`R5`, `B4`), and 1 morning summary batch = 1 interruption (`B5`).

- Project mode and session mode are distinct (owner, 2026-12-05: "They're not really the same thing to
  me ... The scale seems different.").

## Appendix: research notes and sources (2026-12-05)

- Agent SDK TypeScript reference, `SDKUserMessage`: https://code.claude.com/docs/en/agent-sdk/typescript.md#sdkusermessage
- Copilot SDK steering and queueing: https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/steering-and-queueing
- VS Code agent mode (steer default, queue, stop and send): https://code.visualstudio.com/docs/copilot/chat/chat-agent-mode
- Claude Code interactive mode (`/btw`, queueing, Ctrl+Enter): https://code.claude.com/docs/en/interactive-mode
- Claude Code agent teams: https://code.claude.com/docs/en/agent-teams ; agent view: https://code.claude.com/docs/en/agent-view ; subagents: https://code.claude.com/docs/en/sub-agents
- Anthropic, context management: https://claude.com/blog/context-management
- Anthropic, effective context engineering: https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Anthropic, multi-agent research system: https://www.anthropic.com/engineering/multi-agent-research-system
- Anthropic, dynamic workflows in Claude Code: https://claude.dev/blog/a-harness-for-every-task-dynamic-workflows-in-claude-code/
- Anthropic, demystifying evals for agents: https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
- Cognition, don't build multi-agents: https://cognition.com/blog/dont-build-multi-agents
- Google Research, scaling agent systems: https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/
- CAID (Geng and Neubig): https://arxiv.org/abs/2603.21489
- OpenAI Symphony: https://openai.com/index/open-source-codex-orchestration-symphony
- METR developer study: https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/ ; SWE-bench mergeability: https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/
- MAST failure taxonomy: https://arxiv.org/abs/2503.13657
- Gas Town critique: https://maggieappleton.com/gastown
- T3 Code: https://github.com/pingdotgg/t3code , https://flaviocopes.com/t3-code.md (user is the orchestrator; per-message Queue or Steer; event-sourced SQLite; worktrees per workspace)
- Hyperagent (which one the owner meant is unconfirmed): hyperagent.com (Howie Liu; business agents with rubrics and a judge agent) https://www.hyperagent.com/ ; FSoft HyperAgent research https://arxiv.org/abs/2409.16299
- Codex subagents: https://learn.chatgpt.com/docs/agent-configuration/subagents ; Devin managed Devins: https://docs.devin.ai/work-with-devin/advanced-capabilities ; Copilot Mission Control: https://github.blog/changelog/2025-11-27-a-mission-control-to-assign-steer-and-track-copilot-coding-agent-tasks/ ; Cursor 3: https://cursor.com/changelog/3-0
- Not researched (thin results): Sculptor, Crystal, Terragon, Factory, Amp.
- ContextCurator: `E:/MajorProjects/INFRASTRUCTURE/context-curator` (DESIGN.md §1 and §11, docs/state.md).

## Design Critique Log

### Critique Round 1

An independent reviewer found ten flaws; all were addressed in this revision:
overnight runs assumed with no permission policy or usage plan (added open questions 2 and 3); "attention,
not tokens" contradicted the overnight usage goal (reworded); steering claims untested on the pinned SDK
0.3.336 (marked documented-not-tried, probe named, O13 premise noted); today's run cannot test steering,
zoom or lean context (now stated); O13/O14 and the O11 clash were unreferenced on `main` (status note added:
PR #107, resume renumbered O19); one graph file cannot be written from parallel worktrees (only the
orchestrator writes status; open question 6; brief amendment noted); the graph is stale and owner-heavy
(refresh question 7; 21 of 51 open nodes need the owner); the measurement plan cost the attention it
saves (pilot today, comparison sized by the owner, question 10); research overreach on CAID (limited to
machine-checkable done-when); open questions were not in the document (now listed, with the missing ones
added: merging, agent count, night-time questions, side questions, testing on Vantage itself).

### Critique Round 2

A second independent reviewer found eight flaws; all were addressed: the merge policy, not the count of
machine-checkable nodes, decides how many waves a night covers (A2 now states each option's consequence and
adds stacking); the open questions were one flat list despite the batching principle (now grouped: before
today's pilot, before the first night, later; parser details moved to C5); the pilot named no nodes (A1 now
offers a daily-use set and a graph-view set, write-disjoint, with a fallback if #107 slips); the permission
question ignored the chat view's 'auto' mode and `canUseTool` and treated a written rule as a control (A3
lists the options and proposes a pre-push hook as enforcement); failure, recovery and where the orchestrator
runs were missing (B3); the morning hand-off and the definition of an interruption were missing (B4, B5);
the agent count rested on a human-attention figure and the night-question options missed an undo-based rule
(A4 and B1 reworked); claims overstated (context-editing figures attributed correctly, the map claim
limited to the tools surveyed, and A1 lets the owner put the pilot on daily-use fixes).

### Critique Round 3

A third independent reviewer found six flaws; all were addressed: A2 and A3 rested on a wrong premise
(only 8 of 51 open nodes say "on main"; 17 verify with "CI green", which needs a push) and clashed with
standing rule K6 (A2 now offers local checks versus pushing feature branches, with merging always the
owner's); the candidate sets were not all graph nodes or write-disjoint (A1 is now a table of nodes with
writes and verify, and says only the graph-view set tests dependency order); the probe paths were wrong
(corrected to `cockpit/ui/agent-host/src/`, on `main` since #107); misgrouped questions (graph refresh moved
into A as A5; the agent cap moved to B as B0); A3 offered chat-view controls for a Claude Code pilot (now
Claude Code's allow/deny rules and hooks, worktrees in sibling `vantage-wt/<node>` folders); two logs with
no location (now one run log outside git, A4).
