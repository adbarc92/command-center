# Command Center — Vision

> Status: **living doc**. Captures project-level decisions that span the whole project.
> Last updated: 2026-11-29 (direction change: Command Center is now a session organizer.
> The earlier vision is summarised under [History](#history).)

## What we're building

A **lightweight, free, single-window desktop app that organises coding-agent sessions
across many project folders.** A *session* is one conversation with a coding agent,
together with its saved history. Claude Code is the first and primary agent.

The window has three parts: a sidebar of sessions grouped by project, the selected
session's terminal in the centre, and its details at the side. It replaces having one
VS Code window per project.

The build status of each part is in [`STATUS.md`](STATUS.md), and the order of work is in
[`ROADMAP.md`](ROADMAP.md). This document records what the project is for and the
decisions that shape it.

## The framing

Two statements say what Command Center is by saying what it is not.

- **It is a session board, not an IDE.** The interface is laid out like an IDE (activity
  bar, sidebar, tabbed main area, inspector, status bar) because that layout is familiar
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

### Command Center is a session organizer

The requirements the product is built to:

- one window for sessions across all projects;
- per-session prompt-cache status in the sidebar: the time remaining until the cache
  expires, read from the session's own transcript (the cache lifetime is 5 minutes or
  1 hour depending on the session, and the app reads which);
- per-session status: working, waiting on the operator, idle;
- folders persist: a project is added once and stays;
- sessions keep running when the window is closed, and any past session can be resumed
  in one action;
- local and private, as the constraints above say.

### Terminals are hosted by the app

Each live session runs in a terminal that the app owns. The window can be closed without
ending the session; it hides to the system tray while sessions are live.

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

The orchestrator's work will appear in Command Center through an adapter that lives in
the orchestrator, not here. Command Center's side is a documented way for an external
source to supply sessions and work items. That contract is not designed yet and is a
roadmap item.

### The fleet engine is optional

The fleet engine (`fleetd`, `fleet-core` and the harness protocol crates) is a job runner
that drives Claude Code in disposable containers under spend caps. It stays in the
repository, tested and working, as an optional component.

- It is no longer the centre of the product.
- It is off by default. The app runs with no daemon and no Docker.
- No new engine features are planned here. The planned engine work is parked in the
  roadmap, with the reason.
- Its Fleet view and the Projects board remain as secondary views in the new shell.

## History

Until 2026-11-29 this document described a different product. This section records what
that was and why it changed. The detailed records are unchanged:
[the SP1 design spec](superpowers/specs/2026-06-05-command-center-sp1-design.md), the
[roadmap](ROADMAP.md), and the session log in [`STATUS.md`](STATUS.md).

**What the vision was.** Command Center began in June 2026 as a combined command center
for creating and managing software projects. The original request was five subsystems:
project scaffolding, Claude agent management, tracking of progress and issues,
deployment, and a plugin host for other apps. The document named the risk in that ("five
independent subsystems wearing one coat") and chose one of them as the spine: the agent
fleet engine, meaning safe autonomous Claude Code agents that produce mergeable code.
The north star was "useful autonomy". The strategy was "own the engine, design for the
skin": build the daemon and the cockpit in this repository instead of adopting an
existing agent-orchestration tool, and keep the view layer replaceable. The work was
decomposed into SP1 (fleet engine, cockpit and the test oracle), SP2 (onboarding), SP3
(tracking), SP4 (deployment) and SP5 (the plugin system). In July 2026 the framing was
widened to "the operator's one-stop shop for agentic engineering".

**What was built.** SP1 shipped: the daemon, the unit lifecycle, budgets, restart
recovery and a desktop cockpit styled as a "tactical HUD". So did the Projects board
(from SP3) and the plugin runtime (from SP5). These are still in the repository.

**Why it changed.** Three things moved. First, the role the engine was built for
(deciding what runs, on which agent, and verifying the result) moved to the orchestrator, so
this repository is no longer the place for that work. Second, the problem the
owner met every day was a different one: several projects, several editor windows,
sessions lost when a window closed, and no view of the prompt cache. Third, the roadmap
had carried an open question since September 2026, "engine or environment?" (decision
P5). It was resolved on 2026-11-29 as *environment*, in a narrower form than the
question imagined: a session board, not a full agent development environment.

**Why the engine could be demoted without being rewritten.** The earlier design held
that every UI is a renderer over the daemon's state stream and holds no state of its
own. That separation is why the Fleet view can now be one secondary view among others
and the daemon can be off by default, with no change to the engine.
