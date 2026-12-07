# O2b on Windows: the checklist for the installed build

- **Date:** 2026-12-06. **Build:** `main` at `160fe7e`, release build, NSIS installer. Roadmap §O1 and §O2.
- **Status:** proposed. The steps condense the watched-run steps of [o2-watched-run.md](o2-watched-run.md)
  for a person working alone on the installed build; the owner decides whether they are the right bar
  (questions at the end).
- **Time:** about 15 minutes, most of it waiting for the agent in steps 9 to 16.

## Known defect before you start

**The installer ships no `agent-host` folder**, so the installed build cannot run a chat. An agent saw it on
the hidden desktop: sending the first message shows "Could not resume: The chat helper could not start: the
agent helper is not built: `<install folder>\agent-host\dist\main.js`", and the app then opens Claude Code in
a terminal tab at its folder-trust question instead. Cause: `cockpit/ui/src-tauri/tauri.conf.json` has no
`bundle.resources`, and a release build looks only beside its exe (`cockpit/ui/src-tauri/src/agent_host/mod.rs:307-322`).
This is the `GAP-132` pattern ([PLAN.md](PLAN.md)).

Step 2 works around it with a ready folder (built from the same commit, SDK 0.3.336), so the chat steps can
still be watched today. Skip step 2 to see the defect yourself; steps 9 to 16 are then Blocked.

## Install and uninstall

**Installer:** `E:\MajorProjects\INFRASTRUCTURE\vantage-wt\.cargo-target-o2b\release\bundle\nsis\Vantage_0.1.0_x64-setup.exe`
(unsigned, built on this machine).

It installs to `%LOCALAPPDATA%\Vantage` (exe `app.exe`), **replacing the Vantage 0.1.0 already installed
there** (2026-12-03). It leaves `%LOCALAPPDATA%\Vantage-daily` alone, but it uses the real identifier
(`com.command-center.fleet`), so **it reads and writes the daily copy's settings and data.**

**Before step 1 (not timed):**

- Quit **Vantage (daily)**: tray icon, Quit. Task Manager shows no `Vantage.exe`. Keep it quit until step 27:
  while it runs, starting the installed build only brings the daily window forward.
- In an ordinary terminal outside the app, start `claude` in any folder and leave it open, sending nothing
  (for step 4).
- Scratch folder for steps 7 to 23, ready: `%TEMP%\vantage-lanes\o2b-prep\o2-scratch` (git, one commit).

