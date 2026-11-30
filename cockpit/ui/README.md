# Command Center — desktop app

The Command Center desktop app (Tauri 2 + Svelte 5): a single-window organizer for
coding-agent sessions, Claude Code first. It lists the sessions on this machine grouped by
project and runs each one in a terminal inside the window.

This build is unreleased. Its automated checks and a scripted run of the packaged app pass on
Windows, except for one Clippy lint that fails there on current stable Rust (1.100). No person
has operated it, and no interactive agent session has run inside it.

## Views

- **Sessions** (default) — sessions by project on the left, the selected session's terminal
  or transcript in the middle, its details on the right.
- **Settings** — launch profiles: the programs a session's terminal can run.

## Run

```bash
npm ci
npm run desktop    # tauri dev
```

- `npm run dev` runs the UI alone in a browser at http://localhost:5173 against built-in
  mock data; no Tauri shell is needed.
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
- `views/` — `Sessions`, `Settings`.
- `lib/sessions/` — the Sessions view's parts: sidebar, tabs, terminal pane, transcript,
  store, and the backend contract (`types.ts`) with its Tauri and mock implementations.
- `lib/shell/` — activity bar, status bar, Settings helpers.
- `lib/config.svelte.ts` — the single owner of the persisted app config.
- `app.css` — design tokens and the shared `ui-` classes.

`src-tauri/src/`

- `sessions.rs` — finds sessions and summarises their transcripts.
- `pty/` — the pseudo-terminals the sessions run in.
- `config.rs` — reads and writes `config.json` in the app's config directory.
- `tray.rs` — keeps the app in the tray when the window closes with sessions still running.
- `external.rs` — opens http, https and mailto links in the system browser or mail client.
