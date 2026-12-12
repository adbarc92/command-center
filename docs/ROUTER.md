<!-- graph:router -->
# command-center — router

A lightweight Tauri/Svelte desktop app that organises coding-agent sessions across project folders.

Full list: [index](index.md). Carried-over facts: [state](state.md).

## Where things live

- [STATUS.md](STATUS.md): canonical living status and session log.
- [ROADMAP.md](ROADMAP.md): north star, build order, backlog.
- [work-graph.md](work-graph.md): generated work-graph view (`docs/work-graph.json`).
- [command-center-vision.md](command-center-vision.md): product vision, constraints, removed parts.
- [quickstart.md](quickstart.md): fresh clone to running app, UI overview, keys.
- [decisions/](decisions/): numbered decision records (ADRs).
- [superpowers/specs/](superpowers/specs/): design specs; plans sit in [superpowers/plans/](superpowers/plans/).
- [testing/PLAN.md](testing/PLAN.md): test gaps; E2E matrix: [testing/REQUIREMENTS.md](testing/REQUIREMENTS.md).
- [owner-inbox.md](owner-inbox.md): owner-gated items & unattended digest.
- [external-sources.md](external-sources.md): external-source feed contract (v1).
- [runs/](runs/): fan-out logs, [runs/ledger.md](runs/ledger.md), probes.
- [handoffs/](handoffs/): session handoffs (frontmatter-tracked); [handoff/](handoff/) is frozen 2026-06/07 history.

## Read first, by task

- State / next work: [STATUS.md](STATUS.md), [ROADMAP.md](ROADMAP.md)
- Dev / daily build: [README.md](../README.md), [quickstart.md](quickstart.md), [vantage-daily.md](../scripts/vantage-daily.md)
- Release signing: [release/signing-and-updates.md](release/signing-and-updates.md)
- Human gates / certs: [ROADMAP.md](ROADMAP.md), [handoff/2026-06-25-spikes-handoff.md](handoff/2026-06-25-spikes-handoff.md)
- Lanes & cost rules: `node tools/lane.mjs new <lane> <branch>`; [playbooks/budget-discipline.md](playbooks/budget-discipline.md)
- Styling & keys: [app.css](../cockpit/ui/src/app.css), [keys.ts](../cockpit/ui/src/lib/sessions/keys.ts), [design/app-icon/README.md](design/app-icon/README.md)
