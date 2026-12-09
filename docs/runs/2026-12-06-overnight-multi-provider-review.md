# Overnight Run & Batched Morning Review (2026-12-06 -> 07)

All 6 implementation PRs shipped cleanly onto `main` through full cross-platform GitHub Actions CI (Windows, macOS, Linux — `cargo test (workspace)`, `fmt + clippy`, `sessiond`, `svelte-check + tsc`, `vitest`, `tauri build`, `agent guards`, `owner-inbox`, `work-graph check + render`) with zero regressions and zero violations of past owner rulings.

Every past ruling (Decision 0001, 0004, 0005, 0011, 0013, and `docs/command-center-vision.md`) was strictly respected in code. Where best practices from similar tools (T3 Code, Conductor, Claude Desktop, Antigravity) conflict with an earlier ruling, nothing was silently overridden — all **12 batched suggestions and open decisions** are collected in **Part 2** below for the owner's review.

---

## Part 1: What Merged to `main`

| # | PR | Branch | Merge SHA | Scope | Cross-Platform CI |
|---|---|---|---|---|---|
| 1 | **#167** | `feat/multi-provider-neon` | `3e2f129` | Antigravity / Gemini 4 Neon ACP adapter, zero-SQLite `AntigravitySource`, inline + NewSession `ModelPicker`, simultaneous side-by-side Claude + Neon chat sessions | Pass (all 3 OSes) |
| 2 | **#170** | `feat/audit-rust-hardening` | `d65033d` | **Audit #2 & #4 + O9c + O13d backend + O18 Unix**: lock-free `AtomicUsize` `busy_count()`, drop `Channels::state` across I/O/spawns/emits, `emit_to(recovery::page)` for `chat://event`, 5 MiB `agent-host.log` rotation, poison-safe `sessiond` `Reservation::drop`, internal `RuntimeBus` -> `tray::refresh`, unified `sessions_live` with managed ACP Neon chats (`channelId`/`source`), explicit `removeEnv` + secret canary test, `chat_cancel` + `ChatSnapshot.requeued`, `#[cfg(unix)]` process-group containment (`UnixProcessGroup`) | Pass (all 3 OSes, incl. Unix pgroup tests on Linux & macOS) |
| 3 | **#171** | `feat/audit-perf-and-stores` | `973c9cc` | **Audit #1 (Decision 0013) + Audit #3 + O13d UI**: incremental `groupTurnsWithTail` with `WeakMap` prefix memoization + deterministic `Conversation.scaling.test.ts`, rAF-coalesced streaming layout checks, `$state.raw` `live` with O(1) `#liveIndex` + `trimSettled` + `detach()`, hidden chat view mount cap (`HIDDEN_TRANSCRIPTS_KEPT = 3`), debounced `UiPersistence` (`500ms` + `pagehide`), O(1) `#channelToSession` & early-return `#onChat`, single `sharedPreferences` instance, per-message cancel UI on unread steer/queue items | Pass (all 3 OSes) |
| 4 | **#172** | `feat/ui-ux-copy-stop-constellation-filters` | `65939c8` | **UI/UX Wave 1 (zero amber, WCAG AA across all 14 palette x mode combos)**: copy buttons on assistant prose, summary cards, and Markdown `<pre><code>` blocks (Decision 0013); dedicated visible **Stop** button in `Composer` (Decision 0013); sidebar quick-filter pills (`All \| Waiting \| Running` + automatic provider filter when >1 provider exists); **2D Interactive Constellation SVG DAG view** toggle (`List` / `Map`) in `GraphPane` | Pass (all 3 OSes) |
| 5 | **#169** | `feat/workgraph-o20-n1-o10-pricing` | `5a97d1c` | **Work-Graph Wave 1**: `LEDGER-q` (Gemini & OpenAI/Codex list prices as of `2026-12-06` + effort-suffix fallback in `metrics.ts`), `O20` (`activeSubagents` gating in `status.ts` & `attention.ts`), `N1` (`folders.rs` bounded local project folder discovery respecting `reach::walk` + `NewSessionDialog` integration), `O10` (`hooks_health.rs` failing Claude hook detector + `HooksHealthSection.svelte`) | Pass (all 3 OSes) |
| 6 | **#173** | `feat/wave2b-ux-wiring-worktrees` | `e2bf3b8` | **Wave 2B Integration & UX**: mount `O10` `HooksHealthSection` in `Settings`; wire `O20` live `ChatChannel.activeSubagents` into `SessionsStore`; per-turn model badge on `TurnView` (`prettyModelName`); Command Palette `>` actions (`New Antigravity (Neon) session`, `Show or hide the work graph`); **dockable read-only Changes side-pane + "Quote to composer"**; **opt-in sibling Git worktree creation** (`git_worktree_create` -> `<repo>-wt/<slug>`, OFF by default in `NewSessionDialog`); `tools/ledger.mjs` effort-suffix parity; `O18` macOS & Linux chat capability unlock in `SessionsStore` | Pass (all 3 OSes) |

