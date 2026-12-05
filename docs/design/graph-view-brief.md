# Graph view — design brief (2026-12-04)

**For:** an agent working in this repository on the graph view. Read this, then
[`ROADMAP.md`](../ROADMAP.md) item O11, then the layout decision in
[`decisions/0001-graph-view-three-pane-layout.md`](../decisions/0001-graph-view-three-pane-layout.md).

## The idea

Vantage started as a session organizer: one window for every coding-agent session across projects. The
owner wants it to become a custom **orchestration harness** as well: the place where a project's work is
laid out as a **graph**, where that graph's work is handed to agents, and where the owner watches and
answers them.

- A **graph** is a project's plan of work drawn as **nodes** (bounded jobs, each with a done-when check),
  **edges** (real dependencies: one node needs another's output) and **gates** (points where work passes
  only on evidence, or on a person's word where a mistake is costly to undo).
- **The graph lives in the project's own repository**, as a file the project commits. That file is the
  graph's state. Vantage reads it and shows it; it does not keep its own copy of the truth.
- Managing the graph and distributing its work to agents is Vantage's job (later). The first step is only
  to **show** a repository's graph next to the conversation.

## Layout (chosen by the owner, 2026-12-04)

```
┌──────────────┬───────────────────────────┬──────────────────────┐
│ PROJECTS     │ ● node 3: build parser    │ GRAPH  vantage/roadmap│
│ ▾ vantage    │   (worker · sonnet)       │                      │
│   ▸ roadmap  │───────────────────────────│   [1 spec]✓          │
│   ▸ v0.2     │ agent: tests red, fixing  │      │               │
│ ▾ hexy       │   the off-by-one in ...   │   ┌──┴───┐           │
│   ▸ launch   │                           │ [2]✓   [3]●          │
│ ▸ tenzy      │ you: keep the old API     │   │      │           │
│              │                           │   └──┬───┘           │
│ WAITING (2)  │ agent: done, check green  │   [4 review]○        │
│  ! hexy #4   │                           │      │               │
│  ! tenzy #2  │───────────────────────────│   [5 merge]⛔ you    │
│ RUNNING (3)  │ > reply…            [send]│ ✓ passed ● running   │
│              │                           │ ○ ready  ⛔ human gate│
└──────────────┴───────────────────────────┴──────────────────────┘
```

- **Left sidebar:** today's explorer, with projects expanding to their graphs (a project may have more
  than one), above the existing *waiting* and *running* groups.
- **Centre:** the conversation, which stays the main working surface (see O7: the owner preferred the
  mockup in which the conversation is the main surface).
- **Right:** the graph pane, resizable, collapsible to a thin strip of node states.
- **Selecting a node** opens that node's agent session in the conversation pane, if it has one.
- **Node states shown:** passed (frozen), running, ready (all dependencies passed), blocked, failed, and a
  distinct mark for a gate that waits on a person.

## How to start

The owner's words: "This is a good start. Let's play around with this and see what happens." So the first
deliverable is a **prototype**, not a finished feature:

1. Write one sample graph file by hand for this repository's own roadmap, in the format the graph format
   spec gives. That spec is being written separately and will sit beside this brief; until it lands, keep
   the sample minimal and isolate the parser, because the format may change.
2. Add the right-hand pane to the Workbench layout, rendering that file read-only, with the node states
   above, using the existing design tokens in `cockpit/ui/src/app.css`.
3. Wire node selection to open the linked session in the conversation pane.

**Done when:** the app shows this repository's sample graph beside a conversation; selecting a node with a
session opens it; editing the file on disk and reloading shows the change; and the owner has used it once
and said what to change. Tests cover the parser and the state rules (what makes a node "ready").

## Constraints

- This repository is **public**. Graph files from private repositories are read at run time from the
  user's disk and never copied into this repository, its tests or its fixtures.
- Read-only first: the prototype does not write graph files or start agents. Writing state and dispatching
  work come later, after the format settles.
- Keep the Workbench detail the owner chose to keep (lines, countdown, cost and context, project
  information).

## Open questions (owner)

- The graph file's format and location in a repository (being settled now; a spec will follow).
- Whether graph orchestration later splits into its own tool. The owner's current view: "perhaps we need to
  build a separate orchestration tool for managing graphs--but I think we can have it do both".
- How Vantage distributes a ready node's work to an agent, and where a person's gate shows up.