**Uninstall (step 26):** Windows Settings, Apps, Installed apps, **Vantage**, `...`, Uninstall. **Leave
"Delete the application data" unticked**: ticked, it deletes the daily copy's settings too. Then delete
`%LOCALAPPDATA%\Vantage` if it is still there (the copied `agent-host` is not the uninstaller's).

## Steps

**Pre-checked:** what an agent already saw on 2026-12-06 on a hidden desktop, running the same commit as a
release build under the test identifier `com.vantage.chattest` (not installed; no tray, no notifications).
**Person:** only you can check it. Fill in **Result**; if a step fails because an earlier one did, write
Blocked.

### A. Install, launch and look

| # | Do | Expect | Pre-checked | Result | Notes |
|---|---|---|---|---|---|
| 1 | Run the installer. If it says "Vantage 0.1.0 is already installed", choose "Add/Reinstall components". If it says "Vantage is running", click Cancel: an agent's test copy (also `app.exe`) is open; retry in a minute. | It installs; the Start menu has **Vantage**. (An unknown-publisher warning may or may not show: the file was built here and carries no download mark.) | Person | ☐ Pass ☐ Fail | |
| 2 | Copy the folder `%TEMP%\vantage-lanes\o2b-prep\agent-host` into `%LOCALAPPDATA%\Vantage\`. | `%LOCALAPPDATA%\Vantage\agent-host\dist\main.js` exists. | Person | ☐ Done ☐ Skipped | |
| 3 | Start **Vantage** from the Start menu. | Within 10 s one window titled "Vantage" on the Sessions view: top bar, explorer, status bar, Settings gear. No banner containing "Could not". No console window. | Title, Sessions view, no "Could not": seen | ☐ Pass ☐ Fail | |
| 4 | Look at the explorer for 5 s. | The count beside "Folders" is above 0; your pinned folders are at the top. The outside `claude` is under "Waiting on you", "Running" or "Idle", marked "in another window". Rows show `Nm left`, `M:SS left` or `cold … ago`. No "Can't read sessions". | All but your pinned folders and your outside `claude`: seen | ☐ Pass ☐ Fail | |
| 5 | Click once on a past session under a folder. | A tab opens with its name in italics. The strip reads "Past session". Nothing new under "Running"; Task Manager shows no new `claude`. | Strip, no new row or process: seen. Italics: **not** seen (test profile) | ☐ Pass ☐ Fail | |
| 6 | Open Settings (gear), choose another colour set; leave it chosen. | Settings lists launch profiles, Appearance, Notifications, Holding keys, Keyboard and "Changes are saved automatically.". The whole window recolours at once. | Seen | ☐ Pass ☐ Fail | |
| 7 | Back on Sessions, press "Add folder" beside "Folders" and choose the scratch folder. | The Windows folder dialog opens. The scratch folder is pinned at the top of Folders with "No sessions here yet." | Person | ☐ Pass ☐ Fail | |

### B. A live agent

| # | Do | Expect | Pre-checked | Result | Notes |
|---|---|---|---|---|---|
| 8 | "New session", scratch folder, "Claude Code", Start. | A chat tab with "Nothing said yet" and the composer. The explorer lists it under "Idle" as "ready, nothing asked yet". Nothing is sent. | Seen | ☐ Pass ☐ Fail | |
| 9 | Send: `Reply with the single word: ready` | Within 60 s "Working" turns into "Your turn" and the summary is "ready". The row shows a cache time; a minute later it is lower. | **Fails without step 2** (seen) | ☐ Pass ☐ Fail | |
| 10 | Set the composer's "Permission mode" chip to "Ask". Send `Create a file named o2.txt containing the word hi`, then at once click another program's window and wait. | Within 60 s a Windows notification "o2-scratch is waiting for you" appears and Vantage's taskbar button flashes. (If Windows asks whether Vantage may notify, allow it and note that it asked.) | Person | ☐ Pass ☐ Fail | |
| 11 | Click Vantage's taskbar button. | Flashing stops. An approval card is in the chat; the session is under "Waiting on you"; the status bar shows "Next:" with "1 of 1". `o2.txt` does not exist yet. | Person | ☐ Pass ☐ Fail | |
| 12 | Click another tab, press Ctrl+Shift+J, type `y` and `1`. | The waiting session comes to the front; its card says "Keys are held. Pause, then press Enter, or click the card." `y` and `1` answer nothing: no file. | Person | ☐ Pass ☐ Fail | |
| 13 | Press Ctrl+Shift+H. | The other session is back in front. | Person | ☐ Pass ☐ Fail | |
| 14 | Press Ctrl+Shift+J, wait a second, approve on the card. | `o2.txt` holds `hi`; the state is "Your turn"; "Next:" is gone. | Person | ☐ Pass ☐ Fail | |
| 15 | Press "End" in the strip and confirm. | The session is listed under the scratch folder as a past session. | Person | ☐ Pass ☐ Fail | |
| 16 | Click that past session and send: `What word did you reply with first?` | It resumes the same session: no second row, earlier turns above, the reply is "ready". | Person | ☐ Pass ☐ Fail | |
| 17 | "New session", scratch folder, "Terminal", Start. Type `echo O2` and Enter. | A terminal tab prints `O2`. | Seen | ☐ Pass ☐ Fail | |

### C. Close, tray, quit, uninstall

| # | Do | Expect | Pre-checked | Result | Notes |
|---|---|---|---|---|---|
| 18 | Close the window with its X. | The window hides; a Vantage icon is in the tray (maybe behind the ^). No question is asked. | Person | ☐ Pass ☐ Fail | |
| 19 | Hover the tray icon, then right-click it. | Tooltip "Vantage — 1 live session". Menu: "Nothing waiting for you", "Show Vantage", "Quit (ends 1 live session)". | Person | ☐ Pass ☐ Fail | |
| 20 | Click the tray icon. | The window is back; the terminal still shows `O2`. | Person | ☐ Pass ☐ Fail | |
| 21 | Close the window again, then start **Vantage** from the Start menu. | The hidden window comes back. No second window; one tray icon. | Person (agent's try inconclusive, see below) | ☐ Pass ☐ Fail | |
| 22 | Close the window; tray menu, "Quit (ends 1 live session)". | Within 10 s Task Manager shows no `app.exe`, nor a `pwsh`, `conhost`, `claude` or `node` it started. The outside `claude` is unaffected. | Person | ☐ Pass ☐ Fail | |
| 23 | Start **Vantage** from the Start menu. | The scratch folder is still pinned, the step-6 colour set is kept, and the step-8 session is listed as a past session. | Person | ☐ Pass ☐ Fail | |
| 24 | Scratch folder: "More actions", "Unpin folder", then "More actions", "Hide folder". In Settings choose your own colour set again. | The scratch folder is gone from Folders; the colours are your own. | Person | ☐ Pass ☐ Fail | |
| 25 | With nothing live, close the window. | The app exits within 5 s: no tray icon, no `app.exe`. | Person | ☐ Pass ☐ Fail | |
| 26 | Uninstall (top of this page), "Delete the application data" **unticked**. | Vantage leaves the Start menu and Installed apps. | Person | ☐ Pass ☐ Fail | |
| 27 | Start **Vantage (daily)**. | It opens with your folders and colours unchanged. | Person | ☐ Pass ☐ Fail | |

**O1 coverage.** One window, running sessions above folders: 3, 4. Cache status: 4, 9. Session status in and
outside the app: 4, 9, 11. Folders persist: 7, 23. Hosted sessions, close hides to the tray, resume in one
action: 16, 18 to 22. Local, no account: 3 (no sign-in asked). Launch profiles: 6, 8, 17. IDE-like
interface, two views only: 3, 6. **Gaps listed in o2-watched-run.md:** a person seeing the window (all); tray
icon and menu 18 to 20; folder picker 7; live agent, its state and cache changing, an approval 8 to 14;
notification and flashing 10, 11; Next, Return and held keys 11 to 14; quitting with live sessions from the
tray 22; installed build 1, 26.

**Agent notes from the hidden-desktop run.** The test profile opened past sessions as ordinary tabs, so the
italics of step 5 were not seen. A second start of the test build stayed running for 20 s on the hidden
desktop instead of handing over to the first and exiting (the 2026-12-06 scripted run saw it exit on a debug
build); this may be the hidden desktop, so step 21 is left to you.

## Not repeated here

Covered by the scripted run on `a3b82f8` ([o2-watched-run.md](o2-watched-run.md), phases 5 to 8) and not
part of O1: the graph pane, Go to (Ctrl+K), Commands (Ctrl+Shift+P), History (Ctrl+Shift+Y), split groups.

## Questions for the owner

1. **Work around the missing `agent-host` (step 2)?** Recommended: yes, so today's run still covers the live
   agent; the defect itself is recorded above and needs a fix (bundle `agent-host` as a resource, which per
   the note in `.github/workflows/ci.yml` means upgrading the Tauri crates or pinning Rust first).
2. **Install over the existing install?** Step 1 replaces the 2026-12-03 install in `%LOCALAPPDATA%\Vantage`;
   neither it nor step 26 touches the daily copy's program folder, but both share its settings.
   Recommended: go ahead. The alternative, an installer under a separate identifier, cannot touch the daily
   settings but no longer tests the build that ships.
3. **Keep the installed build after the run?** Recommended: uninstall (step 26); the daily copy is the one in use.
4. **What counts as passed?** Recommended, as in o2-watched-run.md: every step passes; a failure gets a defect
   and a fix, then only the steps it touches are re-run against these criteria unchanged.
5. **Spend.** Three short messages on your plan (steps 9, 10 and 16). Recommended: accept.
