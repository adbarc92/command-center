# Vantage — Day-1 Quickstart

> For a developer who has just cloned the repository and wants to see it work. The
> [README](../README.md) says what the product is and why, and
> [`docs/command-center-vision.md`](./command-center-vision.md) records the decisions
> behind it. This guide is the *how*.
>
> **Status.** The app is unreleased and no person has worked through it by hand. CI builds the app on Windows, macOS and Linux and runs the
> tests on Linux, but the app has not been run on macOS or Linux. Sections 3 to 7 describe the
> interface design called Workbench, which was merged on 2026-11-30.
>
> On 2026-11-30 a script ran the packaged app with the new design on Windows: it opened a past
> session, used a plain terminal, reloaded, split, searched history and closed to the tray. No
> person has operated it. A second script ran one real Claude Code session in it, in which no
> approval was asked.
>
> Read every step as what is *expected* to happen, not as something confirmed. Commands, labels
> and paths come from the code.

---

Vantage is a single-window desktop app that keeps your coding-agent sessions from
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
cd cockpit/ui
npm ci
npm run desktop                     # starts the app in development mode
```

To look around without the desktop shell:

```bash
npm run dev         # the interface alone, in a browser, against built-in mock data
```

Vite prints the address to open (`http://localhost:5173` by default). In a browser there
is no Rust backend, so the Sessions view shows invented folders and sessions with fake
terminals that echo what you type, and settings are kept in the browser's local storage.
Nothing is read from your disk.

## 3. What you should see

A window titled "Vantage", opened on the Sessions view:

- **The top bar**: a button that shows or hides the explorer; Back and Forward; and the field "Go to a
  session, folder or command".
- **The explorer**, the list on the left. Its upper part is what is running, in up to three
  sections: "Waiting on you" (most urgent first), "Running" and "Idle". A section with nothing in
  it is left out. Below, under "Folders", are your project folders with their past sessions. They
  are read from the transcripts Claude Code keeps under `~/.claude/projects` (or
  `$CLAUDE_CONFIG_DIR/projects` when that variable is set); the app only reads those files. A
  session listed in the upper part is not listed again under its folder. Each open folder shows
  its five most recent past sessions; "Show all" with a number lists the rest in History. Folders
  with no activity in the last 14 days are behind one row, such as "12 older folders". The last
  row, "All history", opens every past session. A click on the "Folders" heading minimizes the folders. The "Filter" box at the top looks at titles,
  folders, branches and models.
- **The main area**, which says "No session open" until you open one. When more than one
  session or terminal is open, each has a tab. Above what is in front is the *context strip*: the
  title, the folder and branch, the state, the time the cache has left, the context, the cost where
  it is known, and the buttons, with a line that runs down with the cache. Point at one for more. Below it is the
  session's conversation or its terminal.
- **Settings**, the gear at the bottom left, also when the explorer is hidden.
- **The status bar** along the bottom: Next and Return (section 4), when there is somewhere to go.

If Claude Code has never been used on this machine, the explorer says "No sessions yet. Start
one with New session, or add a folder to keep it here."

## 4. First things to do

**Add a folder.** Press "Add folder" (the folder icon beside the "Folders" heading, or the
button in the empty main area) and choose a project folder. It is pinned to the top of the
folders and stays there across restarts, whether or not it has sessions yet. Hovering a folder
row shows "New session here" and "More actions"; that menu also has "Show all in History", "Pin
folder to the top" or "Unpin folder", and "Hide folder". "Add folder" brings a hidden folder
back.

**Start a new session.** Press "New session" at the top of the explorer. The "Folder" field already
holds the folder of what is in front; type to search, or press "Browse…". Choose what to start
with, and press "Start". The "Start with" choices are your launch profiles. A **launch profile**
is a saved command line for starting or resuming an agent. The default one, "Claude Code", runs
`claude --session-id <new id>` in the folder you chose, in a terminal inside a new tab. This is
the step that needs `claude` on your `PATH`. The agent's own terminal interface is shown as it
is.

**Open a plain terminal.** In the same dialog, choose "Terminal" under "Start with". It
opens your default shell in the folder: PowerShell 7 on Windows if it is installed,
otherwise Windows PowerShell; elsewhere `$SHELL`, falling back to `/bin/sh`. No session
is recorded for a plain terminal, so it has no cache or status to show.

