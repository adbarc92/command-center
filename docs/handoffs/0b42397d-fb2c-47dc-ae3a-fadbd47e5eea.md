---
type: handoff
status: closed
repo: adbarc92/command-center
branch: main
session: 0b42397d-fb2c-47dc-ae3a-fadbd47e5eea
goal: Finish out the remaining Vantage work graph under the cross-provider + specialized review merge rule
updated: 2026-12-11
---

# Handoff — Finish out the remaining Vantage work graph

**Written:** 2026-12-09 21:35 MST  ·  **Branch:** `main`  ·  **Session:** `0b42397d-fb2c-47dc-ae3a-fadbd47e5eea`

## Closing note (2026-12-11)
Closed: all 4 agent-ready tasks (`O15a` `#185`, `O2f` `#186`, `C7b` `#187`, `O8b` `#188`), `LEDGER-q` (`#190`), `O5b` carryovers (`#191`), resolved spec status cleanup (`#189`), and `O15a` E2E + `REQUIREMENTS.md` reconciliation (`#192`) have merged to `main` under the two-stage review gate. `work-graph.json`, `ROADMAP.md`, and `STATUS.md` are reconciled (54/82 done, 0 doing, 28 todo), leaving zero agent-ready tasks and handing cleanly into the Architecture & Performance Audit (while remaining items wait on owner smoke/decision gates or external waits).

## Goal
Work through and close out the remaining 31 open nodes in [`docs/work-graph.json`](../work-graph.json) (49 of 80 nodes are now `done`, 0 `doing`, 0 open PRs) — executing agent-buildable tasks autonomously under the owner's newly stated two-stage review gate while surfacing and unblocking the remaining owner gates/decisions.

## State
- **HEAD on `main`:** `74d2d16` (plus this coordinator PR syncing `R1`–`R4` done, Decision 0005/0011 amendment, `STATUS.md`, and this handoff).
- **Done this session (all CI-green & merged to `main`):**
  - `#168` (`c1cda36`) — Performance foundation (`feat/perf-foundation`, Decision 0013, soak harness, scaling tests).
  - `#176` (`e6bd122`) — Live Windows hidden-desktop verification of `#163` read-while-hidden fix (3/3 passed; [`docs/runs/2026-12-08-verify-hidden-window-fix.md`](../runs/2026-12-08-verify-hidden-window-fix.md)).
  - `#177` (`aa5838b`) — Fix narrow-pane composer wrap overflow caught by Playwright E2E.
  - `#179` (`47aa408`) — Deduplicate `chat_set_model` IPC call from inline `ModelPicker` caught by Playwright E2E.
  - `#180` (`e081933`) — Consolidated requirements ([`docs/testing/REQUIREMENTS.md`](../testing/REQUIREMENTS.md)), 29-test Playwright E2E suite (`cockpit/ui/e2e/`), Rust IPC contract guard (`cockpit/ui/src-tauri/tests/ipc_contract.rs`, closes GAP-069), CI `agent-host tests`, `playwright e2e (cockpit/ui)` on `ubuntu-24.04`, and staged `agent-host` bundle guard (closes GAP-132).
  - `#181` (`77ee630`) — Coordinator sync marking `O4b`, `O6b`, `O13d`, `O18`, `O20`, `N1`, `O9c`, `O10` done and closing handoff `31fabd3c`.
  - `#182` (`db55d10`, parallel session) — Decision 0014 marking `O15-q` done (hard-unblocks `O15a`).
  - `#175` (`4389adb`) — Remote Control `R1`–`R4` security-hardened (`c16982a`) and merged on owner's direct go-ahead.
  - `#183` (`74d2d16`) — Added the 8 `remote_*` IPC handlers to `cockpit/ui/e2e/harness/tauri-bridge.ts` (29/29 E2E + 2/2 `ipc_contract` green on `main`).
