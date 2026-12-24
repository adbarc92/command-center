---
stage: Build
readiness: "session organizer only; first build and the Workbench design merged to main (#100), reviewed by automated passes; CI passed; a trial by the owner on Windows is next; not released"
updated: "2026-12-24"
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

- **Updated:** 2026-12-24
- **Branch:** `main` (`9a55a01`)
- **Focus:** Squash-merged `#214` (`9a55a01`, proposed ADR 0016 on command permission matching, ACP approval parity, and shortcut hygiene — Tier-1 docs only; implementation of Principles 1–3 remains gated on owner security-design sign-off under Decision 0008 / `G-O22-perm`) after green CI and Astra cross-family review. Also completed read-only audit of `llm-suite` `hooks/lib/turbo-safety-rules.mjs` for `~/.gemini/config/config.json` and `~/.gemini/antigravity-cli/settings.json` gaps (tracked in `docs-hub` for follow-up `llm-suite` PR). Prior milestones on `main`: `#215` (`663e0b3`, V1–V3 visual craft, A1 approval queue, Constellation sidecar, unified phone PWA), `#213` (`b40c36e`, work-graph V1–V4 / A1–A3), `#209` (MITNC-1.0 README), and `#205` (`156a4a5`, Antigravity perf F1).
- **Active handoff:** none.
- **Open PRs:** none (this sync: `docs/status-pr214`).
- **Worktrees / cleanup:** untouched active checkouts are the primary checkout (`feat/spinoff-priority-and-sorting`, uncommitted WIP), `vantage-wt/c7b` (`feat/c7b-plan-usage-panel`, uncommitted WIP), and `vantage-wt/daily` (`b7c54cc`, awaiting owner quit before rebuild).
- **Next steps:**
  - Owner gate `G-O22-perm`: decide on extending Decision 0008 to cover command-permission matching / ACP persistence / external config sync (`P1`+`P2`+`P3` vs `P1`+`P3`, ACP `allow_always` UX, `P3` timeout) before implementing ADR 0016 Principles 1–3.
  - Follow-up PR in `llm-suite` to close the audited `hooks/lib/turbo-safety-rules.mjs` guard gaps (`~/.gemini/config/config.json`, `~/.gemini/antigravity-cli/settings.json`, inline scripts, and shell aliases).
  - Rebuild `vantage-wt/daily` once the owner quits it (`pwsh scripts/vantage-daily.ps1 build -Source .`) for manual testing.
  - Owner queue: `O2b`, `O19-watch`, `O11-trial`, `O14-q` (B2/B3/B5 + 5 questions in the [overnight/summary spec](superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md)), `O23-q`, `R-build`, `G-HB`, `G-history`, `G-R5`.
  - Merges keep the two-stage review gate (`0005`/`0011`).
- **Open questions:** see `node tools/owner-inbox.mjs inbox`.

## Session log

### 2026-12-24 — ADR 0016 command permissions (#214) merged & turbo-safety-rules audit
- **Branch:** `docs/status-pr214`
- **Merged:** #214 (`9a55a01`, `docs/decisions/0016-command-permission-matching-and-approval-ux.md` — proposed Tier-1 ADR; CI green + Astra cross-family review `APPROVE`; no live `settings*.json` or Tier-2 files touched).
- Audited `llm-suite` `hooks/lib/turbo-safety-rules.mjs` (read-only, Astra + Neon verified) for `~/.gemini/config/config.json` and `~/.gemini/antigravity-cli/settings.json` gaps and synced matching `docs-hub` ledger items (`harvest-merge-command-center-pr-214-and-approve-g--c21c58116da3`, `harvest-close-turbo-safety-rules-mjs-guard-gap-in--01e64352c1a9`).

### 2026-12-19 — Antigravity perf audit F1 (#205) and branch housekeeping
- **Branch:** `docs/status-sync-2026-12-19`
- **On `main`:** #204 (`5cf4d2f`, 2026-12-15 status sync), #205 (`156a4a5`, Antigravity metadata cache + per-conversation hash key + bounded head/tail transcript summary; fixed `rustfmt` and `clippy::type_complexity` before squash-merge).
- Fast-forwarded local `main` to `156a4a5`, removed `vantage-wt/pr205`, deleted merged `perf/neon-scan-and-clock-audit` (local + remote) and 8 older merged local branches; dropped the 2026-12-11 session-log entry (archived in [`Status-2026-12-15.md`](Status-2026-12-15.md)).

### 2026-12-15 — Status sync: O24 Daily Brief (#200), llm-suite CI rename (#202), work-graph reconciliation (#203)
- **Branch:** `docs/status-sync`
- **On `main`:** #200 (`fc9a00b`, `O24` Daily Brief viewer + Rust aggregator), #201 (`8dc95c8`, UI pass), #202 (`8cea20e`, claudekit → `llm-suite` in CI), #203 (`00965e3`, `O24` done + explicit `exec_class`).
- Rewrote the state summary for `00965e3` (58/85 done); archived the prior file verbatim to [`Status-2026-12-15.md`](Status-2026-12-15.md), dropped the 2026-12-09 entry and condensed the two below.