**Resume a past session.** Click a session under its folder. Its conversation is shown, read
only, and the context strip has a "Resume" button. The tab is a preview: the next past session
you click takes its place, unless you double-click it to keep it open. Resume runs
`claude --resume <session id>` in the folder the session ran in, and the tab becomes its
terminal. If the session is running outside the app, leave it: resuming would run it twice.
Where Claude Code's own record says so, the app asks first ("Already running in another window",
with "Cancel" and "Resume anyway"). Where only the transcript suggests it, the conversation says
"This session looks active in another window. Resuming it here would run it twice."

**Read and answer a session.** A session whose agent has finished a turn has a conversation beside its
terminal; "Show conversation" and "Show terminal" in the context strip switch between them, and the app
remembers which you chose. The terminal keeps running, at its own size. Sessions open in their terminal,
where you can type while the agent works, answer permission prompts and use slash commands; to have them
open in their conversation instead, choose it under Settings, "Opening sessions" (a new session still starts in
its terminal, and offers "Show conversation" once it has answered). In the conversation:

- the *summary*, what the agent wrote when it ended its turn, is the largest; a question it ends with is
  marked. Only a turn that the agent itself ended has one;
- what the agent wrote in between is shown in full, and its commands are folded into one line, such as "Ran 2
  commands, read 3 files", which opens;
- the agents it started are listed at the side, or below in a narrow window, with their reports;
- earlier turns are one line each, until you open them.

Write a reply in the box below: Enter sends it, Shift+Enter starts a line, Escape leaves the box and keeps
what you wrote. It sends only while the agent is idle. While the agent works you can write, and send when it
has finished. When it waits for an answer, such as an approval, the box gives way to "Answer in terminal":
an approval is only ever answered there. A reply that begins with `/` or `!` is not sent; type those in the
terminal. Text that you have typed in the terminal's prompt and not sent joins the reply, so the box asks
you to clear it first where it can tell.

**See the facts of a session.** "Details" in the context strip opens a panel over the terminal:
the cache, the model, the cost so far, the branch, the folder and the session id. It also shows
the resume command, ready to copy, under "Resume from PowerShell" on Windows and "Resume from
bash or zsh" elsewhere. The command is quoted for that shell, so paste it into that shell.

**See what the agent changed.** "Changes" in the context strip (Ctrl+Shift+A) lists the files changed
in the repository the session's folder is in since the last commit, staged or not, and new files git does
not track yet, with lines added and removed. When the folder is below the top of its repository, the view
is named after the repository and shows where its top is. Pick a file to see its diff. It is read when it opens and when you press
Refresh. Nothing in it can be changed; "Open" beside a file's name opens it in your editor.

**Go through what waits on you.** "Next:" in the status bar names the most urgent session that is
waiting on you, with the time its cache has left and its place, such as "1 of 3". Press its key
(section 7) or click it to go there, and again for the next, until you have seen them all; then
it starts over. "Return to" goes back, in one press, to where you were when you first pressed
Next. Opening something else yourself, from the explorer, the switcher or a tab, ends the walk,
and Return with it.

**Archive what you are done with.** "Archive" on a session's row (hover it, or its menu), or in the
context strip of one that waits, takes it out of "Waiting on you", "Running", "Idle" and its folder.
It is listed only under "Archived" at the end of the folders, folded until you open it; a filter
looks there too. Nothing is deleted. "Unarchive" puts it back, and so does writing to it or resuming
it, or its going on by itself. A session that is working cannot be archived.

**Held keys.** When you go by keyboard into a session that runs here and whose agent reports
that it is waiting for your answer, the app holds its keys: it counts what you type and drops it,
and never sends it later, so that a key meant for somewhere else cannot answer. The terminal says
"Keys are held, so this jump cannot answer anything." Pause for a little over half a second, then
press Enter, which is not sent either, or click the terminal. Going there by mouse holds nothing.
Where the status is only an estimate, keys are not held unless you choose that in Settings.

**Find anything.** The field in the top bar opens a list of sessions, folders and commands (the
*switcher*); type `>` to see only commands. "Search all history" searches past sessions, with
filters by folder and, where there is more than one, by tool.

**Show two terminals.** "Split, show another terminal", at the right of the tabs, puts another
one beside or below it. There can be two groups of tabs, or three where each keeps 80 columns.
Alt and a click on a session in the explorer opens it to the side, and tabs can be dragged
between groups.

**Close tabs freely.** Closing a tab does not end a running session. The session stays in the
explorer, under "Waiting on you", "Running" or "Idle". To end one, press "End" in the context
strip, or right-click its tab and choose "End session…", and confirm. Its transcript is kept, so
it can be resumed later.

## 5. Cache time and session state

