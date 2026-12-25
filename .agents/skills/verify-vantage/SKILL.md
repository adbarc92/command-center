---
name: verify-vantage
description: "Run full local verification for Vantage (command-center): sessiond + Tauri Rust fmt/clippy/tests, Svelte/TS check, Vitest, owner-inbox, agent-guards, and Constellation perf oracle."
---

# Verify Vantage

Run all commands from the Vantage worktree root (never mutate a dirty primary checkout).

## 1. Rust (`sessiond` + `src-tauri`)
```pwsh
cargo fmt --manifest-path cockpit/sessiond/Cargo.toml --all -- --check
cargo clippy --manifest-path cockpit/sessiond/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path cockpit/sessiond/Cargo.toml

cargo fmt --manifest-path cockpit/ui/src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path cockpit/ui/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml
```

## 2. Frontend (`cockpit/ui`)
```pwsh
npm --prefix cockpit/ui run check
npm --prefix cockpit/ui test
npm --prefix cockpit/ui run build
```

## 3. Guards, Owner Inbox, Perf Oracle & Atlas
```pwsh
node tools/owner-inbox.mjs lint
node tools/agent-guards.mjs --base origin/main --rust
cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --release --test constellation_perf_oracle -- --nocapture
node .atlas/atlas.mjs lint
node .atlas/atlas.mjs gates run --where ci --json > outcomes.json
node .atlas/atlas.mjs parity --outcomes outcomes.json
Remove-Item -Force outcomes.json -ErrorAction SilentlyContinue
```

## Evidence & Cleanup
- Capture exact pass/fail counts from every command; fail closed on any non-zero exit or `UNRUNNABLE`.
- Remove temporary `outcomes.json` before committing.
- Verify `git status --porcelain` is clean of untracked artifacts.