### Work-Graph Nodes Advanced (Ready for Coordinator Graph Refresh)
Per standing rule **K8**, none of the PRs edited `docs/work-graph.json`, `docs/STATUS.md`, or `docs/ROADMAP.md`. Once reviewed, the coordinator can refresh the graph for:
- **`LEDGER-q`** (pricing half + `ledger.mjs` parity) — landed in #169 & #173
- **`O9c`** (`removeEnv` + secret canary test) — landed in #170 *(remaining verification item: optional live stub-provider hidden-desktop run)*
- **`O10`** (failing hook reporter per `O10-q` ruling) — landed in #169 & mounted in Settings in #173
- **`O13d`** (per-message unread cancel + `Requeue` retained when detached) — landed in #170 & #171
- **`O18`** (macOS & Linux chat view + Unix process-group containment tests green in CI) — landed in #170 & #173
- **`O20`** (subagent-gated turn status + live `ChatChannel.activeSubagents` wiring) — landed in #169 & #173
- **`N1`** (local unseen project folder discovery in New Session) — landed in #169
- **`O6b`** (Antigravity session source + launch profile + live ACP Neon chat) — landed in #167 *(note: graph lists `O2b` as a hard dep for formal closure)*

### Pre-Existing / Untouched Worktrees & Human-Gated Nodes
- **Left completely untouched:** Pre-existing sibling worktrees (`r1` WIP Remote Control listener, `perf`, etc.) and the main checkout's untracked handoff file.
- **Not built (waiting on owner input / gates):**
  - `O2b` / `O2d` (watched Windows / macOS / Linux smoke runs)
  - `O17-q` -> `O17b` / `O21` (Spinoff 8 open questions in spec)
  - `O14-q` -> `O14b` / `O22` (Project Mode group B questions)
  - `C7a` -> `C7b` (4 open questions on plan-usage polling & threshold)
  - `O8b` (Benchmark runner — held until we agree whether benchmarks should compare models side-by-side now that Claude + Neon both run natively)
  - `R1`–`R4` (R1 already in progress in the sibling `r1` worktree)
  - `O23` (App icon choice A–D), `G-HB`, `G-history`, `Certs`, `G-release`

---

## Part 2: Batched Suggestions & Concerns About Past Choices (12 Items)

These are the highest-leverage tensions between earlier Vantage rulings and what makes multi-provider tools like **T3 Code**, **Conductor**, and **Claude Desktop** feel effortless. Nothing below was changed in code without the owner's sign-off.

