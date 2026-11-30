# Command Center

**A lightweight, free desktop app that keeps your coding-agent sessions from every project in one window.** A sidebar lists your sessions grouped by project folder, the selected session's terminal fills the centre, and its details sit at the side. It is a session board, not an IDE. [Claude Code](https://claude.com/claude-code) is the first and primary agent it supports.

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![app: Tauri + Svelte](https://img.shields.io/badge/app-Tauri%20%C2%B7%20Svelte-24C8DB.svg)](cockpit/ui/)

> **Status (2026-11-29).** The first build of the session organizer exists on the
> `feat/session-organizer` branch. On the same day the owner removed three earlier parts of
> the project from this repository (see [What was removed](#what-was-removed)). The checks
> recorded below were made **before** that removal and must be run again. **No person has
> watched or operated the app yet, nothing has built or run it on macOS or Linux, and it is
> not merged or released.** `main` still holds an earlier and different application.

---

## Who it is for

Developers who run coding agents in several projects at once and want one place to see
them all, pick one up, and know which one needs attention. Command Center replaces the
habit of keeping one editor window open per project just to hold an agent session.

Two terms are used throughout:

- A **session** is one conversation with a coding agent, together with its saved history
  (its *transcript*).
- The **operator** is the person using the app.

## The problem

- **One window per project.** Working on several projects means several editor windows,
  each holding one agent session, and switching between them to find the one that is
  waiting.
- **Closing a window ends the session.** When an agent runs in an editor's terminal or
  panel, closing that window or panel ends the live session process.
- **The Claude Code desktop app has gaps.** At the time of writing it does not remember
  the folder a session started in, and it shows no prompt-cache status.
- **Other tools that consolidate sessions are paid, or are not built around Claude Code
  first.**
- **Nothing shows how long the prompt cache has left.** The *prompt cache* is the
  provider's short-lived store of the conversation so far. While it is warm, continuing
  a session is billed at a fraction of the normal input price. Once it expires (goes
  *cold*), the next message pays full price to send the whole conversation again. No
  tool shows, per session and at a glance, how long until that happens.

## Features and status

### In this build (on `feat/session-organizer`; not merged, not released)

Each line is a requirement the build was written to. The marker 🧪 means the same thing on
every line: **built, and checked by machine on Windows before the removal, but not yet
watched or operated by a person.** The machine checks did not reach every line equally; the
two lists after the features say what they covered and what they did not.

- 🧪 **One window for all projects.** Sessions from every project folder appear in one
  sidebar, grouped by project.
- 🧪 **Prompt-cache status per session.** The sidebar shows the time remaining until each
  session's prompt cache expires, read from the session's own transcript. The cache
  lifetime is 5 minutes or 1 hour depending on the session, and the app reads which one
  applies. The figure is an estimate.
- 🧪 **Session status.** Each session is marked as working, waiting on you, or idle. The
  status is a heuristic read from the session's transcript.
- 🧪 **Folders persist.** A project folder is added once and stays in the sidebar.
- 🧪 **Sessions are hosted by the app, in terminals.** Closing the window does not end
  them: the window hides to the system tray while sessions are live. Any past session
  can be resumed in one action.
- 🧪 **Local and private.** The app reads the data the agent already keeps on disk
  (`~/.claude` for Claude Code). There is no cloud service and no account.
- 🧪 **Launch profiles and session sources.** Agent command-line tools are started
  through configurable *launch profiles* (a saved command line for starting or resuming
  an agent), so another agent CLI can be added without a code change. Reading another
  tool's session history needs a new *session source* (code that reads one tool's saved
  sessions). One session source exists: Claude Code.
- 🧪 **An IDE-style interface.** An activity bar, a sidebar, a tabbed main area, an
  inspector and a status bar. The layout is IDE-style; there is no code editor.

**What was checked, before the removal** (2026-11-29, on Windows only; to be run again):

- **The automated checks passed:** formatting, lint and tests for the app's Rust backend,
  the interface's type checks and unit tests, and a production build of the interface.
- **An automated smoke run of the real debug app passed on Windows 11.** A script drove
  the real interface and the real backend against real local session data. No person was
  watching the window. In that run:
  - the session index read a store of a few thousand sessions (about 1.5–2.3 s for the
    first scan, under 0.1 s afterwards), and the sidebar grouped them by project with cache
    readouts such as `59m` and `cold`;
  - opening a past session showed its transcript with a Resume action, and the inspector
    showed its status and cache time;
  - the Settings view rendered;
  - a plain terminal started from the "New session" dialog ran a typed command and showed
    its output;
  - with that terminal live, a window close request hid the window and left the app and
    the terminal running; after the terminal was ended, a close request exited the app
    and left no child processes.
- **A separate run of the backend alone** showed that the folder picker opens and returns
  nothing on cancel; that the config file is read back as written and keeps fields it
  does not know; and that `claude --version` runs through the terminal host.

**Not yet checked:**

- **This build as it now stands.** Every result above is from before the removal.
- **A person using the app.** The watched smoke run is still to do, on Windows first.
- **macOS and Linux.** Nothing has compiled or run this build there. CI on those platforms
  will be the first check.
- **An interactive Claude Code session inside the app.** Only `claude --version` and a
  plain terminal have run in it. Starting a new agent session, resuming a real one, and
  the status and cache indicators changing while an agent works were covered by unit
  tests with fakes and by a mock in a browser, not in the real app.
- **The tray icon and its menu.** The window hides and the process survives, but nobody
  has clicked the icon or the menu.
- **The folder picker returning a chosen path, and quitting with live sessions.**

### Not started

A UI design pass is next, before any further feature. Then: notifications when a session
needs you, a plan-usage panel, a session daemon so that sessions survive the app itself
exiting, a documented way for an external source to supply sessions, support for other
agent tools, and remote control. The order is in [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Run it for development

You need [Rust](https://rustup.rs) (stable) with Cargo, [Node.js](https://nodejs.org) 20
or later, and the [Tauri system prerequisites](https://tauri.app/start/prerequisites/)
for your platform.

```bash
git clone https://github.com/adbarc92/command-center
cd command-center
git switch feat/session-organizer   # until the branch is merged
cd cockpit/ui && npm ci && npm run desktop
```

Run the checks:

```bash
cd cockpit/ui
npm run check                       # svelte-check and tsc
npm test                            # interface unit tests (vitest)
cd src-tauri && cargo test          # the app's Rust backend
```

A longer walk-through is in [`docs/quickstart.md`](docs/quickstart.md).

## Architecture

The session organizer is one desktop app. Each part is described here as it is designed to
work; which behaviours have been checked, and which have not, is listed under
[Features and status](#features-and-status).

```mermaid
flowchart LR
  subgraph APP["Command Center (one window)"]
    UI["Svelte UI<br/>sidebar, terminal tabs, inspector"]
    BE["Rust backend (Tauri)"]
    SRC["session sources<br/>(Claude Code)"]
    PTY["terminal host<br/>one terminal per hosted session"]
    CFG[("config file<br/>folders, launch profiles")]
  end
  DISK[("~/.claude<br/>session transcripts")]
  CLI["agent CLI<br/>started from a launch profile"]

  UI <--> BE
  BE --> SRC
  SRC -- "reads only" --> DISK
  BE --> PTY
  PTY -- "runs" --> CLI
  BE <--> CFG
```

- **The app** ([`cockpit/ui`](cockpit/ui)) is a [Tauri](https://tauri.app) shell with a
  Rust backend ([`src-tauri`](cockpit/ui/src-tauri)) and a
  [Svelte](https://svelte.dev) interface. Tauri uses the operating system's own webview
  instead of bundling a browser, which keeps the app small. The app has two views:
  Sessions, and Settings (which holds the launch profiles).
- **Session sources** read an agent's saved sessions from disk and never write to them.
  For each session a source reports the project folder, a title, the time of the last
  activity, the kind of the last transcript entry, and what the transcript records about
  the prompt cache. Session status and the cache countdown are worked out from those
  values. One source exists, for Claude Code.
- **The terminal host** runs each hosted session in a pseudo-terminal owned by the Rust
  backend and streams its output to the interface. The agent's own terminal interface is
  shown as it is, so every feature of the agent CLI is available without the app
  reimplementing it. Because the backend owns the process, hiding the window does not end
  the session. Quitting the app still does; a session daemon that removes this limit is on
  the roadmap.
- **Configuration** is one file in the app's configuration directory. It holds the project
  folders, the launch profiles, and interface state such as the current selection, and it
  survives restarts and updates.

The contract between the interface and the backend is written down in
[`cockpit/ui/src/lib/sessions/types.ts`](cockpit/ui/src/lib/sessions/types.ts).

## Relationship to the orchestrator

Command Center does not orchestrate. Orchestration (deciding what work runs, on which
agent or model, and verifying it) belongs to a separate, private orchestration project
by the same owner (called *the orchestrator* here). Command Center is the operator's
window: it shows work and lets the operator act on it.

Work from the orchestrator, or from any other program, can appear in Command Center only
through the *external-source contract*: a documented way for a program outside this
repository to supply sessions and work items. The adapter that uses the contract lives in
the other program, not here. The contract is not designed yet; it is a
[roadmap](docs/ROADMAP.md) item.

## What was removed

Until 2026-11-29 this repository also held three other things. Command Center is now only
a session organizer, and none of the three serves that.

- **The fleet engine** (`fleetd`, `fleet-core` and the harness protocol crates): a job
  runner that drove Claude Code in disposable containers. It was extracted, with its
  history, to its own private repository.
- **The Projects board**, which showed the stage of each project.
- **The plugin runtime**, which hosted view plugins and whole web apps inside the window.

The code and its documents remain in this repository's git history.

## Repository layout

| Path | What |
|---|---|
| [`cockpit/ui`](cockpit/ui) | The desktop app: Svelte interface and, under `src-tauri`, the Tauri shell and Rust backend. The directory keeps its earlier name. |
| [`plugins/session-state`](plugins/session-state) | A Claude Code plugin that saves and restores per-repository working state between sessions. The app does not need it. |
| [`tools/`](tools) | Standalone helpers for working with Claude Code in a terminal, including the hook-based [cache countdown](tools/cache-countdown) |
| [`spikes/`](spikes) | The record of the experiments behind the session-state plugin |
| [`docs/`](docs) | [Vision](docs/command-center-vision.md), [roadmap](docs/ROADMAP.md), [status](docs/STATUS.md) and design records; [`docs/ROUTER.md`](docs/ROUTER.md) is the way in |

**Releases.** No tagged release exists. Signed release bundles are wired in CI
([`release.yml`](.github/workflows/release.yml)) and wait on code-signing certificates.

**Where to look.** [`docs/STATUS.md`](docs/STATUS.md) is the living record of what is true
today. [`docs/ROADMAP.md`](docs/ROADMAP.md) holds the build order and everything planned.

## License

MIT. See [LICENSE](LICENSE). The app is free; it does not change what you pay your agent
provider.
