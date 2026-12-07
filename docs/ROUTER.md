<!-- graph:router -->
# command-center — router

A lightweight Tauri/Svelte desktop app that organises coding-agent sessions across project folders.

Full list: [index](index.md). Carried-over facts: [state](state.md).

## Where things live

- [STATUS.md](STATUS.md): canonical living status and session log.
- [ROADMAP.md](ROADMAP.md): north star, build order, backlog.
- [command-center-vision.md](command-center-vision.md): what the product is and why; the earlier vision as history.
- [quickstart.md](quickstart.md): fresh clone to the running app, what the interface shows, and its keys.
- [superpowers/specs/](superpowers/specs/): design specs of the session-state plugin; plans sit in [superpowers/plans/](superpowers/plans/).
- [testing/PLAN.md](testing/PLAN.md): test-gap register.
- [owner-inbox.md](owner-inbox.md): what waits on the owner, and the digest of an unattended run.
- [external-sources.md](external-sources.md): the external-source feed contract (v1), for programs that show items in the sidebar.
- [runs/](runs/): run logs and evaluations of agent fan-outs, the token ledger ([runs/ledger.md](runs/ledger.md)) and probe results.
- [handoff/](handoff/): June-July 2026 handoffs, most marked superseded 2026-06-25; [handoffs/](handoffs/): August 2026 session handoffs. Both are frozen history and mostly about removed parts; current state is in [STATUS.md](STATUS.md).

## Read first, by task

- Where does the project stand: [STATUS.md](STATUS.md)
- What to build next: [ROADMAP.md](ROADMAP.md)
- Run the app for development: [README.md](../README.md), then [quickstart.md](quickstart.md)
- Build and run the daily copy: [scripts/vantage-daily.md](../scripts/vantage-daily.md)
- Sign or ship a release: [release/signing-and-updates.md](release/signing-and-updates.md)
- Human-gated items today: [ROADMAP.md](ROADMAP.md); the 2026-06-25 cert runbook (its spikes are history): [handoff/2026-06-25-spikes-handoff.md](handoff/2026-06-25-spikes-handoff.md)
- Fan out parallel lanes: `node tools/lane.mjs new <lane> <branch>` (worktree, scratch folder, push guards)
- Cost rules for agents: [playbooks/budget-discipline.md](playbooks/budget-discipline.md)
- Change the look of the app: the rules and tokens in [app.css](../cockpit/ui/src/app.css); the Workbench design is item D in [ROADMAP.md](ROADMAP.md); the keys are in [keys.ts](../cockpit/ui/src/lib/sessions/keys.ts); [design/current-state.md](design/current-state.md) is the retired HUD audit, kept as history; proposed app icons (O23) are in [design/app-icon/](design/app-icon/README.md)
