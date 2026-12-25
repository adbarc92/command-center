---
stage: Build
readiness: "session organizer + approval queue + Remote Control PWA approval triage; CI fixed, A2/A3/O23 shipped under provisional ADR 0017; owner ratification & daily-driver trial next; not released"
updated: "2026-12-25"
name: "Command Center"
base_branch: "main"
test_cmd: "cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml"
---

# Command Center — Status

> **Archive:** the previous version of this file (through the 2026-12-12 sync) is kept verbatim in
> [`Status-2026-12-15.md`](Status-2026-12-15.md); earlier frozen history is in
> [`Status-2026-12-05-session-branch.md`](Status-2026-12-05-session-branch.md) and `git log -- docs/STATUS.md`.

_Canonical, living status. The **State summary** is rewritten in place each session; the **Session log**
keeps the 3 newest entries, newest-first (older ones condensed; full text in the archive). Nothing in this
repository reads the front-matter since the Projects board was removed on 2026-11-29._

## State summary

<!-- repo-state:summary — rewritten by `repo-state wrap`; delete this line to keep a hand-written summary -->

- **Updated:** 2026-12-25
- **Branch:** `feat/wave2-ci-and-approvals` (off `origin/main` `9a55a01`)
- **Focus:** Fixed the `main`/PR #216 Rust `1.101` `clippy::needless-borrows-for-generic-args` failure in `cockpit/sessiond/src/client.rs`. Recorded provisional [ADR 0017](decisions/0017-provisional-approval-writeback-and-pwa-triage.md) (`status: provisional (owner-authorized 2026-12-24 overnight surge — auditable)`) and shipped **`A2`** (OS-keystore RFC 2104 HMAC-SHA256 hash-chained approval write-back + sealed per-source bridge), **`A3`** (Remote Control PWA approval triage over `/api/ws` behind action-bound WebAuthn re-check), and **`O23`** (Option A icon regen via `tauri icon`). Completed Neon `perf-audit` on Constellation sidecar & external-source pollers (**58.8× faster**: `4,232 ms` / `42,321 µs/poll` → `72 ms` / `727 µs/poll` via persistent keep-alive worker + 32-byte SHA-256 `FeedCache` key, ratcheted at `<5,000 µs/poll`). Added [`docs/SECURITY.md`](SECURITY.md), Atlas v2 shadow Forms (`approvals`, `remote`, `constellation-sidecar`), and `.agents/skills/verify-vantage/SKILL.md`. Prior merges since 2026-12-19: Task Brain (`#207`), worker CPU isolation (`#212`), work-graph V1–V4/A1–A3 (`#213`), ADR 0016 (`#214`), V1–V3 + A1 + Constellation sidecar (`#215`).
- **Active handoff:** none.
- **Open PRs:** Wave 2-03 PR supersedes the CI fix in `#216`.
- **Worktrees / cleanup:** untouched active checkouts are the primary checkout (`feat/spinoff-priority-and-sorting`, uncommitted WIP — never mutated), `vantage-wt/c7b` (`feat/c7b-plan-usage-panel`, uncommitted WIP), and `vantage-wt/daily` (awaiting owner quit before rebuild).
- **Next steps:**
  - Owner ratification of provisional [ADR 0017](decisions/0017-provisional-approval-writeback-and-pwa-triage.md) (`G-A2`, `A3` remote approval triage, `O23-q` Option A) and phone smoke of `A3`.
  - Rebuild `vantage-wt/daily` once the owner quits it (`pwsh scripts/vantage-daily.ps1 build -Source .`).
  - Owner queue: `O2b`, `O19-watch`, `O11-trial`, `O14-q`, `R-build`, `G-HB`, `G-history`, `V4`, `G-R5`. Critical path: `O14-q` → `O14b` → `R5` → `A3` phone smoke.
  - Merges keep the two-stage review gate (`0005`/`0011`).
- **Open questions:** see `node tools/owner-inbox.mjs inbox` and [ADR 0017](decisions/0017-provisional-approval-writeback-and-pwa-triage.md).

## Session log

### 2026-12-25 — Wave 2-03: CI fix, provisional ADR 0017, A2/A3, O23, 58.8× Constellation perf-audit, SECURITY & Atlas v2
- **Branch:** `feat/wave2-ci-and-approvals` (off `9a55a01`)
- **On `main` since 2026-12-19:** #206 (`bbba099`, status sync), #207 (`5148fa0`, Task Brain), #208–#211 (license adopt/revert), #212 (`a4bd01e`, worker CPU isolation), #213 (`b40c36e`, V1–V4/A1–A3 work-graph), #214 (`9a55a01`, ADR 0016), #215 (`663e0b3`, V1–V3 + A1 + Constellation sidecar).
- Fixed `sessiond` clippy error on Rust `1.101`; implemented `A2` (`approvals.rs` + sealed bridge + desktop UI), `A3` (`/api/ws` external approval handlers + WebAuthn re-check + `RemoteApprovalTriage.svelte`), `O23` (Option A icon assets), Neon 58.8× Constellation sidecar keep-alive optimization + ratchet oracle, `<80`-line `docs/SECURITY.md`, Atlas v2 shadow Forms + CI workflow, and `verify-vantage`.

### 2026-12-19 — Antigravity perf audit F1 (#205) and branch housekeeping
- **Branch:** `docs/status-sync-2026-12-19`
- **On `main`:** #204 (`5cf4d2f`, 2026-12-15 status sync), #205 (`156a4a5`, Antigravity metadata cache + per-conversation hash key + bounded head/tail transcript summary; fixed `rustfmt` and `clippy::type_complexity` before squash-merge).
- Fast-forwarded local `main` to `156a4a5`, removed `vantage-wt/pr205`, deleted merged branches.

### 2026-12-15 — Status sync: O24 Daily Brief (#200), llm-suite CI rename (#202), work-graph reconciliation (#203)
- **Branch:** `docs/status-sync`
- **On `main`:** #200 (`fc9a00b`, `O24` Daily Brief viewer + Rust aggregator), #201 (`8dc95c8`, UI pass), #202 (`8cea20e`, claudekit → `llm-suite` in CI), #203 (`00965e3`, `O24` done + explicit `exec_class`).
