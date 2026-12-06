# O2 watched run: checks re-run on `a3b82f8`, and the pass criteria

- **Date:** 2026-12-06. **Commit:** `a3b82f8` (`main`, the merge of #127). Work-graph node O2a; roadmap §O2.
- **Status:** proposed. The automated results and the scripted run below are recorded facts. The watched-run
  steps and their pass criteria were written on 2026-12-06, **before any watched result**; the owner decides
  whether they are the right bar (questions at the end).
- **Machine:** Windows 11 (build 26300), Node 22.17.1, rustc 1.93.1, WebView2 158.
- **Build in question:** `main` at `a3b82f8`, run as a guided run against criteria written first
  ([decision 0009](../decisions/0009-delegated-rulings-applied-2026-12-05.md), row O2-build).

## Automated results

All on `a3b82f8`, in this lane's worktree, after `npm ci` in `cockpit/ui` and in `cockpit/ui/agent-host`
(both exit 0).

| Check | Where | Command | Result |
|---|---|---|---|
| Interface unit tests | `cockpit/ui` | `npx vitest run` | **pass**: 87 files, 2360 tests, 0 failed (76 s) |
| Type check | `cockpit/ui` | `npm run check` (`svelte-check` + `tsc -p tsconfig.node.json`) | **pass**: 612 files, 0 errors, 0 warnings |
| Agent host tests | `cockpit/ui/agent-host` | `npx vitest run` | **pass**: 3 files, 30 tests, 0 failed |
| Rust tests (CI's `cargo test (workspace)` job) | `cockpit/ui/src-tauri` | `cargo test` | **pass**: 348 passed, 0 failed, 4 ignored (library 346 + 4 ignored; `tauri_command_threading` 2; binary and doc tests 0) |
| Rust format | `cockpit/ui/src-tauri` | `cargo fmt --check` | **pass**: no diff |
| Test copy build | `cockpit/ui` | `npx tauri build --debug --no-bundle --config <chattest.conf.json>` | **pass**: exit 0 in 66 s; the only warnings are Vite's chunk-size notes |

The 4 ignored Rust tests are ignored by design: three read this machine's real Claude Code store and one needs
the `claude` CLI on `PATH` (their `#[ignore]` reasons say so).

## Scripted run results

**What the scripted run is.** The 2026-12-03 O2 handoff names it: `smoke6-run.ps1` driving
`smoke6-drive.mjs`, kept outside the repository, which started the packaged app, drove it over the WebView2
DevTools port and recorded each phase. Its selectors predate the chat view and the graph pane, so on
`a3b82f8` it was re-run as the same phases with updated selectors, plus phases for the chat view, the graph
pane, the switcher, the command list, History and the Settings colours. The drivers stay outside the
repository, like the originals.

**How it ran.** The test copy built above: a debug build with the built interface embedded (the shipping path,
not the Vite dev server; see `GAP-132` in [PLAN.md](PLAN.md)), under the separate identifier
`com.vantage.chattest`, so it touched neither the owner's daily copy nor its settings. It ran on a hidden
desktop, never on the visible one, and read the real `~/.claude` store read-only. It started no agent. It
opened past sessions read-only and one plain terminal in a scratch folder. Session titles are not recorded
here.

**Result: every phase passed** (run 4; runs 1 to 3 are explained below the table). No phase showed an
alert, a failure band or a known error string.

| # | Phase | What was checked | Result |
|---|---|---|---|
| 1 | Launch | Page up 0.9 s after start; window "Vantage"; top bar, "Go to" field, explorer, status bar, Settings gear; not the mock | pass |
| 2 | Session list | First session row 2.2 s after the page was up; 20 rows (13 under Folders), sections Waiting on you, Running, Idle, Ready to resume; 7 cache readouts, in the forms `Nm left` and `cold N h ago`; 2261 sessions scanned; no horizontal overflow at 1440x900 | pass |
| 3 | Open a past session | Click on the first row under Folders: a chat tab, context strip "Past session" with Details and Changes, no terminal or process started | pass |
| 4 | Chat view | 1 turn with its summary, 1 folded work line, the composer with its text box and Send; no live content (`script`, `iframe`, `object`, `embed`) in the conversation | pass |
| 5 | Graph pane | Opened from folded. For a session of this repository: 69 nodes (23 passed, 15 ready, 24 blocked, 7 waiting), legend shown, divider at 220 px. For a folder with no graph: "This repository has no docs/work-graph.json.", no error. Folds again | pass |
| 6 | Switcher (Ctrl+K) | "Go to" list opens with 15 items and the focus in its field; Escape closes it | pass |
| 7 | Commands (Ctrl+Shift+P) | The same list opens holding `>`, 18 items; Escape closes it | pass |
| 8 | History (Ctrl+Shift+Y) | Opens with 31 rows and a session count, focus inside; Escape closes it | pass |
| 9 | Settings and colours | By the gear: launch profiles, Opening sessions, Appearance, Notifications, Editor, Holding keys, Keyboard (27 key rows), "Changes are saved automatically.", "Version 0.1.0". Another of the 7 colour sets changes the page colours; Light and Dark differ; both set back; Sessions again | pass |
| 10 | Plain terminal | New session, profile Terminal, scratch folder: xterm mounted and focused; a typed command's output (`SMOKE42`) reached both the backend's record and the screen | pass |
| 11 | Reload | After a page reload the terminal is reattached and still shows `SMOKE42` | pass |
| 12 | Close with a live terminal | No tray icon can be shown on a hidden desktop (no taskbar), so the app asked "Quit Vantage?" instead, as designed for that case (`cockpit/ui/src-tauri/src/tray.rs:121-143`). The app stayed up with the window shown | pass, tray **not** exercised |
| 13 | Second launch | The second process exited; the first stayed, its window shown | pass |
| 14 | End the terminal | 1 killed, 0 alive after, the "ended" bar shown | pass |
| 15 | Close with nothing live | The app exited 64 ms after the close request; nothing left running on the test profile | pass |

**Noticed, not failures:**

- The app's stderr printed `Error removing system tray icon` three times, at the close requests and at exit,
  although no icon was ever shown on the hidden desktop. Harmless here; worth a look if it also appears where
  the tray works.
- For about 2 s after the page is up, the explorer is empty and the main area reads "No session open". On a
  slower disk or a larger store this gap grows; step 2 below sets a limit for it.
- In the graph pane screenshot the letter O in node ids (O2a) is hard to tell from a zero at the pane's
  font size. Step 5 asks the person to judge it.

**Runs 1 to 3 were discarded because of mistakes in the drivers, not the app.** Run 1 matched the Terminal
profile by an exact label and missed it (the label includes its badge), so the dialog started an empty Claude
Code chat tab in the scratch folder instead; nothing was sent, and no transcript was written. Runs 1 and 2 sent
the close requests to a tooltip window instead of the main window, so their close results were meaningless.
Run 3's launch check read the explorer before its first row arrived, which led to the timing check in run 4.

**What the scripted run cannot cover**, and is left to the watched run: a person seeing the window; the tray
icon and its menu; the native folder picker; a live agent (a reply, the state and cache readouts changing, an
approval); Next, Return and held keys with a session that waits; quitting with live sessions from the tray; an
installed build.

## Watched-run steps (Windows)

**Who and how long.** The owner operates; an agent prompts one step at a time and records the result. About
40 minutes. Fill in the Result column as **pass**, **fail: what was seen**, or **skipped: why**. A step passes
only if everything in its criterion is seen.

**Before the run (by an agent, not timed):**

- P1. The owner quits the daily copy; the agent rebuilds it from `a3b82f8` with
  `pwsh scripts/vantage-daily.ps1 build -Source <a worktree at a3b82f8>` ([scripts/vantage-daily.md](../../scripts/vantage-daily.md)).
  This is a debug build with the interface embedded, under the real identifier: the build the owner uses.
- P2. A scratch folder outside every repository, with `git init` and one committed file (for the Changes view).
  It is the folder for steps 10 to 16.
- P3. `claude` is on `PATH` and signed in. Steps 12 to 15 send four short messages, which use the owner's plan.
- P4. One Claude Code session runs in an ordinary terminal outside the app, for step 2.

### A. Launch and look (about 12 min)

| # | The person does | Pass criterion | Result |
|---|---|---|---|
| 1 | Starts **Vantage (daily)** from the Start menu. | Within 10 s one window titled "Vantage" opens on the Sessions view, with the top bar, the explorer and the status bar. No banner containing "Could not". No console window stays open. | |
| 2 | Looks at the explorer. | Within 5 s of the window, the folders list the owner's projects. The session from P4 is under "Waiting on you", "Running" or "Idle" with the "in another window" mark. At least one row shows a cache time as `Nm left`, `M:SS left` or `cold … ago`. Nothing reads "Can't read sessions". | |
| 3 | Clicks once on a past session under a folder. | A tab opens with its name in italics (a preview). The context strip reads "Past session" with the title, folder and branch. The conversation shows the last summary largest and earlier turns one line each. Nothing new appears under "Running", and Task Manager shows no new `claude` process. | |
| 4 | Opens one earlier turn and one folded line such as "Ran 2 commands", then closes them. | Each opens in place and closes again. No text is cut off at the right edge. The conversation scrolls to its first and last turn. | |
| 5 | Opens a past session of this repository, then "Open the work graph" at the right edge (`cockpit/ui/src/lib/graph/GraphPane.svelte:146`). Drags the pane's divider wider. Opens a session of a folder without a graph. | The pane lists the nodes of that checkout's `docs/work-graph.json`, each with a mark, and the legend. Node ids read correctly (O2a does not read as 02a). The divider changes the width. The folder without a graph shows "This repository has no docs/work-graph.json." and no error. | |
| 6 | Presses Ctrl+K, types part of a session title, presses Enter. Then Ctrl+K and Escape. | "Go to" opens with the typing in its field; the list narrows to the title; Enter opens that session. Escape closes the list and the keyboard is back where it was. | |
| 7 | Presses Ctrl+Shift+P, then Escape. | The same list opens holding `>` and lists only commands; Escape closes it. | |
| 8 | Presses Ctrl+Shift+Y, types a word from an older session's title, then uses the folder filter. | History shows a count of sessions; the word finds that session; the folder filter narrows the list to that folder; Escape closes it. | |
| 9 | Opens Settings (the gear, or Ctrl+,). Chooses another colour set, then Light, then Dark. Leaves the other colour set chosen (checked in step 18). | Settings shows the launch profiles, "Show Claude sessions as", Appearance, Notifications, Editor, Holding keys, Keyboard and "Changes are saved automatically.". Each change recolours the whole window at once, terminals included. | |
| 10 | Presses "Add folder" beside "Folders" and cancels. Then again, and chooses the P2 folder. | The Windows folder dialog opens both times. Cancel adds nothing. The chosen folder appears pinned at the top of Folders, with "No sessions here yet." | |

### B. A live agent (about 18 min)

| # | The person does | Pass criterion | Result |
|---|---|---|---|
| 11 | "New session", folder P2, "Claude Code", Start. | A chat tab opens with "Nothing said yet" and the composer ("Message the agent, or / for commands"). The explorer lists it under "Idle" as "ready, nothing asked yet". Nothing is sent until the person sends something. | |
| 12 | Sends: `Reply with the single word: ready`. | Within 60 s the state goes from "Working" to "Your turn", and "ready" is the summary. The row and the context strip show a cache time, and a minute later that time is lower. | |
| 13 | Sets the mode chip in the composer to "ask" (`cockpit/ui/src/views/settings/OpenSettings.svelte:43`). Sends: `Create a file named o2.txt containing the word hi`. | An approval card appears in the chat. The session moves to "Waiting on you"; its tab is marked waiting; the status bar shows "Next:" with "1 of 1". `o2.txt` does not exist yet. | |
| 14 | Clicks the tab of another session, presses Ctrl+Shift+J, types `y` and `1`. Then Ctrl+Shift+H. Then Ctrl+Shift+J again, waits a second, presses Enter, and approves on the card. | Ctrl+Shift+J brings the waiting session to the front with the card showing "Keys are held. Pause, then press Enter, or click the card." (`cockpit/ui/src/lib/sessions/chat/CardFrame.svelte:76`). `y` and `1` answer nothing: the card stays and there is no file. Ctrl+Shift+H brings back the other session. After the approval, `o2.txt` holds `hi`, the state returns to "Your turn", and "Next:" is gone. | |
| 15 | Presses "End" in the context strip and confirms. Clicks the session under the P2 folder and sends: `What word did you reply with first?`. | After End the session is listed under its folder as a past session. Sending resumes the same session: no second row appears, the earlier turns are above, and the reply is "ready". | |
| 16 | "New session", folder P2, "Terminal", Start. Types `echo O2` and Enter. Presses Ctrl+Shift+\\. | The shell prints `O2`. The split shows two groups, each readable. | |

### C. Close, tray and quit (about 8 min)

| # | The person does | Pass criterion | Result |
|---|---|---|---|
| 17 | Closes the window with its X. Hovers the tray icon, right-clicks it, then clicks the icon. | The window hides and a Vantage icon is in the tray (possibly behind the ^). Its tooltip reads "Vantage — 1 live session" (the step-16 terminal; an idle chat does not count, `cockpit/ui/src-tauri/src/tray.rs:97-103`). The menu has "Nothing waiting for you", "Show Vantage" and "Quit (ends 1 live session)". The click brings the window back with `O2` still in the terminal. | |
| 18 | Closes the window again, then starts Vantage (daily) from the Start menu. | The hidden window comes back. No second window opens and there is at most one tray icon. | |
| 19 | Closes the window, chooses "Quit (ends 1 live session)" in the tray menu. Then starts Vantage (daily) again. | Within 10 s no Vantage process is left in Task Manager, nor a `pwsh`, `conhost`, `claude` or `node` started by it; the P4 session is unaffected. After the restart: the P2 folder is still pinned, the colour set from step 9 is kept, the graph pane keeps its width, and the step-11 session is listed as a past session. The person then sets the colours back. | |
| 20 | With nothing live in the app, closes the window. | The app exits within 5 s: no tray icon and no Vantage process left. | |

### D. Installed build (optional; see question 2)

| # | The person does | Pass criterion | Result |
|---|---|---|---|
| 21 | With the daily copy quit, runs the NSIS installer built from `a3b82f8` (`npm run bundle` in `cockpit/ui`), starts Vantage from the Start menu, then uninstalls it. | Windows warns of an unknown publisher (expected: unsigned). It installs, the Start menu has "Vantage", the app opens on the Sessions view with the owner's sessions, and the uninstall leaves the settings in place (the daily copy shares them). | |

### Later: macOS and Linux

Not part of this run. The same steps apply, with Cmd for Ctrl on macOS, and on Linux the "Quit Vantage?"
question in place of the tray in steps 17 to 19 (quickstart §6). The app has not been opened on either.

### Not covered by these steps

Claude sessions shown as terminals (Settings, "Show Claude sessions as": Terminal), so held keys inside a
terminal; three groups of tabs; the Changes view's diff; notifications. Each can be added if the owner wants
them in this run.

## Questions for the owner

1. **Which build is watched?** Recommended: the daily copy rebuilt from `a3b82f8` (P1), because it is the build
   in use. The alternative is the test copy under `com.vantage.chattest` on the visible desktop, which keeps
   the run's folder and colour changes out of the owner's own settings.
2. **The installed build (step 21): in this run, or with the first signed release?** Recommended: in this run
   as the last, optional step, since the Smoke row asks for it and an unsigned warning is expected.
3. **Resuming a real session (step 15): the scratch session, or an older session of a real project?**
   Recommended: the scratch session; it shows the same path without adding a turn to real work.
4. **The README screenshot (#59): during this run?** Recommended: not in this run; the explorer shows real
   session titles, so a README picture needs a staged set of sessions.
5. **What counts as passed?** Recommended: every step passes. A failed step gets a defect and a fix, and then
   only the steps it touches are re-run, against these criteria unchanged.
6. **Spend.** Steps 12 to 15 send four short messages on the owner's plan. Recommended: accept.
