---
stage: Build
readiness: "session organizer first build built and machine-checked on Windows, not yet watched by a person, not merged; optional fleet engine shipped"
updated: "2026-11-29"
name: "Command Center"
base_branch: "main"
test_cmd: "cargo test --workspace"
---

# Command Center — Status

_Canonical, living status. The **State summary** below is rewritten in place each session; the
**Session log** is appended newest-first. Supersedes the scattered `docs/handoff/*` snapshots (those
are frozen history). The front-matter above is the Local-Tracker U1 stage marker — the cockpit reads
its own `STATUS.md`, so the Command Center appears on its own board as a `local:` card._

## State summary

**TL;DR (2026-11-29).** **The Command Center changed direction on 2026-11-29. It is now a session
organizer:** a lightweight, free, single-window desktop app that organises coding-agent sessions
across many project folders, with Claude Code as the first and primary agent. A *session* is one
conversation with a coding agent, together with its saved history. **The first build now exists on
`feat/session-organizer`, uncommitted. Its automated checks pass on Windows, and an automated smoke
run of the real debug app passed on Windows 11 on 2026-11-29. No person has watched or operated the
app yet.** Nothing has built or run it on macOS or Linux, and no interactive Claude Code session has
been run inside it. Nothing is committed, merged or released; `main` still holds the earlier fleet
cockpit. The dated record, with what is not verified, is under "Checked on 2026-11-29" below.
The fleet engine (`fleetd`, `fleet-core`, the harness protocol crates) stays in the repository,
tested, as an **optional** component that is off by default. Orchestration belongs to a separate,
private orchestration project by the same owner (called *the orchestrator* here); the Command Center
does not orchestrate. The vision is in [`command-center-vision.md`](command-center-vision.md) and the
plan in [`ROADMAP.md`](ROADMAP.md).

**Built on `feat/session-organizer` (uncommitted; machine-checked on Windows; not yet watched by a
person).** What the first build (roadmap O1) contains:

- the IDE-style shell: an activity bar and a status bar, with the views Sessions, Projects, Fleet and
  Settings. It replaces the "tactical HUD";
- the Sessions view: a project tree, a status dot and a cache readout with a fuse bar for each
  session, tabs, hosted terminals, read-only transcripts with a Resume action, and an inspector;
- the Rust backend: a session index over `~/.claude/projects`, a terminal host, config persistence, a
  native folder picker, close-to-tray, and opening web links in the external browser;
- the fleet daemon made optional and off by default, with the Fleet view and the Projects board as
  secondary views.

The requirements this build was written to are listed under O1 in [`ROADMAP.md`](ROADMAP.md), with
which of them the automated run exercised. Session status (working, waiting on the operator, idle) is
a heuristic read from the transcript, and the cache time is an estimate.

The interface-to-backend contract for this build is `cockpit/ui/src/lib/sessions/types.ts`. **Known
limit of the design:** hosted sessions belong to the app's process, so quitting or updating the app
ends them until the session daemon (roadmap O4) exists. **Known limits of the first build, found on
2026-11-29:** sessions deleted from disk stay listed until the app restarts; and terminal output
emitted in the instant a reloaded window re-attaches can appear twice, because the contract has no
byte offsets. **Still true of the build:** the bundle lists the fleet daemon as a required binary, so
`npm run sidecar` must run before the app builds.

**Build order (set 2026-11-29; supersedes the 2026-07-16 order).**
1. The first build (O1) — built and machine-checked on Windows; not yet watched by a person.
2. Hardening and a watched smoke run of it (O2) — Windows, then macOS and Linux.
3. Notifications when a session needs the operator (C8) and a plan-usage panel (C7).
4. A session daemon (O4), so sessions survive the app exiting or updating.
5. The external-source contract (O5), which the orchestrator's adapter will use.
6. More session sources and launch profiles for other agent tools (O6); Antigravity is the first
   named candidate.
7. Remote Control (R).

