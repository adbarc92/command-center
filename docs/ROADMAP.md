# Command Center — Roadmap

> The single roadmap for the Command Center: everything planned, deferred or parked.
> Last updated: **2026-12-12** (all agent-ready items from the earlier build order — O1, D, O3–O10, O12,
> O13, O15a, O17, O18, O20, O21, N1, and Remote Control R1–R4 — plus Antigravity parity & Settings trim (#194),
> Decisions 0010/0015 & the Overnight/Work-Day Start Summary/PWA v2 spec (#195), and the Native Spinoff Registry
> (#196) are merged to `main`; next ready product item is **O24** Work-Day Start Summary viewer, alongside
> owner-gated smokes/decisions and external waits. Earlier on 2026-11-30, item **D**, the UI design pass,
> completed with the owner choosing the Workbench design and merged in #100).
> On 2026-11-29 it was decided that the Command Center is **only** a session organizer: the fleet engine,
> the Projects board and the plugin runtime were removed from this repository, and the engine's roadmap
> items moved with it. Earlier that day the direction changed to a session organizer and decision **P5** was resolved.
> Older revisions of this file are in git history.

## North Star

> **One window from which the operator can run, see and resume every coding-agent session across all
> their projects, cheaply and locally.**

**The direction (2026-11-29):** the Command Center is a lightweight, free, single-window desktop app
that organises coding-agent sessions across many project folders. A *session* is one conversation with
a coding agent, together with its saved history. Claude Code is the first and primary agent. It is a
session board, not an IDE, and it does not orchestrate: deciding what work runs, on which agent or
model, and verifying it belongs to a separate, private orchestration project by the same owner (called
*the orchestrator* here). The reasoning is in [`command-center-vision.md`](command-center-vision.md).

**Membership test:** a feature belongs in the Command Center **if and only if it helps the operator
run, see and resume agent sessions from one window, cheaply and locally.** Use it to accept or reject
roadmap items in the `product` lane.

| Pillar | Items |
|---|---|
| **One window** (run, see, resume) | O1 First build · O2 Hardening and watched smoke · O4 Session daemon |
| **Cheap** (cache and plan awareness) | 1 Cache timer (now also in the app) · C7 Plan-usage panel |
| **Attention** (know which session needs you) | session status in O1 · C8 Notifications |
| **Open to other sources** | O5 External-source contract · O6 More session sources and launch profiles |
| **Interface quality** | **D UI design pass** (done 2026-11-30, merged #100) · **V Visual craft overhaul** |
| **Approvals** (decide on external work from one window) | **A External approval queue** |
| **Remote reach** (last) | **R Remote Control** |
| **Workflow lane** (how the agent operates; unchanged by the direction change) | 2 Swarm Handoff · 3 Context offload · 5 Rate-limit retry · 6 Budget discipline |

> **Superseded 2026-11-29.** The earlier North Star was "Leverage Claude Code as intelligently,
> seamlessly, and autonomously as possible — keep costs low through intelligent resource use, maintain
> good context hygiene, and ship useful code autonomously." The workflow-lane items below were written
> under it and still describe how agents are operated in this repository.

### Build order (set 2026-11-29)

> **Now (owner, 2026-12-03):** the only main objective is that the owner can work in Vantage full time:
> the chat view through adapters (**O12**), run from source so changes need no reinstall. Next after that, a
> priority: **spawning separate agent sessions into new tabs** (**O17**). Everything else in O16 waits.

1. **The session organizer's first build** (**O1**) — the new shell, the session index, hosted
   terminals, and the cache and status indicators. ✅ **Merged to `main` (#100, 2026-11-30) and reviewed
   by several independent automated passes; still awaiting the owner's watched smoke run (O2b on Windows,
   O2d on macOS and Linux).**
2. **UI design pass** (**D**) — ✅ **done and merged 2026-11-30 (#100): the owner chose the Workbench
   design.**
3. **Hardening and a watched smoke run** (**O2**) — 🛠️ **prep merged (O2a #136/#154, packaging #162,
   O2f #186); Windows (O2b) and macOS/Linux (O2d) watched runs are human-gated.**
4. **Notifications when a session needs the operator, and a plan-usage panel** (**O3** = **C8** + **C7**) — ✅ **merged (C8 #107, C7a #121, C7b #187 off by default).**
5. **A session daemon** (**O4**) — so sessions survive the app itself exiting or updating. ✅ **Merged (spec #138 / Decision 0012 / G-O4, implementation O4b #156).**
6. **The external-source contract** (**O5**) — how a program outside this repository, such as the
   orchestrator, supplies sessions and work items. ✅ **Merged (#152, carryovers closed #191).**
7. **More session sources and launch profiles for other agent tools** (**O6**) — Antigravity is the
   first named candidate. ✅ **Merged (O6a #121, O6b #167/#173).**
8. **Remote Control** (**R**) — 🛠️ **R1–R4 merged (#175) + E2E bridge (#183); awaiting owner phone smoke (R-build); PWA v2 expansion (`R5`, gated by `G-R5`) specified (#195).**

This supersedes the order locked on 2026-07-16. Of that order, plugin embedding shipped (#49) and was
removed on 2026-11-29; the design overhaul (#56) became O1's interface and then item D; Remote Control
is still last.

Legend — **Status:** 💡 idea · 🛠️ in progress · 🔗 blocked on a dependency · ✅ shipped · ⏸️ parked
(kept with its reason, not scheduled).
**Lane:** `workflow` (how the agent operates — hooks/skills/harness) · `product` (Command Center app code).

> **Moved with the engine (2026-11-29).** Sections E (engine maintenance) and P (parked engine work)
> and every engine-only item — the harness track, the "factory" milestone plans, the engine defects, the
> live paid mission (S3) and the engine-side competitive-gap items (C1–C3, C5, C6, C9, and the engine
> halves of C4 and C7) — moved with the fleet engine to its own private repository. If fleet units are
> ever shown here again, they come through the external-source contract (O5), with the adapter on the
> other side.
>
> **GitHub issues.** #72–#74 and #81–#95 were transferred to the engine's private repository. #55
> (Local-Tracker Phase 2 dispatch) and #61 (the plugin loading model) belong to removed features and were
> closed as not planned on 2026-11-30.

---

## ⚠️ Requires your attention — human-gated (not swarmable)

Items an agent **cannot** do on its own: each needs a watched/visual session, a real credential +
spend, a product decision, or out-of-repo procurement.

| # | Item | Why only you | Unblocks |
|---|---|---|---|
| ~~**P5**~~ | ✅ **RESOLVED 2026-11-29 — environment.** The question was "engine or environment?". The Command Center is the operator's environment, in a narrower form than the question imagined: a session board. The engine is no longer in this repository. | — | Done. |
| **Smoke** | **Watched smoke run of the session organizer's first build** (O2). A person operates the built app on Windows, then macOS and Linux, and each result is recorded against a criterion written beforehand. **Still human-gated (2026-12-11; O2b on Windows, O2d on macOS/Linux).** Automated prep (O2a #136/#154), packaging (#162), and README screenshot (O2f #186) are merged. An automated run of the earlier layout exists: a script drove the packaged app on Windows 11 on 2026-11-29 with no person watching (recorded in [`STATUS.md`](STATUS.md)). The watched run must add what it did not cover: a person seeing and operating the window; an interactive Claude Code session started in the app and a real one resumed, with the status and cache indicators changing while the agent works; Next, Return and held keys with a session that is waiting; the tray icon and its menu; the folder picker returning a chosen path; quitting with live sessions; an installed build; and macOS and Linux, where the app has not been opened. | A watched/visual session on three operating systems. | Any claim that the first build works; every later step in the build order. |
| **History** | **One-time rewrite of this repository's git history.** Run it only on the owner's explicit go-ahead, after `feat/session-organizer` has merged and no other branches are open. **Decided 2026-12-05 ([decision 0006](decisions/0006-rewrite-history-then-ask-support.md)): rewrite, then ask GitHub Support to purge the old objects (#52) in one request; both wait for the owner's go.** | An owner decision: a rewrite invalidates every open branch and requires a force-push to `main`. | — |
| **Certs** | **Code-signing certs.** Apple Developer ID ($99/yr + notarization) + Windows Authenticode. Wiring + exact secret names already done, but never run — see [`docs/release/signing-and-updates.md`](release/signing-and-updates.md) §4; `release.yml` consumes them by name. A Windows certificate sold on a hardware token or cloud service needs different wiring (§2.2). **Decided 2026-12-05 ([decision 0007](decisions/0007-certificates-after-the-smoke-run-then-release.md)): buy after the watched smoke run passes; the owner names the release version.** | Procurement (CA / Apple Developer Program) — out of repo. | The **signed cross-platform release run** (CI is otherwise ready). |

**Status of the rest (2026-12-12):** the session organizer's first build (O1), its design (D, #100), and
the core product features — including O3–O10, O12, O13, O15a, O17/O21 (Spinoff, #196), O18, O20, N1,
Antigravity parity & Settings trim (#194), Decisions 0010/0015 & the Overnight/Summary/PWA v2 spec (#195),
and Remote Control R1–R4 (#175/#183) — are merged to `main`. The record of the machine checks
is in [`STATUS.md`](STATUS.md). Next agent-ready product task is **O24** (Work-Day Start Summary viewer);
nothing is formally released yet, and the formal watched smoke runs (O2b/O2d), phone smoke (R-build),
and open design/security gates remain owner-gated. Remaining to a **first signed release**
= O2 watched runs + certs + one signed release run.

> **CI.** Actions is free for this public repository. `cargo test (workspace)` is the only required check
> on `main`, and its job must keep that exact name: a required check that no longer reports blocks every
> merge. `harness conformance` tested engine code and is no longer required.

---

## O. Session organizer  ·  🛠️ core features merged to main, owner smoke runs and decisions remaining  ·  lane: product

The product, as decided on 2026-11-29. The order of these items is the build order above. O1 and D merged
(#100) along with subsequent features through PR #196 (O17/O21 Spinoff); **O24** (Work-Day Start Summary
viewer) is ready next, while formal watched smoke runs (O2b/O2d) and owner decisions/gates remain. The status
of each item is on its own heading.

### O1. First build  ·  ✅ merged to `main` (#100, 2026-11-30) · awaiting O2b/O2d watched run

The new shell, the session index, hosted terminals, and the cache and status indicators. The scope is
the list of requirements the product is built to:

- **One window** for sessions across all projects: the explorer on the left, with the sessions that are
  running (those waiting on the operator first) above the project folders, and terminals beside it.
- **Prompt-cache status per session** in the explorer: the time remaining until the cache expires, read
  from the session's own transcript. The cache lifetime is 5 minutes or 1 hour depending on the
  session, and the app reads which.
- **Session status:** working, waiting on the operator, idle. As built, it comes from Claude Code's own
  per-process records (`~/.claude/sessions/*.json`), for sessions in the app and outside it. Without a
  record it is read from the transcript, and "waiting" is then shown only for sessions hosted by the app:
  for one running elsewhere, waiting cannot be told from ended.
- **Folders persist:** a project is added once and stays.
- **Sessions are hosted by the app, in terminals,** so closing the window does not end them (the
  window hides to the tray while sessions are live; on Linux, and where no tray icon can be shown, the app
  asks), and any past session can be resumed in one action.
- **Local and private:** the app reads the agent's existing local data (`~/.claude`), with no cloud
  service and no account.
- **Launch profiles and session sources.** Agent CLIs are launched through configurable *launch
  profiles* (a saved command line for starting or resuming an agent), so another agent CLI can be
  added without a code change. Reading another tool's session history needs a new *session source*
  (code that reads one tool's saved sessions). One exists: Claude Code.
- **An interface in the manner of an IDE,** replacing the earlier "tactical HUD" look. Its layout is now
  the one of item D. This is what became of the 2026-07-16 "design overhaul" step (#56).
- **Two views only:** Sessions and Settings.

*Done when:* every requirement above has been exercised in O2's watched run. The interface-to-backend
contract for this build is `cockpit/ui/src/lib/sessions/types.ts`.

*Where that stands (2026-12-11):* **merged to `main` (#100); formal watched run still pending.** The formal
O2 watched run has not closed, so the release-grade verification gate still waits on O2b/O2d. Machine
evidence on `main` now includes full CI across Windows/macOS/Linux, Rust IPC contract tests, and a
Playwright E2E suite (see [`STATUS.md`](STATUS.md)), building on the earlier 2026-11-29/11-30 automated
passes:

- **Exercised by that automated run on Windows, in the earlier layout, still to be seen by a person:** one
  window with sessions grouped by project; cache readouts in the list of sessions; a past session's
  transcript with a Resume action, and its status and cache time; a plain terminal hosted by the app, which
  kept running when a window close request hid the window; reading the agent's local data; the Sessions
  and Settings views; the config file reading back as written.
- **Not exercised in the real app by anything, so resting wholly on O2:** starting a new agent session
  and resuming a real one (only `claude --version` and plain terminals have run in the terminal
  host); the status and cache indicators changing while an agent works (covered by unit tests with
  fakes and by a mock in a browser); the tray icon and its menu; adding a folder through the picker
  (it opens and returns nothing on cancel; a chosen path is unchecked); quitting with live sessions;
  and the app itself on macOS and Linux.
- Session status is a heuristic where the agent keeps no record of it, and the cache time is an estimate.

### D. UI design pass  ·  ✅ done and merged 2026-11-30 (#100)  ·  lane: product

A design pass over the interface of the session organizer, after O1 and before any further feature. On
2026-11-30 the owner chose the **Workbench** design, plus three behaviours:

- **Next** walks every session that is waiting on the operator, the most urgent first.
- **Return** goes back, in one press, to where the operator was before the walk.
- **Held keys:** after a keyboard jump into a session that is waiting, keys are held until a pause and
  Enter, or a click. As built, the default holds them where the agent itself reports that it waits for an
  answer; Settings can widen that to any terminal or turn it off.

It is built: a top bar; the explorer ("Waiting on you", "Running" and "Idle" above the folders); tabs in up
to three groups; one line over each terminal with the session's state and the time its cache has left;
Next and Return in the status bar; a switcher and History; a light theme; and settings for launch profiles,
appearance, held keys and the keyboard. What it looks like in use is in [`quickstart.md`](quickstart.md).
Three independent automated verifiers reported 31 defects. After the
repairs an independent recheck found 30 of them fixed and one partly (folder names are still cut on some
rows), and ten new problems, none high; seven of those are fixed in `def858a`.

On 2026-11-30 a script ran the packaged app with the new design on Windows: it opened a past
session, used a plain terminal, reloaded, split, searched history and closed to the tray. No
person has operated it. A second script ran one real Claude Code session in it, in which no
approval was asked.

Whether it works for a person is O2's question, not this item's. Two documents in the repository
describe the earlier product's interface and are history: [`design/claude-design-brief.md`](design/claude-design-brief.md)
and [`design/current-state.md`](design/current-state.md). Issue #56 (design overhaul) is the nearest
existing issue; closing it is the owner's decision.

### O2. Hardening and a watched smoke run  ·  🛠️ prep merged (O2a #136/#154, packaging #162, O2f #186) · O2b/O2d human-gated (**Smoke** above)

Fix what the first build's own tests and first use turn up, then run a watched smoke: a person
operates the app while each result is recorded against a criterion written beforehand. **Windows
first (O2b), then macOS and Linux (O2d).**

- **Re-run the automated checks and the scripted run first,** on the build the person will use. ✅ Automated prep (`O2a`, #136/#154) and packaging hardening (#162) are merged.
- **Smoke the packaged build, not only the dev build.** Earlier smoke runs of this shell found five
  defects of one shape: the dev path was exercised and the path that ships was not (`GAP-132` in
  [`testing/PLAN.md`](testing/PLAN.md)).
- A README screenshot of the new interface (#59) — ✅ merged in `O2f` (#186).
- **Build (2026-12-05, [decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md), proposed-applied):** `main`, as a guided run against criteria written first.

### O3. Attention and plan usage  ·  ✅ merged (C8 #107, C7a #121, C7b #187)

Two carried-over items, moved up from the competitive-gap list. They are independent of each other.

- **C8. Notifications when a session needs the operator**  ·  ✅ merged (#107)  ·  lane: product. OS notifications from the
  Tauri shell when a session moves to "waiting on you". This is the desk-side precursor to R's phone
  push; both should share one notification event model. *Depends on:* the session status from O1.
- **C7. Plan-usage panel**  ·  ✅ merged (C7a #121, C7b #187, off by default)  ·  lane: product. Show the operator's subscription plan windows (5-hour /
  daily / weekly), resets and burn, with a warning at 80%, as Orca and Omarchy both do.
  Source research (C7a, #121): [`research/2026-12-06-c7a-plan-usage-source.md`](research/2026-12-06-c7a-plan-usage-source.md).

### O4. Session daemon  ·  ✅ merged (spec #138, Decision 0012 / G-O4, O4b #156)

In the first build the hosted sessions belong to the app's own process, so they end when the app exits
or updates. Move ownership of the terminals into a small background process that outlives the app, and
have the app reconnect to it on start. It must work on Windows, macOS and Linux. Spec
([`superpowers/specs/session-daemon-design.md`](superpowers/specs/session-daemon-design.md), #138) approved by the owner
([decision 0012](decisions/0012-security-designs-approved-2026-12-06.md), gate `G-O4`, per [decision 0008](decisions/0008-owner-approves-each-security-design.md)) and implemented in `O4b` (#156). Reference designs from the 2026-09-27 research pass: Herdr (a server owns the
terminals) and Orca's `orca serve` (a headless server owns the agents; other programs are clients).

### O5. External-source contract  ·  ✅ merged (#152, carryovers closed #191); contract v1 in [external-sources.md](external-sources.md)

A documented way for a source outside this repository to supply sessions and work items to the app.
The adapter always lives on the other side, for example in the orchestrator. If fleet units are ever
shown here again, they come this way too. Designed in
[`superpowers/specs/external-source-design.md`](superpowers/specs/external-source-design.md) and documented in
[`external-sources.md`](external-sources.md); implemented behind the setting "Show external sources" (#152), with
OS notifications for external items and the macOS/Linux network-mount check closed in #191.

### O6. More session sources and launch profiles  ·  ✅ merged (O6a #121, O6b #167/#173)

Support for other agent tools. **Antigravity** is the first named candidate; the aim is to show its
sessions beside Claude's **without sharing context between them**. A launch profile is configuration
and can be added at any time. A session source is code, and the first task for any new tool is to find
out what session history it keeps on disk and whether it can be read. This is the organizer's route to
agent breadth.
Antigravity's history research (O6a, #121): [`research/2026-12-06-o6a-antigravity-session-history.md`](research/2026-12-06-o6a-antigravity-session-history.md);
implementation merged in `O6b` (#167/#173).

### O7. Turn view  ·  ✅ merged (#102/#107)  ·  lane: product

When a session's turn comes back to the operator, the context for answering it is at hand. Partial
responses written between tool calls are not buried; commands and their output are folded away and can be
expanded; the closing summary of the turn stands out most; subagents' reports are visible beside the main
conversation. Claude Code's transcript holds the turn, and each subagent's transcript is in the session's
`subagents` folder. Designed in
[`superpowers/specs/2026-11-30-conversation-view-design.md`](superpowers/specs/2026-11-30-conversation-view-design.md) and
merged in #102/#107.

The owner added on 2026-11-30 that the interface reads as too businesslike: it should also be easy to use
and nice to look at, with Claude Code desktop and Antigravity named as reference points (for feel, not to
copy). The look and the turn view are designed together.

The owner preferred the mockup in which the conversation is the main surface, and asked that it keep the
detail of the Workbench design. To keep, by the owner's choice (2026-11-30): the lines and the countdown,
cost and context, and project information.

### O8. Metrics and benchmarks  ·  ✅ merged (O8a #141/#169, O8b #188)  ·  lane: product

Performance figures for sessions and models, in a convenient place, and a way to benchmark. First view (2026-12-05, [decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md),
proposed-applied): cost and cache per session (`O8a`, merged #141/#169). Measuring what already ran needs only the saved transcripts;
a benchmark starts agents and can cost money, so it must ask first (`O8b`, merged #188).

### O9. Model providers, hosted and local  ·  ✅ merged (spec #137, Decision 0012 / G-O9, O9b #153, O9c #170)  ·  lane: product

Settings for connecting agents to different model providers, including models that run on this computer or
the local network. A launch profile already carries environment variables, which is the natural place for
a provider to take effect. Key-storage and provider design ([`superpowers/specs/model-providers-design.md`](superpowers/specs/model-providers-design.md), #137) was approved by the owner
([decision 0012](decisions/0012-security-designs-approved-2026-12-06.md), gate `G-O9`, per [decision 0008](decisions/0008-owner-approves-each-security-design.md)) and implemented in `O9b` (#153) and `O9c` (#170). Relates to O6.

### O10. The session hooks, built in  ·  ✅ merged (Decision 0009, #169/#173)  ·  lane: workflow

The hooks that live in `tools/` (cache countdown, budget checkpoint, context offload) are installed as
copies, with settings edited by hand. On 2026-11-30 four such entries on the owner's machine were found not
to run: each had its whole command line in `command` and an empty `args` list, which makes Claude Code look
for a program with that full name. `plugins/session-state` ships as a plugin with its hooks in the right
form, and runs. The owner wants these built into the system rather than installed apart. Decided 2026-12-05
([decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md), proposed-applied): the app reports a failing hook;
no new hooks are built yet. Failing-hook reporting merged in #169/#173.

### O19. Resume from handoffs  ·  🛠️ merged (#107), awaiting watched run (O19-watch)  ·  lane: product

Handoff briefs that agents leave in `docs/handoffs/` with front matter (`status: open` or `active`) are
listed under **Ready to resume**, above Waiting on you; **Pick up** starts a successor session in the
brief's folder with the default profile and tells it to claim the brief with `repo-state handoff claim`.
Design (approved by the owner 2026-12-03):
[`superpowers/specs/2026-12-03-resume-from-handoffs-design.md`](superpowers/specs/2026-12-03-resume-from-handoffs-design.md).
Merged in #107; needs the writer side, claude-kit PR #50, for briefs to carry front matter. Still to do (`O19-watch`): a person picks up a
real brief in the app and watches the successor claim it.

### O12. Chat view through adapters  ·  ✅ merged (#107/#110)  ·  lane: product

The app draws its own chat for an agent session instead of showing the agent's terminal, so the owner can
work fully in Vantage rather than in the VS Code extension's window. For Claude Code the adapter drives the
same `claude` program in its structured mode, as the VS Code extension itself does (the Agent SDK's
`--input-format stream-json --output-format stream-json --permission-prompt-tool stdio`), so sessions and
transcripts stay shared with VS Code and the CLI. This reverses the vision's "terminal, not a chat view"
decision (owner, 2026-12-02). Design: [`superpowers/specs/2026-12-03-chat-view-adapters-design.md`](superpowers/specs/2026-12-03-chat-view-adapters-design.md). Merged in #107/#110.

### O13. Steering a running agent, not only queueing  ·  ✅ merged (O13c #155, O13d #170/#171; "Send now" deferred)  ·  lane: product

Claude Code only queues a message sent while it works; the message is read at the next turn boundary. The
owner wants to steer: to change what the agent is doing mid-turn. Likely needs the second-layer harness of
O14 (for example, interrupt and resume with the new instruction, or a harness that owns the agent loop).
Design (after the O13a probe): [`superpowers/specs/2026-12-06-steering-mid-turn-design.md`](superpowers/specs/2026-12-06-steering-mid-turn-design.md). Steer and queue merged in `O13c` (#155), per-message cancel merged in `O13d` (#170/#171), and "Send now" is deferred.

### O14. A second-layer orchestration harness around Claude Code  ·  🛠️ draft (#108), pilot O14a (#116), & direction Decision 0015 (#195) merged · awaiting remaining O14-q  ·  lane: product

The owner expects Vantage to grow into an orchestration layer around Claude Code: owning the session's
loop well enough to steer (O13), verify and route work. Relates to the separate private orchestrator,
which today owns orchestration; where the line between them falls is open. Project-mode draft
([`superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](superpowers/specs/2026-12-05-project-mode-orchestration-design.md), #108) and pilot `O14a` (#116) are merged; [decision 0015](decisions/0015-overnight-work-and-workday-start-summary.md) (#195) and [`superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md) partially settle `O14-q` (`B0`/`B1`/`B2`-budget/`B4`), leaving `B2` (sub vs API), `B3` (retry/time limits), and `B5` (interruption count) open.

### O15. Cross-provider verification and convergence (Gemini first)  ·  ✅ O15a merged (Decision 0014 #182, O15a #185 + E2E #192)  ·  lane: product

The end goal: several providers' agents check each other's work and converge, under orchestration. Gemini
via a token was the first ask. The owner, 2026-12-03: *"If we need to wrap Antigravity to make that happen
without violating Google TOS, so be it."* Re-opened 2026-12-08 to evaluate integrating the **orchestrator-verified
untrusted worker** pattern (orchestrator owns spec, frozen oracle, checks, cross-family review, and merge;
fenced headless worker executes patches in `restricted`/`sandbox-shell`/`audit` modes with quota pacing).
Design: [`superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md`](superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md),
approved in [decision 0014](decisions/0014-untrusted-worker-lanes-o15.md) (#182); `O15a` merged in #185 with E2E & requirements reconciliation in #192.
Relates to O6, O9, O11, O14 and C7.

### O17. Spawn separate agent sessions into new tabs  ·  ✅ merged (#196) · ⭐ priority right after O12 (owner, 2026-12-03)  ·  lane: product

When something comes up mid-session that deserves its own agent, start a separate session for it that
opens in a new tab, without leaving the current one. The owner: *"It would be nice if I could spawn separate
agent sessions in situations like this that popped up in new tabs. That's a major feature that we should
prioritize as soon as we're done with the basics here."*
Design (`O17a`, #126, superseded in part by #195): [`superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md`](superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md).
Named **Spinoff** and merged with O21 as its **Start now** half (owner, 2026-12-06 & 2026-12-11,
[decision 0010](decisions/0010-spinoff-start-now-or-later.md)): provider-agnostic registry in Vantage (no MCP server), disk-backed briefs (`docs/handoffs/spinoff-*.md`), and fire-and-forget decoupling from the parent session. Native implementation (`SpinoffDialog`, `Ctrl+Shift+O`, `/spinoff`, background-tab Start now, `14-native-spinoff.spec.ts`) merged in #196.

### O18. Chat view on macOS and Linux  ·  ✅ merged (#170/#173) · lower priority (owner, 2026-12-03)  ·  lane: product

The first chat view (O12) was Windows-only, because it relied on a Windows Job Object to end every process
it started. On macOS and Linux, process-group containment and cross-platform tests were merged in #170/#173
(awaiting macOS/Linux watched smoke `O2d`). The owner: *"Expanding 7 should stay on the roadmap, but is lower
priority."*

### O20. A turn is the owner's only when every subagent has finished  ·  ✅ merged (#169/#173)  ·  lane: product

The owner's words: "It should not register as my turn until all subagents have finished. Any relevant
information from subagent runs should be included in the final output. The main agent should wait for all
subagents to complete their tasks before proceeding to the next step. This ensures that the overall process
is synchronized and that no data is lost or overlooked." So a session whose main agent has stopped while its
background subagents still run shows as running, not "waiting on you", and the turn it hands back carries
what those subagents reported.

### O21. Queued work: "in utero" sessions from handoffs  ·  ✅ merged into Spinoff (#196, Decision 0010 #144/#195)  ·  lane: product

The owner's words: "In session mode, when a handoff is triggered by me that will continue the conversation in
another session, an 'in utero' session should be created and live in a 'queued work' section of the sidebar
that can be started with the relevant context when I decide to do so." Relates to O19 (resume from handoffs),
which already lists open briefs under Ready to resume.
Merged into Spinoff as its **Start later** half (owner, 2026-12-06 & 2026-12-11,
[decision 0010](decisions/0010-spinoff-start-now-or-later.md), #144/#195) and built natively in #196: provider-agnostic disk registry (`docs/handoffs/spinoff-*.md`), optional `queue: overnight` tagging, immediate chat-idle rescan, profile picker, and Dismiss (`handoff_close`).

### O22. A standing strategy for overnight work  ·  🛠️ direction decided (Decision 0015 #195) & spec proposed; awaiting remaining O14-q  ·  lane: workflow

The owner wants "a concrete and consistent strategy for how to organize work so that we are always working
overnight as long as we manage our usage properly to allow for any questions to be resolved during the day
time." Direction decided 2026-12-11 in [decision 0015](decisions/0015-overnight-work-and-workday-start-summary.md) (#195): simultaneous overnight broadcast gated by a configurable usage allocation defaulting to today's share of remaining weekly usage, pre-flight planning to limit provisional decisions, and severity-based provisional tagging for non-critical questions. Design spec: [`superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md) (also builds on project mode's pilot and remaining `O14-q` items in [`superpowers/specs/2026-12-05-project-mode-orchestration-design.md`](superpowers/specs/2026-12-05-project-mode-orchestration-design.md)).

### O23. A new app icon  ·  🛠️ 4 options proposed (#120), awaiting owner choice (O23-q)  ·  lane: product

The owner's words: "We need a new app icon." The app still ships the icon set in
`cockpit/ui/src-tauri/icons/` (listed in `tauri.conf.json`). Nothing about the new design is decided yet:
start by putting options to the owner, then regenerate every size from one source image. Four proposed
options, with a contact sheet, are in [`design/app-icon/`](design/app-icon/README.md) (#120, 2026-12-05; awaiting owner choice `O23-q`).

### O24. Work-Day Start Summary viewer in Vantage  ·  🛠️ direction decided (Decision 0015 #195), ready to build  ·  lane: product

An in-app viewer in Vantage for quickly orienting at the start of the workday and loosing agents again. Direction decided 2026-12-11 ([decision 0015](decisions/0015-overnight-work-and-workday-start-summary.md), #195) and specified in [`superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md) §3:
- **Ultra-brief top digest with two distinct categories:** (1) Overnight Runs (completed PRs, checks, usage vs budget, highlighted provisional decisions, parked/failed lanes) and (2) Cross-Project Workspace Status across all pinned repos (non-overnight commits/PRs, red CI, open gates, next ready nodes).
- **Decision-consolidated Spinoff contexts below:** groups open decisions, provisional rulings, and queued `docs/handoffs/spinoff-*.md` briefs with all required decisions consolidated up front so answers can be recorded inline and agents launched immediately.
- **Follow-up in Remote Control PWA (`R5`):** once `R-build` phone smoke and `G-R5` pass, expose the Work-Day Start Summary, Spinoff queue, and Passkey-rechecked Overnight controls in the existing Remote Control PWA.

### O16. Owner's idea list, after the full-time switch  ·  💡 noted 2026-12-03, not designed  ·  lane: product

The only main objective now is that the owner can work in Vantage full time (O12). After that, in no set order:

- **Mobile client integration** (see R, Remote Control).
- **Hotkeys**: more and better keyboard control.
- **Automatic session handoff**: a session hands itself off when it should, without being asked (relates to
  O19 and the cache-expiry handoff hook).
- **Plan ahead and work-graph construction**: lay out work as a graph before running it (relates to O14).
- **UI changes**, expected to come out of daily use.
- **Mining for ideas**:
  1. the earlier Command Center implementation (fleet engine, Projects board, plugin runtime, in git
     history and the extracted engine repository), and the owner's development philosophy;
  2. then the owner's past transcripts, for what they keep doing by hand.

**Direction (owner, 2026-12-03):** Vantage is a harness built on Claude Code for now. It changes gradually
from there.

### O11. Graph view  ·  🛠️ prototype merged (#109/#114/#115/#172/#185), awaiting owner trial (O11-trial)  ·  lane: product

Vantage becomes an orchestration harness as well as a session organizer. A project's work graph (nodes,
dependencies, gates) lives as a file in that project's repository; Vantage shows it in a pane to the right
of the conversation, and the left sidebar selects project and graph. First a read-only prototype against a
sample graph of this repository's own roadmap. Brief: [design/graph-view-brief.md](design/graph-view-brief.md);
decision: [decisions/0001](decisions/0001-graph-view-three-pane-layout.md), which also records the graph file
format: the existing `work-graph.json` schema (owner, 2026-12-05). Open: how ready work is handed to agents.

---

## 1. Cache-aware approval timer  ·  🗑️ removed from the owner's machine 2026-12-03  ·  lane: workflow

> **2026-12-03:** removed at the owner's word ("We won't be long for the CLI"): status line, its two hooks and
> its state files. It assumed a 5-minute cache, while the owner's sessions use the 1-hour cache, so it said
> "cold" for most of an hour while the cache was warm. The app's countdown reads the lifetime from the
> transcript and is the one kept. Source stays at github.com/adbarc92/claude-cache-countdown.

> **2026-11-29:** the cache countdown is now also a feature of the app (O1, 🛠️ built, not yet watched by a person), shown per
> session in the sidebar and read from the transcript. The hook-based tool described here is
> unchanged and stays as the alternative for people who work only in a terminal. It assumes the
> 5-minute cache lifetime; the in-app version reads whether a session uses 5 minutes or 1 hour.

A live countdown of the Anthropic prompt-cache TTL (~5 min / 300s) shown whenever a task is
**awaiting user approval**, so the user responds before the cache goes cold and a large session
has to be re-read at full cost.

- **Mechanism (reference impl: [`KatsuJinCode/claude-cache-countdown`](https://github.com/KatsuJinCode/claude-cache-countdown)):**
  a `Stop` hook + `UserPromptSubmit` hook write `~/.claude/state/cache-timer-{session}.json`; a
  ticker reads it and counts down `295 − elapsed`, showing `🔥 HOT → 🟢 → 🟡 → 🔴 → ❄️ COLD` plus
  **cost-at-stake** (e.g. `🔴 0:45 $5.75`), with escalating bell alerts at 60/30/10s.
- **Here:** PowerShell installer (Windows box); Python ticker via **UV** (per global rules).
  Installs two entries into `~/.claude/settings.json`.
- **Serves:** low cost. **Pairs with:** 5 (retry within the cache window), 6E (cache-aware pacing).
- **Why it's the trigger that matters:** "task awaiting user approval" == the `Stop` hook fires.

## 2. Swarm Handoff — master-agent capability  ·  ✅ closed 2026-12-05 (skill form; the engine form moved with the engine; [decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md))  ·  lane: workflow

> **2026-11-29:** the swarm layer of `fleetd` that shipped under this item moved with the engine. The
> skill form is a workflow matter and is unaffected.

Turn "Swarm Handoff" from a hand-run process into a **first-class ability the orchestrating agent
invokes itself**: given a spec/plan with several *independent* features, it automatically
decomposes the work into parallel lanes and dispatches a swarm.

- **Steps:** (1) **detect parallelizability** — dependency-analyze the doc; separate truly
  independent features from serially-coupled ones (false independence → merge collisions, the
  core risk); (2) **carve lanes** — one feature ≈ one lane with explicit file ownership, shared
  contracts, and "don't touch another lane's files"; (3) **dispatch** — fan out parallel agents
  (built on `Workflow` / `dispatching-parallel-agents` / `subagent-driven-development`, worktree
  isolation where lanes would collide); (4) **integrate** — merge order, checkpoints, reconcile.
- **Likely form:** a `swarm-handoff` skill.
- **Reference template:** the Swarm Handoff companion doc produced this session
  ([`docs/SWARM-HANDOFF.md`](SWARM-HANDOFF.md)) — its **Part I (protocol)** is the skill's body and
  **Part II** is the first worked example this capability would later auto-generate.
- **Serves:** ship autonomously & fast.

## 3. Dual-tier context offload for budget  ·  🛠️ partial (Tier 1 shipped; Tier 2 🔗 blocked on claude.ai connector)  ·  lane: workflow

Cut token re-spend by moving durable context out of the active window and pulling it on demand,
managed automatically by the agent. **Two complementary tiers (no conflict — different content):**

- **Tier 1 — Claude Code project memory + ContextCurator (local, always available):**
  agent-*derived* durable facts (decisions, gotchas, "why"). Small `MEMORY.md` index loaded each
  session; full notes recalled on demand. Works headless.
- **Tier 2 — Claude.ai Project knowledge base (cloud, retrieval-backed):** bulk *stable documents*
  (specs, digests, vision) retrieved on demand instead of carried in-window — where the big token
  savings live. Bridged from Claude Code via the claude.ai MCP connector.
- **Two guardrails (where a naive "both" would bite):**
  1. **Single source of truth:** **repo git = source of truth** for documents; the Claude.ai
     Project is a one-way *projection* synced from the repo; the local memory store holds only
     agent-derived facts (no doc duplication) — eliminates drift.
  2. **Graceful headless degradation:** the claude.ai connector is interactively-authenticated and
     can be absent in cron/CI; "behind the scenes" must fall back to Tier 1 + repo, never block.
- **Tier 2 rulings (2026-12-05, [decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md), proposed-applied):**
  syncing this public repository's documents is approved; the connector counts as reliable after one
  week with no failures, logged by an agent (not yet run).
- **Serves:** context hygiene + low cost. **Overlaps:** the existing memory system + ContextCurator.

## 4. Central Project Manager — project-tracking dashboard  ·  removed 2026-11-29  ·  lane: product

The Projects board shipped (PR #36 and later) and was removed from this repository on 2026-11-29: it
does not serve the session organizer's requirements. Its Phase 2 (dispatching a roadmap item as a fleet
mission) was never built.

## 5. API rate-limit auto-retry  ·  ✅ shipped (harness `CLAUDE_CODE_MAX_RETRIES` verified + live)  ·  lane: workflow

Automatic, periodic retries when the **Anthropic API** returns "Server is temporarily limiting
requests" (429s) — at the **harness/agent level**.

- **Distinct from the engine's work:** `fleetd` had its own rate-limit resilience, which moved with the
  engine. This item is a *different layer* — the agent's own API calls, not the fleet's.
- **Coordinate with the cache window (1):** retry/backoff should stay **within** the ~5-min cache
  TTL where possible so a 429 doesn't force a cold, full-cost re-read.
- **Serves:** low cost + seamless autonomy (don't stall on transient limits).

## 6. Proactive budget discipline  ·  🛠️ partial (rules A/C/D/E/F/G shipped; 6B 🔗 ContextCurator, 6D hook optional)  ·  lane: workflow

Umbrella item: make existing capabilities into **automatic** budget discipline rather than manual
practice. Concrete mechanisms:

- **A. Exploration-always-via-subagent.** Broad searches / multi-file reads never enter the
  master's context — fan to `Explore`/subagents, keep only conclusions. (Caps master-context
  growth, the main cost driver in long sessions.)
- **B. Context-window hygiene via ContextCurator** (`cc_evict`/`cc_pin`). Auto-evict large stale
  tool results once their conclusion is captured; pin durable facts. 🔗 **Blocked / in-flight:**
  ContextCurator is the **user's own product**, not ours to build — **integrate its API when it
  ships.** See the project-memory note `contextcurator-is-users-own-product`.
- **C. Cheapest-capable-model routing** as a standing rule (mechanical → cheap, judgment/review →
  capable), applied everywhere, not just inside `Workflow`.
- **D. Proactive checkpoint at boundaries.** Auto-trigger `handoff`/`end-session` at phase/spike
  boundaries so the next session starts compact (as done at this project's spike gate). Pairs with 3.
- **E. Cache-window-aware pacing.** Coordinate work cadence + `ScheduleWakeup` with the ~5-min TTL;
  keep cache warm mid-task, let it cool when idle; retry within-window. Pairs with 1 and 5. ✅ Done: `tools/cache-countdown/PACING.md`
  is the rule (2026-12-05, [decision 0009](decisions/0009-delegated-rulings-applied-2026-12-05.md), proposed-applied).
- **F. Workflow token-budget directives** as standard practice — explicit per-phase budgets, fan-out
  scaled to budget, `log()` what's dropped.
- **G. Digest-first reading.** Maintain codebase digests (the `codebase-digest` skill, used for
  Halyard and the announcements app) and read those instead of re-reading source.
- **Serves:** low cost + context hygiene. **Cross-links:** B+G+D feed 3; E feeds 1 & 5.

---

## R. Remote Control  ·  🛠️ R1–R4 merged (#175) + E2E bridge (#183), awaiting owner phone smoke (R-build); R5 PWA v2 specified (#195, gated by G-R5)  ·  lane: product

See which sessions need the operator, and act on them, **from away-from-desk**, without being at the
machine running the app. Spec ([`superpowers/specs/remote-control-design.md`](superpowers/specs/remote-control-design.md))
approved 2026-12-06 ([decision 0012](decisions/0012-security-designs-approved-2026-12-06.md), gate `G-R`),
probes done (#160), R1–R4 merged (#175), and Playwright E2E bridge updated (#183); awaiting owner phone smoke (`R-build`).
PWA v2 expansion (`R5`: `/api/ws`-only bounded Work-Day Start Summary & Spinoff queue, non-rechecked Pause Overnight, and action-bound WebAuthn re-check for all remote mutations including `origin: remote` briefs, `queue: overnight`, session launch, and Overnight Broadcast) is specified in [`superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md) §4 and gated by `G-R5` ([decision 0008](decisions/0008-owner-approves-each-security-design.md)).

> **2026-11-29:** R was written as "drive the fleet from away-from-desk" and waited on an
> authentication change in `fleetd`. The engine is gone from this repository and so is that
> prerequisite. R is now about sessions, it stays last, and its design starts again from the questions
> below. The owner approves its spec before building (2026-12-05, [decision 0008](decisions/0008-owner-approves-each-security-design.md)).

- **What it will probably rest on:** the session daemon (O4). Something has to keep sessions alive and
  reachable when the app's window is not in front of the operator, and it has to authenticate
  whoever connects. R's spec should confirm or reject this.
- **A constraint that still holds:** nothing that can act with the operator's credentials is exposed
  as a raw forwarded port. That includes a process that can type into agent sessions.
- **Open design questions (for R's own brainstorm→spec):**
  - **Transport:** a tunnel or relay to an authenticated local process, or a thin cloud broker? A
    broker would have to be squared with the "local, no cloud service, no account" constraint.
  - **UI shell:** the app is a Svelte SPA wrapped in Tauri — could it *also* be served as a PWA/web
    client (same UI, two shells)?
  - **AuthN/Z for a remote human:** device pairing, short-lived tokens, and which actions a remote
    connection may take (view-only vs reply to a waiting session vs start a new one).
  - **Push:** "a session needs you" as an actual push notification to the phone (shares C8's event
    model).
  - **Reference designs (2026-09-27 competitive pass):** Orca's `orca serve --pairing-address` (headless
    server owns agents; desktop, web, mobile and CLI are clients; one-time pairing code; optional relay)
    and Herdr's one-client-many-servers model (each machine runs its own server; reconnects are
    independent per host, so one dropped machine never drops the rest). Study them before specifying
    R's transport.
- **Membership:** passes the test only if it stays an extension of the one window (see and resume
  sessions), not a new product surface.
- **Depends on:** O4 (expected); benefits from C8.

## V. Visual craft overhaul  ·  💡 planned  ·  lane: product

Raise the Workbench UI (item D) from functional to daily-driver polish. Each step builds on the one before.

- **V1. Design system and bundled typography.** Replace the CDN Google Fonts with a locally bundled modern
  sans and mono, so the app loads them offline; consolidate semantic elevation, color and spacing tokens in
  `cockpit/ui/src/app.css` for both themes. *Depends on:* D (shipped with O1, #100).
- **V2. Shared component library.** Extract the duplicated badges, pills, cards, modals, buttons and
  segmented controls into `cockpit/ui/src/lib/ui/` and move every call site onto them. *Depends on:* V1.
- **V3. Motion, surface polish and rich inline artifacts.** Smooth transitions and micro-interactions
  (respecting reduced motion), refined Workbench pane chrome, and inline diff, markdown and screenshot cards
  in the chat and turn views. *Depends on:* V2.
- **V4. Owner's visual craft sign-off** (gate). A side-by-side visual feel benchmark, before and after,
  confirms daily-driver polish. *Depends on:* V3.

## A. External approval queue  ·  💡 planned  ·  lane: product

Let an external source put work that needs the owner's approval in front of them, and take the decision
back, through the external-source contract (O5). The adapter stays on the other side, as O5 requires.

- **A1. Desktop external approval queue.** Render external approval cards supplied through the O5b
  contract: batch cards, a screenshot lightbox, a dry-run preview, single and batch decision actions, and
  a kill-switch status indicator. *Depends on:* O5b, V2.
- **G-A2. Owner's go-ahead for approval write-back security boundary** (gate). Owner approves the
  local seal and authentication design for A2 before implementation, matching decision 0008. *Depends on:* A1.
- **A2. Authenticated approval write-back and local seal bridge.** A Tauri command (in
  `cockpit/ui/src-tauri/src/lib.rs`) writes owner-authenticated, sealed decision receipts to the external
  approval store. *Depends on:* G-A2.
- **A3. Remote Control PWA approval triage.** Mobile-first one-tap approval cards, screenshot zoom and
  batch sign-off inside Remote Control PWA v2, each decision behind R5's action-bound WebAuthn re-check.
  *Depends on:* A2, R5.

## C. Competitive gap — Herdr, Omarchy, Orca  ·  researched 2026-09-27 · re-filed 2026-11-29  ·  lanes: mixed

A research pass on 2026-09-27 compared the Command Center with three agent-era tools:

- **Herdr** (herdr.dev) — a Rust agent multiplexer: a server owns the PTYs; agent state comes from
  screen manifests and hooks; a JSON socket API; SSH multi-machine.
- **Omarchy** (omarchy.org) — DHH's Arch + Hyprland distro. 4.x pre-wires nine agent CLIs, shows
  a plan-usage panel, and ships Herdr.
- **Orca** (stablyai/orca) — an Electron "agent development environment": worktree per task, 30–40+
  agent CLIs, diff review, run/task orchestration with decision gates, `orca serve`, mobile app.

The items kept here are **C7** (plan-usage panel) and **C8** (notifications), both now in O3. **C4**
(watch a running agent, type into it, take over a stuck one) is largely answered by hosted sessions in
O1; a session running somewhere else (another terminal, an editor) is not hosted by the app, so the app
shows what its transcript records and the operator resumes it here to steer it. **C10** (refresh the
competitor framing) closed on 2026-11-29 with the new vision document. The engine-side items (C1–C3,
C5, C6, C9) moved with the engine.

### Considered, not adopted (membership test)

- **An embedded editor or browser, Design Mode** (Orca): this rebuilds an IDE. The interface is laid out
  like an IDE, but it is a session board and has no code editor.
- **Deciding agent state by reading the screen** (Herdr): the organizer's session status is read from
  the session's transcript, not from the terminal screen, and it is a display estimate that nothing
  depends on.
- **OS-level integration** (Omarchy): Command Center stays cross-platform; Windows, macOS and Linux
  remain hard requirements.
- **A native chat renderer instead of terminals** (added 2026-11-29): not adopted for now. Hosting the
  agent's own terminal UI gives every agent feature on day one and works for any agent CLI. Revisit
  if a provider offers no terminal UI.

## E and P. Engine sections — moved

Sections E and P moved with the fleet engine to its own private repository on 2026-11-29. See "Moved
with the engine" near the top of this file.

## Hardening backlog (session-state plugin — item 3 Tier 1)

Non-blocking follow-ups carried over from the session-state plugin port (PR #30, merged 2026-06-23;
see [`docs/handoff/2026-06-21-session-state-plugin-shipped.md`](handoff/2026-06-21-session-state-plugin-shipped.md)).
The plugin is shipped and green; these are known edge cases, not regressions.

**✅ CLEARED (2026-07-16) — all four merged.** H1 (`resolve.mjs` semver sort), H2 (`lock.mjs`
torn-token steal), and H3 (`keying.mjs` malformed-meta collision) landed via **PR #31**; **H4**
(`keying.mjs` path-separator spurious collision that blocked `save-state` capture) landed via **PR #34**
— its merged fix also *heals* the stored path to canonical form so the mismatch cannot recur. The hard
release gate (H1) and the whole hardening backlog are cleared.

- **Follow-up (not a code item):** the *installed* session-state plugin on this machine is still
  v0.1.0 (pre-H1–H4); the fixes are on `main` but not re-released/reinstalled. Release it as **0.2.0**
  (decided 2026-12-05, [decision 0007](decisions/0007-certificates-after-the-smoke-run-then-release.md); waits for the owner's go).
- **Serves:** context hygiene (item 3 Tier 1 reliability).

---

## Dependency notes (for sequencing / Swarm Handoff lane-carving)

- **Session organizer (O):**
  - **D follows O1 and comes before further features.** O2 then watches the result.
  - **O2 gates everything after it.** Nothing later in the build order should be built on a build that
    has not been through the watched run.
  - **C8** needs the session status from O1. **C7** and **C8** are independent of each other.
  - **O4** is expected to come before **R**: R needs something that keeps sessions alive and reachable
    away from the app's window. R's spec should confirm this.
  - **O5** can be specified once O1's session model has settled. Its first user is outside this
    repository.
  - **O6:** a launch profile can be added at any time; a new session source should wait until the
    source interface has been through O2.
- **Workflow lane (unchanged):**
  - **6B** 🔗 waits on the user's ContextCurator shipping.
  - **3 Tier 2** 🔗 needs the claude.ai connector reliably available; Tier 1 can proceed now.
  - **2 (Swarm Handoff capability)** is best built *after* the hand-made Swarm Handoff doc proves the
    format.
  - **Recurring theme:** 1, 5, and 6D/E all orbit the prompt-cache window — treat them as one coherent
    "cache-economics" cluster when scheduling. They were written for the 5-minute lifetime; a session
    can also use a 1-hour lifetime.
- **Release gate:** cleared — the entire hardening backlog (H1–H4) is merged (PR #31 + #34); the
  session-state plugin release is 0.2.0 ([decision 0007](decisions/0007-certificates-after-the-smoke-run-then-release.md)).

## Nice to have

- **N1. New session finds folders it has never seen** (owner, 2026-12-04) · ✅ merged (#169): folder search in New session also finds folders on disk that no session has run in and that were never added.
