# Command Center — Roadmap

> The single roadmap for the Command Center: everything planned, deferred or parked. App-plugins-specific
> roadmap items live in
> [`docs/superpowers/specs/2026-06-07-app-plugins-design.md` §5](superpowers/specs/2026-06-07-app-plugins-design.md);
> this file holds the broader product + workflow backlog.
> Last updated: **2026-11-29** (direction change: the Command Center is now a **session organizer**.
> New section **O** and a new build order that supersedes the 2026-07-16 one; decision **P5** resolved
> as *environment*; the planned fleet-engine work is **parked** in section **P**; C7 and C8 move up;
> North Star and membership test restated. Later the same day, **O1's status was brought up to date**:
> the first build exists on `feat/session-organizer`, its automated checks and an automated smoke run
> pass on Windows, and the watched run (O2) is still to do).
> 2026-09-27 (competitive-gap pass against Herdr, Omarchy and Orca: new section
> **C** and human-gated decision **P5**; Remote Control (R) gains reference designs).
> 2026-09-11 (work-audit reconcile: **P3 and P4 are resolved and the embedding work
> shipped in #49**, merged 2026-08-16; the `feedback` adapter shipped (#65–#67); **D-3 fixed**
> by #68 so the cockpit can reach fleetd; the CI-billing note below is moot — the repo went public
> 2026-07-25 and Actions is free for public repos).
> 2026-07-16 (work-audit reconcile: #36 Local-Tracker Phase 1 shipped; hardening
> backlog H1–H4 all merged; vision sharpened to "one-stop shop for agentic engineering"; Remote
> Control added as a future pillar; auth-foundation-first build order locked).
> 2026-06-25: H1–H3 shipped (PR #31), H4 (PR #34). 2026-06-11: items 1, 4, 5 shipped; 2, 3, 6 partial.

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
| **Remote reach** (last) | **R Remote Control** |
| **Workflow lane** (how the agent operates; unchanged by the direction change) | 2 Swarm Handoff · 3 Context offload · 5 Rate-limit retry · 6 Budget discipline |

> **Superseded 2026-11-29.** The earlier North Star was "Leverage Claude Code as intelligently,
> seamlessly, and autonomously as possible — keep costs low through intelligent resource use, maintain
> good context hygiene, and ship useful code autonomously." The earlier synthesis (2026-07-16) was "the
> operator's one-stop shop for agentic engineering", with the fleet engine as its spine and
> "feature-complete before launch". Both are kept here as the record. The workflow-lane items below
> were written under that North Star and still describe how agents are operated in this repository.

### Build order (set 2026-11-29)

1. **The session organizer's first build** (**O1**) — the new shell, the session index, hosted
   terminals, and the cache and status indicators. 🛠️ **Built on `feat/session-organizer` (not
   merged). Its automated checks and an automated smoke run pass on Windows. Not yet watched or
   operated by a person, and not yet built or run on macOS or Linux.**
2. **Hardening and a watched smoke run of that build** (**O2**) — on Windows, then macOS and Linux.
3. **Notifications when a session needs the operator, and a plan-usage panel** (**O3** = **C8** + **C7**).
4. **A session daemon** (**O4**) — so sessions survive the app itself exiting or updating.
5. **The external-source contract** (**O5**) — which the orchestrator's adapter will use.
6. **More session sources and launch profiles for other agent tools** (**O6**) — Antigravity is the
   first named candidate.
7. **Remote Control** (**R**).

**This supersedes the order locked on 2026-07-16** (auth-foundation-first). What became of its steps:

1. *Local-Tracker Phase 2 dispatch* — never built. ⏸️ Parked with the engine work (section **P**).
2. *App-plugin + view-plugin embedding* — ✅ shipped in #49 (merged 2026-08-16, `e2fc3ce`).
3. *Design overhaul* — folded into **O1**: the IDE-style interface replaces the "tactical HUD".
4. *Remote Control* — still last (**R**), no longer waiting on Phase-2 auth.

Legend — **Status:** 💡 idea · 🛠️ in progress · 🔗 blocked on a dependency · ✅ shipped · ⏸️ parked
(kept with its reason, not scheduled).
**Lane:** `workflow` (how the agent operates — hooks/skills/harness) · `product` (Command Center app code).

> **✅ SHIPPED (2026-08-16) — app-plugins + view-plugins are in the shell.** #49 unified both into the
> cockpit plugin runtime. The interactive smoke ran to completion (run 3, packaged) at
> **9 PASS / 2 BLOCKED / 2 NOT RUN / 0 FAIL**, closing five defects — including **D-8**, where the
> packaged bundle shipped **no plugin root at all**, so no shipped build could have loaded a
> view-plugin, and **D-2**, where every plugin was granted every capability (now fails closed).
> See [the spec](superpowers/specs/2026-06-07-app-plugins-design.md) and
> [plan](superpowers/plans/2026-06-07-app-plugins.md). Its own roadmap items (third-party isolation,
> production auth, host↔app bridge, secrets, external-nav hardening) live in the spec's §5, and
> **#61** tracks the loading model (blank tabs with no loading or failure affordance).

---

## ⚠️ Requires your attention — human-gated (not swarmable)

Items an agent **cannot** do on its own: each needs a watched/visual session, a real credential +
spend, a product decision, or out-of-repo procurement. The table began in
[`docs/handoff/2026-06-11-post-launch-swarm-handoff.md`](handoff/2026-06-11-post-launch-swarm-handoff.md).

| # | Item | Why only you | Unblocks |
|---|---|---|---|
| ~~**P3**~~ | ✅ **RESOLVED — shipped in #49** (merged 2026-08-16). The app-plugin webview spike is closed and the embedding work is on `main`. | — | Done; nothing is gated on it. |
| ~~**P4**~~ | ✅ **RESOLVED — shipped in #49.** The view-plugin runtime is on `main`, and the packaged smoke (run 3) exercised it end to end. The dropped-handshake hypothesis was superseded by the real defects found and fixed: **D-7** (view-plugins received no state — `DataCloneError` posting Svelte `$state` proxies) and **D-8** (no plugin root in the bundle). | — | Done; nothing is gated on it. |
| ~~**P5**~~ | ✅ **RESOLVED 2026-11-29 — environment.** The question was "engine or environment?". The Command Center is the operator's environment, in a narrower form than the question imagined: a session board, not a full agent development environment. Reason: the orchestration and verification role the engine was built for moved to the orchestrator, and the owner's daily problem is seeing and resuming sessions across projects. | — | Done. C3–C6 are re-filed in §C, and the synthesis above is restated. |
| **Smoke** | **Watched smoke run of the session organizer's first build** (O2). A person operates the built app on Windows, then macOS and Linux, and each result is recorded against a criterion written beforehand. **Still to do (2026-11-29).** An automated run exists: a script drove the real debug app on Windows 11 with no person watching (recorded in [`STATUS.md`](STATUS.md)). The watched run must add what that run did not cover: a person seeing and operating the window; an interactive Claude Code session started in the app and a real one resumed, with the status and cache indicators changing while the agent works; the tray icon and its menu; the folder picker returning a chosen path; quitting with live sessions; the fleet autostart setting at launch; and macOS and Linux, where nothing has built or run this build yet. | A watched/visual session on three operating systems. | Any claim that the first build works; every later step in the build order. |
| **S3** | **One live paid T1 mission.** Set `ANTHROPIC_API_KEY`; dispatch a real T1 mission oracle→build→review→PR on a throwaway repo, human-watched. **2026-11-29:** the fleet engine is now optional, so this no longer gates the product. | Real credential + real token spend + live observation. The last unproven slice of the SP1 engine. | Confidence in the optional engine's end-to-end path on real tokens. |
| **History** | **One-time rewrite of this repository's git history to match the cleaned tree.** The rewrite removes names of unrelated private projects. Run it only on the owner's explicit go-ahead, after `feat/session-organizer` has merged and no other branches are open. | An owner decision: a rewrite invalidates every open branch and requires a force-push to `main`. | A git history that matches the working tree. |
| **Certs** | **Code-signing certs.** Apple Developer ID ($99/yr + notarization) + Windows Authenticode. Wiring + exact secret names already done — see [`docs/release/signing-and-updates.md`](release/signing-and-updates.md) §4; `release.yml` consumes them by name. | Procurement (CA / Apple Developer Program) — out of repo. | The **signed cross-platform release run** (CI is otherwise ready). |

**Status of the rest (2026-11-29):** the session organizer's first build (O1) exists on
`feat/session-organizer`, uncommitted on that date. Its automated checks and an automated smoke run of
the real debug app pass on Windows. No person has watched or operated it, nothing has built or run it
on macOS or Linux, and nothing is merged or released; `main` still holds the earlier fleet cockpit.
The record is in [`STATUS.md`](STATUS.md). Already shipped and unchanged: human-authority overlays
(PR #22) + packaging/release hardening (PR #23); **Project Dashboard + Local-Tracker Phase 1 (PR #36,
2026-07-12)**; **both embedding swarms (#49, 2026-08-16)**; the `feedback` adapter (#65–#67);
the **D-3** fix (#68), so the cockpit can reach fleetd; and the harness protocol crates (SP-1, #79,
2026-09-14). Local-Tracker Phase 2 dispatch, which the 2026-07-16 order named as the next build, was
never built and is parked. Remaining to a **first signed release** = O1 verified by O2 + certs + one
signed release run.

> **Resolved 2026-07-25 — CI billing is moot.** The repo went public, and Actions is free for public
> repos. CI has run on every PR since; it now runs nine checks. In September only
> `cargo test (workspace)` was *required*, which is how three PRs merged past a red `fmt + clippy`
> gate. As of 2026-11-29 two checks are required, `cargo test (workspace)` and `harness conformance`;
> `fmt + clippy`, the frontend checks and `cargo test (cockpit)` are still advisory (**#95**).

---

## O. Session organizer  ·  🛠️ first build built, watched run still to do  ·  lane: product

The product, as decided on 2026-11-29. Items O1–O6 are steps 1–6 of the build order above; **R** is
step 7. O1 has been built and checked by machine on Windows; no person has watched or operated it
yet. The status of each later item is on its own heading.

### O1. First build  ·  🛠️ built on `feat/session-organizer` · machine-checked on Windows · not yet watched by a person

The new shell, the session index, hosted terminals, and the cache and status indicators. The scope is
the list of requirements the product is built to:

- **One window** for sessions across all projects: a sidebar of sessions grouped by project, the
  selected session's terminal in the centre, details at the side.
- **Prompt-cache status per session** in the sidebar: the time remaining until the cache expires, read
  from the session's own transcript. The cache lifetime is 5 minutes or 1 hour depending on the
  session, and the app reads which.
- **Session status:** working, waiting on the operator, idle.
- **Folders persist:** a project is added once and stays.
- **Sessions are hosted by the app, in terminals,** so closing the window does not end them (the
  window hides to the tray while sessions are live), and any past session can be resumed in one action.
- **Local and private:** the app reads the agent's existing local data (`~/.claude`), with no cloud
  service and no account.
- **Launch profiles and session sources.** Agent CLIs are launched through configurable *launch
  profiles* (a saved command line for starting or resuming an agent), so another agent CLI can be
  added without a code change. Reading another tool's session history needs a new *session source*
  (code that reads one tool's saved sessions). One exists: Claude Code.
- **An IDE-style interface** (activity bar, sidebar, tabbed main area, inspector, status bar),
  replacing the earlier "tactical HUD" look. This is what became of the 2026-07-16 "design overhaul"
  step (#56).
- **The fleet engine becomes optional and off by default:** the app runs with no daemon and no
  Docker. The Fleet view and the Projects board remain as secondary views.

*Done when:* every requirement above has been exercised in O2's watched run. The interface-to-backend
contract for this build is `cockpit/ui/src/lib/sessions/types.ts`.

*Where that stands (2026-11-29):* **not met.** The watched run has not happened, so every requirement
still waits on O2. What exists is machine evidence, on Windows only: the automated checks pass, and a
script drove the real debug app through an automated smoke run with no person watching. The figures
are in [`STATUS.md`](STATUS.md).

- **Exercised by the automated run, still to be seen by a person:** one window with sessions grouped
  by project; cache readouts in the sidebar; a past session's transcript with a Resume action, and its
  status and cache time in the inspector; a plain terminal hosted by the app, which kept running when
  a window close request hid the window; reading the agent's local data; the app starting with no
  daemon and no Docker; the IDE-style shell with its Sessions, Projects, Fleet and Settings views. A
  separate run of the backend alone showed the config file reading back as written.
- **Not exercised in the real app by anything, so resting wholly on O2:** starting a new agent session
  and resuming a real one (only `claude --version` and a plain terminal have run in the terminal
  host); the status and cache indicators changing while an agent works (covered by unit tests with
  fakes and by a mock in a browser); the tray icon and its menu; adding a folder through the picker
  (it opens and returns nothing on cancel; a chosen path is unchecked); quitting with live sessions;
  the fleet autostart setting at launch; and everything on macOS and Linux.
- Session status is a heuristic read from the transcript, and the cache time is an estimate.

### O2. Hardening and a watched smoke run  ·  💡 next · human-gated (**Smoke** above)

Fix what the first build's own tests and first use turn up, then run a watched smoke: a person
operates the app while each result is recorded against a criterion written beforehand. **Windows
first, then macOS and Linux.**

- **Smoke the packaged build, not only the dev build.** The plugin-runtime smoke found five defects of
  one shape: the dev path was exercised and the path that ships was not (`GAP-132` in
  [`testing/PLAN.md`](testing/PLAN.md)).
- **Open question:** the app's bundle still lists the fleet daemon as a required binary. Decide
  whether an optional component should still be bundled, and what the app does when it is absent.
- A README screenshot of the new interface (#59) can be taken during this run.

### O3. Attention and plan usage  ·  💡 after O2

Two carried-over items, moved up from the competitive-gap list. They are independent of each other.

- **C8. Notifications when a session needs the operator**  ·  lane: product. OS notifications from the
  Tauri shell when a session moves to "waiting on you". When the optional fleet engine is running, the
  same mechanism covers C8's original scope: a unit reaching `NeedsHuman`, an oracle-approval gate, or
  a T3 ship gate. This is the desk-side precursor to R's phone push; both should share one
  notification event model. *Depends on:* the session status from O1.
- **C7. Plan-usage panel**  ·  lane: product. Show the operator's subscription plan windows (5-hour /
  daily / weekly), resets and burn, with a warning at 80%, as Orca and Omarchy both do. Where the
  figures come from is not designed yet. The original C7 also extended `claude_meter.rs` in fleetd and
  fed the engine's rolling spend cap so dispatch backed off before a plan window ran out; that
  engine-side half is parked (section P).

### O4. Session daemon  ·  💡 not designed

In the first build the hosted sessions belong to the app's own process, so they end when the app exits
or updates. Move ownership of the terminals into a small background process that outlives the app, and
have the app reconnect to it on start. It must work on Windows, macOS and Linux. Needs its own
brainstorm→spec. Reference designs from the 2026-09-27 research pass: Herdr (a server owns the
terminals) and Orca's `orca serve` (a headless server owns the agents; other programs are clients).

### O5. External-source contract  ·  💡 not designed

A documented way for a source outside this repository to supply sessions and work items to the app.
Its first user is the orchestrator's adapter, which lives in the orchestrator, not here. Needs its own
brainstorm→spec. Open questions for that spec:

- What must an external item carry to appear in the sidebar (identity, project, status)?
- How does the app find an external source, and how does the operator turn one on or off?
- Can the operator act on an external item from the app, or only see it?

### O6. More session sources and launch profiles  ·  💡 after O5

Support for other agent tools. **Antigravity** is the first named candidate; the aim is to show its
sessions beside Claude's **without sharing context between them**. A launch profile is configuration
and can be added at any time. A session source is code, and the first task for any new tool is to find
out what session history it keeps on disk and whether it can be read. This is the organizer's route to
agent breadth; the engine's route (C2, harnesses) is parked.

---

## 1. Cache-aware approval timer  ·  ✅ shipped (installed & live in `~/.claude/settings.json`)  ·  lane: workflow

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

## 2. Swarm Handoff — master-agent capability  ·  🛠️ partial (fleetd engine shipped; skill wrapper deferred)  ·  lane: workflow

> **2026-11-29:** the fleetd swarm layer that shipped under this item is part of the optional fleet
> engine. No further engine work is planned for it (section P). The skill form is a workflow matter
> and is unaffected.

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
- **Serves:** context hygiene + low cost. **Overlaps:** the existing memory system + ContextCurator.

## 4. Central Project Manager — project-tracking dashboard  ·  ✅ board shipped · ⏸️ Local-Tracker Phase 2 parked  ·  lane: product

Tell at a glance the **stage every project is in**, and act on it. Until 2026-11-29 this item was
described as a core piece of the build and the spine of the "one-stop shop".

> **Status (2026-11-29):** the board is shipped and stays in the app as a **secondary view** (the
> Projects board). **Phase 2 is parked** with the engine work (section P): it dispatches a roadmap
> item as a fleet mission, which is orchestration, and that role moved to the orchestrator.
>
> **Status (2026-07-16), kept as the record:** board built + mounted; **Local Project Tracker Phase 1
> shipped (PR #36)** — the board now reads a project's own `docs/STATUS.md` front-matter +
> `ROADMAP.md` `cc-item`s as a fifth (`local`) source. Phase 2 (one-click dispatch a roadmap item →
> real fleet mission → loops back onto the board) was fully specced through 3 critique rounds
> (Option A) and was the locked next build at that date. It was never built. Spec:
> [`2026-07-06-local-project-tracker-design.md`](superpowers/specs/2026-07-06-local-project-tracker-design.md).

- **Data sources / integration:** **Halyard** is the natural backend — per its digest it's already
  a git-backed JSON store *over project/work state*, so it's the obvious source of "what stage is
  this project in." **A private announcements app** contributes its own status. The Command Center already emits
  aggregatable signals: fleet mission phases and the app-plugin lifecycle states
  (`building→…→healthy`).
- **Cross-repo changes are in-scope** for Halyard and the announcements app to feed this.
- **Big enough to need its own brainstorm → spec cycle.** Open design questions for that spec:
  - What *is* a "stage" — a fixed pipeline (spec→plan→build→review→ship) or per-project?
  - Is stage **inferred** (git/commits/CI) or **declared**?
  - This is exactly what a Halyard *head* could surface — giving Halyard a reason to graduate from
    "deferred" (see the app-plugins spec's Halyard notes + the Halyard-head brief).
- **Serves:** seeing every project from one window.

## 5. API rate-limit auto-retry  ·  ✅ shipped (harness `CLAUDE_CODE_MAX_RETRIES` verified + live)  ·  lane: workflow

Automatic, periodic retries when the **Anthropic API** returns "Server is temporarily limiting
requests" (429s) — at the **harness/agent level**.

- **Distinct from existing work:** the repo already has *fleetd-level* rate-limit resilience
  (merged `feat/rate-limit-resilience`; the cockpit rate-limited chip; fleetd backoff tests). This
  item is a *different layer* — the agent's own API calls, not the fleet's.
- **Coordinate with the cache window (1):** retry/backoff should stay **within** the ~5-min cache
  TTL where possible so a 429 doesn't force a cold, full-cost re-read.
- **Serves:** low cost + seamless autonomy (don't stall on transient limits).

## 6. Proactive budget discipline  ·  🛠️ partial (rules A/C/D/F/G shipped; 6B 🔗 ContextCurator, 6D hook optional)  ·  lane: workflow

Umbrella item: make existing capabilities into **automatic** budget discipline rather than manual
practice. Concrete mechanisms:

- **A. Exploration-always-via-subagent.** Broad searches / multi-file reads never enter the
  master's context — fan to `Explore`/subagents, keep only conclusions. (Caps master-context
  growth, the main cost driver in long sessions.)
- **B. Context-window hygiene via ContextCurator** (`cc_evict`/`cc_pin`). Auto-evict large stale
  tool results once their conclusion is captured; pin durable facts. 🔗 **Blocked / in-flight:**
  ContextCurator is the **user's own product**, not ours to build — **integrate its API when it
  ships.** See [[contextcurator-is-users-own-product]] in project memory.
- **C. Cheapest-capable-model routing** as a standing rule (mechanical → cheap, judgment/review →
  capable), applied everywhere, not just inside `Workflow`.
- **D. Proactive checkpoint at boundaries.** Auto-trigger `handoff`/`end-session` at phase/spike
  boundaries so the next session starts compact (as done at this project's spike gate). Pairs with 3.
- **E. Cache-window-aware pacing.** Coordinate work cadence + `ScheduleWakeup` with the ~5-min TTL;
  keep cache warm mid-task, let it cool when idle; retry within-window. Pairs with 1 and 5.
- **F. Workflow token-budget directives** as standard practice — explicit per-phase budgets, fan-out
  scaled to budget, `log()` what's dropped.
- **G. Digest-first reading.** Maintain codebase digests (the `codebase-digest` skill, used for
  Halyard and the announcements app) and read those instead of re-reading source.
- **Serves:** low cost + context hygiene. **Cross-links:** B+G+D feed 3; E feeds 1 & 5.

---

## R. Remote Control  ·  💡 last in the build order — needs its own spec  ·  lane: product

See which sessions need the operator, and act on them, **from away-from-desk**, without being at the
machine running the app.

> **2026-11-29:** R was written as "drive the fleet from away-from-desk" and was made to wait on
> Local-Tracker Phase 2's loopback auth for `fleetd`. Phase 2 is parked, so that dependency is gone.
> R is now about sessions, it stays last, and its design starts again from the questions below.

- **What it will probably rest on:** the session daemon (O4). Something has to keep sessions alive and
  reachable when the app's window is not in front of the operator, and it has to authenticate
  whoever connects. R's spec should confirm or reject this.
- **A constraint that still holds:** nothing that can act with the operator's credentials is exposed
  as a raw forwarded port. The earlier text made this point about `fleetd`, an unauthenticated daemon
  on `127.0.0.1:8787` that uses the operator's ambient `gh`/git credentials; it applies equally to a
  process that can type into agent sessions.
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

## C. Competitive gap — Herdr, Omarchy, Orca  ·  researched 2026-09-27 · re-filed 2026-11-29  ·  lanes: mixed

A research pass on 2026-09-27 compared the Command Center with three agent-era tools:

- **Herdr** (herdr.dev) — a Rust agent multiplexer: a server owns the PTYs; agent state comes from
  screen manifests and hooks; a JSON socket API; SSH multi-machine.
- **Omarchy** (omarchy.org) — DHH's Arch + Hyprland distro. 4.x pre-wires nine agent CLIs, shows
  a plan-usage panel, and ships Herdr.
- **Orca** (stablyai/orca) — an Electron "agent development environment": worktree per task, 30–40+
  agent CLIs, diff review, run/task orchestration with decision gates, `orca serve`, mobile app.

**The finding at the time,** kept as the record: they were ahead on breadth (agents supported,
remote/mobile, interactive supervision, adoption); none had the verified-autonomy spine (frozen
oracle, fleetd re-reading evidence rather than trusting "done", enforced USD/wall-clock caps,
credentials kept out of the sandbox). The items were ordered moat first, then parity, and the parity
items waited on decision **P5**.

**What changed on 2026-11-29:** P5 was resolved as *environment*, and the engine that the "moat" items
strengthen became optional. Each item is re-filed in the table below. The text of the parked items is
kept further down.

| Item | Was | Now |
|---|---|---|
| **C1** Close the review-gate fail-open | moat | Open as an engine **defect** (#73), see section E. A bug fix, not a feature. |
| **C2** Agent breadth through harnesses | moat | ⏸️ Parked. The organizer's route to other agents is O6. |
| **C3** Engine-as-a-service: dispatch from anywhere | moat | ⏸️ Parked. |
| **C4** Live unit view + steer | parity | Largely answered by hosted sessions (O1). See "What remains of C4". |
| **C5** Batched diff review at the ship gate | parity | ⏸️ Parked. |
| **C6** Best-of-N missions | parity | ⏸️ Parked. |
| **C7** Plan-usage panel | supporting | Moved up: build-order step 3 (O3). |
| **C8** Native "needs you" notifications | supporting | Moved up: build-order step 3 (O3). |
| **C9** Remote runners | supporting | ⏸️ Parked. |
| **C10** Refresh the competitor framing | docs | ✅ Closed 2026-11-29: `command-center-vision.md` was rewritten for the new direction, and its AgentCraft comparison went with the old framing. |

### What remains of C4

C4 asked for three things the fleet cockpit lacked: watching a running agent, typing into it, and
taking over a stuck one. For sessions, hosting the agent's own terminal in the app (O1) gives all
three: the operator sees the agent's terminal and types into it. Two things remain.

- **A session running somewhere else** (another terminal, an editor) is not hosted by the app. The app
  can show what its transcript records but cannot type into a process it does not own. To steer it,
  the operator resumes it in the app.
- **Live view, steer and take-over for the fleet engine's container units** — the original C4 scope —
  is ⏸️ parked with the engine work.

### Parked items, as written on 2026-09-27

Kept for the record, including the status marks and dependencies they carried then. C4's entry is
condensed. The reason for parking is in section P.

- **C2. Agent breadth through harnesses**  ·  lane: product · 🛠️ SP-2a specced. Herdr and Orca run 25–40 agent CLIs; we
  run one. The SP-2a/b/c → SP-4 track is the path. After `harness-claude-docker`, prioritise **Codex**
  and **OpenCode** harnesses (the most-supported CLIs across all three tools), each passing
  `harness-conformance`. Also evaluate a **`harness-herdr`** adapter: Herdr's API maps roughly onto
  SP-1 (`agent start` ≈ `unit/start`, `blocked` ≈ `gate/request`, `events.subscribe` ≈ `unit/event`),
  which could cover many CLIs at once — but only if it can run inside the container boundary.
  *Depends on:* SP-2a/b/c.
- **C3. Engine-as-a-service: dispatch from anywhere**  ·  lanes: product + workflow. Let other tools
  hand work to fleetd and get back a verified PR: a `fleet` CLI (`fleet dispatch`, `fleet wait`,
  `fleet status`, JSON output) plus an agent skill that teaches Claude Code — or an agent running
  inside Orca or Herdr — to dispatch a mission instead of doing risky work inline. The pattern comes
  from Omarchy's "system skill" and Orca's `orca skills install`. *Depends on:* the Phase-2 auth
  foundation (C3 is a remote-ish client of a mutating API). **Weight depends on P5.**
- **C4 (engine half). Live unit view + steer**  ·  lane: product. A read-only live transcript of the
  unit's agent in the detail rail; a "steer" action that injects a message into a running unit
  (recorded as an event, capped like everything else); a "take over" action for `NeedsHuman` units
  that opens an interactive Claude Code session in the unit's workspace, primed with the failure
  context. This extends Omarchy's crash→agent handoff idea.
- **C5. Batched diff review at the ship gate**  ·  lane: product. For T3 (human ship decision) and
  failed reviews: an in-cockpit diff with line-anchored comments, sent back as **one** revision round
  that re-enters build → check → review (Orca's "one round of thinking, one revision pass"). This
  turns a rejection into a loop instead of a dead end.
- **C6. Best-of-N missions**  ·  lane: product. Fan one mission out to N units (optionally N
  different harnesses, per C2) against the same frozen oracle. The verifier ranks them on evidence
  (tests green, blockers, diff size, cost); the human or T1 policy picks the winner, and the losers
  are torn down. Orca offers "fan to five agents, compare diffs" with human judgement only; ours
  would be scored by evidence. *Depends on:* C2 for mixed harnesses; plain same-harness N works on
  today's swarm engine.
- **C9. Remote runners**  ·  lane: product · 🔗 R. Herdr and Orca run agents on SSH hosts while the UI
  stays local. Add a `Runner` backend that runs units on another machine's Docker (the deferred
  "remote Linux fleetd", optionally gVisor-hardened), so a laptop cockpit can drive a workstation or
  VPS fleet. Distinct from R: R moves the *operator*; C9 moves the *compute*. *Depends on:* R's auth
  and transport.

### Considered, not adopted (membership test)

- **An embedded editor or browser, Design Mode** (Orca): this rebuilds an IDE. Hosted app-plugins
  (#49) already meet "no alt-tabbing" without it. *2026-11-29:* still not adopted. The interface is
  now laid out like an IDE, but it is a session board and has no code editor.
- **Deciding agent state by reading the screen** (Herdr): a guess cannot sit in the ship path;
  fleetd's evidence rule stands. Herdr's approach is acceptable only as a display hint inside a
  future `harness-herdr`. *2026-11-29:* still not adopted. The organizer's session status is read from
  the session's transcript, not from the terminal screen, and it is a display estimate that nothing
  depends on. The engine's evidence rule is unchanged.
- **OS-level integration** (Omarchy): Command Center stays cross-platform; Windows, macOS and Linux
  remain hard requirements.
- **A native chat renderer instead of terminals** (added 2026-11-29): not adopted for now. Hosting the
  agent's own terminal UI gives every agent feature on day one and works for any agent CLI. Revisit
  if a provider offers no terminal UI.

## E. Optional fleet engine — maintenance only  ·  lane: product

The fleet engine (`fleetd`, `fleet-core`, and the harness protocol crates `harness-protocol` and
`harness-conformance`) stays in the repository, tested and working, as an optional component. It is
off by default in the session organizer. **No new engine features are planned here.** Fixing a defect
in what already exists is not a new feature. The owner confirmed on 2026-11-29 that the open engine
bug fixes (#72, #73, #74) are maintenance of the optional engine, so these stay open:

- **#73 (was C1) — the review gate fails open.** `parse_blockers` treats a missing `BLOCKERS=` marker
  as zero blockers, so a reviewer that crashed passes `gate_met`. *Done when:* a reviewer that exits
  without the marker parks the unit at `NeedsHuman`, with a regression test.
- **#74 — `create_mission` admits a mission even if recording its spend reservation fails** (an
  `.ok()` drops the error).
- **#72 — a flaky test** (`concurrent_missions_cannot_both_breach_the_cap`) on a required check. The
  cap itself is not broken; the test raced the demo driver.
- **#95 — CI:** make every check required and add a Windows job. This covers the whole repository,
  not only the engine.
- **S3 — one live paid T1 mission** (see the human-gated table).

## P. Parked — fleet engine work  ·  ⏸️ parked 2026-11-29  ·  lane: product

**Why:** every item here grows the engine's role as an orchestrator: deciding what work runs, on which
agent or model, and verifying it. That role moved to **the orchestrator**. The engine stays as it is
(section E).

**What "parked" means:** the item is kept here with its reason, and its design documents stay in the
repository. It is not deleted and it is not scheduled. Un-parking an item needs an owner decision
recorded in this file. The GitHub issues named below were still open on 2026-11-29; closing or
relabelling them is the owner's call.

**A note on names:** `SP-1` to `SP-4`, with a hyphen, are slices of the harness track. They are not
the SP1–SP5 sub-projects of the original vision document.

| Parked item | What it was | Records |
|---|---|---|
| **Harness supervisor: SP-2a** | `fleetd` supervises the agent loop as a separate *harness* process speaking `harness-protocol`, with demo mode running through `harness-fake`. | Spec merged in #96: [`2026-09-16-sp2a-harness-supervisor-design.md`](superpowers/specs/2026-09-16-sp2a-harness-supervisor-design.md). Issues #81–#85. Not built. |
| **SP-2b** | The real evidence verifier and a `fleet-runner` crate. | Issue #86. |
| **SP-2c** | Extract `harness-claude-docker`, switch real mode to it, delete the in-process driver. | Issues #87, #88. |
| **SP-3** | Dispatch: a spec, the dispatch API, a token on every `fleetd` route, per-issue cards with a dispatch action, a harness picker and gate approval. | Issues #89–#92; related #93 (a Release action on a merged card) and #94 (end-to-end on fakes). |
| **SP-4** | Push delivery (the first push harness). | Named in the SP-2a spec; no issue. |
| **The "factory" milestone plans** | Milestone 0 (contracts, workspace scaffold, spec and presets) and milestone 1 (control plane, cockpit). Five plans, merged as documents in #97. None was executed. | [`m0-contracts`](superpowers/plans/2026-10-04-factory-m0-contracts.md), [`m0-scaffold`](superpowers/plans/2026-10-04-factory-m0-scaffold.md), [`m0-spec-and-presets`](superpowers/plans/2026-10-04-factory-m0-spec-and-presets.md), [`m1-control-plane`](superpowers/plans/2026-10-04-factory-m1-control-plane.md), [`m1-cockpit`](superpowers/plans/2026-10-04-factory-m1-cockpit.md). |
| **Local-Tracker Phase 2 dispatch** | One-click dispatch of a roadmap item as a fleet mission, with a daemon-wide loopback-auth migration for `fleetd` (tracker spec §7.4). | Issue #55. Spec: [`2026-07-06-local-project-tracker-design.md`](superpowers/specs/2026-07-06-local-project-tracker-design.md). |
| **C2, C3, C5, C6, C9** and the engine half of **C4** | The engine-side competitive-gap items. | Section C, "Parked items, as written on 2026-09-27". |
| **The engine half of C7** | Feeding plan-window usage into the engine's rolling spend cap. | Section O3. |

**Shipped before the parking, and staying:** SP-1 of the harness track (#79, merged 2026-09-14) — the
`harness-protocol` crate, the `harness-conformance` kit and `harness-fake`. CI runs the conformance
kit against `harness-fake` as a required check. `fleetd` does not use the protocol; SP-2a was the
slice that would have connected them.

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
  v0.1.0 (pre-H1–H4); the fixes are on `main` but not re-released/reinstalled. Cut a `0.10.x` plugin
  release when convenient (now safe — H1 gate cleared).
- **Serves:** context hygiene (item 3 Tier 1 reliability).

---

## Dependency notes (for sequencing / Swarm Handoff lane-carving)

- **Session organizer (O):**
  - **O2 follows O1 and gates everything after it.** Nothing later in the build order should be built
    on a first build that has not been through the watched run.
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
- **Item 4:** the board is shipped. Its Phase 2 is parked (section P), and with it the note that Phase
  2 and Remote Control share one `fleetd` auth migration.
- **Engine (E, P):** defects in section E can be fixed at any time. Nothing in section P is scheduled.
  If the harness track is ever un-parked, its order was SP-2a → 2b → 2c → SP-3 → SP-4, and C6 with
  mixed harnesses needed C2.
- **Release gate:** cleared — the entire hardening backlog (H1–H4) is merged (PR #31 + #34); a
  `0.10.x` session-state plugin release is safe whenever convenient.
