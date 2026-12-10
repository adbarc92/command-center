# Orchestrator-Verified Untrusted Worker Lanes (O15) — Design

**Date:** 2026-12-08 · **Status:** proposed (re-opens roadmap item O15 per owner direction to potentially integrate the untrusted-worker pattern into Vantage; nothing here is approved for building yet) · **Roadmap:** O15 (work-graph nodes `O15-q` and `O15a`) · **Related:** O6 (session sources), O9 (model providers), O11 (graph view), O14 (orchestration harness), C7 (plan-usage panel).

## Problem

Running a single model family as both implementer and verifier suffers from correlated blind spots: the model rationalizes edge cases, weakens assertions, or passes its own review. At the same time, an operator with high-capacity subscription windows (such as 5-hour and 7-day rolling resets) wants to burn that capacity constructively on real work-graph nodes without granting the worker model merge authority, repository credentials, or unsupervised shell access.

## Core Pattern: Control Plane vs. Untrusted Execution Plane

Split every dispatched work-graph lane into two distinct roles from different model families:

1. **Orchestrator / Verifier (Control Plane — e.g., Gemini / Antigravity or operator-selected provider):**
   - Selects 1–4 write-disjoint ready nodes from `docs/work-graph.json`.
   - Cuts a sibling worktree outside the repository (`<repo>-wt/<lane>` from `origin/main`).
   - Authors or confirms L0 acceptance criteria and failing **Red** tests, then freezes test, CI, hook, and `.git` metadata paths by SHA-256.
   - Evaluates worker output strictly from mechanical signals (freeze integrity, path allowlist, real test/lint exit codes) and performs line-by-line cross-family diff review.
   - Alone commits, pushes, opens PRs, waits for CI, merges, and updates work-graph/status records.

2. **Fenced Worker (Execution Plane — e.g., headless `claude -p` via `claude-worker`):**
   - Stateless, zero-authority patch and draft generator. Its prose "done" claim never decides a gate.
   - Runs in one of three fence modes:
     - **`restricted` (default):** zero shell, zero git/gh/MCP/network tools; file tools (`Read,Edit,Write,Glob,Grep`) confined to the worktree; `--permission-prompts none`.
     - **`sandbox-shell`:** remote-less git env (`GIT_ALLOW_PROTOCOL=file`), empty `GH_CONFIG_DIR`, `--strict-mcp-config`, `git push`/`gh`/`PowerShell`/web tools disallowed (or container-backed where configured).
     - **`audit` / `ultrareview`:** read-only bug hunting (`Read,Glob,Grep` + optional JSON schema); every finding is tagged as an untrusted lead until confirmed by the verifier.
   - Bounded repair: at most **2 targeted repair turns** on real check/review failures; otherwise the orchestrator resets or completes the node directly.

## Vantage Integration Surfaces

1. **Dispatch profile (`cockpit/ui` Graph Pane + `src-tauri`):**
   - Add a **Fenced Worker** lane mode on work-graph nodes (alongside standard interactive sessions and O14b project-mode lanes), extending `GraphNode` (`cockpit/ui/src/lib/graph/parse.ts:16`) and `parseGraph` (`cockpit/ui/src/lib/graph/parse.ts:87`).
   - Node dispatch form binds: `{ mode: 'restricted' | 'sandbox-shell' | 'audit', workerProvider, verifierProvider, freezePaths[], allowPaths[], checkCommands[], maxRepairTurns: 2 }`, pre-populated from the node's `writes` and `verify` fields in `docs/work-graph.json`.
2. **Runner & Artifact Contract (`src-tauri` → `claude-worker` CLI):**
   - Register worker-lane Tauri commands inside `run()` (`cockpit/ui/src-tauri/src/lib.rs:143`) via `.invoke_handler(tauri::generate_handler![...])` (`cockpit/ui/src-tauri/src/lib.rs:177`).
   - Invoke `claude-worker run ... --report <run-log-dir>/<node>-worker.json` (zero-dep JSON contract `claude-worker.report.v1`).
   - Map exit codes directly to lane states in the graph pane and run log:
     - `0` (`PASS`) → ready for cross-family diff review & ship
     - `1` (`CHECKS_FAILED` / `WORKER_ERROR`) → eligible for bounded repair turn (up to 2)
     - `2` (`TAMPERED`) → red alert, automatic worktree quarantine / reset required before retry
     - `3` (`SCOPE_VIOLATION`) → orange alert, lists disallowed changed paths
     - `75` (`COULD_NOT_RUN`) → infrastructure/quota pause (never scored as task failure)
     - `124` (`TIMEOUT`) → process tree terminated, worktree reset before retry
3. **Quota Pacing Strip (feeds C7 Plan-Usage Panel):**
   - Poll `claude-worker quota` before batch fan-out and show `five_hour` / `seven_day` utilization with three visual bands: **Burn** (`< 0.85`), **Pace** (`0.85–0.92`, finish active lanes only), and **Stop** (`>= 0.92`, pause until reset).
4. **Parallel Best-of-N Candidate View:**
   - Optional fan-out of 2–3 fenced worker worktrees on one hard node; Vantage displays each candidate's check results, diff size, and wall time side by side so the verifier/operator promotes the winner and prunes the losers.

## Testable Acceptance Criteria (L0)

- **AC-1 (Tamper fails closed):** A worker modifying a frozen test file, adding a file under `.claude/`, or mutating `.git/info/exclude` causes Vantage to mark the lane `TAMPERED` (exit `2`) even if the worker reports success or times out.
- **AC-2 (Scope enforcement):** Any edit outside the node's `writes` allowlist marks the lane `SCOPE_VIOLATION` (exit `3`) and surfaces the exact disallowed paths in the lane card.
- **AC-3 (Independent checks):** Lane pass/fail is derived solely from `claude-worker.report.v1` `checks[].exit_code`, never from `untrusted_worker_output`.
- **AC-4 (Quota pacing):** When `claude-worker quota` returns `pacing: "stop"` or exit `75`, Vantage pauses new worker dispatches without marking queued nodes failed.
- **AC-5 (Cross-platform & zero-spend CI):** Unit and integration tests drive a fake worker shim on Windows, macOS, and Linux with zero network calls or API spend.

## Open Questions for the Owner (`O15-q`)

1. **Placement:** Integrate Fenced Worker lanes as an explicit dispatch mode inside the O11/O14b graph pane (**Recommended**), or as a standalone external-source adapter via O5?
2. **Quota pacing defaults:** Default to `pace_at = 0.85` / `stop_at = 0.92` for aggressive subscription-window burn (**Recommended**), or keep conservative `0.45 / 0.50`?
3. **Verifier provider:** Default verifier to Antigravity / Gemini when available, with fallback to operator review (**Recommended**)?
