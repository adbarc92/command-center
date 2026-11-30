# Command Center

**A lightweight, free desktop app that keeps your coding-agent sessions from every project in one window.** A sidebar lists your sessions grouped by project folder, the selected session's terminal fills the centre, and its details sit at the side. It is a session board, not an IDE. [Claude Code](https://claude.com/claude-code) is the first and primary agent it supports.

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![app: Tauri + Svelte](https://img.shields.io/badge/app-Tauri%20%C2%B7%20Svelte-24C8DB.svg)](cockpit/ui/)
[![optional fleet engine: Rust](https://img.shields.io/badge/optional%20fleet%20engine-Rust%20%C2%B7%20tokio%20%C2%B7%20axum-orange.svg)](crates/)

> **Status (2026-11-29).** The project changed direction on 2026-11-29. A first build of
> the session organizer described below now exists on the `feat/session-organizer` branch.
> Its automated checks pass on Windows, and an automated smoke run of the real app passed
> there. **No person has watched or operated it yet, nothing has built or run it on macOS
> or Linux, and it is not merged or released.** What `main` holds today is the earlier
> fleet cockpit and the fleet engine, which is now an optional component. See
> [Features and status](#features-and-status).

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

Each line is a requirement the first build was written to. The build now exists on the
branch. The marker 🧪 means the same thing on every line: **built, and checked by machine
on Windows, but not yet watched or operated by a person.** The machine checks did not
reach every line equally; the two lists after the features say what they covered and
what they did not.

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
  inspector and a status bar. This replaces the earlier "tactical HUD" look. The layout
  is IDE-style; there is no code editor.

**What has been checked** (2026-11-29, on Windows only):

- **The automated checks pass:** formatting, lint and tests for both Rust workspaces,
  the harness conformance run, the frontend type checks and unit tests, and a production
  build of the frontend.
- **An automated smoke run of the real debug app passed on Windows 11.** A script drove
  the real interface and the real backend through the WebView2 DevTools port, against
  real local session data. No person was watching the window. In that run:
  - the app started with no fleet daemon and no Docker;
  - the session index read a store of a few thousand sessions (about 1.5–2.3 s for the
    first scan, under 0.1 s afterwards), and the sidebar grouped them
    by project with cache readouts such as `59m` and `cold`;
  - opening a past session showed its transcript with a Resume action, and the inspector
    showed its status and cache time;
  - the Projects, Fleet (in its off state) and Settings views rendered;
  - a plain terminal started from the "New session" dialog ran a typed command and
    showed its output;
  - with that terminal live, a window close request hid the window and left the app and
    the terminal running; after the terminal was ended, a close request exited the app
    and left no child processes.
- **A separate run of the backend alone** showed that asking for the fleet daemon twice
  starts exactly one, which is gone after exit; that the folder picker opens and returns
  nothing on cancel; that the config file is read back as written and keeps fields it
  does not know; and that `claude --version` runs through the terminal host.

**Not yet checked:**

- **A person using the app.** The watched smoke run is still to do, on Windows first
  (step 2 of the [roadmap](docs/ROADMAP.md)'s build order).
- **macOS and Linux.** Nothing has compiled or run this build there. CI on those
  platforms will be the first check.
- **An interactive Claude Code session inside the app.** Only `claude --version` and a
  plain terminal have run in it. Starting a new agent session, resuming a real one, and
  the status and cache indicators changing while an agent works are covered by unit
  tests with fakes and by a mock in a browser, not in the real app.
- **The tray icon and its menu.** The window hides and the process survives, but nobody
  has clicked the icon or the menu.
- **The folder picker returning a chosen path, quitting with live sessions, and the
  fleet autostart setting at launch.**

### Already shipped and tested (on `main`)

- ✅ **The optional fleet engine** (`fleetd`, `fleet-core`): a job runner that drives
  Claude Code in disposable containers under spend caps. See
  [The optional fleet engine](#the-optional-fleet-engine).
- ✅ **The harness protocol crates** (`harness-protocol`, `harness-conformance`): a wire
  contract for running a unit of work in a separate process, with a conformance kit.
  `fleetd` does not use them yet, and the work that would connect them is parked.
- ✅ **The Tauri desktop shell.** CI builds unsigned bundles on Windows, macOS and Linux.
- ✅ **The Projects board.** It shows the stage of each project, read from several
  sources including a project's own `docs/STATUS.md`.
- ✅ **The plugin runtime.** The shell can host view plugins and whole web apps
  (app plugins).
- ✅ **CI.** Formatting and lint checks, frontend type checks and unit tests, Rust tests
  for both cargo workspaces, the harness conformance run, and the three-platform build.

### Not started

Notifications when a session needs you, a plan-usage panel, a session daemon so that
sessions survive the app itself exiting, a documented way for an external source to
supply sessions, support for other agent tools, and remote control. The order is in
[`docs/ROADMAP.md`](docs/ROADMAP.md).

## Run it for development

You need [Rust](https://rustup.rs) (stable) with Cargo, [Node.js](https://nodejs.org) 20
or later, and the [Tauri system prerequisites](https://tauri.app/start/prerequisites/)
for your platform. Docker is not needed.

```bash
git clone https://github.com/adbarc92/command-center
cd command-center/cockpit/ui
npm ci
npm run sidecar     # builds the optional fleet daemon and places it for Tauri
npm run desktop     # starts the app in development mode
```

Why the `sidecar` step is there: the app's bundle configuration
([`tauri.conf.json`](cockpit/ui/src-tauri/tauri.conf.json)) still lists the fleet daemon
as a bundled binary, so that binary has to exist before the app will build, even when you
never start the daemon. `npm run desktop` runs `npm run sidecar` itself before
`tauri dev`, so the explicit step is only there to make the first, slower build visible.

Which app you get depends on the branch. On `feat/session-organizer` it is the session
organizer. On `main` it is the earlier fleet cockpit.

Run the checks that CI runs:

```bash
cargo test --workspace                 # from the repo root: the fleet engine and harness crates
cd cockpit/ui
npm run check                          # svelte-check and tsc
npm test                               # frontend unit tests (vitest)
cd src-tauri && cargo test             # the app's Rust backend, a separate cargo workspace
```

Integration tests that need Docker or the network are marked `#[ignore]` and do not run
by default.

## Architecture

The session organizer is one desktop app. The parts marked *on the branch* exist on
`feat/session-organizer` and not on `main`. Each is described here as it is designed to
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
  ENG["fleetd<br/>optional, off by default"]

  UI <--> BE
  BE --> SRC
  SRC -- "reads only" --> DISK
  BE --> PTY
  PTY -- "runs" --> CLI
  BE <--> CFG
  BE -. "starts on request" .-> ENG
```

- **The app** ([`cockpit/ui`](cockpit/ui)) is a [Tauri](https://tauri.app) shell with a
  Rust backend ([`src-tauri`](cockpit/ui/src-tauri)) and a
  [Svelte](https://svelte.dev) interface. Tauri uses the operating system's own webview
  instead of bundling a browser, which keeps the app small.
- **Session sources** *(on the branch)* read an agent's saved sessions from disk and
  never write to them. For each session a source reports the project folder, a title,
  the time of the last activity, the kind of the last transcript entry, and what the
  transcript records about the prompt cache. Session status and the cache countdown are
  worked out from those values. One source exists, for Claude Code.
- **The terminal host** *(on the branch)* runs each hosted session in a pseudo-terminal
  owned by the Rust backend and streams its output to the interface. The agent's own
  terminal interface is shown as it is, so every feature of the agent CLI is available
  without the app reimplementing it. Because the backend owns the process, hiding the
  window does not end the session. Quitting the app still does; a session daemon that
  removes this limit is on the roadmap.
- **Configuration** *(on the branch)* is one file in the app's configuration directory.
  It holds the project folders, the launch profiles, and interface state such as the
  current selection, and it survives restarts and updates.
- **The fleet engine** is optional and off by default. The app runs with no daemon and
  no Docker *(on the branch, where the automated smoke run started it that way; on
  `main` the cockpit still starts the daemon, and merging the branch is what changes
  that)*. The Fleet view and the Projects board remain as secondary views.

The contract between the interface and the backend for the parts on the branch is
written down in [`cockpit/ui/src/lib/sessions/types.ts`](cockpit/ui/src/lib/sessions/types.ts).

## Relationship to the orchestrator

Command Center does not orchestrate. Orchestration (deciding what work runs, on which
agent or model, and verifying it) belongs to a separate, private orchestration project
by the same owner (called *the orchestrator* here). Command Center is the operator's
window: it shows work and lets the operator act on it.

The orchestrator's work will appear in Command Center through an adapter that lives in
the orchestrator, not in this repository. Command Center's side of that is a documented
way for an external source to supply sessions and work items. That contract is not
designed yet; it is a [roadmap](docs/ROADMAP.md) item.

## The optional fleet engine

The repository also contains a job runner for unattended agent work. It was the centre
of the project until 2026-11-29. It stays in the repository, tested and working, as an
optional component. No new engine features are planned here.

You dispatch a task (a *mission*). The daemon provisions a disposable container, drives
Claude Code through a build, check and review cycle under cost and time limits, and
opens a pull request. Each supervised run is called a *unit*.

- **`fleet-core`** is the pure domain: the unit lifecycle state machine, the tier and
  gate policy that decides where a human must approve, and the events and commands that
  move a unit between phases. It does no I/O.
- **`fleetd`** is the daemon: an [axum](https://github.com/tokio-rs/axum) HTTP and
  WebSocket server, a per-unit async driver, the container `Runner` interface, retry and
  budget logic, and the SQLite store.

```mermaid
flowchart LR
  UI["Fleet view in the app<br/>(a renderer, holds no state)"]
  subgraph D["fleetd daemon (authoritative)"]
    API["axum HTTP / WS API"]
    DRV["per-unit driver<br/>build -> check -> review"]
    REC["reconcile<br/>(startup + periodic loop)"]
    STORE[("SQLite: fleet.db")]
  end
  RUN["Runner<br/>disposable container per agent"]

  UI -- "POST /missions, commands" --> API
  API -- "WS /units/:id/stream (replay + live)" --> UI
  API --> DRV
  DRV -- "provision / exec / reap" --> RUN
  DRV -- "append events" --> STORE
  REC -- "reap orphans, halt stranded" --> RUN
  REC <--> STORE
```

**Authoritative state and reconciliation.** The daemon is the source of truth. Every
unit's phase and full event log is written to SQLite as it happens. Running containers
can drift from that record, so `fleetd` reconciles the two
([`reconcile.rs`](crates/fleetd/src/reconcile.rs)): once on startup, where it reaps
containers orphaned by a crash and marks stranded units `halted` so they can be resumed,
and then on a periodic loop (`CC_RECONCILE_SECS`, default 30 seconds) that spares any
unit with a live driver.

**State streaming.** A client connects to `GET /units/:id/stream?since=<seq>`. The
server replays the stored history from that sequence number, then sends live events on
the same socket ([`server.rs`](crates/fleetd/src/server.rs)). A reloaded client rebuilds
from `since=0`.

**Budgets, retries and rate limits.** Each unit has a hard USD cap and a wall-clock cap.
A rolling 24-hour global spend ceiling (`CC_GLOBAL_USD_CAP`) refuses new missions with
`429` once it is reached. When the provider rate-limits a run, the driver backs off
exponentially up to a limit and retries; after about an hour of accumulated waiting it
parks the unit for a human instead of retrying further
([`retry.rs`](crates/fleetd/src/retry.rs), [`driver.rs`](crates/fleetd/src/driver.rs)).

**Isolation.** Everything container-specific sits behind the `Runner` trait
([`runner.rs`](crates/fleetd/src/runner.rs)). `LocalDockerRunner` starts each agent in a
disposable `cc-agent` container. `FakeRunner` replays scripted output, so the whole
lifecycle can be tested without Docker, git or a model.

**Recovery across restarts.** Because state is in SQLite and the driver is built on the
event log, a restarted daemon reconstructs every unit from disk. You can check this
without Docker or an API key:

```bash
cargo build -p fleetd --bin serve
node scripts/demo-restart-recovery.mjs
```

```
daemon #1 up
dispatched demo unit u1
  before kill:   phase=done  events=26
daemon #1 killed (SIGKILL)
daemon #2 up (same SQLite db, cold memory)
  after restart: phase=done  events=26

PASS — 26-event history for u1 survived a hard restart, restored from demo-restart.db by a cold process.
```

**Try a demo mission.** Demo mode runs a scripted agent with no container and no API
key, so it costs nothing. The cost the unit reports is a scripted figure, not real spend.

```bash
cargo build --release
./target/release/serve            # Windows: .\target\release\serve.exe
# in a second terminal:
curl -s -X POST http://127.0.0.1:8787/missions \
  -H 'content-type: application/json' \
  -d '{"task":"add a sum() helper with tests","tier":"t1","mode":"demo","min_review_rounds":1}'
# → {"unit_id":"u1"}
curl -s http://127.0.0.1:8787/units/u1
```

The daemon binds `127.0.0.1:8787` and writes `./fleet.db`. Real missions need Docker, the
`gh` CLI, `ANTHROPIC_API_KEY`, and a target repository named in `CC_REPO_URL` and
`CC_REPO_SLUG` in the daemon's environment. The engine has no built-in target repository,
and the daemon answers `400` without one; demo mode needs neither. The steps are in
[`docs/quickstart.md`](docs/quickstart.md).

## Repository layout

| Path | What |
|---|---|
| [`cockpit/ui`](cockpit/ui) | The desktop app: Svelte interface and, under `src-tauri`, the Tauri shell and Rust backend. The directory keeps its earlier name. |
| [`cockpit/plugin-sdk`](cockpit/plugin-sdk) | The small SDK that view plugins use to talk to the shell |
| [`plugins/reference`](plugins/reference) | A reference view plugin, bundled with the app |
| [`plugins/session-state`](plugins/session-state) | A Claude Code plugin that saves and restores per-repository working state between sessions |
| [`crates/fleet-core`](crates/fleet-core) | Optional fleet engine: lifecycle state machine, tiers, gates, events |
| [`crates/fleetd`](crates/fleetd) | Optional fleet engine: the daemon |
| [`crates/harness-protocol`](crates/harness-protocol), [`crates/harness-conformance`](crates/harness-conformance) | The harness wire contract and its conformance kit |
| [`deploy/agent-image`](deploy/agent-image) | The `cc-agent` container image the fleet engine's real runner starts |
| [`tools/`](tools) | Standalone helpers for working with Claude Code in a terminal, including the hook-based [cache countdown](tools/cache-countdown) |
| [`scripts/`](scripts) | Runnable demos (restart recovery) |
| [`docs/`](docs) | [Vision](docs/command-center-vision.md), [roadmap](docs/ROADMAP.md), [status](docs/STATUS.md) and design records; [`docs/ROUTER.md`](docs/ROUTER.md) is the way in |

## Status

- **The session organizer's** first build exists on `feat/session-organizer`. Its
  automated checks and an automated smoke run of the real app pass on Windows. No person
  has operated it yet, macOS and Linux are untested, and it is not merged or released.
  The "In this build" list under [Features and status](#features-and-status) is its
  scope, followed by what has and has not been checked.
- **Releases.** No tagged release exists. Signed release bundles are wired in CI
  ([`release.yml`](.github/workflows/release.yml)) and wait on code-signing certificates.
- **The fleet engine** is covered by the workspace tests with a scripted runner. A full
  run on real tokens, watched by a person, is still listed as open in the roadmap.
- **Where to look.** [`docs/STATUS.md`](docs/STATUS.md) is the living record of what is
  true today. [`docs/ROADMAP.md`](docs/ROADMAP.md) holds the build order and everything
  planned or parked.

## License

MIT. See [LICENSE](LICENSE). The app is free; it does not change what you pay your agent
provider.
