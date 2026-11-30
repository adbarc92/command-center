# Command Center — desktop app

The Command Center desktop app (Tauri 2 + Svelte 5): a single-window organizer for
coding-agent sessions, Claude Code first. It lists the sessions on this machine grouped by
project and runs each one in a terminal inside the window.

This build is unreleased. CI passed on 2026-11-30 for `9d768a9`, the commit before its new
interface design, called Workbench, was merged: CI builds the app on Windows, macOS and Linux and
runs the tests on Linux. No person has operated the app, no interactive agent session has run
inside it, and it has not been run on macOS or Linux.

The new design has not yet been exercised in the packaged app by any person or any script.

## Views

- **Sessions** (default) — the explorer on the left: what is running, under "Waiting on you",
  "Running" and "Idle", above the folders with their past sessions. Beside it, tabs in up to
  three groups, each with a terminal or a transcript under a *context strip*: one line with the
  session's state, the time its cache has left, its folder and its actions. "Details" opens from
  that strip, over the terminal. "History" covers the groups while it is open.
- **Settings** — "Launch profiles" (the programs a session's terminal can run), "Appearance",
  "Holding keys" and "Keyboard".

## Run

```bash
npm ci
npm run desktop    # tauri dev
```

- `npm run dev` runs the UI alone in a browser at http://localhost:5173 against built-in
  mock data; no Tauri shell is needed. With `?mock` in the address it also has invented launch
  profiles, and with `?mock=big` a few thousand more invented sessions.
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

- `App.svelte` — the shell: top bar, the settings error banner, the active view, status bar.
- `views/` — `Sessions`, `Settings`; the sections of Settings are in `views/settings/`.
- `lib/sessions/` — the Sessions view's parts: explorer (`Sidebar.svelte`), groups and tabs,
  context strip, details, terminal pane, transcript, switcher, History, Next and Return, the
  guard that holds keys (`guard.ts`), the keys (`keys.ts`), store, and the backend contract
  (`types.ts`) with its Tauri and mock implementations.
- `lib/shell/` — top bar, status bar, theme, commands (`workbench.svelte.ts`), Settings helpers.
- `lib/preferences.svelte.ts` — theme, held keys and keyboard preferences, over the config.
- `lib/config.svelte.ts` — the single owner of the persisted app config.
- `app.css` — design tokens and the shared `ui-` classes.

`src-tauri/src/`

- `lib.rs` — starts the app, once: a second launch brings the running window back.
- `sessions.rs` — finds sessions and summarises their transcripts.
- `live.rs` — which sessions are running now, from Claude Code's per-process records in
  `~/.claude/sessions` (`*.json`), and what each says it is doing.
- `pty/` — the pseudo-terminals the sessions run in.
- `config.rs` — reads and writes `config.json` in the app's config directory.
- `tray.rs` — when the window closes with sessions still running: keeps the app in the tray or,
  on Linux and wherever no icon can be shown, asks.
- `external.rs` — opens http, https and mailto links in the system browser or mail client.
