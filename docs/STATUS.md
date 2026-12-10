---
stage: Build
readiness: "session organizer only; first build and the Workbench design merged to main (#100), reviewed by automated passes; CI passed; a trial by the owner on Windows is next; not released"
updated: "2026-12-05"
name: "Command Center"
base_branch: "main"
test_cmd: "cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml"
---

# Command Center — Status

_Canonical, living status. The **State summary** below is rewritten in place each session; the
**Session log** is appended newest-first. Supersedes the scattered `docs/handoff/*` snapshots (those
are frozen history). The front-matter above was read by the Projects board, which was removed on
2026-11-29; nothing in this repository reads it now._

## State summary

<!-- repo-state:summary — rewritten by `repo-state wrap`; delete this line to keep a hand-written summary -->

- **Updated:** 2026-12-09
- **Branch:** `main` (`e081933`)
- **Focus:** Consolidated and verified the full multi-provider, performance, hardening, and UX wave (`#154`, `#156`, `#162`, `#167`–`#174`, `#168`, `#176`–`#180`), added consolidated requirements (`docs/testing/REQUIREMENTS.md`) and a CI-wired Playwright E2E + Rust IPC contract suite (`#180`), and security-reviewed Remote Control R1–R4 (`#175`).
- **Open PRs:**
  - **#175** (`feat/remote-control`, worktree `vantage-wt/remote-control`): Remote Control R1–R4. Deep security review completed; 2 blockers and 5 should-fix items fixed (`c16982a`); all CI checks (Win/macOS/Linux) pass. **Held for owner merge** per security-sensitive merge rule and pending direct owner confirmation of decision 0011 item 7 + Opus review.
- **Worktrees / cleanup:** Removed 12 merged/superseded worktrees and 18 merged local branches. Active worktrees: primary checkout, `vantage-wt/remote-control` (PR `#175`), `vantage-wt/daily` (owner's daily copy), and `vantage-wt/claude-worker-integration`. Leftover untracked folder `vantage-wt/o9b` remains locked by an external process.
- **Next steps (all remaining work awaits owner gates/decisions):**
  - Merge PR **#175** (and confirm decision 0011 item 7 directly) -> run **R-build** phone smoke.
  - Run **O2b** watched Windows smoke against the packaged build (`docs/testing/o2-watched-run.md`).
  - Review the 12 batched UX/policy suggestions in [`runs/2026-12-06-overnight-multi-provider-review.md`](runs/2026-12-06-overnight-multi-provider-review.md).
  - Answer open decision nodes (`O17-q`, `O14-q`, `O15-q`, `LEDGER-q`, `O11-trial`, `O19-watch`, `G-HB`, `G-history`).
- **Open questions:** see `node tools/owner-inbox.mjs inbox` (includes `O15-q`, `O17-q`, `O14-q`, `LEDGER-q`, and `workgraph.mjs` publication per decision 0012 item 3).

## Session log

### 2026-12-09 — PR reconciliation, #175 security hardening, #163 live verification, and CI-wired E2E suite
- **Branch:** `docs/coordinator-sync-2026-12-09`
- **Merged:** #168 (`feat/perf-foundation` reconciled with #171 scaling tests + soak harness), #176 (live Windows hidden-desktop verification of #163 read-while-hidden fix; all 3 cases passed), #177 (fix narrow-pane composer wrap overflow caught by E2E), #179 (deduplicate `chat_set_model` IPC call from inline `ModelPicker` caught by E2E), #180 (`docs/testing/REQUIREMENTS.md`, 29-test Playwright E2E suite, Rust `ipc_contract` test closing GAP-069, CI `agent-host tests`, `playwright e2e` on `ubuntu-24.04`, and staged `agent-host` bundle guard closing GAP-132). Also landed on `main`: #178 (`O15` untrusted worker lanes spec & graph nodes).
- **Reviewed & held:** PR #175 (`feat/remote-control`): fixed keyed-terminal `--settings '{"disableRemoteControl":true}'`, restored accidentally deleted review packet, fixed UTF-8 log rotation, hardened Web Push client (`https_only`, no redirects), hardened `CardText` re-check & multi-select `AskUserQuestion`, and restored 4 security regression tests; 100% CI green, held for owner merge.
- **Graph & handoffs:** Marked `O4b`, `O6b`, `O13d`, `O18`, `O20`, `N1`, `O9c`, `O10` done (with K10 soft edges applied, 0 conflicts), marked `R1`–`R4` `doing` (`#175`), closed `31fabd3c` and `spinoff-verify-hidden-window-fix` handoffs.

### 2026-12-06 — Successor of the fan-out (session 31fabd3c): O5b, R split and probes, guard and kit fixes
- **Branch:** `docs/closing-2026-12-06`
- Merged: #151 (Spinoff nodes), #152 O5b (one Opus review, 2 should-fix applied; Neon's 8 blockers fixed by the
  worker), #157 decision 0012 records the owner's O2b answers, #158 R-build split into R-probe, R1-R4 and the phone
  smoke gate, #159 guards read the coordinator label live, #160 R-probe results. Issue #57 rewritten in place.
- claude-kit: #75 (K10 conflict hint; workgraph tests now in CI), #76 (attribution rule removed per 0011), #78
  (critique gate says one review).
- Dropped by measurement: a pre-push type check (CI 22 s; locally 341 s under load, and stale node_modules gave
  110 false errors). Graph: O5b, O13c, R-probe done; K10 edges moved off them; O13d and LEDGER-q added.

### 2026-12-06 — Spinoff named and merged (O17+O21, decision 0010); spinoff skill in claude-kit; work graph refreshed
- **Branch:** `docs/work-graph-spinoff`
- Decision 0010 (#144)
- claude-kit spinoff skill (#59)
- work graph O17-q, O17b, O21 (#151)

_Older entries are in `git log -- <this file>`._
