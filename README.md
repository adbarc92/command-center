# Vantage

**A lightweight, free desktop app that keeps your coding-agent sessions from every project in one window.** The explorer, a list on the left, shows the sessions that are waiting on you first, then the others that are running, then your project folders with their past sessions. Terminals fill the rest. It is a session board, not an IDE. [Claude Code](https://claude.com/claude-code) is the first and primary agent it supports.

[![license: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](LICENSE)
[![app: Tauri + Svelte](https://img.shields.io/badge/app-Tauri%20%C2%B7%20Svelte-24C8DB.svg)](cockpit/ui/)

![The Vantage window in its dark theme. On the left, the explorer lists sessions under Waiting on you, Running and Idle, one of them with 0:45 of its prompt cache left, above three project folders with their past sessions. In the middle, two tabs and an open conversation: a prompt, a folded line of the agent's work, its summary and a message box. On the right, the work graph of the open session's repository.](docs/assets/vantage-workbench.png)

*The current interface, rendered from the production build with made-up sessions ([how it is regenerated](cockpit/ui/e2e/capture/playwright.config.ts)).*

> **Status (2026-11-30).** The session organizer is on the `feat/session-organizer` branch,
> now with its new interface design, called *Workbench*. The owner chose that design on
> 2026-11-30, and three independent automated verifiers reviewed it; their findings have been
> addressed. CI (the automated checks that run on each push) passed on 2026-11-30 for
> `ecf56b5`, which was then merged (#100). CI builds the app on Windows, macOS and
> Linux, and runs the tests on Linux.
>
> On 2026-11-30 a script ran the packaged app with the new design on Windows: it opened a past
> session, used a plain terminal, reloaded, split, searched history and closed to the tray. No
> person has operated it. A second script ran one real Claude Code session in it, in which no
> approval was asked.
>
> **No person has operated the app. It has not been run on macOS or Linux, and nothing is
> released.** The next step is a trial on Windows, in which the owner uses it for daily work and
> each problem is recorded.

---

## Who it is for

Developers who run coding agents in several projects at once and want one place to see
them all, pick one up, and know which one needs attention. Vantage replaces the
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
- **The time the prompt cache has left is rarely shown.** The *prompt cache* is the
  provider's short-lived store of the conversation so far. While it is warm, continuing
  a session is billed at a fraction of the normal input price. Once it expires (goes
  *cold*), the next message pays full price to send the whole conversation again. Few
  tools show, per session and at a glance, how long until that happens.

## Features and status

### In this build (not released)

Each line is a requirement the build was written to, or part of the new design. The marker
🧪 means the same thing on every line: **built, and checked only by machine, not yet operated
by a person.** The machine checks did not reach every line equally; the two lists after the
features say what they covered and what they did not.

- 🧪 **One window for all projects.** The explorer, on the left, lists what is running under
  "Waiting on you", "Running" and "Idle". Below that are the project folders with their past
  sessions.
- 🧪 **Next and Return.** One key (or a click) goes to the most urgent session that is waiting
  on you, and pressed again it walks through all of them. Another key goes back, in one press,
  to where you were before the walk.
- 🧪 **Held keys.** When a keyboard jump brings you into a session whose agent reports that it
  is waiting for your answer, the keys you press are dropped, so that they cannot answer by
  accident. After a pause, Enter lets keys through again; so does a click.
- 🧪 **Prompt-cache status per session.** The time remaining until a session's prompt cache
  expires, read from the session's own transcript. The cache lifetime is 5 minutes or 1 hour
  depending on the session, and the app reads which one applies. The figure is an estimate.
- 🧪 **Session status.** A session is working, waiting on you, or idle. The status comes from
  the record that Claude Code keeps for each of its running processes, whether the session runs
  in the app or somewhere else, such as an editor. Where there is no usable record, the status
  is worked out from the session's transcript, and is then an estimate. The format of the
  records is undocumented.
- 🧪 **Folders persist.** A project folder is added once and stays in the explorer.
- 🧪 **Sessions are hosted by the app, in terminals.** Closing the window does not end them.
  On Windows and macOS the window hides to the system tray while sessions are live. On Linux,
  and wherever no tray icon can be shown, the app asks whether to quit or to keep the sessions
  running in a minimised window. Starting the app a second time brings the first window back.
  Any past session can be resumed in one action.
- 🧪 **Several terminals at once.** Tabs can be split into two groups, or three where there is
  room.
- 🧪 **Search.** One field goes to any session, folder or command, and History searches every
  past session.
- 🧪 **Local and private.** The app reads the data the agent already keeps on disk
  (`~/.claude` for Claude Code). There is no cloud service and no account.
- 🧪 **Launch profiles and session sources.** Agent command-line tools are started
  through configurable *launch profiles* (a saved command line for starting or resuming
  an agent), so another agent CLI can be added without a code change. Reading another
  tool's session history needs a new *session source* (code that reads one tool's saved
  sessions). One session source exists: Claude Code.
- 🧪 **The Workbench layout.** A top bar, the explorer, tabs, one line above each terminal
  that says how its session stands, and a status bar, in a dark or a light theme. There is no
  code editor.

**What was checked** (by machine, with no person watching):

- **CI, 2026-11-30, on `9d768a9`, before the new design was merged.** The formatting, lint,
  type and test jobs passed on Linux, and the app and its bundles were built on Windows, macOS
  and Linux.
- **Windows, 2026-11-29, on an earlier commit.** The Rust formatting and tests, the interface's
  type checks and unit tests, and a production build passed. Clippy, Rust's lint tool,
  reported one style error there with Rust 1.100, in code that only Windows compiles. That
  code has since been rewritten. No run of Clippy on Windows with that version is recorded
  since.
- **A scripted run of the packaged app on Windows 11, 2026-11-29, with the earlier layout.** The
  script drove the release executable with its built interface. It listed real local sessions,
  opened a transcript, ran a command in a plain terminal, and closed the window.
- **Automated reviews.** Several independent passes read the code and tried to break it, and
  fixes for their confirmed findings are on the same branch. Three independent automated
  verifiers reviewed the new design; their findings have been addressed.

**Not yet checked:**

- **A person using the app.** The watched run is still to do, on Windows first. What has been
  exercised of the new design in the packaged app is under Status, at the top of this page.
- **An interactive agent session inside the app.** Starting a new agent session, resuming a
  real one, and the status and cache indicators changing while an agent works have not been
  seen in the real app. They are covered by unit tests with fakes and by a mock in a browser.
- **macOS and Linux beyond CI.** The app has not been opened on either, and CI runs no tests on
  macOS.
- **Installing a build from this branch**, the tray icon's menu, the folder picker returning
  a chosen path, and quitting with live sessions.

### Not started

After the watched run: notifications when a session needs you, a plan-usage panel, a session daemon so that sessions survive the app itself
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
  subgraph APP["Vantage (one window)"]
    UI["Svelte UI<br/>explorer, tabs in groups, status bar"]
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
  Sessions, and Settings (launch profiles, theme, held keys and keyboard).
- **Session sources** read an agent's saved sessions from disk and never write to them.
  For each session a source reports the project folder, a title, the time of the last
  activity, the kind of the last transcript entry, and what the transcript records about
  the prompt cache. The cache countdown is worked out from those values. Session status comes
  from the per-process records Claude Code keeps in `~/.claude/sessions` (`*.json`) where they
  can be read, and from the transcript's values otherwise. One source exists, for Claude Code.
- **The terminal host** runs each hosted session in a pseudo-terminal owned by the Rust
  backend and streams its output to the interface. The agent's own terminal interface is
  shown as it is, so every feature of the agent CLI is available without the app
  reimplementing it. Because the backend owns the process, hiding the window does not end
  the session. Quitting the app still does; a session daemon that removes this limit is on
  the roadmap.
- **Configuration** is one file in the app's configuration directory. It holds the project
  folders, the launch profiles, the preferences, and interface state such as the open tabs, and
  it survives restarts and updates. If it cannot be read, a banner says so and offers "Retry",
  and until it has been read nothing is saved.

The contract between the interface and the backend is written down in
[`cockpit/ui/src/lib/sessions/types.ts`](cockpit/ui/src/lib/sessions/types.ts).

## Relationship to the orchestrator

Vantage does not orchestrate. Orchestration (deciding what work runs, on which
agent or model, and verifying it) belongs to a separate, private orchestration project
by the same owner (called *the orchestrator* here). Vantage is the operator's
window: it shows work and lets the operator act on it.

Work from the orchestrator, or from any other program, can appear in Vantage only
through the *external-source contract*: a documented way for a program outside this
repository to supply sessions and work items. The adapter that uses the contract lives in
the other program, not here. The contract is not designed yet; it is a
[roadmap](docs/ROADMAP.md) item.

## What was removed

Until 2026-11-29 this repository also held three other things. Vantage is now only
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

MIT + NO CLAUDE License (MITNC-1.0, `LicenseRef-MITNC-1.0`). See [LICENSE](LICENSE). The app is free; it does not change what you pay your agent
provider.
