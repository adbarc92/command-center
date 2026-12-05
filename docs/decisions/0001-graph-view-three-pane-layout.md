# The graph view sits to the right of the conversation, with the project and graph selector in the left sidebar

## Current state

Status: decided 2026-12-04; not yet implemented. Brief: [`../design/graph-view-brief.md`](../design/graph-view-brief.md).

**Decision:** Vantage shows a project's work graph in a third pane on the right. The conversation stays in the
centre as the main surface, and the left sidebar selects the project and its graph. Selecting a node opens that
node's agent session in the conversation. The first step is a prototype ("play around with this and see what
happens"), worked on in this repository by a dedicated agent.

The graph file is `docs/work-graph.json` in each repository, in the schema that file already uses; this
repository's own `docs/work-graph.json` is the sample the prototype reads (decided 2026-12-05).

**Open questions:**

- Whether graph orchestration should later be a separate tool (raised 2026-12-04).

## History

### 2026-12-04 — raised: Vantage as an orchestration harness

- Who: the owner decided the direction, in a planning session outside this repository.
- What: managing a work graph and distributing its work belong in the orchestration layer, and Vantage is
  that tool. The graph itself lives in each repository, because that is where its state can be tracked.
- Evidence: the owner's words: "I think managing the graph and distributing work should be managed at the
  harness (or orchestration layer). That's what this tool is really intended to be--a custom orchestration
  harness. But the graph, itself, needs to be part of the repository." And: "I think we can have it do both:
  a graph view off to the right, and the current agent conversation on the left, and the project/graph
  selector on the left side bar."

### 2026-12-04 — options: three layouts

- Who: a Claude Code session proposed three layouts as mockups; the owner decided.
- What: (1) three panes as the owner described, recommended; (2) the graph as the main canvas with the
  conversation in a right-hand drawer; (3) Conversation and Graph as tabs. The owner picked (1).
- Evidence: the owner's notes on the choice: "This is a good start. Let's play around with this and see what
  happens. However, we're going to summarize this idea and save it to the Vantage repository so a dedicated
  agent can work on it there."

### 2026-12-05 — resolved: the graph file format is the existing work-graph schema

- Who: a Claude Code session proposed; the owner decided.
- What: the session asked whether the graph file format should be the `work-graph.json` schema that this
  repository's `docs/work-graph.json` and the owner's other project graphs already use, with this
  repository's own `docs/work-graph.json` as the sample, or a separate minimal sample until a format spec
  was written. The owner picked the existing schema. This settles the format and location question raised
  on 2026-12-04: the file is `docs/work-graph.json`. The separate format spec the brief expected becomes a
  description of that schema, if one is needed. In the same session the owner chose to merge #104 before
  the first graph task (O11a) starts.
- Evidence: the owner's answer, "Yes, use work-graph.json (Recommended)", to the question "Should the format
  be the work-graph.json schema the 17 graphs already use (with vantage's own docs/work-graph.json as the
  sample)?"; and "Merge #104 now (Recommended)". #104 merged as `3ffedb3`.

### 2026-12-05 — amended: agents never edit the graph file; status goes in one run log

- Who: the owner approved the proposal (A4 of the project-mode design).
- What: the brief's "read-only first" is amended. Agents working a node never edit `docs/work-graph.json`;
  only the orchestrator records node status and measures, in one run log kept outside git, committed with
  the morning packet.
- Evidence: the owner's words on group A: "The rest are approved". Design:
  [`../superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](../superpowers/specs/2026-12-05-project-mode-orchestration-design.md), A4.
