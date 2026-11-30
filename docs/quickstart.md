# Command Center — Day-1 Quickstart

> For a developer who has just cloned the repository and wants to see it work. The
> [README](../README.md) says what the product is and why, and
> [`docs/command-center-vision.md`](./command-center-vision.md) records the decisions
> behind it. This guide is the *how*.
>
> **Status.** The app is unreleased and no person has worked through it by hand. Automated
> checks and a scripted run of the packaged app pass on Windows, except for one Clippy
> lint on current stable Rust. No interactive agent
> session has run inside it, macOS has not been tried, and on Linux only the tests have
> run. Read every step as what is *expected* to happen, not as something confirmed.
> Commands, labels and paths come from the code.

---

Command Center is a single-window desktop app that keeps your coding-agent sessions from
every project folder in one place. A **session** is one conversation with a coding
agent, together with its saved history (its *transcript*). The **operator** is the
person using the app. [Claude Code](https://claude.com/claude-code) is the first agent
it supports.

## 1. Prerequisites

| Need | Why |
|------|-----|
| [Rust](https://rustup.rs) (stable) with Cargo | builds the app's Rust backend |
| [Node.js](https://nodejs.org) 20 or later, with npm | builds and runs the interface |
| The [Tauri system prerequisites](https://tauri.app/start/prerequisites/) for your platform | the webview and build tools the desktop shell needs |
| The `claude` command on your `PATH` | only to start or resume Claude Code sessions from the app |

## 2. Run it for development

```bash
git clone https://github.com/adbarc92/command-center
cd command-center
git switch feat/session-organizer   # until the branch is merged
cd cockpit/ui
npm ci
npm run desktop                     # starts the app in development mode
```

Until the branch is merged, `main` holds an earlier and different application, which this
guide does not describe.

To look around without the desktop shell:

```bash
npm run dev         # the interface alone, in a browser, against built-in mock data
```

Vite prints the address to open (`http://localhost:5173` by default). In a browser there
is no Rust backend, so the Sessions view shows invented projects and sessions with fake
terminals that echo what you type, and settings are kept in the browser's local storage.
Nothing is read from your disk.

## 3. What you should see

A window titled "Command Center", opened on the Sessions view:

- **The activity bar**, a strip of icons down the left edge: Sessions at the top and
  Settings at the bottom. These are the only two views.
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

## 4. First things to do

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
Details pane shows the same command, ready to copy, under "Resume from PowerShell" on
Windows and "Resume from bash or zsh" elsewhere. It is quoted for that shell, so paste it
into that shell.

**Close tabs freely.** Closing a tab does not end a running session. The session stays
in the sidebar, marked with a small plug icon while it is running in this window. To end
one, right-click its tab and choose "End session…", or press "End session" in the
Details pane, and confirm. Its transcript is kept, so it can be resumed later.

## 5. The cache readout and the status dot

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

## 6. Closing the window

While any terminal the app hosts is still running, closing the window does not end it.
On Windows and macOS the window is hidden and an icon appears in the system tray (the menu
bar on macOS). Click the icon to bring the window back. Its right-click menu has "Show
Command Center" and a Quit item that says how many live sessions quitting will end. On
Linux the window is always minimised instead of hidden, because a tray icon can be created
there without being visible anywhere.

Quitting from the tray, or closing the window when nothing is running, exits the app and
ends the processes it hosts. Transcripts are kept, so those sessions can be resumed. On
Windows and macOS too, the window is minimised if the tray icon cannot be created.

## 7. Settings

Settings is the gear icon at the bottom of the activity bar. There is no Save button:
changes are saved as you make them. It holds one thing, the **launch profiles**.

Each profile has a name, a program, arguments for a new session, arguments to resume a
session, and a session source. In the arguments, `{sessionId}` is replaced with the
session's id and `{cwd}` with its folder. A **session source** is the code that reads one
tool's saved sessions; one exists, for Claude Code. The app starts with two profiles:
"Claude Code" and "Terminal" (a blank program, meaning your default shell). The radio
button picks the profile that new sessions start with. Another agent command-line tool can
be added as a profile without a code change.

Project folders are not managed here. They are managed in the sidebar, with "Add folder".

Settings are stored as `config.json` in the app's configuration directory (the directory
Tauri derives from the `identifier` in `tauri.conf.json`), together with the sidebar's
folders and the layout of the Sessions view.

---

## Troubleshooting

These entries describe expected behaviour, read from the code.

**`npm run desktop` fails before a window opens.**
`cargo` and `rustc` must be on your `PATH`. If the build of the app itself fails, check the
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
in the system tray (step 6). On Linux, look for the minimised window.

---

## Useful npm scripts (`cockpit/ui`)

From [`cockpit/ui/package.json`](../cockpit/ui/package.json):

| Script | Does |
|---|---|
| `npm run desktop` | the app in development mode (`tauri dev`) |
| `npm run dev` | the Vite dev server: the interface alone, in a browser, on mock data |
| `npm run bundle` | `tauri build`: an installable bundle |
| `npm run build` | production build of the interface only |
| `npm run check` | `svelte-check` and `tsc` |
| `npm run test` | the interface's unit tests (`vitest run`) |
| `npm run tauri` | the Tauri CLI, passed through |
