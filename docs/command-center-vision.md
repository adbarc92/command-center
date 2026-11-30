# Command Center — Vision

> Status: **living doc**. Captures project-level decisions that span the whole project.
> Last updated: 2026-11-30 (the layout; on 2026-11-29: Command Center is only a session organizer: the fleet engine,
> the Projects board and the plugin runtime were removed from this repository. The earlier
> vision is summarised under [History](#history).)

## What we're building

A **lightweight, free, single-window desktop app that organises coding-agent sessions
across many project folders.** A *session* is one conversation with a coding agent,
together with its saved history. Claude Code is the first and primary agent.

The window has two main parts: the explorer, a list with the sessions that are waiting on
the operator first, then the others that are running, then the project folders with their
past sessions; and beside it the terminals. It replaces having one VS Code window per
project.

The build status of each part is in [`STATUS.md`](STATUS.md), and the order of work is in
[`ROADMAP.md`](ROADMAP.md). This document records what the project is for and the
decisions that shape it.

## The framing

Two statements say what Command Center is by saying what it is not.

- **It is a session board, not an IDE.** The interface is laid out much like an IDE (top
  bar, explorer, tabs in groups, status bar) because that layout is familiar
  and dense. There is no code editor. The operator (the person using the app) keeps
  their own editor.
- **It is the operator's window, not an orchestrator.** It shows work and lets the
  operator act on it. It does not decide what work runs.

## The problems it answers

- Working on several projects means several editor windows, one per project.
- Closing an editor window or panel ends the live session process running in it.
- The Claude Code desktop app does not remember the folder a session started in and
  shows no prompt-cache status.
- Other tools that consolidate sessions are paid, or are not built around Claude Code
  first.
- Nothing shows, per session and at a glance, how long until the prompt cache goes
  cold. The *prompt cache* is the provider's short-lived store of the conversation so
  far. While it is warm, continuing a session is cheap. Once it expires, the next
  message pays to send the whole conversation again.

## North star

**One window from which the operator can run, see and resume every coding-agent session
across all their projects, cheaply and locally.**

The membership test follows from it: a feature belongs if it helps the operator run, see
and resume agent sessions from one window, cheaply and locally. The roadmap uses this
test to accept or reject items.

## Hard constraints

Two constraints carry over from the earlier vision.

- **Cross-platform desktop.** The app must run on Windows, macOS and Linux.
- **Lightweight.** The app is built on Tauri, which uses the operating system's own
  webview, and not on Electron, which bundles a browser with every app.

Four are new.

- **Free.** There is no paid tier and no licence to buy. The agent provider's own
  charges are unchanged.
- **Local.** The app reads the data the agent already keeps on the operator's disk
  (`~/.claude` for Claude Code). There is no cloud service and no account.
- **Claude-first.** Claude Code is the first and primary agent. Other agent tools are
  added afterwards.
- **No shared context between agent tools.** Sessions from different agent tools can be
  shown side by side, but the app does not pass one tool's conversation or memory to
  another.

## Key decisions

### Command Center is only a session organizer

The requirements the product is built to:

- one window for sessions across all projects;
- per-session prompt-cache status in the explorer: the time remaining until the cache
  expires, read from the session's own transcript (the cache lifetime is 5 minutes or
  1 hour depending on the session, and the app reads which);
- per-session status: working, waiting on the operator, idle;
- folders persist: a project is added once and stays;
- sessions keep running when the window is closed, and any past session can be resumed
  in one action;
- local and private, as the constraints above say.

Anything that does not serve these requirements does not belong in this repository.

### The fleet engine, the Projects board and the plugin runtime were removed

Decided by the owner on 2026-11-29. Three parts of the earlier product were removed:

- **the fleet engine** (`fleetd`, `fleet-core` and the harness protocol crates), a job
  runner that drove Claude Code in disposable containers. It was extracted, with its
  history, to its own private repository;
- **the Projects board**, which showed the stage of each project;
- **the plugin runtime**, which hosted *view plugins* (extra views supplied by a plugin)
  and *app plugins* (whole web apps shown inside the window).

None of the three serves the requirements above, and orchestration belongs to a separate
project (see below). The app now has two views: Sessions, and Settings (launch
profiles and preferences). The `session-state` plugin for Claude Code and the standalone helpers in
`tools/` are not part of the plugin runtime and stay.

If fleet units (the engine's supervised runs) are ever shown here again, they will come
through the external-source contract, with the adapter on the engine's side.

### Terminals are hosted by the app

Each live session runs in a terminal that the app owns. The window can be closed without
ending the session: while sessions are live it hides to the system tray or, on Linux and where no
tray icon can be shown, the app asks whether to quit or to keep them running.

The app shows the agent's own terminal interface and does not draw its own chat view.
That gives every feature of the agent on the first day, and it works for any agent that
has a command-line tool. A native chat renderer was considered and not adopted for now;
it would be revisited if a provider offered no terminal interface.

One limit is known and accepted for the first build: the sessions belong to the app's
process, so quitting or updating the app ends them. A session daemon that removes this
limit is a later roadmap step.

### Sources and launch profiles are the two extension points

Support for an agent tool has two independent halves.

- A **launch profile** is a saved command line for starting or resuming an agent. Launch
  profiles are configuration, so another agent CLI can be added without a code change.
- A **session source** is code that reads one tool's saved sessions from disk. Showing
  another tool's session history needs a new source. One exists: Claude Code.

A tool with a launch profile and no source can be started and used in the app, but its
past sessions are not listed.

### Orchestration belongs to a separate project

Orchestration means deciding what work runs, on which agent or model, and verifying it.
That belongs to a separate, private orchestration project by the same owner (called
*the orchestrator* here). Command Center does not orchestrate.

Work from the orchestrator, or from any other program, can appear in Command Center only
through the *external-source contract*: a documented way for a program outside this
repository to supply sessions and work items. The adapter that uses the contract lives in
the other program, not here. The contract is not designed yet and is a roadmap item.

## History

Until 2026-11-29 this document described a different product. This section records what
that was and why it changed. The session log in [`STATUS.md`](STATUS.md) keeps the dated
record. The design documents of the removed parts are in this repository's git history.

**What the vision was.** Command Center began in June 2026 as a combined command center
for creating and managing software projects. The original request was five subsystems:
project scaffolding, Claude agent management, tracking of progress and issues,
deployment, and a plugin host for other apps. The document named the risk in that ("five
independent subsystems wearing one coat") and chose one of them as the spine: the agent
fleet engine, meaning safe autonomous Claude Code agents that produce mergeable code.
The north star was "useful autonomy". The strategy was "own the engine, design for the
skin": build the daemon and the cockpit in this repository instead of adopting an
existing agent-orchestration tool, and keep the view layer replaceable. The work was
decomposed into five sub-projects: SP1 (the fleet engine, its cockpit, meaning its desktop
interface, and the tests that judged an agent's work), SP2 (onboarding), SP3 (tracking),
SP4 (deployment) and SP5 (the plugin system). In July 2026 the framing was
widened to "the operator's one-stop shop for agentic engineering".

**What was built.** SP1 shipped: the daemon, the unit lifecycle, budgets, restart
recovery and a desktop cockpit styled as a "tactical HUD". So did the Projects board
(from SP3) and the plugin runtime (from SP5). All of it was removed from this repository on
2026-11-29, except the desktop shell that the session organizer is built on.

**Why it changed.** Three things moved. First, the role the engine was built for
(deciding what runs, on which agent, and verifying the result) moved to the orchestrator, so
this repository is no longer the place for that work. Second, the problem the
owner met every day was a different one: several projects, several editor windows,
sessions lost when a window closed, and no view of the prompt cache. Third, the roadmap
had carried an open question since September 2026, "engine or environment?" (decision
P5). It was resolved on 2026-11-29 as *environment*, in a narrower form than the
question imagined: a session board, not a full agent development environment.

**From optional to removed.** The first form of the decision, earlier on 2026-11-29, kept
the engine in this repository as an optional component that was off by default, and kept
the Projects board as a secondary view. Later the same day the owner decided to remove
both, and the plugin runtime with them, for the reason given under
[Key decisions](#the-fleet-engine-the-projects-board-and-the-plugin-runtime-were-removed).
