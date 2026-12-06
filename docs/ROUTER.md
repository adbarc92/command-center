<!-- graph:router -->
# command-center — router

A lightweight Tauri/Svelte desktop app that organises coding-agent sessions across project folders.
On 2026-11-29 the fleet engine, the Projects board and the plugin runtime were removed from this repository. The first build, with the Workbench design (2026-11-30), is merged (#100): reviewed by automated passes, not yet operated by a person. What has been checked is in STATUS.md. A trial on Windows by the owner is next. STATUS.md and ROADMAP.md were last updated 2026-11-30.

Full list: [index](index.md). Carried-over facts: [state](state.md).

## Where things live

- [STATUS.md](STATUS.md): canonical living status and session log.
- [ROADMAP.md](ROADMAP.md): north star, build order, backlog.
- [command-center-vision.md](command-center-vision.md): what the product is and why; the earlier vision as history.
- [quickstart.md](quickstart.md): fresh clone to the running app, what the interface shows, and its keys.
- [superpowers/specs/](superpowers/specs/): design specs of the session-state plugin; plans sit in [superpowers/plans/](superpowers/plans/).
- [testing/PLAN.md](testing/PLAN.md): test-gap register; it has no entries yet for the session organizer's own code, and a rescan is due.
- [handoff/](handoff/): June-July 2026 handoffs, most marked superseded 2026-06-25; [handoffs/](handoffs/): August 2026 session handoffs. Both are frozen history and mostly about removed parts; current state is in [STATUS.md](STATUS.md).

## Read first, by task

- Where does the project stand: [STATUS.md](STATUS.md)
- What to build next: [ROADMAP.md](ROADMAP.md)
- Run the app for development: [README.md](../README.md), then [quickstart.md](quickstart.md)
- Build and run the daily copy: [scripts/vantage-daily.md](../scripts/vantage-daily.md)
- Sign or ship a release: [release/signing-and-updates.md](release/signing-and-updates.md)
- Human-gated items today: [ROADMAP.md](ROADMAP.md); the 2026-06-25 cert runbook (its spikes are history): [handoff/2026-06-25-spikes-handoff.md](handoff/2026-06-25-spikes-handoff.md)
- Cost rules for agents: [playbooks/budget-discipline.md](playbooks/budget-discipline.md)
- Change the look of the app: the rules and tokens in [app.css](../cockpit/ui/src/app.css); the Workbench design is item D in [ROADMAP.md](ROADMAP.md); the keys are in [keys.ts](../cockpit/ui/src/lib/sessions/keys.ts); [design/current-state.md](design/current-state.md) is the retired HUD audit, kept as history; proposed app icons (O23) are in [design/app-icon/](design/app-icon/README.md)

## Never

- Nothing recorded: no hard rules are stated in [CLAUDE.md](../CLAUDE.md), which points to the global conventions and the session-state plugin.
