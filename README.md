# Command Center

**A lightweight, free desktop app that keeps your coding-agent sessions from every project in one window.** A sidebar lists your sessions grouped by project folder, the selected session's terminal fills the centre, and its details sit at the side. It is a session board, not an IDE. [Claude Code](https://claude.com/claude-code) is the first and primary agent it supports.

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![app: Tauri + Svelte](https://img.shields.io/badge/app-Tauri%20%C2%B7%20Svelte-24C8DB.svg)](cockpit/ui/)

> **Status (2026-11-29).** The first build of the session organizer is on the
> `feat/session-organizer` branch. It has been reviewed by several independent automated
> passes. Its automated checks, and a scripted run of the packaged app, pass on Windows,
> except for one lint that fails there on current stable Rust.
> **No person has operated the app, and no interactive agent session has run inside it.
> macOS has not been tried, Linux only partly, and nothing is merged or released.** `main`
> still holds an earlier and different application. A design pass is the next step, and is
> waiting for the owner to choose among three directions.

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
every line: **built, and checked by machine on Windows, but not yet operated by a person.**
The machine checks did not reach every line equally; the two lists after the features say
what they covered and what they did not.

- 🧪 **One window for all projects.** Sessions from every project folder appear in one
  sidebar, grouped by project.
- 🧪 **Prompt-cache status per session.** The sidebar shows the time remaining until each
  session's prompt cache expires, read from the session's own transcript. The cache
  lifetime is 5 minutes or 1 hour depending on the session, and the app reads which one
  applies. The figure is an estimate.
- 🧪 **Session status.** A session running in the app is marked as working, waiting on you,
  or idle. A session running somewhere else, such as an editor, can only show working or
  idle. The status is a heuristic read from the session's transcript.
- 🧪 **Folders persist.** A project folder is added once and stays in the sidebar.
- 🧪 **Sessions are hosted by the app, in terminals.** Closing the window does not end
  them: while sessions are live the window hides to the system tray, or is minimised where
  a tray icon may not be visible (on Linux, always). Any past session can be resumed in
  one action.
- 🧪 **Local and private.** The app reads the data the agent already keeps on disk
  (`~/.claude` for Claude Code). There is no cloud service and no account.
- 🧪 **Launch profiles and session sources.** Agent command-line tools are started
  through configurable *launch profiles* (a saved command line for starting or resuming
  an agent), so another agent CLI can be added without a code change. Reading another
  tool's session history needs a new *session source* (code that reads one tool's saved
  sessions). One session source exists: Claude Code.
- 🧪 **An IDE-style interface.** An activity bar, a sidebar, a tabbed main area, an
  inspector and a status bar. The layout is IDE-style; there is no code editor.

**What was checked** (2026-11-29, by machine, with no person watching):

- **The automated checks pass on Windows, except one lint:** formatting and tests for the
  app's Rust backend, the interface's type checks and unit tests, and a production build.
  The exception is Clippy, Rust's lint tool. It passes with Rust 1.93, but current stable
  (1.100) reports one style error in code that only Windows compiles.
- **The Rust and interface tests pass on Linux.** The app itself has not been opened there.
- **A scripted run of the packaged app passes on Windows 11.** The script drove the release
  executable with its built interface. It listed real local sessions, opened a transcript,
  ran a command in a plain terminal, and closed the window.
- **Several independent automated reviews** read the code and tried to break it. Their
  confirmed findings are fixed, or are being worked through, on the same branch.

**Not yet checked:**

- **A person using the app.** The watched smoke run is still to do, on Windows first.
- **An interactive agent session inside the app.** Starting a new agent session, resuming a
  real one, and the status and cache indicators changing while an agent works have not been
  seen in the real app. They are covered by unit tests with fakes and by a mock in a browser.
- **macOS.** Nothing has compiled or run this build there. CI will be the first check.
- **Linux beyond the tests.** The app has not been opened there.
- **Installing a build from this branch**, the tray icon's menu, the folder picker returning
  a chosen path, and quitting with live sessions.

### Not started

A UI design pass is next, before any further feature; the owner is choosing among three
directions. Then: notifications when a session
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

**Releases.** No tagged release exists. [`release.yml`](.github/workflows/release.yml) builds
a draft release from a tag. It is written to sign the macOS and Windows bundles when the
signing secrets are set, and to build them unsigned when they are not. No certificate
exists yet and the workflow has never been run on a tag. See
[`docs/release/signing-and-updates.md`](docs/release/signing-and-updates.md).

**Where to look.** [`docs/STATUS.md`](docs/STATUS.md) is the living record of what is true
today. [`docs/ROADMAP.md`](docs/ROADMAP.md) holds the build order and everything planned.

## License

MIT. See [LICENSE](LICENSE). The app is free; it does not change what you pay your agent
provider.