The **prompt cache** is the provider's short-lived store of the conversation so far.
While it is warm, continuing a session is billed at a fraction of the normal input
price. Once it expires (goes *cold*), the next message pays full price to send the whole
conversation again.

**The time left** is on the row of a running session, in the context strip above its terminal,
and beside Next in the status bar.

- `4:12 left` is minutes and seconds, used when under ten minutes remain. `42m left` is whole
  minutes, used above that, and always while the agent works, because each turn renews the cache.
- `cold 22 min ago`, with a snowflake, means the cache has expired. A past session shows its
  cache time only while the cache is warm and for an hour after; otherwise its row shows when
  something last happened in it.
- When a session has stopped with its cache still warm, a line in its row in the explorer, and a
  broader one under the context strip, shorten as the time runs out. Near the end (the last minute of
  a 5-minute cache, the last 5 minutes of a 1-hour one) they and the time change colour, and the
  session that goes cold next gets the only solid highlight in the window.

The cache lifetime is 5 minutes or 1 hour depending on the session, and the app reads which
one applies from the transcript. The figure is an estimate: it is worked out from
what the transcript records, because the provider does not report the cache's state.
Details adds the lifetime, when the cache was last touched, and how many tokens a cold restart
would have to write to the cache again ("At stake").

**The state** of a session has a mark of its own shape, and words.

| Mark | Words | Meaning |
|------|-------|---------|
| filled disc with two bars | "Needs your answer" or "May need your approval" | the agent cannot go on without you; "May" is an estimate |
| filled speech bubble | "Your turn" | the agent finished its turn |
| open arc | "Working" | the agent is busy |
| ring | "Idle" | open, and waiting for nothing: for example just started, with nothing asked yet |
| arrow out of a box | "in another window" | it runs outside this app, and can only be read here |
| small dot | "Past session" | it is not running |

An archived session keeps its mark and is listed under "Archived". Hover a row for the
reason, for example "Running a tool".

**Where the state comes from.** Claude Code keeps a small record for each of its running
processes, in `~/.claude/sessions` (`*.json`; `sessions` inside `$CLAUDE_CONFIG_DIR` when that is
set). Where there is a record for a session and its process is still running, its state decides,
for sessions in this app and outside it alike. The format is undocumented, so the app does not
rely on it: with no record, or one that does not say, the state of a session hosted here is
worked out from the kind of the last transcript entry and how long the transcript has been
quiet. That is an estimate. With no record, a session this app is not hosting reads "Working:
Active in another window" if its transcript changed in the last 30 seconds, and "Idle: Not
running here" otherwise.

## 6. Closing the window, and starting the app again

While any terminal the app hosts is still running, closing the window does not end it.

- **On Windows and macOS** the window is hidden and an icon appears in the system tray (the menu
  bar on macOS). Click the icon to bring the window back. Its right-click menu has "Show Vantage"
  and a Quit item that says how many live sessions quitting will end, such as "Quit (ends
  2 live sessions)". On macOS a click on the Dock icon also brings the window back.
- **On Linux**, always, and elsewhere if no tray icon can be shown, the app asks: "Quit Vantage?".
  "Keep running" leaves the window minimised with the sessions running; the other
  button quits and ends them.

Starting the app while it is already running brings the first window back instead of opening a
second one. (On Linux this goes over the desktop's session bus. If the bus's address is one the
app cannot use, a second copy starts.)

Quitting, or closing the window when nothing is running, exits the app and ends the processes it
hosts. Transcripts are kept, so those sessions can be resumed.

## 7. Settings and keys

Settings is the gear at the bottom left. The arrow in the same place, Escape, or Back goes back to your
sessions. There is no Save button: "Changes are saved automatically." It also says which version this is, and
has four sections.

- **Launch profiles.** Each profile has a name, a badge, a program, arguments for a new session,
  arguments to resume a session, and a session source. The *badge* is a mark of two characters on
  the profile's sessions; the default profile has none unless you give it one. In the arguments,
  `{sessionId}` is replaced with the session's id and `{cwd}` with its folder. A **session
  source** is the code that reads one tool's saved sessions; one exists, for Claude Code. The app
  starts with two profiles: "Claude Code" and "Terminal" (a blank program, meaning your default
  shell). The radio button picks the profile that new sessions start with. Another agent
  command-line tool can be added as a profile without a code change.
- **Appearance.** The theme, also of the terminals: "Same as the system", "Dark" or "Light"; the colours,
  seven to choose from, "Ink and iris" unless you choose another; and the density, "Comfortable" or "Compact".
- **Holding keys.** Which keyboard jumps hold keys: "Into a session that needs your answer" (the
  default), "Into any terminal", or "Never".
