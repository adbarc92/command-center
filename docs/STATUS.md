---
stage: Build
readiness: "session organizer only; first build and the Workbench design are on a branch, reviewed by automated passes; CI passed on Linux, macOS and Windows for the commit before the design; not operated by a person, not merged"
updated: "2026-11-30"
name: "Command Center"
base_branch: "main"
test_cmd: "cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml"
---

# Command Center — Status

_Canonical, living status. The **State summary** below is rewritten in place each session; the
**Session log** is appended newest-first. Supersedes the scattered `docs/handoff/*` snapshots (those
are frozen history). The front-matter above was read by the Projects board, which was removed on
2026-11-29; nothing in this repository reads it now._

## State summary

**Now (2026-12-03): making the app (renamed Vantage) the daily driver for Claude Code, then a
concerted test.** Brief: [`handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md`](handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md).
Gemini support is postponed.

**Next (2026-12-03): O2, the watched smoke run on Windows** — brief:
[`handoffs/2026-12-03-o2-windows-smoke.md`](handoffs/2026-12-03-o2-windows-smoke.md).

**Update (2026-12-02).** PR #100 is **merged** to `main` (`e921450`, 2026-11-30); text below that
calls it a draft or unmerged is out of date. Two new features are in design with the owner, not yet
written up or built: **resuming from handoffs** (first), and **a chat view drawn by the app through
adapters** (second), which reverses the vision's terminal-only decision. The writer side of the
first (handoff status front matter, `repo-state handoff claim|close`) is built in claude-kit
[#50](https://github.com/adbarc92/claudekit/pull/50), open for review; the remaining design here is
the app side only. This repo's three wikilinks are fixed in
[#103](https://github.com/adbarc92/command-center/pull/103), open. NEXUS is now the private docs
vault (ADR 0007, [nexus#69](https://github.com/adbarc92/nexus/pull/69)). Brief:
[`handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md`](handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md).

**TL;DR (2026-11-30).** **The Command Center is only a session organizer:** a lightweight, free,
single-window desktop app that organises coding-agent sessions across many project folders, with
Claude Code as the first and primary agent. A *session* is one conversation with a coding agent,
together with its saved history. On 2026-11-29 the owner decided to remove three parts of the earlier
product from this repository: the **fleet engine** (`fleetd`, `fleet-core` and the harness protocol
crates), extracted with its history to its own private repository; the **Projects board**; and the
**plugin runtime** (app plugins and view plugins). None of them serves the product's requirements, and
orchestration belongs to a separate, private orchestration project by the same owner (called *the
orchestrator* here). If fleet units (the engine's supervised runs) are ever shown here again, they come
through the external-source contract (roadmap O5), with the adapter on the other side.
`plugins/session-state/` (a Claude Code plugin) and `tools/` stay. The vision is in
[`command-center-vision.md`](command-center-vision.md) and the plan in [`ROADMAP.md`](ROADMAP.md).

**The first build, with its new interface design, is on `feat/session-organizer`.** It is built, and the
removal is complete on the same branch. The design pass (roadmap D) is done: on 2026-11-30 the owner
chose the design called *Workbench*, with three behaviours (listed below), and it is merged into the
branch (`4e7883e`). Three independent automated verifiers reported 31 defects. After the
repairs an independent recheck found 30 of them fixed and one partly (folder names are still cut on some
rows), and ten new problems, none high; seven of those are fixed in `def858a`. CI passed on 2026-11-30 for `9d768a9`, the commit before the design was merged: it builds
the app on Windows, macOS and Linux and runs the lint, type and test jobs on Linux.

On 2026-11-30 a script ran the packaged app with the new design on Windows: it opened a past
session, used a plain terminal, reloaded, split, searched history and closed to the tray. No
person has operated the new design, and no agent session has run in it.

**No person has operated the app. No interactive agent session has run inside it. The app has not been run
on macOS or Linux** (there CI builds it, and on Linux runs the tests). Nothing is merged to `main` or
released; `main` still holds an earlier and different application. A draft pull request (#100) is open.
**The next step is the watched run on Windows (O2).**

**What the first build (roadmap O1), with the Workbench design (D), contains:**

- the shell: a top bar, the view in front and a status bar, with two views, Sessions and Settings
  ("Launch profiles", "Appearance", "Holding keys", "Keyboard"). It replaces the "tactical HUD" and the
  first build's own layout;
- the Sessions view: the *explorer*, with what is running under "Waiting on you", "Running" and "Idle"
  above the folders with their past sessions; tabs in up to three groups; over each terminal or transcript
  one line with the session's state, the time its cache has left and its actions; details in a panel that
  opens from that line; a switcher (one field that goes to any session, folder or command); History over
  all past sessions;
- the three behaviours the owner chose: **Next** walks every session that waits on the operator; **Return**
  goes back to where the walk began in one press; and after a **keyboard jump** into a session hosted here
  whose agent reports that it waits for an answer, keys are held (counted and dropped) until a pause and
  Enter, or a click. The setting "Holding keys" widens that to any terminal or turns it off;
- the Rust backend: a session index over `~/.claude/projects`, a terminal host, config persistence, a
  native folder picker, close-to-tray (on Linux, and where no tray icon can be shown, a close with live
  sessions asks), a second launch that brings the running window back, and opening web links in the
  external browser. A failed settings read shows a banner with "Retry", and nothing is saved until a read
  succeeds.

The development path is `cd cockpit/ui && npm ci && npm run desktop`, with no sidecar step (a *sidecar*
was the engine's daemon binary, bundled with the app).

The requirements this build was written to are listed under O1 in [`ROADMAP.md`](ROADMAP.md), with
which of them an automated run exercised. Session status (working, waiting on the operator, idle) comes
from the record Claude Code keeps for each of its running processes (`~/.claude/sessions/*.json`, an
undocumented format), for sessions in the app and outside it. Where there is none it is a heuristic read
from the transcript, and "waiting" is then shown only for sessions the app hosts. The cache time is an
estimate.

The interface-to-backend contract for this build is `cockpit/ui/src/lib/sessions/types.ts`. **Known
limit of the design:** hosted sessions belong to the app's process, so quitting or updating the app
ends them until the session daemon (roadmap O4) exists. **Known limit of the first build, found on
2026-11-29:** sessions deleted from disk stay listed until the app restarts. (Terminal output could also
appear twice when a reloaded window re-attached. That is fixed: the contract now carries byte offsets,
`offset` and `endOffset` in `types.ts`.)

**Build order (set 2026-11-29; supersedes the 2026-07-16 order).**
1. The first build (O1) — built; not yet operated by a person.
2. A UI design pass (D) — done on 2026-11-30 on the branch; the owner chose Workbench.
3. Hardening and a watched smoke run (O2) — next: Windows, then macOS and Linux.
4. Notifications when a session needs the operator (C8) and a plan-usage panel (C7).
5. A session daemon (O4), so sessions survive the app exiting or updating.
6. The external-source contract (O5).
7. More session sources and launch profiles for other agent tools (O6); Antigravity is the first
   named candidate.
8. Remote Control (R).

Roadmap decision **P5** ("engine or environment?") is **resolved: environment**. The engine's roadmap
sections, including the work parked earlier on 2026-11-29, moved with the engine.

**Checked on 2026-11-30.** Nothing in it was watched by a person.
- CI passed for `9d768a9` (the push and the pull request run), the commit before the design was merged.
  Its jobs: `fmt + clippy`, `svelte-check + tsc`, `vitest (cockpit/ui)` and `cargo test (workspace)` on
  Linux, and a Tauri build on Windows, macOS and Linux. CI runs no tests on Windows or macOS.
- The Workbench design was reviewed by three independent automated verifiers; their 31 findings have been
  addressed (`70e3caf`). This records the review; it is not a run of the app.

**Checked on 2026-11-29, after the removal and the first round of review fixes, so before the later fixes
and the design.** Nothing in it was watched by a person.
- On Windows, with Rust 1.100.1 (stable on that day): `cargo fmt`, `cargo test`, `npm run check`,
  `npm test` and `tauri build` pass; the build produces the MSI and NSIS installers, which nobody has
  installed. The interface checks also pass on Node 20, the version CI uses. `cargo clippy -D warnings`
  passes with Rust 1.93.1 but not with 1.100.1, which reports `needless_bool` in `pty/resolve.rs`, in code
  that only a non-Unix build compiles. (That code has been rewritten since; a Clippy run on Windows
  with 1.100.1 is not recorded after it.)
- On Linux, with Rust 1.100.1: `cargo fmt` and `cargo clippy -D warnings` pass, which is what CI's lint
  job runs. The system libraries were stubbed, so this is type-checking only, not a link.
- A script drove the packaged app on Windows 11 (the release executable with its built interface, not an
  installer). It listed real local sessions, opened a transcript, ran a command in a plain terminal and
  closed the window. It started no agent.
- On Linux: `cargo test` and `npm test` pass. The app was not opened.
- At the time of that record CI had not run on this branch. It has since: see 2026-11-30 above.

**Earlier record, 2026-11-29, before the removal, against `feat/session-organizer` at `7015609` plus
uncommitted work.** Kept as it was written, so it names parts that are gone; the block above supersedes
it. Everything in it was run on Windows. Nothing in it was watched by a person.

_Automated checks, all passing:_
- `cargo fmt`, `cargo clippy -D warnings` and `cargo test` for both cargo workspaces. Root workspace:
  167 tests pass, 3 ignored (live tests). App crate `cockpit/ui/src-tauri`: 112 pass, 2 ignored.
- The harness conformance run.
- `npm run check` (svelte-check and tsc): 0 errors.
- `npm test`: 522 tests in 40 files.
- A production `vite build`.

_An automated smoke run of the real debug app on Windows 11._ A script drove the app through the
WebView2 DevTools port: the real interface, the real backend and the owner's real local session data,
with no person watching the window. What it showed:
- The app started with no fleet daemon and no Docker.
- The session index read a store of a few thousand sessions in well over a hundred folders, in about 1.5–2.3 s for
  the first scan and under 0.1 s afterwards. The sidebar grouped them by project and showed cache
  readouts such as `59m` and `cold`.
- Opening a past session showed its transcript (the last 399 entries) with a Resume action, and the
  inspector showed its status and cache time.
- The Projects, Fleet (off state) and Settings views rendered.
- A plain terminal was started from the "New session" dialog. A command typed into it produced its
  output both in the backend's buffer and on screen.
- With that terminal live, a window close request hid the window and left the app and the terminal
  running.
- After the terminal was ended, a close request exited the app, leaving no child processes.

_A separate backend-only run, earlier the same day:_
- `fleetd_start` called twice starts exactly one daemon, which is gone after exit.
- The folder picker opens and returns null on cancel.
- The config file round-trips and keeps unknown fields.
- `claude --version` runs through the terminal host via its npm `.cmd` shim.

_Checked earlier the same day, before the build existed; these concern the engine and the
repository:_
- `cargo build -p fleetd --bin serve` succeeds, and `node scripts/demo-restart-recovery.mjs` prints
  `PASS` with a 26-event history surviving a hard kill.
- A demo mission posted to `POST /missions` reaches `phase: done`. Its reported `cost` is `0.09`, a
  scripted figure, not real spend.
- Branch protection on `main` required **two** checks, `cargo test (workspace)` and
  `harness conformance`. _Changed later the same day: `cargo test (workspace)` is now the only required
  check, and its job must keep that name._
- No pull request was open on GitHub. No tag existed.

**NOT verified:**
- **The new design in the packaged app.** See the sentence on it at the top of this summary. The scripted
  run of 2026-11-29 drove the earlier layout.
- **CI on a commit that contains the design** is not recorded here.
- **No person has operated the app.** The watched smoke run (roadmap O2, the **Smoke** row of the
  human-gated table) is still to do, on Windows first.
- **macOS.** CI builds the app and its bundles there. The app has not been opened, and no tests have run.
- **Linux beyond CI.** CI runs the tests and builds the bundles there. The app has not been opened.
- **An interactive agent session inside the app.** Only `claude --version` and plain terminals have run.
  Starting a new agent session, resuming a real one, and the status and cache indicators changing while
  an agent works are unproven in the real app; they are covered by unit tests with fakes and by the mock
  in a browser.
- **An installed build**, as opposed to the release executable.
- **The tray icon and its menu.** The window hides and the process survives, but nobody has clicked
  the icon or the menu.
- **The folder picker returning a chosen path; quitting with live sessions.**
- **The release workflow.** It has never run on a tag. Its signing steps were run locally against a
  throwaway certificate, and nothing was signed.
- **Claude Code's per-process records against a working agent.** Their format is undocumented, and the
  status the app derives from them has not been watched while an agent works.
- Session status is a heuristic where there is no such record, and the cache time is an estimate.
- **Nothing is merged or released.** `main` still holds an earlier and different application.

**Known gaps / blockers.**
- **Repository clean-up, pending under #52.** A clean-up of old repository content is not finished. It
  needs the owner's account and no agent can do it. The issue tracks it.
- **`GAP-132`**: the dev path is exercised and the path that ships is not. It came from five defects
  found by earlier smoke runs of the plugin runtime; the pattern is worth guarding against here.
- **Testing plan.** `docs/testing/PLAN.md` was last scanned on 2026-09-11. On 2026-11-29 the entries
  about removed code were retired from it. It has no entries for the session organizer's own code, so
  a new scan is due.
- **Launch gates (out-of-repo):** code-signing certs and one signed release run.
- **Release tagging is deliberately deferred** (decided 2026-08-09). `release.yml` fires on any `v*`
  tag; the signing secrets do not exist, so a tag would build unsigned bundles on all three systems and
  say so in a warning. The first release should be a signed one.

_The State summary written on or before 2026-09-11 described the engine, the board and the plugin
runtime. It was taken out on 2026-11-29 with them; the session log below and git history keep the
record._

**Next steps (rewritten 2026-11-30, after the design was merged into the branch).**
1. **Exercise the new design in the packaged app by script,** on Windows, and correct the sentence about
   it in this file, `README.md`, `cockpit/ui/README.md`, `ROADMAP.md`, `quickstart.md` and `state.md`.
2. **Run the watched smoke (O2)** on an installed build: Windows first, then macOS and Linux. It must
   cover what the scripted run did not: an interactive Claude Code session started and resumed in the
   app, the status and cache indicators changing while the agent works, Next, Return and held keys with
   a session that is waiting, the tray icon and its menu, the folder picker returning a chosen path, and
   quitting with live sessions. Take the README screenshot (#59) of the new interface during it.
3. **Finish draft pull request #100** for `feat/session-organizer`, with CI passing on the design.
4. **Make an accuracy pass over the status text** after each of steps 1 to 3: "Features and status" in
   `README.md`, the top of this summary, and O1 in `ROADMAP.md`.
5. **Owner: the GitHub issues.** #72–#74 and #81–#95 were transferred to the engine's private
   repository on 2026-11-29. **#55** (Local-Tracker Phase 2 dispatch) and **#61** (the plugin loading
   model), which belong to removed features, were closed as not planned on 2026-11-30. **#57**
   (Remote Control) still says it waits on Phase-2 auth, which is no longer a prerequisite.
6. **Owner: #52**, the pending repository clean-up.
7. **Re-scan the testing plan** for the session organizer's own code.

_Also open: **#54** (retire the spike branches/worktrees; not re-checked), **#56** (design overhaul;
item D in the roadmap, done on the branch, may answer it), **#58** (signing certs, then the first signed release)._

## Session log

### 2026-12-03 — Finish features, close VS Code gaps, concerted test (in progress)

Pushed #102 with the dead-window fix. Started the Vantage rename, resume-from-handoffs and a VS Code
gap audit as one workflow (`wf_517b7c2b-ae7`). Gemini postponed in favour of cross-provider work
later. Brief: [`handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md`](handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md).

### 2026-12-02 (later) — Resume design paused for a documentation overhaul run from NEXUS

Settled: a picked-up handoff stays listed until it closes. The owner then asked for research on
Obsidian vaults / LLM wikis as a context router; the report (NEXUS, "Build one router, not one
vault") was accepted, and the overhaul handed to an agent working in NEXUS (branch
`docs/doc-router-overhaul`). By session end it had opened claude-kit #49 (graph.mjs + cross-machine
map), #50 (handoff front matter, claim/close), #51 (clone/pull NEXUS at session start; draft,
stacked on #49), command-center #103 and NEXUS #69 (draft) — all CI green, none merged or installed.
Merge order and remaining steps: NEXUS brief `docs/handoffs/2026-12-02-doc-router-overhaul.md`.
Owner rulings: NEXUS is the private vault; agents manage the library's shape via PRs. A throwaway
spike vault was built at `D:\AppLibraries\Obsidian\AgentWiki`. Handoff:
[`handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md`](handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md).

### 2026-12-02 — Two new features opened for design: resume from handoffs, and a chat view

The owner decided to reverse the "terminal, not a chat view" decision (*"I want a prettier interface
to look at, which means adapters"*) and asked for a new feature: picking up any handoff that has
remaining work with a new agent. For that feature they chose to have handoffs mark their own status,
which means changing the handoff skill, `repo-state`, end-session and swarm-handoff. No design doc yet;
the conversation continues from
[`handoffs/09c43980-7d7a-466a-a870-864baef840d8.md`](handoffs/09c43980-7d7a-466a-a870-864baef840d8.md).
Measured the same day: about 10 VS Code windows use ~11.5 GB; this app's footprint is still unmeasured.

### 2026-11-30 — The design pass: the owner chose Workbench, and it is built

**Decision (the owner).** The *Workbench* design, with three behaviours: Next walks every session that is
waiting; Return goes back in one press; and after a keyboard jump into a session that is waiting, keys are
held until a pause and Enter, or a click. As built, keys are held by default only where the agent's own
record says that it waits for an answer; the setting "Holding keys" changes that. Roadmap item D is done,
and the watched run on Windows (O2) is next.

**Work.** The foundation (`dcb7da7`) was followed by four parallel lanes (the explorer, `a9f46b8`; the
groups, `b42d60f`; the switcher, Next and Return, History and New session, `6c68d77`; Settings, keys and
the light theme, `6f2945a`), joined in `f41b67d`. Three independent automated verifiers reviewed the
result. Their 31 findings have been addressed (`70e3caf`). The design is merged into
`feat/session-organizer` (`4e7883e`), followed by `df50fcb`.

**Earlier the same day** later rounds of review fixes went in (`c439b03`), then `9d768a9`. Among them:
session status now comes first from Claude Code's per-process records (`~/.claude/sessions/*.json`), and
from the transcript where there are none; a close on Linux with live sessions asks; a second launch brings
the running window back; a failed settings read shows a banner with "Retry".

**Verification.** CI passed for `9d768a9` on Linux, macOS and Windows; it does not contain the design. No
person has operated the app, no interactive agent session has run inside it, and it has not been run on
macOS or Linux. When this entry was written the new design had not been exercised in the packaged app.

**Documents.** The README, `cockpit/ui/README.md`, the quickstart (with a table of the keys), the vision,
the roadmap, the docs graph and this file were rewritten for the new interface, against the code.

### 2026-11-29 (night) — Review fixes merged into the branch; documents corrected

Independent automated reviews of the session organizer were run and their findings checked by separate
verifiers. The fixes for the first round are merged into `feat/session-organizer` (`071ac3c`, `168788f`,
`123db62`, `40dcc3f`): bounded transcript reads and validated metadata; locks kept off slow calls, every
child ended, and an unreadable config never overwritten; ordered terminal input and exact re-attachment;
and resume commands escaped per shell, with transcripts rendered off the main thread. A further round of
findings followed and is being worked through on the same branch.

In the documents: this summary, the README, the roadmap, the quickstart, the release guide, the docs
graph and the test register were corrected against the code. `release.yml` now signs Windows bundles
when its secrets are set, and builds macOS bundles unsigned, instead of failing, when they are not.
Older documents now use generic paths. The CI build job stays on stable Rust, with the condition for pinning
it again written in `ci.yml`.

### 2026-11-29 (later) — The fleet engine, the Projects board and the plugin runtime are removed

**The owner decided that the Command Center is only a session organizer.** This goes further than the
entry below, which kept the engine as an optional component and the board as a secondary view. Where
the two entries differ, this one is current. Three things are removed from this repository:

1. **The fleet engine** (`fleetd`, `fleet-core` and the harness protocol crates), extracted with its
   history to its own private repository.
2. **The Projects board.**
3. **The plugin runtime** (app plugins and view plugins).

**Why.** None of them serves the requirements: one window, free, lightweight, chats and sessions, cache
status, persistence, local, open to other agents. Orchestration belongs to the orchestrator. If fleet
units are ever shown here again, they come through the external-source contract, with the adapter on
the other side. `plugins/session-state/` and `tools/` stay.

**The next step is a UI design pass,** before further features (roadmap item D).

**GitHub, the same day, as reported by the owner's session:** issues #72–#74 and #81–#95 were
transferred to the engine's private repository; #55 and #61 are still open here and await the owner's
decision; `harness conformance` is no longer a required check on `main`, so `cargo test (workspace)` is
the only one.

**Documents.** Those that moved with the engine, and those that described only removed features, were
deleted from `docs/` and `spikes/`; git history keeps them. The README, quickstart, vision, roadmap,
testing plan, release guide, docs graph and this file were rewritten for the decision. Frozen handoffs
were kept; links in them to deleted files became plain text, with a note at the top of each.

**Verification.** None was done for this entry. The record under "Earlier record, 2026-11-29" predates
the removal and had to be re-run; the run made after it is under "Checked on 2026-11-29".

### 2026-11-29 — Direction change: the Command Center becomes a session organizer

**The owner decided eight things today.** They are recorded here as decisions. None is a result.

**1. What the Command Center is now.** A lightweight, free, single-window desktop app that organises
coding-agent sessions across many project folders. Claude Code is the first and primary agent. It is
a session board, not an IDE: a sidebar of sessions grouped by project, the selected session's
terminal in the centre, details at the side. It replaces having one VS Code window per project.

**2. Why.** Working on several projects means several editor windows. Closing an editor window or
panel ends the live session process. The Claude Code desktop app does not remember the starting
folder and shows no prompt-cache status. Other consolidating tools are paid or are not Claude-first.
Nothing shows, per session and at a glance, how long until the prompt cache goes cold.

**3. The requirements it is built to.** One window for sessions across all projects; per-session
prompt-cache status read from the transcript (a 5-minute or 1-hour lifetime, and the app reads
which); per-session status (working, waiting on the operator, idle); folders that persist; sessions
hosted by the app in terminals, so closing the window does not end them, with one-action resume of
any past session; local and private, reading `~/.claude` with no cloud service and no account;
configurable launch profiles for agent CLIs, plus a "session source" per tool whose history is read
(one exists, for Claude Code); and an IDE-style interface replacing the "tactical HUD".

**4. Division of responsibility with the orchestrator.** Orchestration — deciding what work runs, on
which agent or model, and verifying it — belongs to the orchestrator, a separate, private project by
the same owner. The Command Center does not orchestrate; it is the operator's window. The
orchestrator's work will appear here through an adapter that lives in the orchestrator. This
repository's side is a documented way for an external source to supply sessions and work items, which
is not designed yet (roadmap O5).

**5. The fleet engine becomes optional.** `fleetd`, `fleet-core` and the harness protocol crates stay
in the repository, tested, as an optional job runner. The engine is no longer the product's centre,
it is off by default, and no new engine features are planned here. The Fleet view and the Projects
board remain as secondary views. The planned engine work is **parked**, not deleted: the harness
supervisor track (SP-2a/b/c, SP-3, SP-4), the "factory" milestone plans, and the engine-side
competitive-gap items.

**6. Roadmap decision P5 is resolved: environment.**

**7. The build order locked on 2026-07-16 is superseded.** The new order: the first build; hardening
and a watched smoke run on Windows, then macOS and Linux; notifications and a plan-usage panel; a
session daemon; the external-source contract; more session sources and launch profiles (Antigravity
first, with no shared context between tools); Remote Control. A native chat renderer in place of
terminals was considered and not adopted for now.

**8. The membership test and North Star are restated.** A feature belongs if it helps the operator
run, see and resume agent sessions from one window, cheaply and locally.

**State of the work.** The first build was written on `feat/session-organizer` in parallel lanes
during this session. At the time of this entry the branch's committed history was still `main`'s
(`7015609`), with the new code uncommitted in the worktree. The build's automated checks pass on
Windows, and an automated smoke run of the real debug app passed on Windows 11; the figures are in
the State summary under "Earlier record, 2026-11-29". **No person has watched or operated the app, nothing
has built or run it on macOS or Linux, and nothing is committed, merged or released.**

**Documents rewritten this session:** `README.md`, `docs/command-center-vision.md`,
`docs/ROADMAP.md`, this file, a note at the top of `docs/design/current-state.md`, and the docs
graph (`ROUTER.md`, `index.md`, `state.md`). The earlier vision is summarised in the vision
document's History section; nothing shipped was removed from the roadmap.

**What was checked, and what was not.** The engine's restart-recovery demo and a demo mission were
run and behave as the README describes, apart from the demo cost figure (see the State summary). The
README no longer states a test count; the counts from this session's runs are in the State summary.
When the documents were rewritten the new build, the test suites and the app had not been run. They
were run later in the session, and "State of the work" above gives the result. This file's older
State summary paragraphs were marked, not re-audited.

**Found while rewriting, not fixed** (each is in Next steps): `docs/quickstart.md`,
`cockpit/ui/README.md` and `docs/design/claude-design-brief.md` still describe the fleet cockpit as
the product; the app's bundle still requires the fleet daemon binary although the daemon is now
optional; and issues #55 and #81–#94 track work that is now parked. _Later in the session
`docs/quickstart.md` and `cockpit/ui/README.md` were rewritten on the branch; Next steps has the
current list._

**Engine bug fixes are maintenance.** The owner confirmed on 2026-11-29 that the open engine bug
fixes (#72, #73, #74) are maintenance of the optional engine, not new engine features (roadmap
section E).

**Clean-up of the tree.** Names that do not belong in this repository were removed from the working tree
on this branch. A related one-time step awaits the owner's decision (the **History** row in the
roadmap's human-gated table).

### 2026-09-11 — Work audit: reconciled the records, root-caused the spend-cap race

**The records had drifted badly.** This file was last rewritten 2026-08-30, before **seven PRs
(#65–#71)** landed between 08-31 and 09-08. It still called the feedback integration "NOT started"
(it shipped), still listed "file D-3 as its own issue" as a next step (#68 fixed it), and still had
"**MERGE #49**" as next step 1 while asserting elsewhere that #49 was merged — with a Next-steps list
numbered 1–5 and then 4, 2, 3, 4, 5. `CLAUDE.md` still carried the `feat/plugin-runtime` pickup block
whose own last line says to delete it once the branch changes. `ROADMAP.md` still called P3/P4
unresolved spikes and carried a stale "verify CI billing" note. All three are corrected here.

**The spend-cap race is not a cap bug.** `concurrent_missions_cannot_both_breach_the_cap` failed CI on
`main` at `e1e8ab7`, in `cargo test (workspace)` — the only required check, so it could block any
merge. Instrumenting the admission check showed check+insert *is* one atomic critical section
(200/200 refusals, observed `21.00`). The test was racing the demo driver `create_mission` spawns:
once a unit reaches `done`, its `$5` reservation is replaced by `$0.09` of actual spend and the total
falls back under the ceiling. Seed `19.95` instead of `16` and the refusal holds either way. Filed
**#72**, fix pushed; the long-suspected `.ok()` is exonerated as the cause.

**Found, not fixed** (each now in Next steps): `fmt + clippy` is not a required check, so three PRs
merged past it while red; `parse_blockers` counts an absent marker as zero blockers; `create_mission`
discards `upsert_unit`'s error. **Cleaned:** three worktrees pointing at the repository's
pre-reorg path were pruned.

### 2026-08-30 — Built the feedback service's Worker here, then pivoted it out; removed the embargo guard

**Three PRs opened.** [#62](https://github.com/adbarc92/command-center/pull/62) removes the **embargo
guard** in full — hooks, script, CI job, denylist, README section — the embargo having been lifted
2026-08-29. It was five interlocking parts, and `embargo guard` was a *required status check* on
`main`, so deleting the CI job alone would have hung every PR forever on a check that no longer
reports; branch protection was updated in the same breath. Conflicts with `main` (PR #49 landed
mid-session) resolved in `af11995`.

[#63](https://github.com/adbarc92/command-center/pull/63) carries the **feedback service's spec and plan**. The
spec lost roughly half its mass across three rounds of adversarial critique: the entire crash-side
pipeline was deleted once it became clear it was **reimplementing Sentry** (whose native GitHub
integration already opens one issue per group), and fleet dispatch was cut because it would have
widened a credentialed agent's push target from one sandbox to every repo in the registry, for a
pipeline whose input is internet-authored text.

[#64](https://github.com/adbarc92/command-center/pull/64) built the **ingest Worker** — eleven TDD
tasks, each independently reviewed, plus a whole-branch review and a final fix wave. 82 tests, zero
runtime dependencies. That process found **six defects in the plan's own reference code**, including
a registry entry pointing at a repository slug that does not exist — `gh api` silently follows a
transfer redirect to the same repository under a GitHub organisation, and the primary PAT cannot write
to an org repo.

**Then the pivot.** The feedback service was never meant to live in this repo — the operator's earlier
"put it in Command Center" was about the *spec*, and it was extended to the implementation without
being put to them. The feedback service becomes its own app and repo; this repo keeps only the
`feedback` source adapter.
**#64 is to be closed, not merged.** Full extraction plan:
[`docs/handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md`](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).

**Pivot executed, same session.** Its own private repository was created
and seeded by `git subtree split` of the subdirectory, carrying all **17 commits** with
that subdirectory as the repo root. The extracted tree was verified *before* pushing — `npm ci` clean,
`npx vitest run` → **82 passed, 1 skipped**, `npm run check` → exit 0 — confirming every in-code path
was already relative to the subdirectory. Spec and plan followed as `docs/design.md` and `docs/plan.md`
(PR #1 in the new repository), with cross-links repaired and a **Defects found during execution** section added to
the plan so its six known-defective reference snippets cannot be rebuilt by anyone following it.

**The handoff's step 3 turned out to be a no-op.** It called for a `git rm -r` of the subdirectory on
a branch off `chore/remove-embargo-guard` and a revert of its `vitest` CI job. Neither existed there:
the subdirectory was only ever on #64's branch, and the CI job with it. Because #64 was closed rather than
merged, nothing entered this repo's history and there was nothing to strip. What *was* worth
salvaging were the two docs that existed only on that branch — the pivot handoff and this STATUS
entry — cherry-picked onto #62 before #64 closed. **#64 and #63 are both closed.**

Also surfaced, unrelated: an **intermittent race in fleetd's global spend cap** (see State summary).

### 2026-08-16 — Built the smoke skill, then it found the defect that would have shipped

Two halves. First, built and merged the **`driving-interactive-smoke-tests`** skill into `claude-kit`
(PR #22, merged). Then used it on this repo, where it immediately paid for itself.

**On building the skill — the finding that changed it.** The RED phase was run properly: 27
no-guidance control samples across 9 scenarios drawn from the run-2 corpus. **An earlier round of 8
controls was thrown away as invalid** — run as subagents inside this repo, they inherited a
`CLAUDE.md` stating the `docker ps -a` rule and a `MEMORY.md` stating "never infer a result". They
were open-book and all "passed". Re-run headless from a neutral directory, the controls **did not
reproduce the corpus failures**: result laundering, false passes, wrong instrument, jargon, missing
instrumentation and missing coverage analysis were all handled unaided at 3/3. So the draft's
discipline apparatus (iron law, rationalisation table, red flags) was **deleted** — it documented
behaviour the model already has. What shipped is the workflow shape plus the policy choices a model
cannot derive. One operator decision was reversed by the evidence: the operator-vs-instrument rule
became "re-read the criterion, NOT RUN only if it can't discriminate."

**On the smoke itself — 9 PASS / 2 BLOCKED / 2 NOT RUN / 0 FAIL.** Details in
`spikes/SPIKE-RESULTS.md` → "Smoke run 3". What matters here is what the *method* caught:

- **D-8 was found in preflight, before the operator touched the keyboard.** `tauri.conf.json` had no
  `bundle.resources` key, so every packaged build shipped `icon.ico` and nothing else — **no shipped
  build could load any view-plugin.** The branch's headline feature was broken on the only path that
  ships, and it would have shipped. Found by deriving criteria from source rather than trusting the
  checklist. Fixed, pinned by `tests/packaged_plugin_root.rs`.
- **The stale-artifact catch.** The packaged exe on disk was dated **2026-07-23** and predated every
  run-2 fix. Running Part 2 against it would have measured a three-week-old build and proved nothing.
- **A false D-5 was nearly filed.** The operator reported the pane "empty, no error, no spinner" —
  D-5's exact signature. The instrument contradicted it: containers were 9–15 s old and the gates had
  not passed. On re-run the app rendered. **D-5 did not reproduce**; recording the first report would
  have filed a defect against working code.
- **An unobserved item was scored by instrument, not impression.** For 2.5 the operator said *"I'm
  not sure, I looked away."* That is not a pass. The 1 Hz trace — **632 samples, zero unresponsive
  across a 0→10 container ramp** — is what scored it.

**Fixes landed:** D-7 (`c16356a`), D-8 (`c16356a`), D-2 (`f275c44`), plus `05c95ca`. All test-first
with a real red→green. **D-4 re-verified packaged** (0.23 s cold, 5.27 s with 10 containers).

**Three mistakes of mine worth recording,** because each was caught by checking evidence against the
claim rather than by being careful:
1. The contaminated RED controls above — nearly a false GREEN on the skill's own evidence.
2. I stated WebSocket seeding would surface units in the cockpit. **Wrong** — `store.reconnect()`
   calls `listUnits()` (HTTP, CORS-blocked) *before* opening any per-unit stream, so D-3 blocks
   discovery entirely.
3. I shipped a **flaky test** — the D-7 guard waited on `setTimeout(0)` for async `MessagePort`
   delivery (1 failure in 3 runs). Rewritten to wait on the condition; 8/8 clean. A ratchet that
   flakes is a ratchet that gets deleted.

**And one factual correction now propagated everywhere:** I wrote "nothing in CI bundles the app."
**False** — `ci.yml:311` runs `tauri build` on three OSes. The true gap is that nothing looks *inside*
the bundle, which is how D-8 passed a *successful* build. That correction is the substance of the new
**`GAP-132`**, and it makes the fix cheap rather than architectural.

**Docs reconciled this session:** `docs/testing/PLAN.md` (§1 Reconciliation, struck-through rows,
`GAP-132`, `next_id` → 133), this file, and the `CLAUDE.md` pickup block. Confirmed *not* problems:
`.embargo-guard.local.json` **is** gitignored (`.gitignore:35`), and **PR #50 is merged**.

**#49 is READY FOR REVIEW, `CLEAN`, 18/18 checks green. It needs a merge decision, not more work.**

### 2026-08-15 (later) — Smoke run 2: `db74a47` confirmed, four hidden defects found

Ran Part 1 of the PR #49 interactive smoke, operator-driven with a checkpoint per item.
**Branch `feat/plugin-runtime`, HEAD `44ee6ad`.** Nine of eleven items had never been executed.

- **The pivotal result is a PASS, and it is measured, not judged.** `db74a47` holds: sampling
  `Process.Responding` at 1 Hz gave **1,127 samples with zero unresponsive**, across a full
  `compose build`, a failed `up`, and a clean 0→3→10 container ramp. The workload that froze the
  window in run 1 no longer does.
- **Four defects that every automated gate had passed.** **D-1**: view-plugins could not load on
  Windows *at all* — `pluginSrc` emitted `ccplugin://localhost/…`, an external protocol a sandboxed
  iframe refuses to navigate to; the unit test asserted the broken string as correct. Fixed
  (`55b0a5b`), verified cold-start. **D-4**: the app never exited — an infinite `prevent_exit` /
  `exit(0)` loop burning a full core (309 s of CPU). Fixed (`2ab1b49`), verified in a watched window
  (exits in ~1 s, 0.19 s CPU). **D-2**: capability negotiation is dead code — every plugin gets every
  host capability. **D-7**: view-plugins receive no state at all (`DataCloneError` on Svelte 5
  `$state` proxies). D-2 and D-7 remain open.
- **1.9b is answered after three carry-forwards.** A real shutdown defect, not a `tauri dev`
  artifact: `cargo` was blocked *on* the app, and a hot spin loop is not supervision. `0d05f55`'s
  idempotency fix had made it worse while appearing to eliminate it.
- **Two of the handoff's premises were wrong.** Prebuilt images do **not** skip `compose build`; and
  Gate 5's "`docker ps` empty" criterion cannot see the `Created` residue that run 1 left, which is
  exactly what broke run 2's first launch.
- **Three items are BLOCKED, not failed** (1.2, 1.4a, 1.7) behind **D-3**: fleetd serves no CORS
  headers, so no browser `fetch` from the cockpit reaches the daemon. Pre-existing on `main`
  (`git diff origin/main...HEAD` is empty for `api.ts` and `crates/fleetd/`). Confirmed directly:
  three real units existed in the daemon and the ops grid still rendered nothing.
- **Filed [#61](https://github.com/adbarc92/command-center/issues/61)** — the loading model shows
  blank tabs with no loading *or* failure affordance, which is what made D-1 read as "probably still
  loading". Also captures D-5, silent background launch failures.
- **Part 2 (packaged) still not run.** Deliberately deferred to a fresh session.
- Added the `driving-interactive-smoke-tests` skill capturing the method, at the operator's request.

### 2026-08-15 — CI became a real gate; three days of orphaned work rescued

Work-audit → executed the findings. **Branch `feat/plugin-runtime`, HEAD `42e290e`; `main` `3cc1ae6`.**

- **The audit's main finding was that the resume state was two sessions stale.** Session-state and
  `STATUS.md` both stopped at 2026-08-10, but 8/13–8/14 had produced a 260 KB testing plan, a Gate-5
  unit suite, a main-thread ratchet test, and **PR #60 with 9/9 checks green** — and the first three
  existed **only as uncommitted files in the working tree**. Committed as `0d05f55` (tests) and
  `f4d7f38` (plan) after verifying green locally: 34 + 2 cockpit tests.
- **#60 merged.** CI now gates `cargo fmt --check`, `clippy --all-targets -D warnings`,
  `npm run check`, `npm test`, and `cargo test` on the cockpit crate — the last of which had never
  run in CI, so the cockpit crate's 26 tests were verified only by hand. **It caught something
  immediately**: `feat/plugin-runtime` had fmt violations in `embedding.rs`, `manager.rs` and
  `view_plugins.rs` that would have failed the moment #60 landed. Fixed in `42e290e`.
- **Two predictions that turned out wrong, recorded so they are not re-derived.** (1) A `merge-tree`
  dry run predicted conflicts between #60 and #49 on `lib.rs` + `manager.rs`; the real merge was
  **clean**. (2) `gh pr merge --delete-branch` reported failure, but only the *local* branch delete
  failed — the merge itself succeeded. Check `gh pr view --json state` before retrying a merge.
- **Housekeeping.** #53 closed with `git check-ignore` evidence (it had been fixed since 2026-08-10
  and stayed open). Worktrees 5 → 3, keeping only the two deliberate spike worktrees. Pruned
  `chore/ci-lint-gates` and `worktree-agent-ae21…`; local `main` fast-forwarded. One dead directory
  survives under `%TEMP%\claude\…\ci-lint` — git-deregistered, undeletable via long paths, harmless.
- **Not done:** #52 (the repository clean-up) needs the operator's account. The interactive smoke
  (#51) is still the sole merge blocker on #49.
- **Handoff written** for the smoke itself:
  [`docs/handoffs/ae18cd84-95fa-45e7-a26f-d09f64a96826.md`](handoffs/ae18cd84-95fa-45e7-a26f-d09f64a96826.md)
  — self-contained; carries the dev-seam env vars, the full 11-item checklist, the Gate-5 baseline,
  and the 1.9b anomaly as an open question rather than a known issue.

### 2026-08-10 — The smoke finally ran, and caught a real one

Audit → executed the audit's own prep steps → ran the smoke → it failed on the first app-plugin
activation → root-caused and fixed it. **Branch `feat/plugin-runtime`, HEAD `db74a47`.**

- **Prep (all of it turned out to be load-bearing).** Merged `main` into `feat/plugin-runtime`
  conflict-free (`725b630`) — #49 went `BEHIND` → **`CLEAN`**, and that merge **resolved #53 for
  free** by bringing #47's `.gitignore` entry across. Found `cockpit/ui/node_modules` **empty**
  (collateral from the 2026-08-09 cleanup): both JS gates were failing with `'vitest' is not
  recognized`, a toolchain failure that would have read as a code failure mid-smoke. `npm ci` fixed
  it. The port-8080 holder turned out to be an unrelated Spring Boot server in an agent
  worktree, which **exited on its own** — never killed anything.
- **The bug (smoke checklist 1.5).** Clicking ANNOUNCE froze the entire UI. `plugin_launch` was a
  **synchronous** `#[tauri::command]`, so it ran on the main event-loop thread — the *same* P3
  finding that had already forced the embedding commands to be `async` — and blocked there on
  `docker compose build` plus the health/ready probe budgets. The code had predicted this in a
  standing comment ("may block up to the probe timeout (~180 s) … can move to a background task").
  The Phase-6 smoke it named is exactly what came due.
- **The fix (`db74a47`).** Dispatch the start sequence to a dedicated OS thread; return immediately.
  A plain thread, *not* an async-runtime worker — every seam is blocking (`Command::status`, `ureq`,
  `thread::sleep`), so the runtime would just relocate the stall. The contract change matters more
  than the threading: **`Ok` now means "dispatched", not "healthy"**, so `App.svelte` stopped
  fabricating `pluginState[id]='healthy'` and stopped calling `plugin_show` directly. Without that
  half, the early return would have pointed the child webview at a URL that isn't serving yet. The
  existing compositing `$effect` already composites on the `plugin://state` `healthy` event, so the
  frontend fix was mostly deletion. Pinned by **`src/App.appPlugin.test.ts`**, written red first
  (it caught `plugin_show` firing **twice** before any state event) then green.
- **Gates after the fix:** `cargo test` 28 · `npm test` **135** (19 files, +2) · `npm run check`
  **353 files, 0/0** · `clippy` **exit 0**. Clippy initially failed `PermissionDenied` — not a code
  problem: `tauri-build` copies the sidecar every build and couldn't overwrite
  `target/debug/fleetd-serve.exe` **because that file was the running sidecar**. Worth remembering:
  **a running dev app blocks any rebuild of this crate.**
- **Gate 5, split.** Containers: **PASS** (0 after graceful quit, against a verified 0 baseline).
  Process exit: **ANOMALY** — the `app` process outlived its window. Recorded, not diagnosed.
- **Found but not ours:** the announcements app's `video` container busy-polls at ~100% of a core while idle.
- **Deliberately not done:** the `docs/ROADMAP.md` reconcile (next-step 5) — it is stale and
  contradicts this file, but it should be rewritten against a merged #49, not a pending one.
- Session artifacts (launcher + full 11-item checklist) were staged in the session scratchpad; the
  checklist content is reproduced in `spikes/SPIKE-RESULTS.md`, so **nothing depends on the
  scratchpad surviving**.

### 2026-08-09 — Work audit, then worked the findings

Ran a full work-audit after ~10 days idle and executed the results rather than just filing them.

- **Branch protection on `main` (was next-step #1 for two weeks).** `embargo guard` +
  `cargo test (workspace)` required, strict, **enforced for admins**, force-push and deletion off,
  conversation resolution required. The `embargo` CI job now actually *enforces* instead of reporting.
- **A scoped history rewrite of `main`,** done in a throwaway clone and force-pushed; protection restored. 9 commits were in the
  rewritten range. Verified: 208 commits before and after, **199 SHAs preserved**, HEAD tree
  byte-identical, the rewritten commits differ only as intended, and CI is green on the rewritten head.
  - **First attempt was wrong and was discarded.** An unscoped `filter-repo` rewrote **177 of 208**
    commits back to the repo's second day, because `fast-export` strips GPG signatures and 47 merge
    commits are GitHub-signed — changing those cascades to every descendant. Caught by comparing the
    old and new SHA sets before pushing anything. The `--refs` range fixed it; 43 of 47 signatures
    survive (the 4 lost are the rewritten merges, unavoidable).
- **The plugin-runtime swarm was never stranded — it finished.** `feat/plugin-runtime` already
  contained Lane V (`dc37806`) and Lane A (`e3a688f`) as ancestors plus Lane S integration, and merges
  into current `main` **conflict-free**. Re-ran all three gates against today's `main`, not trusting
  the 3-week-old record: `cargo test` **28 passed**, `npm test` **133 passed** (18 files),
  `npm run check` **0 errors / 0 warnings** (352 files) — identical to what Lane S recorded.
  Opened as **draft PR #49**.
- **Rescued `spikes/SPIKE-RESULTS-app-plugins.md`.** It existed **only as an untracked file inside a
  worktree** — in no commit, on no branch — while `docs/SWARM-HANDOFF-plugin-runtime.md` on `main`
  cited it as a source. It is the provenance for #49's park-off-screen design (`hide()`/`show()`
  forces a repaint/reload), the async-command deadlock fix, and the verbatim webview API. Committed
  onto #49. **It also contradicts main:** it records P3 as **LEANING GO**, not GO, with packaged
  gates 2/4 and **Gate 5 (lifecycle / no orphans)** open. Gate 5 had fallen through the gap entirely
  and is now in the smoke checklist.
- **Pruned.** Deleted 4 redundant branches after verifying with `git cherry` that every patch was
  already upstream (`feat/oracle-freeze`, `feat/oracle-hash-persist`, `docs/status-refresh`,
  `docs/status-embargo-remediation`). Removed the 2 agent worktrees whose commits are contained in
  #49, reclaiming ~1.8 GB.
  The two P3/P4 spike worktrees were **kept deliberately** until the smoke passes — they are the only
  working reproduction if it fails.
- **Release tagging deferred**, with the reasoning recorded above so it stops resurfacing.
- **All outstanding work filed as issues #51–#59** (#52 is the repository clean-up). Session handoff brief:
  [`docs/handoffs/f168e21d-9124-4dbd-b962-11f5116d47ab.md`](handoffs/f168e21d-9124-4dbd-b962-11f5116d47ab.md)
  — includes the history-rewrite trap (scope `filter-repo` with `--refs`, or signature-stripping
  cascades it to 177 of 208 commits) and the unresolved questions carried out of this session.

### 2026-07-26 — Correction: the guard was fail-open in every worktree (PR #48)
- **Found while sweeping for leftovers.** `core.hooksPath` was set to the *relative* `.githooks`,
  which git resolves against **each worktree's own root**. All four worktrees sit on branches that
  predate the guard, so they have no `.githooks/` — git found no hook and committed without checking.
  Demonstrated in a worktree: **a commit the guard should block went straight through.** It was reset
  immediately and never pushed, and the branch is clean.
- **Fixed.** `core.hooksPath` is now absolute (per-clone config, documented in the README), and the
  hooks resolve the guard by their own path rather than `git rev-parse --show-toplevel`. The guard
  falls back to a denylist beside its own script, so an old worktree uses this checkout's denylist
  instead of failing closed on every commit. Verified: the same probe is now **blocked in all five
  checkouts**, and clean commits still pass.
- **Regression test added**, plus a fix to a vacuous assertion in it — the first version only checked
  for exit 1, which "blocked on a match" and "failed closed" both produce, so it passed even with the
  fix reverted. Caught by a sabotage run. 13 tests, non-vacuous.

### 2026-07-25 (later) — Correction: the guard's own denylist did not belong in the repository
- **What was wrong.** The denylist was committed, on the reasoning that it was not plaintext. True, but
  the wrong bar. Caught by an automated security review, correctly.
- **Fixed.** The denylist left the repo for untracked local configuration and a CI secret, and was
  re-encoded. Nothing about its contents is committed.
- **Process lesson.** Adding two of the denylist's entries was scope creep past the brief, taken after
  nearly writing both into an attestation line — the very shape of the original bug. The near-miss
  was real, but the fix belonged in an untracked file from the start.

### 2026-07-25 — Closed an embargo lapse on the default branch
- **The lapse:** an entry attesting that an embargo scan was clean **itself broke the rule it attested
  to**.
- **Corrected:** restated with a placeholder, keeping the audit trail (that the scan ran, over
  what surface). Applied on `main`; a local branch that was already merged was fast-forwarded rather
  than given a duplicate commit, so no in-flight branch could reintroduce it.
- **Made non-repeatable (corrected the same day, above):** an **embargo guard**. A grep-based guard would
  have to embed the string it screens for, recreating the bug — so the guard compared encoded values
  over normalized text, with the denylist **not committed** (see the correction entry above). It ran at
  **pre-commit** (staged blobs), **commit-msg** (messages are as public as the tree), and as the
  **`embargo` CI job** (all tracked files + branch commit messages), since a hook is bypassable with
  `--no-verify`. Failed closed; no allowlist by design.
- **Verified it fires:** blocked a real commit on the contiguous string, on a token split across a
  line break, and on a case-mangled punctuation-separated variant; blocked a bad commit message; and
  failed closed on missing/corrupt config. Sabotage-tested the `--all` CI path locally — deliberately
  **not** in CI, since that would mean pushing the token to a public repo.
- **Scope check:** swept all 7 public branches and all 12 local branches; no other occurrence.

### 2026-07-24 — Publication prep (control plane → public-ready)
- **Audit + safety:** full work-audit; **secrets scan clean** (tree + full history — `.env` never
  tracked, live key absent); **embargoed-name scan clean** (tree, history, commit messages).
- **Closed the two soft resume claims (Red→Green):** added a genuine periodic **reconcile loop**
  (`reconcile_live` spares live-driver units + `reconcile_tick`, `CC_RECONCILE_SECS` default 30s) so
  "reconcile loop" is literally accurate, and an automated **WebSocket `/stream` integration test**
  (real `tokio-tungstenite` client, proven non-vacuous via a sabotage run).
- **Docs:** wrote the **README** (architecture + executed quickstart + honest roadmap), added
  **MIT LICENSE**, and a runnable **restart-recovery demo** (`scripts/demo-restart-recovery.mjs`).
- **Verified from a clean clone:** `cargo build --release` + `cargo test --workspace` = **116 passed**;
  restart demo verbatim; **Tauri installers built** (MSI + NSIS). Set repo description + 10 topics.
  Merged as **PR #41**.
- **Rescued orphaned work:** the two unmerged oracle-hash commits (persist + reload) had lost their
  remote when `feat/oracle-freeze` was pruned; rebased onto main and put up from
  `feat/oracle-hash-persist` (+4 tests, 120 total green).
- Repo left **private** pending the go-public decision.

### 2026-07-16 — Work-audit, vision reframe, repo hygiene
- Ran a full work-audit; found the local clone was **9 commits stale** — #34 + #36 merged on GitHub but
  absent locally. Fetched + fast-forwarded `main`.
- **Vision sharpened** to "one-stop shop for agentic engineering," **feature-complete before launch**,
  with **Remote Control** as a new future pillar. Locked the auth-foundation-first build order.
- **Reshaped `ROADMAP.md`** to reflect reality; **created this `docs/STATUS.md`.**
- **Repo hygiene (PR #37):** discarded a redundant working-tree H4 draft; moved P4 diag instrumentation
  to `spike/view-plugins-handshake`; tracked design/handoff docs; gitignore hygiene; retired the merged
  `local-tracker` worktree + branch.
