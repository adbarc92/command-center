# Command Center — Day-1 Quickstart

> For a developer who has just cloned the repository and wants to see it work.
> **Part 1** runs the app, which is the product. **Part 2** covers the fleet engine, an
> optional component that is off by default. The [README](../README.md) says what the
> product is and why, and
> [`docs/command-center-vision.md`](./command-center-vision.md) records the decisions
> behind it. This guide is the *how*.
>
> **Status.** The app in Part 1 is unreleased and has not yet had a watched smoke run
> (a person working through the running app by hand and recording each result). Read
> every step in Part 1 as what is *expected* to happen, not as something confirmed.
> Only Windows has been exercised so far. Commands, labels and paths were checked
> against the code. The daemon commands in Part 2 were run in demo mode while this guide
> was written. The steps in Part 2 that need Docker, an API key or the running app were
> not run, and say so.

---

## Part 1: The app

Command Center is a single-window desktop app that keeps your coding-agent sessions from
every project folder in one place. A **session** is one conversation with a coding
agent, together with its saved history (its *transcript*). The **operator** is the
person using the app. [Claude Code](https://claude.com/claude-code) is the first agent
it supports.

### 1. Prerequisites

| Need | Why |
|------|-----|
| [Rust](https://rustup.rs) (stable) with Cargo | builds the app's Rust backend, and the fleet daemon binary the app bundle expects |
| [Node.js](https://nodejs.org) 20 or later, with npm | builds and runs the interface |
| The [Tauri system prerequisites](https://tauri.app/start/prerequisites/) for your platform | the webview and build tools the desktop shell needs |
| The `claude` command on your `PATH` | only to start or resume Claude Code sessions from the app |

Docker is not needed.

### 2. Run it for development

```bash
git clone https://github.com/adbarc92/command-center
cd command-center/cockpit/ui
npm ci
npm run sidecar     # builds the optional fleet daemon and places it for Tauri
npm run desktop     # starts the app in development mode
```

Why the `sidecar` step is there: the app's bundle configuration
([`tauri.conf.json`](../cockpit/ui/src-tauri/tauri.conf.json)) still lists the fleet
daemon as a bundled binary (a *sidecar*, in Tauri's terms), so that binary has to exist
before the app will build, even when you never start the daemon. The script
([`build-sidecar.mjs`](../cockpit/ui/scripts/build-sidecar.mjs)) runs
`cargo build -p fleetd --bin serve` and copies the result to
`src-tauri/binaries/fleetd-serve-<target-triple>`. `npm run desktop` is
`npm run sidecar && tauri dev`, so the explicit step only makes the first, slower build
visible.

Which app you get depends on the branch you have checked out. Part 1 describes the
session organizer on `feat/session-organizer`. On `main` the same commands start the
earlier fleet cockpit.

To look around without the desktop shell:

```bash
npm run dev         # the interface alone, in a browser, against built-in mock data
```

Vite prints the address to open (`http://localhost:5173` by default). In a browser there
is no Rust backend, so the Sessions view shows invented projects and sessions with fake
terminals that echo what you type, and settings are kept in the browser's local storage.
Nothing is read from your disk.

### 3. What you should see

A window titled "Command Center", opened on the Sessions view:

- **The activity bar**, a strip of icons down the left edge: Sessions, Projects, Fleet,
  any plugins, and Settings at the bottom. Projects and Fleet are secondary views.
- **The sidebar**, headed "Sessions". It lists your existing Claude Code sessions,
  grouped by the project folder each one ran in. They are read from the transcripts
  Claude Code keeps under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects` when
  that variable is set). The app only reads those files. Each project shows its five
  most recent sessions, with a row below them that shows more. Projects with no activity
  in the last 14 days are folded under "Older projects" at the bottom. The box above the
  list filters by session title and folder name.
- **The main area**, which says "No session open" until you open one. Each open session
  or terminal gets a tab.
- **The Details pane** on the right, for the selected session: its status, its prompt
  cache, its folder, model and branch.
- **The status bar** along the bottom, with counts of the sessions that are working and
  the ones waiting on you.

If Claude Code has never been used on this machine, the sidebar says "No sessions yet.
Start one with New session, or add a folder to keep it here."

### 4. First things to do

**Add a folder.** Press "Add folder" (the folder icon in the sidebar header, or the
button in the empty main area) and choose a project folder. It is pinned to the top of
the sidebar and stays there across restarts, whether or not it has sessions yet.
Hovering a project row shows three actions: start a new session there, pin or unpin the
folder, and hide it from the list. "Add folder" brings a hidden folder back.

**Start a new session.** Press "New session" (the plus icon in the sidebar header).
Choose the folder, choose what to start with, and press "Start". The "Start with" list
holds your launch profiles. A **launch profile** is a saved command line for starting
or resuming an agent. The default one, "Claude Code", runs `claude --session-id <new id>`
in the folder you chose, in a terminal inside a new tab. This is the step that needs
`claude` on your `PATH`. The agent's own terminal interface is shown as it is.

**Open a plain terminal.** In the same dialog, choose "Terminal" under "Start with". It
opens your default shell in the folder: PowerShell 7 on Windows if it is installed,
otherwise Windows PowerShell; elsewhere `$SHELL`, falling back to `/bin/sh`. No session
is recorded for a plain terminal, so it has no cache or status readout.

**Resume a past session.** Click a session in the sidebar. Its tab shows the transcript,
read only, with a "Resume" button at the top. Resume runs `claude --resume <session id>`
in the folder the session ran in, and the tab becomes its terminal. If the bar says the
session looks active in another window, leave it: resuming would run it twice. The
Details pane shows the same command under "Resume from any terminal", ready to copy.

**Close tabs freely.** Closing a tab does not end a running session. The session stays
in the sidebar, marked with a small plug icon while it is running in this window. To end
one, right-click its tab and choose "End session…", or press "End session" in the
Details pane, and confirm. Its transcript is kept, so it can be resumed later.

### 5. The cache readout and the status dot

The **prompt cache** is the provider's short-lived store of the conversation so far.
While it is warm, continuing a session is billed at a fraction of the normal input
price. Once it expires (goes *cold*), the next message pays full price to send the whole
conversation again.

**The cache readout** is the figure at the right end of a session row: the time left
before that session's cache goes cold.

- `4:12` is minutes and seconds, used when under ten minutes remain. `42m` is whole
  minutes, used above that.
- `cold` means the cache has expired. A row says so for an hour after expiry and then
  shows nothing.
- A thin bar under the row shortens as the time runs out.

The cache lifetime is 5 minutes or 1 hour depending on the session, and the app reads
which one applies from the transcript. The figure is an estimate: it is worked out from
what the transcript records, because the provider does not report the cache's state.
The Details pane adds the lifetime, when the cache was last touched, and how many tokens
a cold restart would have to write to the cache again ("At stake").

**The status dot** is at the left of each session row.

| Dot | Status | Meaning |
|-----|--------|---------|
| pulsing | Working | the agent is busy |
| solid | Waiting on you | it wants a reply or an approval |
| hollow ring | Idle | the session is not running in this app, and its transcript is quiet |

Hover a row for the reason, for example "Running a tool" or "May be waiting for your
approval". The status is a heuristic: it is worked out from the kind of the last
transcript entry and how long the transcript has been quiet. A session this app is not
hosting reads "Working: Active in another window" if its transcript changed in the last
30 seconds, and "Idle: Not running here" otherwise.

### 6. Closing the window

While any terminal the app hosts is still running, closing the window does not end it.
The window is hidden and an icon appears in the system tray. Click the icon to bring the
window back. Its right-click menu has "Show Command Center" and a Quit item that says
how many live sessions quitting will end.

Quitting from the tray, or closing the window when nothing is running, exits the app and
ends the processes it hosts. Transcripts are kept, so those sessions can be resumed. If
the tray icon cannot be created, the window is minimised instead of hidden.

### 7. Settings

Settings is the gear icon at the bottom of the activity bar. There is no Save button:
changes are saved as you make them. It has three sections.

- **Project folders to scan.** The folders the Projects view searches for projects that
  keep a `docs/STATUS.md`. This list does not affect the Sessions sidebar; the sidebar's
  folders are managed there, with "Add folder".
- **Launch profiles.** Each profile has a name, a program, arguments for a new session,
  arguments to resume a session, and a session source. In the arguments, `{sessionId}`
  is replaced with the session's id and `{cwd}` with its folder. A **session source** is
  the code that reads one tool's saved sessions; one exists, for Claude Code. The app
  starts with two profiles: "Claude Code" and "Terminal" (a blank program, meaning your
  default shell). The radio button picks the profile that new sessions start with.
  Another agent command-line tool can be added as a profile without a code change.
- **Fleet engine.** One checkbox, "Start with the app", off by default. See Part 2.

Settings are stored as `config.json` in the app's configuration directory (the directory
Tauri derives from the `identifier` in `tauri.conf.json`), together with the sidebar's
folders and the layout of the Sessions view.

---

## Part 2: The optional fleet engine

The repository also contains a job runner for unattended agent work. You dispatch a task
(a **mission**). A daemon, `fleetd`, drives Claude Code through a build, check and
review cycle in a disposable Docker container under cost and time limits, and opens a
pull request. Each supervised run is called a **unit**. Nothing in Part 1 needs any of
this.

The commands below are written for a POSIX shell. On Windows they were run in Git Bash.

### 8. Start the daemon

The app does not start the daemon on its own. There are three ways to start it:

1. In Settings, under "Fleet engine", turn on "Start with the app". The daemon then
   starts each time the app does.
2. In the Fleet view, press "Start fleet daemon".
3. Run it by hand in a terminal, as below. The first time you open the Fleet view, the
   app checks once whether a daemon is answering and connects to it if so.

A daemon the app started is restarted if it exits and is stopped when the app quits. The
app only talks to `127.0.0.1:8787`. If you run the daemon by hand, leave "Start with the
app" off: a second daemon cannot bind the port, and the app would keep retrying it every
two seconds. Like the rest of the app, this paragraph is read from the code and has not
been watched in a run.

To run it by hand:

```bash
# from the repository root
cargo build --release
./target/release/serve            # Windows: .\target\release\serve.exe
# → reconcile loop: every 30s
# → fleetd listening on http://127.0.0.1:8787 (db: fleet.db)
```

The daemon binds `127.0.0.1:8787` (override with `CC_ADDR`) and keeps its state in
`fleet.db` in the directory it was started from (override with `CC_DB`). At startup it
loads a `.env` file from that directory or a parent of it, if one exists.

Check that it is up:

```bash
curl http://127.0.0.1:8787/health
# → {"docker":false,"anthropic_key":false,"version":"0.1.0"}   (the booleans reflect your setup)
```

Run one daemon per machine. At startup a daemon marks every unfinished unit in its
database `halted` and removes every fleet container it finds, so starting a second
daemon stops the units of the first. The container removal is read from the code; it was
not run, because it needs Docker.

### 9. Dispatch a demo mission (no Docker, no key, no real money)

Demo mode runs a scripted agent with no container, no API key and no target repository.
The unit reports a small cost, but that figure is part of the script and no real money
is spent.

```bash
curl -s -X POST http://127.0.0.1:8787/missions \
  -H 'content-type: application/json' \
  -d '{"task":"add a sum() helper with tests","tier":"t1","mode":"demo","min_review_rounds":1}'
# → {"unit_id":"u1"}
curl -s http://127.0.0.1:8787/units/u1
# → {"unit_id":"u1","phase":"done","usd_cap":5.0,"cost":0.09,"events":[...]}
```

The unit reaches `done` within a second. `0.09` is the scripted cost for one review
round; with the default of two rounds it is `0.16`. On a fresh database the first unit
is `u1`. Ids count up and a refused request uses one, so read the id from each response.

| Field | Default | Notes |
|-------|---------|-------|
| `task` | none (required) | what the agent should do |
| `tier` | `t1` | `t1` runs on its own and opens the pull request; `t2` waits for you to approve the tests; `t3` waits for you to approve the tests and to ship the pull request |
| `mode` | `demo` | `demo` or `real` |
| `min_review_rounds` | `2` | values below 1 are raised to 1 |

Other ways to look at units:

```bash
curl -s http://127.0.0.1:8787/units                         # all units, as summaries
curl -s "http://127.0.0.1:8787/units/u1/events?since=0"     # one unit's events after a sequence number
```

From the app (expected, not run for this guide): open the Fleet view, type a task in the
"New unit" form, leave Mode on "Demo" and press "Start demo unit". The form asks for at
least two review rounds by default.

### 10. Dispatch a real mission

This section was not run for this guide. A real mission needs Docker and an API key and
spends real money, and the [roadmap](./ROADMAP.md) still lists a watched real run as
open.

| Need | Why |
|------|-----|
| Docker, running | each unit runs in a disposable container |
| The `cc-agent:dev` image | built from [`deploy/agent-image`](../deploy/agent-image/Dockerfile): `docker build -t cc-agent:dev deploy/agent-image` |
| The `gh` CLI, authenticated | the daemon pushes the branch with `git` and opens the pull request with `gh pr create` |
| `ANTHROPIC_API_KEY` | pays for the agent's model calls |
| `CC_REPO_URL` and `CC_REPO_SLUG` | the repository the unit works on; there is no built-in default |

Put the three variables in a `.env` file. It is gitignored.

```bash
# from the repository root
cp .env.example .env
# then edit .env:
#   ANTHROPIC_API_KEY=sk-ant-...
#   CC_REPO_URL=https://github.com/owner/sandbox
#   CC_REPO_SLUG=owner/sandbox
```

Point the two repository variables at a repository you own, such as a private sandbox
repository: a real unit clones it, pushes a branch named `agent/<unit id>` and opens a
pull request. A mission sent through the daemon assumes the base branch is `main` and
that the tests run with `node --test`. It uses the `cc-agent:dev` image and has a cap of
$5 and 30 minutes per unit. The other knobs in [`.env.example`](../.env.example)
(`CC_BASE_BRANCH`, `CC_TEST_CMD`, `CC_IMAGE`, `CC_USD_CAP`, `CC_WALL_SECS`,
`CC_MIN_ROUNDS`) change `run_once` only, which is described below.

For a hard backstop outside the daemon, create the key inside an Anthropic Workspace
that has a low monthly spend limit (Console → Settings → Workspaces).

The daemon reads `.env` once, at startup, so restart it after editing the file. A daemon
you run from the repository root finds the file there. A daemon the app starts runs from
the app's working directory; under `npm run desktop` that is expected to be
`cockpit/ui/src-tauri`, from which the repository-root `.env` is still found (not
confirmed by a run).

Check the prerequisites, then dispatch:

```bash
docker version
gh auth status
curl http://127.0.0.1:8787/health
# → {"docker":true,"anthropic_key":true,"version":"0.1.0"}

curl -s -X POST http://127.0.0.1:8787/missions \
  -H 'content-type: application/json' \
  -d '{"task":"add a sum() helper with tests","tier":"t1","mode":"real","min_review_rounds":1}'
```

In the app, choose Mode "Real" in the "New unit" form and press "Start real unit…". A
dialog asks you to confirm before anything is spent.

A real mission is refused when its configuration is incomplete. These responses were
confirmed against a running daemon:

- **400** `CC_REPO_URL not set: a real run needs a target repository and there is no
  built-in default. …` (or the same for `CC_REPO_SLUG`). This is checked first.
- **400** `ANTHROPIC_API_KEY not set`.

The daemon also keeps a rolling 24-hour spend ceiling (`CC_GLOBAL_USD_CAP`, default
`$20`) and answers **429** `global daily cost cap reached` once it is met.

`run_once` drives a single real unit without the daemon and prints its events:
`cargo run -p fleetd --bin run_once -- "TASK TEXT"`. It exits with an error naming the
variable if `ANTHROPIC_API_KEY`, `CC_REPO_URL` or `CC_REPO_SLUG` is not set. The ignored
live tests under `crates/fleetd/tests` read the same repository variables and fail early
without them.

### 11. Resume a halted unit

A unit is `halted` when you halted it, or when the daemon restarted while it was
unfinished. Send it a `resume` command:

```bash
UNIT=u2      # the id of the halted unit
curl -s -X POST "http://127.0.0.1:8787/units/$UNIT/commands" \
  -H 'content-type: application/json' \
  -d '{"command":"resume","cmd_id":"r1"}'
```

`cmd_id` is any string you choose; the daemon echoes it on the event the command causes.
The other commands are `halt`, `abandon`, `ship` (for a `t3` unit waiting for you),
`approve_oracle` and `reject_oracle` (for the tests a `t2` or `t3` unit proposes). The
response has no body, only a status:

- **202**: accepted and passed to the unit.
- **404**: no such unit.
- **410**: the unit finished earlier in this daemon run, so the command cannot run.

After a daemon restart, do not send `resume` to a unit that had already finished. When
this was tried in demo mode the daemon answered 202 and ran the finished unit again,
adding to its cost. For a real unit that would spend money.

In the app, the same commands are the buttons in the Fleet view's unit pane: "Resume",
"Ship PR", "Halt" and "Abandon". Test approval is asked in a dialog. (Expected, not run
for this guide.)

A resumed real unit is designed to reuse the work volume kept from its earlier container
and to skip writing the tests again. That was not run for this guide.

You can watch a resume without Docker. This sequence was run against the daemon:

1. Dispatch a demo mission with `"tier":"t2"`. It stops at `awaiting_oracle_approval`.
2. Stop the daemon and start it again. The unit is now `halted`, with the reason
   "daemon restarted".
3. Send `resume`. The unit returns to `awaiting_oracle_approval`.
4. Send `{"command":"approve_oracle","cmd_id":"a1"}`. The unit runs to `done`.

Use the restart in step 2 rather than a `halt` command. A demo unit that was halted and
resumed without a restart ended `failed` when this was tried, because the scripted
output ran out.

### 12. The restart-recovery demo

A script shows that a unit's history survives a hard kill of the daemon. It needs
Node 18 or later and a debug build of the daemon, and no Docker or API key.

```bash
# from the repository root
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

The script starts its own daemon on `127.0.0.1:8799` and writes `demo-restart.db` in the
repository root, which is gitignored. `DEMO_ADDR` and `DEMO_DB` change both. Because it
starts a daemon, do not run it while a real unit is in flight on the same machine (see
the end of step 8).

### Endpoint reference

From [`crates/fleetd/src/server.rs`](../crates/fleetd/src/server.rs):

| Method and path | Purpose |
|---|---|
| `POST /missions` | dispatch a unit; returns `{ "unit_id": … }` |
| `GET /units` | all units, as summaries |
| `GET /units/:id` | one unit: phase, cost and full event log |
| `GET /units/:id/events?since=<seq>` | the events after a sequence number |
| `POST /units/:id/commands` | send a command (resume, halt and so on); returns 202 |
| `GET /units/:id/stream?since=<seq>` | WebSocket: replays the events after `since`, then sends live ones |
| `GET /health` | `{ docker, anthropic_key, version }` |
| `POST /swarms` · `GET /swarms` · `GET /swarms/:id` | split a document into several units and run them (a *swarm*); not covered here |

---

## Troubleshooting

The entries about the app describe expected behaviour, read from the code. Of the daemon
entries, the 400 responses and the `bind` error were reproduced; the others are read
from the code.

**`npm run sidecar` or `npm run desktop` fails before a window opens.**
The sidecar step runs `cargo build -p fleetd --bin serve` and copies the binary into
`src-tauri/binaries/`. `cargo` and `rustc` must be on your `PATH`, and the script must
be run through npm from `cockpit/ui`. If the build of the app itself fails, check the
Tauri system prerequisites.

**"Could not start: program not found: claude".**
The `claude` command is not on the `PATH` the app was started with. Install the Claude
Code CLI, or open Settings and set the "Claude Code" profile's program to its full path.
The "Terminal" profile works without it.

**The sidebar is empty, or a project is missing.**
Projects with no activity in the last 14 days are under "Older projects". A folder you
hid comes back with "Add folder". If Claude Code keeps its state somewhere other than
`~/.claude`, start the app with `CLAUDE_CONFIG_DIR` set to that place. If the sidebar
header says "Can't read sessions, retrying", hover it for the reason; the app keeps the
last result and tries again every few seconds.

**"Could not resume this session."**
The message under it says why. The usual causes are that the session's folder was moved
or deleted, or that no launch profile has resume arguments for it.

**The window disappeared when I closed it.**
A session was still running, so the window was hidden. Look for the Command Center icon
in the system tray (step 6).

**The Fleet view says the daemon "did not answer at 127.0.0.1:8787".**
Another program is using the port, or the daemon exited as soon as it started. Free the
port (see the next entry) and press "Start fleet daemon" again.

**`bind 127.0.0.1:8787: …` when starting the daemon by hand.**
Another process holds the port. Find and stop it, or bind somewhere else:

```bash
# Windows
netstat -ano | findstr :8787          # note the PID, then: taskkill /PID <pid> /F
# macOS / Linux
lsof -i :8787                         # then: kill <pid>

# or run on a different port
CC_ADDR=127.0.0.1:8799 ./target/release/serve
```

The desktop app always uses `127.0.0.1:8787`, so a daemon on another port is reachable
with `curl` but not from the app.

**`/health` shows `"docker":false`.**
Docker is not running or not reachable. Start it and confirm `docker version` succeeds.
The daemon caches the result for 5 seconds. Demo missions do not need Docker.

**`POST /missions` returns 400.**
For `CC_REPO_URL not set`, `CC_REPO_SLUG not set` or `ANTHROPIC_API_KEY not set`, see
step 10; set the variable and restart the daemon. `unknown mode: …` means `mode` was
neither `demo` nor `real`.

**`POST /missions` returns 429 `global daily cost cap reached`.**
The spend counted over the last 24 hours reached `CC_GLOBAL_USD_CAP` (default `$20`). A
finished unit counts its final cost. An unfinished one, including a halted or waiting
unit and including demo units, counts its full $5 cap. Abandon halted units you no longer
want, wait for the window to pass, or raise the cap and restart the daemon.

**A page served from somewhere else cannot reach the daemon.**
The daemon accepts browser requests only from the app's own webview and from the Vite
dev server at `localhost:5173` or `127.0.0.1:5173`. Set `FLEETD_ALLOWED_ORIGINS` to a
comma-separated list of origins to replace that list. `curl` is not affected.

---

## Useful npm scripts (`cockpit/ui`)

From [`cockpit/ui/package.json`](../cockpit/ui/package.json):

| Script | Does |
|---|---|
| `npm run desktop` | `sidecar`, then `tauri dev`: the app in development mode |
| `npm run dev` | the Vite dev server: the interface alone, in a browser, on mock data |
| `npm run sidecar` | builds a debug `serve` and places it as the Tauri sidecar |
| `npm run sidecar:release` | the same with a release build |
| `npm run bundle` | `sidecar:release`, then `tauri build`: an installable bundle |
| `npm run build` | production build of the interface only |
| `npm run check` | `svelte-check` and `tsc` |
| `npm run test` | the interface's unit tests (`vitest run`) |
| `npm run tauri` | the Tauri CLI, passed through |