- **Keyboard.** The keys below, each with a switch, "Send to terminal instead", that gives it back
  to the program in the terminal. One has no switch: "From a terminal to its tab".

Project folders are not managed here. They are managed in the explorer, with "Add folder".

Settings are stored as `config.json` in the app's configuration directory (the directory
Tauri derives from the `identifier` in `tauri.conf.json`), together with your folders and the
layout of the Sessions view.

These are the keys the app takes; the others go to the terminal that has the keyboard.

| Action | Windows and Linux | macOS |
|---|---|---|
| Go to a session, folder or command | Ctrl+K | Cmd+K |
| Run a command | Ctrl+Shift+P | Shift+Cmd+P |
| Next session waiting on you | Ctrl+Shift+J | Cmd+J |
| Return to where you were | Ctrl+Shift+H | Shift+Cmd+H |
| Back; Forward | Ctrl+Shift+[; Ctrl+Shift+] | Cmd+[; Cmd+] |
| New session | Ctrl+Shift+N | Shift+Cmd+N |
| Resume this session | Ctrl+Shift+R | Shift+Cmd+R |
| Archive, or unarchive | Ctrl+Shift+S | Shift+Cmd+S |
| Show or hide details | Ctrl+Shift+D | Shift+Cmd+D |
| Show changes since the last commit | Ctrl+Shift+A | Shift+Cmd+A |
| Search all history | Ctrl+Shift+Y | Shift+Cmd+Y |
| Split, or join | Ctrl+Shift+\\ | Cmd+\\ |
| Go to the next group | Ctrl+Shift+G | Shift+Cmd+G |
| Next tab; Previous tab | Ctrl+Tab; Ctrl+Shift+Tab | Ctrl+Tab; Ctrl+Shift+Tab |
| Close tab | Ctrl+Shift+W | Shift+Cmd+W |
| Show the terminal, or the conversation | Ctrl+Shift+T | Shift+Cmd+T |
| Write a reply | Ctrl+Shift+M | Shift+Cmd+M |
| From a terminal to its tab | Ctrl+Shift+L | Ctrl+Shift+L |
| Go to the explorer | Ctrl+Shift+E | Shift+Cmd+E |
| Show or hide the explorer | Ctrl+Shift+B | Shift+Cmd+B |
| Filter the explorer | Ctrl+Shift+F | Shift+Cmd+F |
| Settings | Ctrl+, | Cmd+, |

On Windows and Linux, pressing Ctrl+K twice in a terminal sends it to the program there. Next tab
and Previous tab go on into the next or previous group at the end of one. "Recent sessions" has no
key: run it as a command, move with the arrow keys, and press Enter.

In a terminal, Shift+Enter sends a backslash and a line end, which starts a new line in Claude
Code. Other programs may take it differently: a shell runs the line.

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

**The explorer is missing, is empty, or lacks a folder.**
The first button in the top bar shows or hides the explorer. Folders with no activity in the last
14 days are behind the "older folders" row. A folder you hid comes back with "Add folder". If
Claude Code keeps its state somewhere other than `~/.claude`, start the app with
`CLAUDE_CONFIG_DIR` set to that place. If the explorer says "Can't read sessions, retrying",
hover it for the reason; the app keeps the last result and tries again every few seconds.

**A banner says "Could not read the saved settings, so changes will not be saved".**
The app could not read `config.json`; the banner gives the reason. Until it can, the built-in
launch profiles are used and nothing is saved. The app tries again by itself a few times. Put the
file right and press "Retry". Once it is read, it replaces what you changed meanwhile. A banner
that says "Could not save settings" means the last change was not kept; its "Retry" saves again.

**What you type in a terminal does nothing.**
If the terminal says "Keys are held", pause, then press Enter, or click it (section 4). To change
when that happens, open Settings, "Holding keys".

**A key does something in the app instead of in the terminal.**
Open Settings, "Keyboard", and turn on "Send to terminal instead" for that key.

**"Could not resume this session."**
The message under it says why. The usual causes are that the session's folder was moved
or deleted, or that no launch profile has resume arguments for it.

**The window disappeared when I closed it.**
A session was still running, so the window was hidden. Look for the Vantage icon in the
system tray (section 6), or start the app again. If you chose "Keep running", look for the
minimised window.

**The state of a session looks wrong.**
Without Claude Code's own record the state is an estimate (section 5). Hover the row for the
reason it gives.

**An older "Command Center" app is still installed.**
Uninstall it; your settings carry over to Vantage because the app identifier is unchanged.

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
