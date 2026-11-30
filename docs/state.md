<!-- graph:state -->
# State

What survives between sessions. Read at the start of a session, append at the end.
Everything here comes from the project's own docs; follow the links for detail.

## Current

- The Command Center is only a session organizer (decided 2026-11-29): a single-window desktop app for coding-agent sessions across project folders. See [command-center-vision.md](command-center-vision.md).
- The fleet engine, the Projects board and the plugin runtime were removed from this repository on 2026-11-29; the engine went, with its history, to its own private repository. See [STATUS.md](STATUS.md).
- The session organizer's first build, with the Workbench design merged in on 2026-11-30, is on `feat/session-organizer` (draft pull request #100). CI passed for the commit before the design (builds on Windows, macOS and Linux; tests on Linux). No person has operated the app, no interactive agent session has run inside it, it has not been run on macOS or Linux, and nothing is merged or released. See [STATUS.md](STATUS.md).
- On 2026-11-30 a script ran the packaged app with the new design on Windows: it opened a past
  session, used a plain terminal, reloaded, split, searched history and closed to the tray. No
  person has operated the new design, and no agent session has run in it.
- Build order (set 2026-11-29): first build, UI design pass (done 2026-11-30), hardening and watched smoke (next), notifications and plan usage, session daemon, external-source contract, more sources and launch profiles, Remote Control. See [ROADMAP.md](ROADMAP.md).
- The repo is public and `main` is branch-protected; `cargo test (workspace)` is the only required check and must keep that name. See [ROADMAP.md](ROADMAP.md).
- The feedback service once built here moved to its own private repository on 2026-08-30; the adapter that read it was removed with the Projects board. See [the pivot handoff](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).

## Decisions

- Membership test (restated 2026-11-29): a feature belongs only if it helps the operator run, see and resume agent sessions from one window, cheaply and locally. See [ROADMAP.md](ROADMAP.md).
- Orchestration belongs to a separate, private orchestration project by the same owner (called *the orchestrator* here); the Command Center does not orchestrate. Outside work, fleet units included, can come in only through the external-source contract, with the adapter on the other side. See [command-center-vision.md](command-center-vision.md).
- The owner chose the Workbench design on 2026-11-30, with Next, Return and held keys. See [ROADMAP.md](ROADMAP.md).
- Roadmap decision P5 resolved 2026-11-29: environment. See [ROADMAP.md](ROADMAP.md).
- Sessions run in terminals hosted by the app; a native chat renderer was considered and not adopted for now. See [ROADMAP.md](ROADMAP.md).
- The engine's planned and parked work moved with the engine (2026-11-29). See [ROADMAP.md](ROADMAP.md).
- Embargo guard removed 2026-08-30 and dropped from required checks. See [STATUS.md](STATUS.md).

## Dead ends

- The build order locked 2026-07-16 (Local-Tracker Phase 2, then design overhaul, then Remote Control) was superseded 2026-11-29; Phase 2 was never built. See [ROADMAP.md](ROADMAP.md).
- Keeping the fleet engine here as an optional component lasted part of one day (2026-11-29) before it was removed. See [STATUS.md](STATUS.md).
- The feedback service built inside this repo (PR #64) was the wrong repository; both #64 and #63 closed unmerged. See [STATUS.md](STATUS.md) and [the pivot handoff](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).

## Open

- The watched smoke run (O2): Windows first, then macOS and Linux. See [ROADMAP.md](ROADMAP.md) and [STATUS.md](STATUS.md).
- GitHub issue #56 (design overhaul) awaits the owner's decision, now that item D is done on the branch; #55 and #61 were closed on 2026-11-30, and #72-#74 and #81-#95 were transferred. See [STATUS.md](STATUS.md).
- The repository clean-up tracked in #52, which needs the owner's account. See [STATUS.md](STATUS.md).
- Testing-plan items await human ratification, and a rescan is due. See [testing/PLAN.md](testing/PLAN.md).
- Human-gated tasks: the watched smoke, the history rewrite decision, and signing certs. See [ROADMAP.md](ROADMAP.md).
