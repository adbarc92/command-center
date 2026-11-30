<!-- graph:state -->
# State

What survives between sessions. Read at the start of a session, append at the end.
Everything here comes from the project's own docs; follow the links for detail.

## Current

- Direction changed 2026-11-29: the Command Center is a session organizer, a single-window desktop app for coding-agent sessions across project folders. See [command-center-vision.md](command-center-vision.md).
- The session organizer's first build exists on `feat/session-organizer` (uncommitted on 2026-11-29). Its automated checks and an automated smoke run pass on Windows; no person has watched or operated it, macOS and Linux are untested, and nothing is merged or released. See [STATUS.md](STATUS.md).
- Build order (set 2026-11-29): first build, hardening and watched smoke, notifications and plan usage, session daemon, external-source contract, more sources and launch profiles, Remote Control. See [ROADMAP.md](ROADMAP.md).
- The fleet engine (fleetd, fleet-core, harness protocol crates) is shipped and tested, and is now optional and off by default; the repo is public and `main` is branch-protected with `cargo test (workspace)` and `harness conformance` required. See [STATUS.md](STATUS.md).
- Interactive smoke of the plugin runtime finished (run 3 packaged, 2026-08-16); PR #49 merged. See [STATUS.md](STATUS.md).
- Integration with a private feedback service built (#65-#67); the feedback service itself moved to its own repo on 2026-08-30. See [the pivot handoff](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).

## Decisions

- Membership test (restated 2026-11-29): a feature belongs only if it helps the operator run, see and resume agent sessions from one window, cheaply and locally. See [ROADMAP.md](ROADMAP.md).
- Orchestration belongs to a separate, private orchestration project by the same owner (called *the orchestrator* here); the Command Center does not orchestrate, and the adapter lives in the orchestrator. See [command-center-vision.md](command-center-vision.md).
- Roadmap decision P5 resolved 2026-11-29: environment. See [ROADMAP.md](ROADMAP.md).
- Sessions run in terminals hosted by the app; a native chat renderer was considered and not adopted for now. See [ROADMAP.md](ROADMAP.md).
- Planned fleet-engine work is parked, not deleted: the harness supervisor track, the factory plans, Local-Tracker Phase 2 and the engine-side competitive-gap items. See [ROADMAP.md](ROADMAP.md).
- fleetd serves a CORS allowlist, never `Any` (#68). See [STATUS.md](STATUS.md).
- Embargo guard removed 2026-08-30 and dropped from required checks. See [STATUS.md](STATUS.md).
- Feedback cards are `Idle`, never `Build`; `Blocked` only for an unassigned open crash issue. See [STATUS.md](STATUS.md).

## Dead ends

- The build order locked 2026-07-16 (Local-Tracker Phase 2, then design overhaul, then Remote Control) was superseded 2026-11-29; Phase 2 was never built. See [ROADMAP.md](ROADMAP.md).
- The fleetd spend-cap race was a test-scenario flake, not a broken cap; the swallowed `.ok()` was exonerated as the cause (#72). See [STATUS.md](STATUS.md).
- The feedback service built inside this repo (PR #64) was the wrong repository; both #64 and #63 closed unmerged. See [STATUS.md](STATUS.md) and [the pivot handoff](handoffs/31f0a85d-8bcc-4d27-a849-e9e950749558.md).
- Gate 5 success judged by `docker ps` missed residue; use `docker ps -a`. See [STATUS.md](STATUS.md).

## Open

- Verify the first build: a watched smoke run on Windows, then macOS and Linux, then an accuracy pass over the status text. See [ROADMAP.md](ROADMAP.md) and [STATUS.md](STATUS.md).
- GitHub issues for parked work (#55, #81-#94) are still open and await an owner decision. See [STATUS.md](STATUS.md).
- Fix-or-accept decision on `stop_all_owned(30_000)` running synchronously in the exit callback. See [STATUS.md](STATUS.md).
- A GitHub Support ticket to garbage-collect unreachable old digest objects. See [STATUS.md](STATUS.md).
- Testing-plan items await human ratification. See [testing/PLAN.md](testing/PLAN.md).
- Human-gated tasks: the watched smoke, signing certs, and the optional engine's live paid run. See [ROADMAP.md](ROADMAP.md).