### 1. Folded-Only Edits & Read-Only Diff Modal vs. Live Diff-Centric Review
- **Current ruling:** Decision 0001 bans inline edit diffs in conversation; `ChangesView` is read-only with manual refresh only.
- **What shipped safely tonight:** Made `ChangesView` optionally **dockable beside chat** with a **"Quote to composer"** button while keeping it strictly read-only + manual refresh.
- **Concern / Suggestion:** Multi-agent coding loops live and die by reviewing diffs and steering fixes. Manually pressing Refresh after every turn and not being able to click a specific diff hunk/line to attach a targeted review comment creates friction compared to T3 Code and Conductor.
- **Recommendation:** Keep inline chat edits folded and keep Vantage non-IDE (no code editor), **but** allow: (a) automatic debounced refresh of the docked Changes pane when a `TurnCompleted` event fires on `RuntimeBus` (already built in #170), and (b) click-a-hunk / line-range "Comment & steer" directly from the docked Changes pane.

### 2. Worktree Lifecycle: Opt-In Only vs. Worktree-Per-Session Default & Archive Cleanup
- **Current ruling:** `O17a` Q6 recommends starting children in the same working tree; Vantage never creates or cleans up worktrees automatically.
- **What shipped safely tonight:** Added an **OFF-by-default** `"Start in a new sibling git worktree"` checkbox in `NewSessionDialog` creating `<repo>-wt/<slug>`.
- **Concern / Suggestion:** Running **Claude and Neon simultaneously on the same repo** in one working tree risks silent file clobbering, git index lock races, and muddled diffs.
- **Recommendation:** Offer a Settings preference `"Isolate parallel sessions in sibling worktrees"` (defaulting on when another live session is already active in the same folder), plus a clean `"Remove clean worktree?"` prompt when archiving a session whose worktree has zero uncommitted changes.

### 3. Decision 0004: Zero-Color "Waiting on You" Breaks Down for 1-Hour Caches & Non-Cache Providers
- **Current ruling:** Amber (`--urgent`) is reserved exclusively for imminent 5-minute cache expiry; "Waiting on you" / approvals / tabs stay strictly monochrome (`--fg`, `--fg-muted`, `--surface-3`). *(Note: app icon options A–D in `O23` still use amber for waiting.)*
- **Concern / Suggestion:** On 1-hour Claude caches, a waiting session stays monochrome for 55 minutes. On **Antigravity (Neon)**, Codex, or local models (which have no 5-minute prompt-cache countdown), an urgent permission approval or blocked turn never gets color salience — it blends into idle rows.
- **Recommendation:** Keep amber strictly for cache urgency (`--urgent`), **but** allow a calm, distinct non-amber accent indicator (e.g., `--accent` dot/left-border or crisp monochrome pill with higher contrast weight) specifically for **active permission/question gates** across all providers, and align the `O23` icon color semantics with Decision 0004.

### 4. Vision Doc vs. Project Mode Identity Drift
- **Current ruling:** `docs/command-center-vision.md` and `README.md` still state Vantage is *"NOT an orchestrator"*, while `O11`, `O14`, `O17`, and multi-provider side-by-side sessions explicitly turn Vantage into a cross-model orchestration harness.
- **Recommendation:** Update `docs/command-center-vision.md` and `README.md` in a short docs PR so every contributor and future agent shares the same crisp framing: *"A calm, multi-provider session cockpit and graph-driven orchestration harness — not an IDE."*

### 5. Ultra-Quiet Monochrome `app.css` vs. "FF13 Crystarium — Stylish and Wondrous" Graph View
- **Current ruling:** `app.css.test.ts` enforces strict palette/contrast rules and bans `color: var(--accent)` in `app.css`, while Decision 0001 aspires to a *"2D crystarium — stylish and wondrous"* graph view.
- **What shipped safely tonight:** Built the 2D Constellation SVG view (`GraphConstellation.svelte`) using only existing tokens (zero amber, full WCAG AA).
- **Concern / Suggestion:** True "crystarium" visual depth (luminous node halos, subtle depth parallax, distinct phase tinting for ready vs. running vs. gate nodes) is constrained if the graph canvas cannot use soft dedicated canvas/glow tokens separate from text tokens.
- **Recommendation:** Keep strict WCAG AA on all text/UI tokens, and introduce a small, opt-in set of tested `--graph-*` canvas/aura tokens in `app.css` specifically for SVG geometry and halos in the Constellation view.

### 6. 600ms Held-Keys Guard (`guard.ts`) in Native Chat View
- **Current ruling:** Terminal jumping holds keys for 600ms so stray keystrokes do not approve a destructive PTY prompt.
- **Concern / Suggestion:** In native Chat View, approvals are explicit structured `PermissionCard` buttons (never raw stdin where a stray Enter approves a shell command). Keeping terminal-style friction on quick-triage keyboard shortcuts slows rapid multi-agent approval loops.
- **Recommendation:** Keep the 600ms guard on PTY terminals unconditionally, and allow instant keyboard triage (`y`/`n` or dedicated focused-card shortcuts) when jumping into a native Chat View permission card.

### 7. Sidebar Vertical Sprawl (6+ Stacked Sections)
- **Current ruling:** Sidebar stacks `Waiting on you`, `Running`, `Idle`, `Ready to resume`, `External`, and `Folders`, with `Queued work` (`O21`) and `Agents working` (Decision 0013) still planned.
- **What shipped safely tonight:** Added calm quick-filter pills (`All | Waiting | Running` + automatic provider filter) at the top of the sidebar without removing any section.
- **Concern / Suggestion:** Once 8+ sections coexist, vertical scrolling and sticky headers compete for space — especially with 2+ providers active.
- **Recommendation:** Consider an optional **"Unified Inbox" mode** (one flat priority-sorted stream with status + provider filter pills, grouping past sessions under a single collapsible Archive/History drawer), toggleable in Settings beside the classic sectioned view.

### 8. "No Shared Context Between Tools" vs. Deliberate Cross-Provider Handoffs & Reviews
- **Current ruling:** Never silently share context between Claude and Antigravity.
- **Concern / Suggestion:** For cross-model collaboration (e.g., Claude writes a patch, Neon reviews the diff; or Neon plans an architecture, Claude implements it), copying and pasting manually between split tabs adds friction.
- **Recommendation:** Keep **zero silent sharing**, and add an explicit, user-triggered **"Send brief / diff to other pane"** action (e.g., from a turn's Copy menu or docked Changes pane -> `"Ask Neon in side pane"`), which writes an explicit visible user message in the target pane's composer so the owner sees and approves every token crossed between providers.

### 9. Remote Control WebAuthn Friction & Plain-Text Rendering (`R-spec`)
- **Current ruling:** `R-spec` requires a fresh WebAuthn biometric prompt on *every* reply to an `auto`-mode chat, and renders all agent output as plain text only.
- **Concern / Suggestion:** Replying 5 times in a row from a phone with 5 biometric prompts plus raw unformatted Markdown code blocks will feel painful in daily use.
- **Recommendation:** Add a short step-up grace window (e.g., 5 minutes after biometric verification for `auto` replies, still requiring fresh biometric for destructive/permission escalations) and reuse Vantage's already-hardened `sanitize.ts` safe Markdown subset on the phone view.

### 10. WebView2 Memory Ceiling & Virtualization (Decision 0013)
- **Current ruling:** Decision 0013 capped mounted hidden views to 3 (implemented in #171) and deferred list virtualization.
- **Concern / Suggestion:** With 3 mounted views + 1–2 visible split panes + long multi-hour transcripts, WebView2 DOM retention plus ~400 MB per idle Claude subprocess can still climb into multi-GB territory.
- **Recommendation:** Now that `groupTurnsWithTail` + `HIDDEN_TRANSCRIPTS_KEPT = 3` are landed, measure real memory usage during `O2b`. If a single 500-turn chat exceeds ~500 MB in WebView2, add CSS `content-visibility: auto` on collapsed turns first (low risk, zero scroll-jump) before full virtual scrolling.

### 11. `sdk-ts` Entrypoint Tag & `vantage` MCP Tool Cache Miss on CLI/VS Code Resume
- **Current ruling:** Chats launched via Agent SDK carry `sdk-ts` (hiding them from VS Code's session list), and adding an in-process `vantage` MCP tool (proposed in `O17a`) changes the tool schema relative to raw CLI/VS Code, busting the prompt cache whenever switching between Vantage and CLI/VS Code.
- **Recommendation:** Only attach the `vantage` MCP server when Spinoff (`O17b`) is enabled (or lazy-enable via profile), and verify during `O2b` whether mid-session switching to VS Code is still common; if so, keep the default tool schema identical to CLI Claude Code.

### 12. Feature Velocity vs. Real-World `O2b` Smoke Validation
- **Observation:** Over the last 48 hours, Vantage has shipped `O12`, `O19`, `O11`, `O8a`, `O5b`, `O13c`, `O9b`, `O4b`, multi-provider Neon (#167), Rust hardening (#170), Perf (#171), UI Polish (#172), Work-Graph Wave 1 (#169), and Wave 2B (#173) — all verified by automated tests and cross-platform CI builds, **but none has yet passed the human-watched `O2b` Windows smoke run or a real macOS/Linux launch**.
- **Recommendation:** Make the very next step a 15-minute daily-driver build & smoke test (`O2b`) on the new `main` — exercising simultaneous Claude + Neon side-by-side tabs, docked Changes + Quote to composer, the 2D Constellation graph view, and live streaming smoothness — before stacking `R1`–`R4`, `O17b`, or `O14b` on top.

---

## Part 3: Open Owner Decisions Queued for Review

1. **`C7a` (Plan-Usage Panel — 4 questions):**
   - Drop the non-existent "daily limit" window (or show 24h local activity separately)? *(Recommend: drop daily limit.)*
   - Accept experimental `Query.usage_EXPERIMENTAL_...` behind a fail-soft adapter? *(Recommend: yes.)*
   - Allow one lightweight idle `claude` query process for usage checks while no chat is open? *(Recommend: only when window is visible, or piggyback on open chat.)*
   - Warning threshold fixed at 80% or configurable (server warns at 75%)? *(Recommend: 80% default, configurable.)*
2. **`O17-q` (Spinoff — 8 questions in `docs/superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md`):**
   - Especially **Q6** (same folder vs. opt-in/default sibling worktree — now that `git_worktree_create` already exists on `main`) and **Q4** (auto-wake parent on child report vs. manual Send to parent).
3. **`O8b` (Benchmark Runner):**
   - Now that Vantage runs **Claude and Neon natively side-by-side**, should `O8b` be designed as a **cross-model prompt benchmark** (run the same prompt across 2 selected models/providers in isolated worktrees and compare latency, cache hit %, token cost, and output)? *(Recommend: yes.)*
4. **`O14-q` (Project Mode group B questions B0–B5)** & **`O23` (App Icon A–D)**.

---

## Part 4: Quick Start on Updated `main`

```powershell
git pull --ff-only
cd cockpit/ui
npm ci
npm run desktop
```

**Fast 3-minute tour of what's new:**
1. Open **New session** (`Ctrl+Shift+N`) -> click **+ Antigravity (Neon)** (or run `Ctrl+K` -> `> New Antigravity (Neon) session`) -> pick **Gemini 4 Neon** -> click **Start to the side** next to a Claude session.
2. Check the inline **ModelPicker** in both composers, the visible **Stop** button while running, **Copy** buttons on replies / summaries / code blocks, per-turn model badges, and **Sidebar quick-filter pills** (`All | Waiting | Running` + `Claude Code | Antigravity (Neon)`).
3. Open **Changes** (`Ctrl+Shift+A`) -> click **Dock beside chat** -> select a file -> click **Quote to composer**.
4. In the right-hand **Graph** pane, click the **Map** view toggle in the header to explore the new **2D Constellation** DAG view.
5. Open **Settings** -> **Claude session hooks** to inspect live `O10` hook health.