**Parked 2026-11-29** (kept in the roadmap's section P with the reason, not deleted): the harness
supervisor track (SP-2a/b/c, SP-3, SP-4), the "factory" milestone plans, Local-Tracker Phase 2
dispatch, and the engine-side competitive-gap items. Roadmap decision **P5** ("engine or
environment?") is **resolved: environment**.

**Checked on 2026-11-29, against `feat/session-organizer` at `7015609` plus uncommitted work.**
Everything in this record was run on Windows. Nothing in it was watched by a person.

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
- Branch protection on `main` requires **two** checks, `cargo test (workspace)` and
  `harness conformance`. The older text below says one.
- No pull request is open on GitHub. No tag exists.

**NOT verified:**
- **No person has watched or operated the app.** The watched smoke run (roadmap O2, the **Smoke** row
  of the human-gated table) is still to do, on Windows first.
- **macOS and Linux.** Nothing has compiled the build there and nothing has run it. CI on those
  platforms will be the first check.
- **An interactive Claude Code session inside the app.** Only `claude --version` and a plain terminal
  have run. Starting a new agent session, resuming a real one, and the status and cache indicators
  changing while an agent works are unproven in the real app; they are covered by unit tests with
  fakes and by the mock in a browser.
- **The tray icon and its menu.** The window hides and the process survives, but nobody has clicked
  the icon or the menu.
- **The folder picker returning a chosen path; quitting with live sessions; the fleet autostart
  setting at launch.**
- Session status is a heuristic read from the transcript, and the cache time is an estimate.
- **Nothing is committed, merged or released.** `main` still holds the earlier fleet cockpit.

**Also changed on the branch on 2026-11-29.** The fleet engine has no built-in target repository any
more: a real mission needs `CC_REPO_URL` and `CC_REPO_SLUG` in the daemon's environment and is
refused with HTTP 400 otherwise; demo mode needs neither. The dashboard's environment variables were
renamed and are now `FEEDBACK_BASE_URL`, `FEEDBACK_TOKEN` and `ANNOUNCE_API_URL`.

_Everything from here to **Next steps** was written on or before 2026-09-11 and is kept as the
record. It was not re-audited on 2026-11-29. A paragraph the direction change makes stale is marked
**Historical**. Merged since it was written and not reflected in it: #76 (CI asserts the bundle's
contents), #77 (testing-plan re-run), #78 (smoke run 4), #79 (harness protocol SP-1), #80
(competitive-gap roadmap pass), #96 (SP-2a spec), #97 (factory plans), #98 (clippy fix) and #99 (docs
graph)._

**As of 2026-09-11.** The **control plane and workflow layer are feature-complete and tested**, the repo is
**public**, and `main` is **branch-protected**, with `cargo test (workspace)` as the required check.
**The embargo guard was removed 2026-08-30** (operator decision; the embargo was lifted 2026-08-29) —
hooks, script, CI job and denylist are all gone, and `embargo guard` has been **dropped from the
branch-protection required checks**, without which every PR would have hung forever on a check that
no longer reports. **CI is now a real gate**: #60 (merged 2026-08-15)
added rustfmt, clippy, `svelte-check + tsc`, vitest and — critically — `cargo test (cockpit)`, which
had **never run in CI at all** because `cockpit/ui/src-tauri` is a standalone cargo workspace the
root `--workspace` never reached. Five of seven test tiers were advisory until that landed. The
**superseded guard digests are out of public history** (targeted 9-commit `filter-repo` rewrite).
**The interactive smoke is FINISHED.** Run 2 (dev) and **Run 3 (packaged, 2026-08-16)** are both
complete, and **#49 is MERGED** (`e2fc3ce`) — the product shell is no longer roadmap. Run 3 scored
**9 PASS / 2 BLOCKED / 2 NOT RUN / 0 FAIL** and, with
the fixes that followed, closed **five** defects: **D-7** (view-plugins received no state at all),
**D-8** (**the packaged bundle shipped no plugin root — no shipped build could load a view-plugin**),
**D-2** (every plugin was granted every capability; now fails closed), **D-4** (re-verified packaged:
0.23 s cold exit, 5.27 s with 10 containers) and **D-5** (investigated, **did not reproduce**).
Across both runs, **`db74a47` is CONFIRMED twice** — 1,127 samples in dev and 632 in packaged, zero
unresponsive in either.

