# Command Center — desktop app

The Command Center desktop app (Tauri 2 + Svelte 5): a single-window organizer for
coding-agent sessions, Claude Code first. It lists the sessions on this machine grouped by
project and runs each one in a terminal inside the window.

This build is unreleased and has not had a watched smoke run.

## Views

- **Sessions** (default) — sessions by project on the left, the selected session's terminal
  or transcript in the middle, its details on the right.
- **Projects** — a board of project cards read from local project folders and optional
  outside sources.
- **Fleet** — the view over the `fleetd` daemon. The daemon is an optional engine and is off
  by default: it starts when the `fleetAutostart` setting is on, or from the button in the
  Fleet view.
- **Settings** — scan roots, launch profiles and the fleet autostart switch.

## Run

```bash
npm ci
npm run sidecar    # builds fleetd and places it at src-tauri/binaries/ (see below)
npm run desktop    # runs `npm run sidecar`, then `tauri dev`
```

- The fleet daemon is optional at run time, but the bundle still expects its binary
  (`externalBin` in `src-tauri/tauri.conf.json`), so `npm run sidecar` has to have run once.
  The binary is gitignored.
- `npm run dev` runs the UI alone in a browser at http://localhost:5173 against built-in
  mock data; no Tauri shell and no daemon are needed.
- The desktop app needs the system WebView (WebView2 on Windows).

## Check

```bash
npm run check      # svelte-check + tsc
npm test           # vitest

cd src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test
```

## Layout

`src/`

- `App.svelte` — the shell: activity bar, the active view, status bar.
- `views/` — `Sessions`, `Dashboard` (the Projects view), `Fleet`, `Settings`.
- `lib/sessions/` — the Sessions view's parts: sidebar, tabs, terminal pane, transcript,
  store, and the backend contract (`types.ts`) with its Tauri and mock implementations.
- `lib/shell/` — activity bar, status bar, fleet daemon control, Settings helpers.
- `lib/dashboard/` — the Projects board: card model, store and one adapter per source.
- `lib/config.svelte.ts` — the single owner of the persisted app config.
- `app.css` — design tokens and the shared `ui-` classes.

`src-tauri/src/`

- `sessions.rs` — finds sessions and summarises their transcripts.
- `pty/` — the pseudo-terminals the sessions run in.
- `config.rs` — reads and writes `config.json` in the app's config directory.
- `tray.rs` — keeps the app in the tray when the window closes with sessions still running.
- `sidecar.rs` — starts and supervises the `fleetd-serve` daemon.
- `external.rs` — opens http, https and mailto links in the system browser or mail client.
- `plugins/` — app plugins: manifest discovery and the start/stop lifecycle.
