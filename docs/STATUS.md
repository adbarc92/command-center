---
stage: Build
readiness: "Oikos Layer-1 cockpit: Two-Regime admission gate (#236), Launch Radar (#235/#237), Strategy & Intel view + funnel budget (#238/#242), Learning Pulse (#239), and zero-token External Widget Feeds (vantage.widget.v1)"
updated: "2027-01-01"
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

- **Updated:** 2027-01-01
- **Branch:** `feat/oikos-widget-feeds` (off `origin/main` `1f22c58`)
- **Focus:** Consolidated Vantage as Oikos Layer-1 cockpit (`ADR 0043` / `ADR 0046`): shipped Two-Regime admission gate & Skopos burn join (`#236`), Launch Radar legibility & sibling auto-detect (`#235`/`#237`), zero-token Strategy & Intel view (`vantage.intel-card.v1`, `#238`), Learning Pulse (`#239`), owner rulings `decision-0015` (`#240`), standing overnight playbook (`#241`), zero-token funnel summary & weekly focus budget (`#242`), and zero-token External Widget Feeds (`vantage.widget.v1` from `VANTAGE_FEEDS_DIR` / `<ancestor>/state/vantage-feeds`, with `WidgetFeedsBand.svelte` in Daily Brief).
- **Active handoff:** none.
- **Open PRs:** `feat/oikos-widget-feeds` (Oikos `vantage.widget.v1` feeds + status sync).
- **Next steps:**
  - Rebuild `vantage-wt/daily` from `origin/main` post-merge (`pwsh scripts/vantage-daily.ps1 build -Source .`).
  - Run end-to-end external widget feed smoke (`vantage.widget.v1` producers -> Vantage Daily Brief).
  - Merges keep the two-stage review gate (`0005`/`0011`).

## Session log

### 2027-01-01 — Oikos Consolidation & Zero-Token External Widget Feeds (`vantage.widget.v1`)
- Added zero-token read-only `vantage.widget.v1` feed ingestion in `daily_brief.rs` (`load_widget_feeds`, UNC/symlink/byte-cap hardened, staleness detection, deterministic sort) and read-only `WidgetFeedsBand.svelte` in `DailyBrief.svelte`.
- Synced `docs/STATUS.md` through `#235`–`#242` and consolidated stale worktrees.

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