**September 2026 — the integration with a private feedback service shipped and D-3 is fixed.** Seven PRs landed between
08-31 and 09-08. The `feedback` source adapter is **no longer unstarted**: #65 landed the adapter and
its read seam, #66 pinned the wire contract consumer-side, and #67 wired the `feedback_issues` Tauri
command — without which the adapter had nothing to read at runtime. **#68 fixed D-3**: fleetd serves a
CORS allowlist (deliberately never `Any` — the daemon binds loopback but takes commands, and loopback
is reachable from every website the operator's browser visits). **#69** corrected the Announce lane,
which switched on a status vocabulary a private announcements app has never emitted — `awaiting_approval`, the
approve-before-post gate, classified as nothing and **silently never blocked**. **#70** transplanted
reqdrive's prompt discipline into the engine (W2) and recorded that W2's story-shaped half depends on
W6, a dependency the convergence plan never stated. **#71** ran rustfmt after the fmt gate had been red
since #67.

**✅ The feedback service has moved OUT of this repo (2026-08-30) — the pivot is complete.** A feedback
pipeline — authenticated bug reports deduplicated into GitHub issues — was built as a subdirectory
here (PR #64, 82 tests, fully reviewed). That was the wrong repository. It now lives in
**its own private repository**, extracted with
`git subtree split` so all **17 commits** kept their TDD and review history with that subdirectory as
the repo root. Verified on the extracted tree before pushing: `npm ci` clean, `npx vitest run` →
**82 passed, 1 skipped**, `npm run check` → exit 0. The spec and plan moved with it
(`docs/design.md`, `docs/plan.md`); the plan gained a **Defects found during execution** section
recording six defects in its own reference code, all fixed in `src/`.

**Nothing had to be stripped from this repo.** The subdirectory never existed on `main` or on
`chore/remove-embargo-guard` — only on PR #64's branch — so closing that PR was sufficient, and its
`vitest` CI job never reached `main` either. **PR #64 and PR #63 are both closed, not
merged.** Extraction detail and the six defects are in
[`docs/handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md`](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).

**The integration is BUILT (2026-09-06).** The `feedback` source adapter reads the feedback service's
`GET /v1/issues` through the `feedback_issues` Tauri command (#65 → #66 → #67). All three traps the
spec settles were honoured: cards are **`Idle`, never `Build`** (`sortedCards` ranks `Build` above
`Live`, so one old bug would outrank a live production project); **`Blocked` only for an open
crash-labelled issue with no assignee** (`blockedCount` is the board's "NEEDS YOU" headline — a
condition that never clears poisons it); and **`family` remains inert** — written by three adapters,
read by nothing. `FEEDBACK_BASE_URL` has **no default**: unset means "Intake is not configured on this
machine", which the adapter must distinguish from "configured but unreachable". **Not yet exercised
against a live instance of the feedback service.**

**✅ The fleetd spend-cap race is root-caused (2026-09-11), and the cap is not broken.**
`server::tests::concurrent_missions_cannot_both_breach_the_cap` went red again on `main` at `e1e8ab7`
([run 34279913946](https://github.com/adbarc92/command-center/actions/runs/34279913946)) inside
`cargo test (workspace)` — the **only required check**, so it could block any merge at random.
Instrumenting the admission check with the value it observes proved the atomicity the test asserts
**is held**: 200/200 runs read `16.00` then `21.00` and refused. The flake was the *scenario*.
`create_mission` spawns a real driver; a `demo` unit reaches `done` almost immediately; and
`committed_spend` counts a **terminal** unit by its actual `cost` rather than its
`MAX(usd_cap, cost)` reservation (deliberate, for a rolling-24h cap). So a unit that finished first
dropped the total from `21.00` to **`16.09`**, and the second mission was **correctly** admitted.
Seeding 19.95 rather than 16 makes the refusal hold either way — `24.95` live, `20.04` finished.
Filed as **#72**; fix on `fix/flaky-cap-race-test`. The `.ok()` that swallows `upsert_unit`'s error,
long the prime suspect, is **exonerated as the cause** — though it remains a latent fail-open
(a failed insert would admit a mission with no reservation recorded) worth its own issue.

**Historical — superseded 2026-11-29. Vision as it stood:** the Command Center is the operator's
**one-stop shop for agentic engineering** — dispatch work, see every project's stage, act without
alt-tabbing, host the other tools inside it, and (future) **remote-control** it from away-from-desk.
**Feature-complete before launch.**

**Historical — superseded 2026-11-29. The build order locked on 2026-07-16 (auth-foundation-first):**
1. **Local-Tracker Phase 2 dispatch** — the keystone (viewer → command surface) + the loopback-auth
   foundation Remote Control reuses. Specced (Option A), **not built**. _Now parked._
2. **Embedding swarms — SHIPPED.** #49 merged 2026-08-16 (`e2fc3ce`); the cockpit plugin runtime is
   on `main`.
3. **Design overhaul** (needs Claude Design output). _Now folded into the first build as the
   IDE-style interface._
4. **Remote Control** — brainstorm→spec after Phase-2 auth lands. _Still last; no longer waits on
   Phase-2 auth._

**Open PRs (as of 2026-09-11).** None open on GitHub. `fix/flaky-cap-race-test` (#72) is pushed and green locally, but
**its PR is not yet open**: the repo's TDD-gate hook blocks `gh pr create` because the diff adds no
new `#[test]`, even though every changed line is inside `mod tests`. It needs a gate exemption or a
human-run `gh pr create`. #49 merged 2026-08-16.

Items 1.2 / 1.4a / 1.7 were **BLOCKED** behind **D-3** and are now **unblocked**: #68 (merged
2026-09-08) gives fleetd a CORS allowlist covering the Tauri webview on both platforms (the origin
differs — `tauri://localhost` vs `http://tauri.localhost`) and the Vite dev server, overridable via
`FLEETD_ALLOWED_ORIGINS`, credentials disabled. **The three smoke items have not been re-run since**,
so the ops grid is *expected* to populate but that is unverified. _Later record: smoke run 4
(2026-09-14, in `spikes/SPIKE-RESULTS.md`) dropped 1.2 and 1.7 because they need real units, and
passed 1.10._

**Testing plan.** `docs/testing/PLAN.md` (first run 2026-08-13) ranks gaps by likelihood × impact
across seven tiers. **Reconciled by hand on 2026-08-16** (§1 "Reconciliation") because it had gone
materially stale: it claimed CI has "exactly three jobs" (it now runs **nine** checks), and it still
ranked `GAP-006`/`GAP-008`/`GAP-010`/`GAP-012` at the top when runs 2 and 3 had verified all four.
Those rows are struck through pending a real scan; their `status` fields were **deliberately left
`open`**, because status is human-owned and retirement belongs to a scan, not a hand edit.

**`GAP-132` was added and is now rank 1** — the register entry for the pattern behind D-1/D-2/D-4/
D-7/D-8. Six items still **await human ratification** (§3), including `spine_weight`, the Impact axis
of every score in the file. **A full `testing-plan` re-run is the top-value next action.** _Later
record: #77 (merged 2026-09-14) is a testing-plan re-run; read `docs/testing/PLAN.md` for its current
state, including what is still awaiting ratification._

**Known gaps / blockers.**
- **Embargoed token remains in git history** (~193 commits) — deliberately out of scope, unchanged.
  Removing it from HEAD drops it out of code search, which was the goal. Nothing on any branch tip
  carries it.
- **Old digest objects are still fetchable from GitHub by exact SHA.** The rewrite removed them from
  the branch, from history browsing, from code search, and from every future clone — but a force-push
  does **not** delete unreachable objects. Verified still served: commits `6016495` / `eb832bd` and
  blob `ee0ed06`. **Requires a GitHub Support ticket** asking them to garbage-collect unreachable
  objects on this repo. Until then the exposure is "attacker needs the 40-char SHA", not "gone".
- **Gate 5 is now CLOSED, and 1.9b was a real defect.** Root-caused in Smoke run 2: the
  `ExitRequested` handler called `api.prevent_exit()` unconditionally then `app_handle.exit(0)`,
  which re-emits `ExitRequested` — an **infinite exit loop**. Measured: no window, `Responding=True`,
  **spinning at 93.9% of a core, 309 s of CPU burned**. **Not** a `tauri dev` artifact (`cargo` was
  blocked *on* the app, not holding it open). Fixed by a `ShutdownGuard` (`2ab1b49`) and **verified
  in a watched window**: exits in ~1 s, 0.19 s total CPU. Note `0d05f55` made this *worse* while
  appearing to rule it out — idempotent teardown turned a slow loop into a hot one. This also
  explains the standing "don't rebuild the tauri crate while the app runs" trap.
  **Re-verified in the packaged build (run 3):** 0.23 s cold exit, and **5.27 s with 10 containers
  up** — including full teardown, sidecar reaped and port 8787 released.
  **Still open, but lower urgency than assumed:** `stop_all_owned(30_000)` still runs synchronously
  inside the `RunEvent` callback, so exit is blocked for as long as teardown takes. Dev run 2 saw
  ~2.5 min; packaged run 3 measured **5.27 s**, so the architectural concern stands but the observed
  cost does not. **Needs a fix-or-accept decision** with that measurement attached.
  `docs/SWARM-HANDOFF-plugin-runtime.md` still overstates P3 as "GO"; unchanged.
- **Gate 5's success criterion used the wrong instrument.** Run 1 recorded PASS on "`docker ps`
  empty". `docker ps` shows only *running* containers and cannot see the `Created`/`Exited` residue
  teardown left — residue which then broke run 2's first launch with a container-name conflict.
  Assert on **`docker ps -a`** scoped to the project. Run 2's teardown genuinely does better: 27→17
  total, i.e. ten containers **removed**, not merely stopped.
- **The systemic pattern, now FIVE instances and filed as `GAP-132`.** D-1, D-2, D-7, D-8 and D-4 are
  one shape: **the dev path is exercised; the path that ships is neither wired nor asserted.**
  `pluginSrc` was tested against the broken string; `negotiateCapabilities`' result is discarded;
  `bridge.test.ts` drives fakes so real `$state` proxies are never exercised; and the bundle simply
  never carried the plugin root. **Twice a test actively *defended* the defect** — `loader.test.ts:52`
  and `bridge.test.ts:360` both asserted the broken behaviour as correct, which is worse than absent
  coverage because it converts a gap into a false guarantee.
  **Correction worth keeping:** it is tempting to say "CI never builds the app". **That is false** —
  `ci.yml:311` runs `tauri build` on all three OSes and uploads artifacts. Nothing looks *inside* the
  bundle, which is how D-8 passed a **successful** build. The cheap fix (unzip a CI artifact, assert
  two files exist) is written up in `GAP-132`.
- **The announcements app's `video` service busy-polls at ~100% of a core while idle** (last log line is just
  `video worker started, listening on …`). Different repo, not a #49 blocker, but it skews any
  performance observation made while the announcements app's stack is up. Worth filing against that app.
- **Optional cockpit screenshot** for the README (needs a GUI session; the architecture diagram
  stands in).
- **Historical — superseded 2026-11-29. Roadmap remainder as it stood:** cockpit design overhaul,
  Local-Tracker Phase 2 dispatch, Remote Control. The current order is at the top of this summary.
- **Launch gates (out-of-repo):** code-signing certs and one signed release run. One live paid T1
  mission (S3) was a launch gate until 2026-11-29; the engine is now optional, so it is no longer one.

_**Release tagging is deliberately deferred**, decided 2026-08-09 — not an oversight, and it should
stop surfacing as an audit finding. `release.yml` fires on any `v*` tag and publishes a **public**
GitHub Release with bundles attached; the only repo secret configured is `EMBARGO_GUARD_CONFIG`, so
none of the seven signing secrets exist and a tag today would publish **unsigned** installers
(SmartScreen / Gatekeeper friction). The first release should be a signed one. Revisit once certs are
purchased._

_Resolved 2026-07-25: repo went public; CI runner billing is moot (Actions is free for public repos).
The TDD-gate hook is **not** path-blind: it is content-aware and counts `#[test]` additions; the real
failure was a **stale local `main`**. Resolved 2026-08-09: branch protection, the digest rewrite, and
the branch/worktree pruning below._

**Next steps (rewritten 2026-11-29).** _Open issues on 2026-11-29: #52, #54–#59, #61, #72–#74,
#81–#95._
1. **The owner reviews the uncommitted work on `feat/session-organizer`; then commit it and open a
   PR.** The first build and its checks are done (see "Checked on 2026-11-29" above), but nothing is
   committed. CI on macOS and Linux will be the first check of this code on those platforms.
2. **Run the watched smoke (O2)** on the packaged build as well as the dev build: Windows first, then
   macOS and Linux. It must cover what the automated run did not: an interactive Claude Code session
   started and resumed in the app, the status and cache indicators changing while the agent works, the
   tray icon and its menu, the folder picker returning a chosen path, quitting with live sessions, and
   the fleet autostart setting at launch. Take the README screenshot (#59) of the new interface
   during it.
3. **Make an accuracy pass over the status text after the watched run.** Three places state how far
   the first build has been checked: "Features and status" in `README.md`, the top of this summary,
   and O1 in `ROADMAP.md`. On 2026-11-29 they were brought up to date with the automated checks and
   the automated smoke run; they still say no person has operated the app.
4. **Triage the GitHub issues the direction change affects** (an owner action; none was changed this
   session). **#55** and **#81–#94** belong to parked work. **#56** (design overhaul) is answered by
   the first build's interface once that is verified. **#57** (Remote Control) still says it waits on
   Phase-2 auth.
5. **Bring the last out-of-date document into line:** `docs/design/claude-design-brief.md` still
   describes the fleet cockpit as the product. `docs/quickstart.md` and `cockpit/ui/README.md` were
   rewritten on the branch on 2026-11-29, and the product name in
   `cockpit/ui/src-tauri/tauri.conf.json` is now "Command Center"; all three are uncommitted. Check
   the two rewritten documents against the result of the watched run.
6. **Engine defects stay open** (roadmap section E): **#72** (flaky cap test), **#73** (the review
   gate passes when the `BLOCKERS=` marker is absent) and **#74** (`create_mission` drops
   `upsert_unit`'s error). A local branch, `fix/forensic-remediation`, holds unmerged commits whose
   subjects name #72 and #73; they were not reviewed this session.
7. **#95 — make the advisory checks required and add a Windows CI job.** `fmt + clippy`, the frontend
   checks and `cargo test (cockpit)` still cannot block a merge.
8. **#52 — file the GitHub Support ticket** to GC unreachable objects. No build, no GUI; the cheapest
   open item and the only one closing a real exposure.
9. **Decide D-4's second half** — `stop_all_owned` synchronous in the `RunEvent` callback, measured at
   **5.27 s** packaged (vs ~2.5 min in dev): fix, or accept with the measurement attached. _Carried
   over from 2026-09-11 and not re-checked. The first build changes when the daemon starts, which may
   change this question._

_What became of the 2026-09-11 list: its step 3 was done (the two fail-opens are filed as #73 and
#74); step 4 by #77; step 5 by #76; step 8 was overtaken by smoke run 4. Step 2 is now #95. Step 9
("resume the roadmap: #55, then #56, then #57") is superseded by the build order above. Step 10 told
every clone to set `core.hooksPath` to `.githooks`; that directory went with the embargo guard on
2026-08-30. Step 1 (open the PR for `fix/flaky-cap-race-test`) was not re-checked; #72 is still open._

_Also open: **#54** (retire the spike branches/worktrees — the three stale worktrees were pruned
2026-09-11; the local-only branch deletions await a go-ahead), **#58** (signing certs → first signed
release), **#61** (plugin loading model: blank tabs with no loading or
failure affordance). **#51** (the packaged smoke) and **#53** are resolved._

## Session log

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
the State summary under "Checked on 2026-11-29". **No person has watched or operated the app, nothing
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

**Private project names.** Names of unrelated private projects were removed from the working tree on
this branch; the git history is unchanged, pending the owner's decision on a one-time history rewrite
(the **History** row in the roadmap's human-gated table).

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
- **Not done:** #52 (GitHub Support GC ticket) needs the operator's account. The interactive smoke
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
- **Superseded guard digests removed from public history.** The earlier framing treated this as the
  same 193-commit rewrite that was ruled out for the embargoed name. It wasn't: the digests entered at
  `6016495` (#45) / `eb832bd` (#46), so only **9 commits** were at or after that point, and the repo
  had **0 forks / 0 stars / 0 watchers**. Scoped `git filter-repo --path .embargo-guard.json
  --invert-paths --refs 6016495~1..main` in a throwaway clone; force-pushed; protection restored.
  Verified: 208 commits before and after, **199 SHAs preserved**, HEAD tree byte-identical
  (`b8ad776`), the 4 commits that carried the file differ only by it, the other 5 are unchanged,
  and CI is green on the rewritten head.
  - **First attempt was wrong and was discarded.** An unscoped `filter-repo` rewrote **177 of 208**
    commits back to the repo's second day, because `fast-export` strips GPG signatures and 47 merge
    commits are GitHub-signed — changing those cascades to every descendant. Caught by comparing the
    old and new SHA sets before pushing anything. The `--refs` range fixed it; 43 of 47 signatures
    survive (the 4 lost are the rewritten merges, unavoidable).
  - **Still outstanding:** GitHub keeps unreachable objects. `6016495`, `eb832bd` and blob `ee0ed06`
    are **still served by the API**. Needs a Support ticket. Recorded as a gap above.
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
  `docs/status-embargo-remediation` — the last two were also the local refs keeping the removed digest
  blobs alive). Removed the 2 agent worktrees whose commits are contained in #49, reclaiming ~1.8 GB.
  The two P3/P4 spike worktrees were **kept deliberately** until the smoke passes — they are the only
  working reproduction if it fails.
- **Release tagging deferred**, with the reasoning recorded above so it stops resurfacing.
- **All outstanding work filed as issues #51–#59.** Session handoff brief:
  [`docs/handoffs/f168e21d-9124-4dbd-b962-11f5116d47ab.md`](handoffs/f168e21d-9124-4dbd-b962-11f5116d47ab.md)
  — includes the history-rewrite trap (scope `filter-repo` with `--refs`, or signature-stripping
  cascades it to 177 of 208 commits) and the unresolved questions carried out of this session.

### 2026-07-26 — Correction: the guard was fail-open in every worktree (PR #48)
- **Found while sweeping for leftovers.** `core.hooksPath` was set to the *relative* `.githooks`,
  which git resolves against **each worktree's own root**. All four worktrees sit on branches that
  predate the guard, so they have no `.githooks/` — git found no hook and committed without checking.
  Demonstrated by committing the embargoed token in a worktree: **it went straight through.** That
  commit was reset immediately, was never pushed, and the branch is clean.
- **Fixed.** `core.hooksPath` is now absolute (per-clone config, documented in the README), and the
  hooks resolve the guard by their own path rather than `git rev-parse --show-toplevel`. The guard
  falls back to a denylist beside its own script, so an old worktree uses this checkout's denylist
  instead of failing closed on every commit. Verified: the same probe is now **blocked in all five
  checkouts**, and clean commits still pass.
- **Regression test added**, plus a fix to a vacuous assertion in it — the first version only checked
  for exit 1, which "blocked on a match" and "failed closed" both produce, so it passed even with the
  fix reverted. Caught by a sabotage run. 13 tests, non-vacuous.

### 2026-07-25 (later) — Correction: the guard's own denylist was crackable (PR #47)
- **What was wrong.** #45 committed the denylist as salted SHA-256 digests, on the reasoning that a
  digest is not plaintext. True, but the wrong bar: these tokens are **low-entropy**, and the salt has
  to ship beside the digest for the guard to work, so it stops rainbow tables and nothing else.
  Measured, not theorised — the 10-digit phone digest fell to a targeted search in **22.6 seconds on
  one CPU core** (~9.1M candidates, single-threaded Node). A committed digest of a low-entropy secret
  is a slow-release copy of that secret. Caught by an automated security review, correctly.
- **Fixed.** The denylist left the repo: `.embargo-guard.local.json` (gitignored) locally, the
  `EMBARGO_GUARD_CONFIG` repo secret in CI, resolved via `$EMBARGO_GUARD_CONFIG` /
  `$EMBARGO_GUARD_CONFIG_FILE` / the local file. Nothing about the tokens is committed — not
  plaintext, not a regex, not a digest, not a length. Salts regenerated, since the old ones published.
- **Residual, needs a decision.** The superseded digests remain in public history (#45, #46). For the
  embargoed name this adds nothing — its plaintext is already in ~193 commits of that same history.
  For the **two personal-contact patterns it is a genuinely new exposure**: they were never in this
  repo before #46 put their digests here, and a phone number cannot be rotated. Options: leave it
  (obscure — an attacker must notice the digests, guess what they are, then search), or rewrite
  history, which was ruled out for the name and would have to be reconsidered on its own merits.
- **Process lesson.** Adding those two entries was scope creep past the brief, taken after nearly
  writing both values into an attestation line — the very shape of the original bug. The near-miss
  was real, but the fix belonged in an untracked file from the start.

### 2026-07-25 — Closed an embargo leak on the public default branch
- **The leak:** the 2026-07-24 entry below asserted an embargo scan was clean and **named the
  embargoed string inline to say so**. The attestation was itself the violation, and it shipped to the
  public default branch (and into code search) with the go-public flip.
- **Removed from HEAD (PR #44):** restated the line with a placeholder, keeping the audit trail (that
  the scan ran, over what surface) while dropping the name. Applied on `main`; local
  `docs/status-refresh` — already merged via #42, zero unique commits, remote-deleted — was
  fast-forwarded rather than given a duplicate commit, so no in-flight branch can reintroduce it.
- **History left alone, deliberately.** No `filter-repo`, rebase, or force-push. HEAD removal is what
  drops it from code search; rewriting 193 public commits is a separate decision.
- **Made non-repeatable (PR #45, corrected in #47):** a **digest-based embargo guard**. A grep-based
  guard would have to embed the string it screens for, recreating the bug — so the guard slides a
  window over normalized text and compares salted SHA-256 digests. The denylist is **not committed**
  (see the correction entry above). Normalization (lowercase, strip outside `[a-z0-9]`) defeats case,
  punctuation, markdown
  emphasis and line wrapping. Runs at **pre-commit** (staged blobs), **commit-msg** (messages are as
  public as the tree), and as the **`embargo` CI job** (all tracked files + branch commit messages),
  since a hook is bypassable with `--no-verify`. Fails closed; no allowlist by design.
- **Verified it fires:** blocked a real commit on the contiguous string, on a token split across a
  line break, and on a case-mangled punctuation-separated variant; blocked a bad commit message; and
  failed closed on missing/corrupt config. Sabotage-tested the `--all` CI path locally — deliberately
  **not** in CI, since that would mean pushing the token to a public repo.
- **Scope check:** swept all 7 public branches and all 12 local branches — only `docs/STATUS.md:66`
  ever carried it. The two personal-contact patterns on the embargo list are absent from the tree.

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
