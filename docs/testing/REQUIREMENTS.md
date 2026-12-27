# Vantage — Consolidated Requirements & E2E Traceability Matrix

_Canonical requirements specification derived from the vision doc (`docs/command-center-vision.md`), accepted ADRs (`docs/decisions/0001`–`0015`), approved design specs (`docs/superpowers/specs/`), `docs/ROADMAP.md`, and the `O2` test checklists (`docs/testing/o2-watched-run.md`, `docs/testing/o2-windows.md`). Every shipped requirement below is locked in by an automated E2E spec in `cockpit/ui/e2e/specs/` or a Rust/CI contract test._

## Coverage Map

| Area | IDs | Primary Automated Verification |
|---|---|---|
| **A. Workbench & Navigation** | `WB-1`..`WB-7` | `cockpit/ui/e2e/specs/01-workbench-navigation.spec.ts` |
| **B. Explorer, Attention & Archive** | `SL-1`..`SL-10` | `cockpit/ui/e2e/specs/02-explorer-attention-archive.spec.ts` |
| **C. Cache & Design Invariants** | `SL-4`, `DS-1`..`DS-4` | `cockpit/ui/e2e/specs/03-cache-and-design-invariants.spec.ts`, `src/app.css.test.ts` |
| **D. Native Chat, Streaming & Steering** | `CH-1`..`CH-8` | `cockpit/ui/e2e/specs/04-native-chat-streaming-steering.spec.ts` |
| **E. Held-Keys Guard & Terminals** | `CH-1`, `CH-6`, `CH-7`, `PF-3` | `cockpit/ui/e2e/specs/05-held-keys-and-terminals.spec.ts` |
| **F. Multi-Provider (Claude + Neon) & Models** | `MP-1`..`MP-3` | `cockpit/ui/e2e/specs/06-multi-provider-neon-models.spec.ts` |
| **G. Changes Pane & Sibling Worktrees** | `CG-1`..`CG-3` | `cockpit/ui/e2e/specs/07-changes-pane-and-worktrees.spec.ts` |
| **H. Work Graph (List + Constellation)** | `WG-1`..`WG-3` | `cockpit/ui/e2e/specs/08-work-graph-list-and-constellation.spec.ts` |
| **I. Settings, Hooks, Providers & External** | `ST-1`..`ST-6` | `cockpit/ui/e2e/specs/09-settings-hooks-providers-external.spec.ts`, `cockpit/ui/e2e/specs/12-plan-usage.spec.ts` |
| **J. Hidden-Window, Scale & Preview** | `PF-1`..`PF-4`, `HD-1`..`HD-3` | `cockpit/ui/e2e/specs/10-hidden-window-and-scale.spec.ts`, `cockpit/ui/e2e/specs/11-browser-preview-scale.spec.ts`, `src-tauri/tests/ipc_contract.rs`, `src-tauri/tests/tauri_command_threading.rs`, `cockpit/sessiond/tests/daemon.rs` |
| **K. Remote Control (PR #175)** | `HD-4` | `src-tauri/src/remote/server_tests.rs`, `src/remote/remote.test.ts`, `cockpit/ui/e2e/harness/tauri-bridge.ts` (`remote_*` handlers, PR #183) |
| **L. Benchmark Runner (O8b)** | `BM-1` | `src-tauri/src/benchmark/tests.rs`, `src/lib/benchmark/BenchmarkSection.test.ts`, `cockpit/ui/e2e/specs/13-benchmark-asks-first.spec.ts` |
| **M. Fenced Worker Lanes & Quota Pacing (O15a)** | `WK-1`..`WK-4` | `src-tauri/tests/workers_contract.rs`, `src/lib/workers/store.svelte.test.ts`, `src/lib/graph/workerDispatch.test.ts`, `cockpit/ui/e2e/specs/08-work-graph-list-and-constellation.spec.ts` |
| **N. Daily Brief / Work-Day Start Summary (O24)** | `DB-1`..`DB-5` | `cockpit/ui/e2e/specs/15-daily-brief.spec.ts`, `src/views/DailyBrief.test.ts`, `src/lib/brief/store.svelte.test.ts`, `src-tauri/src/daily_brief.rs` (unit tests) |

---

## A. Core Workbench & Navigation

- **WB-1** Single-window, cross-platform (Windows/macOS/Linux), local-only Tauri + Svelte desktop app ("Vantage"); no cloud account or sign-in required. *(Vision, O2)*
- **WB-2** Two views only: `Sessions` (stays mounted when hidden so live terminals/chats survive) and `Settings` (mounted on demand inside an error boundary so Settings errors never kill Sessions). *(Vision, O1, `App.svelte`)*
- **WB-3** IDE-like three-pane Workbench layout: top bar (toggle explorer, Back/Forward, `Go to` field), collapsible/resizable left Explorer, central tab-group stage (up to 3 split groups, drag tabs between groups, `Alt+Click` opens to side), collapsible/resizable right Work Graph pane, bottom Status bar (`Next:` / `Return to`), Settings gear at bottom-left. *(Roadmap D, Decision 0001, Quickstart)*
- **WB-4** Not an IDE: no code editor. Clicking file links or `Open` in Changes invokes `open_in_editor` with the configured editor and cwd, never a system default handler. *(Vision)*
- **WB-5** Switcher & Command Palette: `Ctrl+K` opens `Go to` (sessions, folders, commands); `Ctrl+Shift+P` opens with `>` (commands only, including `New Antigravity (Neon) session` and `Show or hide the work graph`); `Ctrl+Shift+Y` opens History with text, folder, and tool filters. *(Quickstart, O2, PR #173)*
- **WB-6** Single-clicking a past session opens an italic preview tab (replaced by next single-click); double-clicking pins it. One session never duplicates across two tabs. *(Quickstart, O2)*
- **WB-7** Zero horizontal overflow at `1440x900` and min window size `980x640`; resizing side panes respects main-sheet floor width. *(O2, `tauri.conf.json`)*

## B. Session Lifecycle, Folders, Status, Cache & Attention

- **SL-1** Explorer section ordering: `Waiting on you` (most urgent cache first), `Running`, `Idle` (empty sections omitted), `Ready to resume` (handoff briefs, hidden if empty), `External` (only when enabled), `Folders` (pinned at top, 5 recent past sessions + `Show all`, inactive >14d folded, collapsed `Archived` fold, `All history`). *(Quickstart, Decision 0003, O19)*
- **SL-2** Sidebar quick-filter pills (`All | Waiting | Running` + automatic provider filter pills when >1 provider exists) and text filter (`Ctrl+Shift+F`, matching title/folder/branch/model and searching inside `Archived`). *(PR #172, Decision 0003)*
- **SL-3** Accurate session statuses (`Needs your answer`, `May need your approval`, `Your turn`, `Working`, `Idle`, `in another window`, `Past session`) with **O20 subagent gating**: a session with `activeSubagents > 0` stays `Running`/`Working`, never `Waiting on you`, until all subagents finish. *(O1, O20, PR #169/#173)*
- **SL-4** Prompt-cache countdown for 5m (`300s`) and 1h (`3600s`) TTLs (`M:SS left`, `Nm left`, `cold … ago`) with shrinking fuse bar; urgency triggers in the last 1m of 5m or last 5m of 1h. *(Decision 0002, Quickstart)*
- **SL-5** `Next` (`Ctrl+Shift+J`) walks `Waiting on you` most-urgent first (`Next: … 1 of N`); `Return` (`Ctrl+Shift+H`) returns to pre-walk tab; manual navigation clears the walk. *(Roadmap D, O2)*
- **SL-6** Archive / Unarchive (`Ctrl+Shift+S`): hides non-working sessions into collapsed `Archived` fold without deleting disk files; blocks archiving working sessions; auto-unarchives on new activity/resume; persisted cap 1,000 IDs. *(Decision 0003)*
- **SL-7** Folders persist across restarts (`config.workspaces`), pinned at top even when empty (`No sessions here yet.`), support Pin/Unpin/Hide, and `NewSessionDialog` runs bounded local folder discovery (`N1`). *(Quickstart, PR #169)*
- **SL-8** Closing a tab (`Ctrl+Shift+W`) never ends a running session; `End` asks confirmation before terminating; resuming an external-window session prompts `"Already running in another window"`. *(Quickstart, O2)*
- **SL-9** Handoffs (`O19`): `Ready to resume` lists `open`/`active` `docs/handoffs/*.md` briefs; click opens read-only Markdown modal; `Pick up` starts successor in winning folder with claim prompt. *(O19)*
- **SL-10** Desktop alerts (`C8`): OS notification (`<folder> is waiting for you`), taskbar flash, and `tray_set_waiting` fire when a sure wait starts while not visible, respecting Settings; `tray-waiting` jumps straight to the waiter. *(O3/C8, O2)*

## C. Native Chat, Streaming, Permissions, Steering & Terminals

- **CH-1** Native Chat View is default for Claude Code and Antigravity (Neon) on Windows, macOS, and Linux (`O18`); `Ctrl+Shift+T` toggles terminal view; plain `Terminal` profile launches default shell. *(Decision 0001, PR #170/#173)*
- **CH-2** Turn layout: closing summary is largest (`16-20px`, > `--fs-read`); tool work folded into expandable `WorkFold`; **edit diffs are never shown inline**; earlier turns collapse to one line; per-turn model badge; copy buttons on assistant prose, summary cards, and `<pre><code>` blocks. *(Decision 0001, O7, PR #172/#173)*
- **CH-3** Structured cards (`PermissionCard`, `QuestionCard`, `PlanCard`) survive reload via `chat_attach`; first-answer-wins handles `stale` (`answeredElsewhere`); `defaultToNo` disallows single-key approval. *(Decision 0001, O12)*
- **CH-4** Mid-turn steering (`O13c`/`O13d`): while busy, `Enter` steers (`delivery: 'steer'`), `Ctrl+Enter` queues (`delivery: 'queue'`); unread items show per-message cancel `×` returning text to composer; visible Stop button + `Esc` call `chat_interrupt` and requeue unread text. *(O13 spec, PR #170/#171/#172)*
- **CH-5** Permission mode chip (`auto | plan | default | acceptEdits`), `/` completion menu with native `/model`, `/context`, `/mcp`, `/agents` panels, `FailureBand` with Retry, and `StatusLine`: the turn's live phase (`Starting` → `Reading prompt` → `Thinking` → `Running <tool>`) and elapsed seconds (neither while a card waits), time to first token (which stays, and never counts that wait), and for a local profile the server's health (online/offline, loaded model, `n_ctx`, a warning from 80% of it). *(Decision 0001, O12)*
- **CH-6** Held-keys guard: keyboard jump into a waiting chat or terminal holds keys (`guard.ts`), drops stray keys (`y`/`1`) until >600ms pause + `Enter` or mouse click; mouse click holds nothing. *(Roadmap D, O2)*
- **CH-7** XSS sanitization (zero `<script>`, `<iframe>`, `<object>`, `<embed>` in rendered Markdown); safe external links only; file drag-drop inserts quoted paths. *(O2)*
- **CH-8** Details panel (`Ctrl+Shift+D`) shows cache TTL/at-stake, model, cost, branch, folder, resume command, and per-model token/cost breakdown (`O8a` + `LEDGER-q` Claude/Gemini/OpenAI pricing). *(O8a, PR #169)*

## D. Multi-Provider (Claude + Neon) & Model Picker

- **MP-1** Antigravity (Gemini 4 Neon) ACP adapter + zero-SQLite session source (`O6b`), supporting simultaneous side-by-side Claude + Neon tabs with zero silent context sharing. *(Vision, PR #167)*
- **MP-2** Inline and New Session `ModelPicker` merging live `provider_models` with curated catalogs and invoking `chat_set_model` / `chat_open(model)`. *(PR #167)*
- **MP-3** Distinct agent display names (`Claude`, `Neon`), 2-char profile badges (`AG`, `>_`), and per-turn model badges. *(PR #167/#173)*

## E. Changes Pane & Worktrees

- **CG-1** Read-only Changes view (`Ctrl+Shift+A`) lists staged/unstaged/untracked diffs (`git_changes`, `git_diff`), handles binary/non-repo states, manual refresh, and `Open` -> `open_in_editor`. *(Quickstart)*
- **CG-2** Dockable Changes side-pane toggle keeps live chat interactive; `"Quote to composer"` inserts a bounded (`<=40` lines) markdown diff fence. *(PR #173)*
- **CG-3** Opt-in sibling Git worktree checkbox in `NewSessionDialog` (OFF by default) invokes `git_worktree_create` -> `<parent>/<repo>-wt/<slug>`. *(PR #173)*

## F. Work Graph (List + Constellation)

- **WG-1** Right-hand read-only Work Graph pane reads `docs/work-graph.json` (`work_graph_read`) for the active session's repo; clean empty and malformed-JSON states. *(Decision 0001, O11)*
- **WG-2** List view shows dependency layers, status marks, tooltips, legend, external marks, opens linked sessions, and marks unlinked nodes `aria-disabled="true"`. *(O11, O5b)*
- **WG-3** 2D Constellation SVG DAG view (`List`/`Map` toggle) renders layered nodes, cubic Bézier arcs, hover/selection chain highlighting, inspector strip, zoom controls (`-`/`Fit`/`+`), and `Escape` clear. *(PR #172)*

## G. Settings, Hooks, Providers, Profiles & External Sources

- **ST-1** Auto-save Settings grouped into 5 tabs (11 sections) and no Save button (`Escape` returns to Sessions); `config_get` failure shows error banner + Retry and blocks writes to protect real config. *(Quickstart, `App.svelte`)*
- **ST-2** Launch profiles & provider key storage (`O9b`/`O9c`): presets, plain-HTTP non-loopback warning, secret env-var rejection from plain `env`, OS credential store only (`provider_key_*`, `profile_keyed_set`). *(Decision 0008/0012, PR #153/#170)*
- **ST-3** Read-only `HooksHealthSection` (`O10`) in Settings calls `hooks_health_check`, reports misconfigured/failing hooks with `fixHint`, and offers `Re-check`. *(Decision 0009, PR #169/#173)*
- **ST-4** External sources (`O5b`) off by default; toggling off immediately clears feeds and stops polling; read-only items only. *(O5b, PR #152)*
- **ST-5** Keyboard customization lists all commands, supports rebinding + clash warnings, and locks `Ctrl+Shift+L` so terminals can always be escaped. *(Quickstart)*
- **ST-6** Plan usage (`C7b`) off by default: while "Show plan usage" is off, `plan_usage_read` is never invoked (and answers `off` without starting anything), and the status-bar panel says how to turn it on. On, the panel shows one row per plan window in use with its percentage, reset time and burn; `80%+` from 80% and the limit at 100% or after a rejected `plan-usage://rate-limit` event; "Usage unavailable" with no numbers on any shape mismatch; the first crossing of 80% per window per reset period raises the attention signal. *(`docs/research/2026-12-06-c7a-plan-usage-source.md`, `e2e/specs/12-plan-usage.spec.ts`)*

## H. Performance, Design & Platform Contracts

- **PF-1..PF-4** Incremental streaming (`groupTurnsWithTail`), rAF layout coalescing, `HIDDEN_TRANSCRIPTS_KEPT = 3`, debounced persistence (`UiPersistence`, `AppConfigStore`), reload reattach of live PTYs & chats, and smooth `?mock=big` (250 folders / 5,000 sessions) rendering. *(Decision 0013, PR #168/#170/#171)*
- **DS-1..DS-4** Amber (`--urgent`) strictly exclusive to imminent cache expiry (Decision 0004); 7 palettes x 2 modes WCAG AA; Compact vs Comfortable density; keyboard safety & ARIA semantics. *(Decision 0004, `app.css.test.ts`)*
- **HD-1..HD-4** Close-to-tray & single-instance (`tray.rs`), `#163` read-while-hidden signal (`window-shown` / `window_is_shown`, verified on Windows in `docs/runs/2026-12-08-verify-hidden-window-fix.md`), `O4b` session daemon (`cockpit/sessiond`), and Remote Control (`PR #175`, off by default).
- **IPC Contract (`GAP-069`)** Every frontend `invoke('<cmd>')` matches a registered command in `tauri::generate_handler![...]` in `cockpit/ui/src-tauri/src/lib.rs`, enforced statically by `cockpit/ui/src-tauri/tests/ipc_contract.rs`.
- **Main-Thread Safety (`O2f`)** Every `#[tauri::command]` is `async fn` or dispatches blocking work to an OS thread so no command freezes Tauri's main event loop, enforced statically by `cockpit/ui/src-tauri/tests/tauri_command_threading.rs`.

## I. Benchmark Runner

- **BM-1** Benchmark runner (`O8b`): `benchmark_plan` says exactly what would run (profile, program, model, where it sends, the built-in prompt count, a cost note) and starts nothing; `benchmark_confirm` asks in a native dialog the page cannot answer; `benchmark_start` starts the agent only with that unused, unexpired confirmation for the same plan and unchanged profile, and any refusal starts no process; `benchmark_stop` ends a running one; `benchmark_runs` lists the runs, whose figures Details shows under `Benchmark result` through the same `session_metrics` reading as `CH-8`. *(O8, Decision 0009)*

## J. Fenced Worker Lanes & Quota Pacing

- **WK-1** Fail-closed untrusted verdict & quarantine (`AC-1`, `AC-2`, `AC-3`): `worker_dispatch` (`claude-worker.report.v1`) and `WorkerLaneStore.classifyReport` recompute verdicts solely from mechanical evidence (freeze check, allowlist scope check, independent checks, exit code) and never trust `untrustedWorkerOutput` or a spoofed `PASS`. Any frozen-path violation (`TAMPERED`, exit `2`), out-of-scope edit (`SCOPE_VIOLATION`, exit `3`), or timeout (`TIMEOUT`, exit `124`) quarantines the lane (`needsReset`) and disables dispatch until the operator resets the worktree and clicks `Acknowledge reset`. *(O15a, Decision 0014)*
- **WK-2** On-demand quota probe & pacing gate (`AC-4`): `worker_quota` runs only when the operator refreshes or before a first dispatch — never automatically on load — using default thresholds `paceAt = 0.85` and `stopAt = 0.92` (`burn | pace | stop | unknown`). A `stop` reading, rejected probe, or exit `75` pauses dispatch (`PAUSED (QUOTA)`) with zero `worker_dispatch` calls; a failed or `unknown` probe blocks spending in error state. *(O15a, Decision 0014)*
- **WK-3** Cross-platform fenced runner & path safety (`AC-5`): `run_worker_dispatch` rejects relative or UNC/network-drive `cwd` and `reportPath` (`reach::walk`), blocks flag-injection/control characters, writes prompts to a temporary `--prompt-file` removed on drop, defaults to `claude-opus-5-5`, and invokes `claude-worker` directly through Node (unwrapping Windows `.cmd` shims without `cmd.exe`). *(O15a, Decision 0014)*
- **WK-4** Graph-pane lane dispatch & bounded repairs: task nodes (`kind: 'task'`, excluding `gate` nodes) expose a per-node worker panel in `GraphPane` pre-filled from `writes` (`allow`) and `verify` (`checks`) via `buildNodeDispatch`, bounded repair turns (`maxRepairTurns = 2`) seeded with independent check failures rather than worker prose, and parallel Best-of-N dispatch that preserves highest-severity quarantine across candidates. *(O15a, Decision 0014)*

## K. Provider-Agnostic Spinoff Registry

- **SP-1** Disk-backed Spinoff creation & closing (`O17b`/`O21`): `handoff_create` writes collision-free `docs/handoffs/spinoff-<slug>.md` briefs with YAML-escaped front matter (`kind: spinoff`, optional `queue: overnight`) guarded by `reach::stays_here`; `handoff_close` marks a brief `status: closed` safely without following symlinks or remote paths. *(Decision 0010, `handoffs.rs`)*
- **SP-2** Provider-agnostic triggers & sidebar registry: `Ctrl+Shift+O`, Command Palette, and composer `/spinoff` (yielding to any user skill named `spinoff`) open `SpinoffDialog` across Claude and Antigravity sessions; queued spinoffs appear immediately in **Ready to resume** with `Spinoff` / `Overnight` badges, per-pickup profile selection, and **Dismiss** (`handoff_close`). Chat idle transitions rescan `docs/handoffs/` so external `/spinoff` skills surface immediately. *(Decision 0010, `e2e/specs/14-native-spinoff.spec.ts`)*
- **SP-3** Background **Start now** placement: starting a spinoff immediately opens its tab right after the parent tab (`addTabAfter`) without stealing focus, works across configured profiles (Claude Code, Antigravity, etc.), and remains strictly decoupled from the parent session. *(Decision 0010, `e2e/specs/14-native-spinoff.spec.ts`)*

## L. Daily Brief (Work-Day Start Summary)

- **DB-1** Local first (`O24`): the view opens from the top bar or the Command Palette over the still-mounted `Sessions`, renders from disk (`daily_brief_local`) without waiting on `gh` or on plan usage, and never calls `plan_usage_read` while `C7b` is off: the header then says so, and offers no **Check now**. While it is on, every plan window in use has a chip, and a reading that failed is said to have. Open PRs and red CI arrive after it (`daily_brief_remote`); repos whose PRs could not be read are counted, never shown as having none. *(Decision 0015, `e2e/specs/15-daily-brief.spec.ts`)*
- **DB-2** Time window: Refresh, and leaving and coming back, keep the window whole for a morning (`WINDOW_KEEP_MS`, 8 h), also one of 7 days: the backend cuts off at 8 (`MAX_WINDOW_MS`). After that morning the preset is counted anew, also when the app was never closed. "Since last visit" starts when the digest that the operator last left, or marked caught up, was read (`lastViewedMs`), so what happened while it stood on screen is in the next one. *(Decision 0015, `store.svelte.test.ts`, `daily_brief.rs`)*
- **DB-3** Overnight runs: done, parked and failed lanes are counted apart. A parked or failed lane gives its blocker and, beside it, its way on: **Open brief** goes to the first unanswered question of the brief it left, never to a launch button; **Retry…** opens a pre-filled Spinoff when it left none; a brief that is no longer open is named, with nothing to press. Provisional decisions stay in a collapsed strip, its count highlighted until each is accepted, with **Accept** and **Spin off fix**, whose brief gives the PR, the decision, its rationale and the reversal asked for. A retry or a fix is spun off in the lane's folder, or else in the workspace of its repo; when neither is known, the operator has to choose the folder before anything is written. *(Decision 0015, `e2e/specs/15-daily-brief.spec.ts`, `DailyBrief.test.ts`, `Sessions.handoffs.test.ts`)*
- **DB-4** Workspace status: pinned repos (all visible ones when none is pinned) that have commits in the window, open PRs, open gates or open spinoffs show how many, and the next ready work-graph nodes. The rest fold into one line. *(Decision 0015, `daily_brief.rs`)*
- **DB-5** Ready to loose: open questions of briefs are answered inline and written to the brief's `## Decisions` before launch. A recommended answer is filled in only when asked for, and **Launch all ready** starts at most 4, only those with no question left unanswered on disk. *(Decisions 0010 and 0015, `e2e/specs/15-daily-brief.spec.ts`)*
