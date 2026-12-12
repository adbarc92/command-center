<!-- graph:router -->
# command-center — router

A lightweight Tauri/Svelte desktop app that organises coding-agent sessions across project folders.

Full list: [index](index.md). Carried-over facts: [state](state.md).

## Where things live

- [STATUS.md](STATUS.md): canonical status and session log.
- [ROADMAP.md](ROADMAP.md): north star, build order, backlog.
- [work-graph.md](work-graph.md): generated work graph (`docs/work-graph.json`).
- [command-center-vision.md](command-center-vision.md): vision, constraints, removed parts.
- [quickstart.md](quickstart.md): clone to running app, UI, keys.
- [decisions/](decisions/): decision records (ADRs).
- [superpowers/specs/](superpowers/specs/): design specs; plans in [superpowers/plans/](superpowers/plans/).
- [testing/PLAN.md](testing/PLAN.md): test gaps; E2E matrix: [testing/REQUIREMENTS.md](testing/REQUIREMENTS.md).
- [owner-inbox.md](owner-inbox.md): owner-gated items & digest.
- [external-sources.md](external-sources.md): external-source feed contract (v1).
- [runs/](runs/): fan-out logs, [runs/ledger.md](runs/ledger.md), probes.
- [handoffs/](handoffs/): frontmatter-tracked handoffs; [handoff/](handoff/) is 2026-06/07 history.

## Read first, by task

- State / next: [STATUS.md](STATUS.md), [ROADMAP.md](ROADMAP.md)
- Dev / daily build: [README.md](../README.md), [quickstart.md](quickstart.md), [vantage-daily.md](../scripts/vantage-daily.md)
- Release signing: [release/signing-and-updates.md](release/signing-and-updates.md)
- Human gates / certs: [ROADMAP.md](ROADMAP.md), [handoff/2026-06-25-spikes-handoff.md](handoff/2026-06-25-spikes-handoff.md)
- Lanes & budget: `node tools/lane.mjs new <lane> <branch>`; [playbooks/budget-discipline.md](playbooks/budget-discipline.md)
- Styling & keys: [app.css](../cockpit/ui/src/app.css), [keys.ts](../cockpit/ui/src/lib/sessions/keys.ts), [app icons](design/app-icon/README.md)