- **Open PRs:** none (other than this coordinator handoff PR).
- **Worktrees:** primary checkout on `main`; `vantage-wt/daily` (owner's running daily copy — **never touch or quit**); untracked locked folder `vantage-wt/o9b` (held by an external process; leave alone unless unlocked). Local untracked closed brief `docs/handoffs/spinoff-verify-hidden-window-fix.md` sits ignored in the primary tree (already `status: closed`).
- **Work graph snapshot (`workgraph.mjs check` = green, 0 conflicts):**
  - **49 done · 0 doing · 31 todo** (critical path: `O2b > O2c > G-release > P-release`).
  - **4 tasks have ZERO open hard dependencies** (held only by soft ordering edges behind `O2b` / `P-release`):
    1. **`O15a`** — Fenced untrusted worker lanes & quota pacing in Vantage (spec: [`docs/superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md`](../superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md), decision: [`docs/decisions/0014-untrusted-worker-lanes-o15.md`](../decisions/0014-untrusted-worker-lanes-o15.md)).
    2. **`C7b`** — Plan-usage panel (5-hour / daily / weekly windows + 80% warning; spec: [`docs/research/2026-12-06-c7a-plan-usage-source.md`](../research/2026-12-06-c7a-plan-usage-source.md)).
    3. **`O8b`** — Benchmark runner that asks before spending (builds on `O8a` metrics view).
    4. **`O2f`** — README screenshot of the new Vantage UI (`#59`, no private project names/paths).
  - **9 unblocked owner gates/decisions:** `O2b`, `R-build`, `O19-watch`, `O11-trial`, `O14-q`, `O17-q`, `LEDGER-q`, `G-HB`, `G-history`.
  - **14 tasks hard-blocked on owner gates:** `O2c`, `O2d`, `O2e`, `Certs`, `G-release`, `P-release`, `O14b`, `O22`, `O17b`, `O21`, `HB-pub`, `HB-inst`, `History`, `P-gc`.
  - **4 external waits:** `S3-conn` → `S3`, `S6B-ext` → `S6B`.

## Successor autonomy
`autonomous` for building, verifying, reviewing, and merging PRs once the two-stage review gate and CI pass — **except** (a) hard-to-undo release/repo gates (`G-HB`, `G-history`, `G-release`) and human smoke gates (`O2b`, `O2d`, `R-build`, `O19-watch`, `O11-trial`) still require the owner, and (b) see Open Question #1 below before waiving soft `O2b` ordering edges if the owner is present.

## Successor's next action
1. Claim this handoff on your working branch (or locally on `main` without committing):
   `repo-state handoff claim docs/handoffs/0b42397d-fb2c-47dc-ae3a-fadbd47e5eea.md --session-id "<your-id>"`
2. Verify graph state and inbox:
   `node ~/.claude/skills/work-graph/workgraph.mjs check docs/work-graph.json`
   `node tools/owner-inbox.mjs inbox`
3. **If the owner has answered any decision nodes (`O14-q`, `O17-q`, `LEDGER-q`, `G-HB`) or confirmed waiving soft `O2b` edges:**
   - Record any new owner answers in `docs/decisions/` via `tracking-decision-history` and mark the decision nodes `done` in a coordinator PR.
   - Start parallel/sequential feature worktrees outside the repo (`E:/MajorProjects/INFRASTRUCTURE/vantage-wt/<lane>`) for the unblocked tasks — recommended priority order: **`O15a`** (just unblocked by Decision 0014, directly accelerates Anthropic-credit burn via fenced `claude-worker` lanes) → **`C7b`** → **`O8b`** → **`O2f`** (plus `O14b`/`O22` once `O14-q` is answered, `O17b`/`O21` once `O17-q` is answered).
   - Keep `cockpit/ui/e2e/harness/tauri-bridge.ts` and `docs/testing/REQUIREMENTS.md` updated whenever a PR adds new `invoke(...)` Tauri commands (the CI `ipc_contract` and `playwright e2e (cockpit/ui)` jobs enforce this automatically).
4. **Before merging any PR**, satisfy the new **two-stage review gate** ([`docs/decisions/0005-agents-push-and-merge.md`](../decisions/0005-agents-push-and-merge.md)):
   - Stage 1: Strong cross-provider review (Claude Opus reviewing Antigravity/Gemini PRs while Anthropic credits last, or Gemini 4 Neon via `agy -p ... --model gemini-4-neon-high --mode plan` reviewing Claude PRs).
   - Stage 2: Independent, specialized reviewer (e.g., security, Rust/Tauri, UI/UX, or domain-focused fresh context).
   - All GitHub Actions checks green (including `cargo test (workspace)`, `playwright e2e (cockpit/ui)`, `agent-host tests`, `sessiond`, `tauri build`).
5. **If the owner has not yet answered the open gates and is present:** present the compact decision batch (Open Questions below) first, or start `O15a` in a branch if confirmed.

## Live decisions (settled)
- **Two-stage merge review gate (2026-12-09):** Recorded in [`docs/decisions/0005-agents-push-and-merge.md`](../decisions/0005-agents-push-and-merge.md) and [`docs/decisions/0011-speed-policy-2026-12-06.md`](../decisions/0011-speed-policy-2026-12-06.md). Owner's words: *"Work can be merged when it has been reviewed by a strong agent from another provider (until my Anthropic credits are consumed), then by an independent, specialized reviewer."*
- **O15 Untrusted Worker Lanes defaults (2026-12-09):** Recorded in [`docs/decisions/0014-untrusted-worker-lanes-o15.md`](../decisions/0014-untrusted-worker-lanes-o15.md) (`O15-q` done; `O15a` hard-unblocked).
- **K8 / K9 / K10 graph rules:** Only coordinator PRs (label `coordinator`, push with `VANTAGE_COORDINATOR=1`) may touch `docs/work-graph.{json,md}`, `docs/STATUS.md`, `docs/ROADMAP.md`, or `docs/handoffs/*`. After marking any node `done`, re-apply K10 soft edges, confirm `workgraph.mjs check` has 0 conflicts, re-render `docs/work-graph.md`, and run `vitest run src/lib/graph/{parse,state}.test.ts` (K9). Note: do NOT copy write-serialization K10 soft edges onto owner gates whose `writes` is `outside:...` (like `R-build`).

## ⚠️ Open questions (unresolved — do NOT settle implicitly)
1. **Waiving soft `O2b` ordering edges:** `O15a`, `C7b`, `O8b`, and `O2f` have zero open hard dependencies, only soft ordering edges behind `O2b` / `P-release`. Confirm whether to build and merge them right away before `O2b` runs (unconfirmed default: ask if owner is present, or start `O15a` since Decision 0014 was just merged).
2. **Global rule sync in `claude-kit`:** Should `~/repos/claude-kit`'s `AGENTS.global.md` be updated to adopt the new cross-provider + specialized reviewer merge rule globally, or keep it Vantage-only for now?
3. **Owner smoke & gate queue:**
   - `O2b` (Windows installed-build smoke: [`docs/testing/o2-watched-run.md`](../testing/o2-watched-run.md)) — critical path gate.
   - `R-build` (Remote Control phone smoke after `#175`).
   - `O11-trial` (graph pane trial) and `O19-watch` (real handoff Pick up trial).
   - `G-HB` (go-ahead to publish `session-state` plugin `0.2.0`) and `G-history` (explicit go-ahead for one-time git history rewrite).
4. **Owner design questions:**
   - `O14-q` (Project Mode group B questions B0–B5) → unblocks `O14b` and `O22`.
   - `O17-q` (Spinoff 8 spec questions in [`docs/superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md`](../superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md)) → unblocks `O17b` → `O21`.
   - `LEDGER-q` (2 low-stakes token ledger follow-ups; once seen in inbox, agents apply per Decision 0011).
   - 12 batched UX/policy suggestions in [`docs/runs/2026-12-06-overnight-multi-provider-review.md`](../runs/2026-12-06-overnight-multi-provider-review.md).
   - `workgraph.mjs` publication into the public repo (Decision 0012 item 3).
