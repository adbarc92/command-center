# Spinoff Priority & Project Sorting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add disk-backed `P0`–`P3` leverage/priority metadata and persisted `Priority` / `Project` / `Recent` sorting to Vantage's **Ready to resume** spinoff/handoff registry.

**Architecture:** Extend `handoffs.rs` to parse/write optional flat YAML `priority: P0..P3` and expose an atomic `handoff_set_priority` Tauri command reusing `close_brief`'s symlink/UNC/UTF-8 guards. Sort rows purely in `explorer.ts` (`resumeSection`), persist the chosen `HandoffSort` in `config.ui.sessions.handoffSort`, and surface compact badges + pickers in `ResumeSection.svelte`, `SpinoffDialog.svelte`, `HandoffDialog.svelte`, and row context menus.

**Tech Stack:** Rust / Tauri v2 (`cockpit/ui/src-tauri/`), Svelte 5 + TypeScript (`cockpit/ui/src/`), Vitest + Testing Library, Playwright E2E (`cockpit/ui/e2e/`).

**Spec:** `docs/superpowers/specs/2026-12-12-spinoff-priority-and-sorting-design.md`

## Global Constraints

- Single disk source of truth (Decision 0010): `priority` is stored as flat YAML `priority: P0 | P1 | P2 | P3` in `docs/handoffs/*.md`, omitted when unset.
- Security boundary: `handoff_set_priority` MUST enforce absolute-path, local-host (`reach::stays_here`), `reject_symlink`, `validate_brief_name`, `MAX_FILE_BYTES`, UTF-8, `brief_of` validity, and `atomic_replace`.
- Deduplication safety: `handoff_set_priority` bumps `updated` to `today_utc()` (when older) and invalidates `HandoffIndex` cache so the edited copy wins across sibling worktrees.
- Persistence: `config.ui.sessions.handoffSort` defaults to `'priority'` and round-trips through `UiPersistence`.
- IPC contract: `handoff_set_priority` is registered in `lib.rs`, documented in `types.ts`, wired in `api.ts`, stubbed in `mock.ts`, `testkit.ts`, and `e2e/harness/tauri-bridge.ts`, and passes `ipc_contract.rs` + `tauri_command_threading.rs`.

## Review Focus

1. **Invalid or mixed-case frontmatter `priority` on disk:** Hand-edited briefs with `priority: p1`, `priority: "P2"`, or `priority: bogus` must normalize `p1`/`P2` to `P1`/`P2` and ignore `bogus` as `None` (never dropping the brief). Covered in Task 1 Rust tests.
2. **Clearing `priority` preserves CRLF/BOM and all other frontmatter keys:** Setting `priority: null` removes the `priority:` line cleanly without corrupting `---` fences, BOM, CRLF line endings, or body content. Covered in Task 1 Rust tests.
3. **Symlink/traversal/UNC refusal on `handoff_set_priority`:** Calling `handoff_set_priority` on a traversal path, symlinked file/folder, or remote UNC path fails closed without modifying disk. Covered in Task 1 Rust tests.
4. **Sort stability and case-insensitive project tie-breaking:** `Project` sort compares folder names case-insensitively, ranks `P0 < P1 < P2 < P3 < unset` inside each project, and preserves newest-first order within ties; `Priority` sort puts untagged briefs below `P3`. Covered in Task 2 `explorer.test.ts`.
5. **Header sort control does not collapse Ready to resume & failed priority update rolls back UI:** Changing sort in `ResumeSection` header keeps the section open; if `handoffSetPriority` rejects, `store.setHandoffPriority` leaves the brief's previous priority intact and surfaces the error in `HandoffDialog`. Covered in Task 2 & Task 3 tests.

---

### Task 1: Rust backend `priority` parsing, creation, and atomic `handoff_set_priority`

**Files:**
- Modify: `cockpit/ui/src-tauri/src/handoffs.rs`
- Modify: `cockpit/ui/src-tauri/src/lib.rs:200-210`
- Test: `cockpit/ui/src-tauri/src/handoffs.rs` (`mod tests`), `cockpit/ui/src-tauri/tests/ipc_contract.rs`, `cockpit/ui/src-tauri/tests/tauri_command_threading.rs`

**Interfaces:**
- Produces:
  - `Handoff.priority: Option<String>` (serialized as camelCase `"priority"`, skipped when `None`)
  - `CreateHandoffRequest.priority: Option<String>`
  - `pub fn set_brief_priority(folder: &Path, file: &str, priority: Option<&str>) -> Result<PathBuf, String>`
  - `#[tauri::command] pub async fn handoff_set_priority(index: tauri::State<'_, Arc<HandoffIndex>>, folder: String, file: String, priority: Option<String>) -> Result<(), String>`

- [ ] **Step 1: Write failing Rust tests in `cockpit/ui/src-tauri/src/handoffs.rs`**
  - Test `parse_priority_normalizes_case_and_ignores_invalid`: scans briefs with `priority: p0`, `priority: "P2"`, `priority: bogus`, and missing `priority` -> `Some("P0")`, `Some("P2")`, `None`, `None`.
  - Test `create_spinoff_writes_normalized_priority_and_rejects_invalid`: `priority: Some("p1")` writes `priority: P1` and returns `priority: Some("P1")`; `priority: Some("urgent")` returns `Err`.
  - Test `set_brief_priority_inserts_updates_clears_and_preserves_eol_and_bumps_updated`: inserts `priority: P0` when absent, updates `P0 -> P3`, clears on `None` (no `priority:` line left), preserves `\r\n` and BOM, bumps older `updated` to `today_utc()`.
  - Test `set_brief_priority_rejects_traversal_unc_and_invalid_priority`: rejects `../x.md`, UNC path, invalid `"P9"`.

- [ ] **Step 2: Run Rust tests to verify failure**
  - Run: `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml handoffs`
  - Expected: FAIL (missing `priority` field and `set_brief_priority`).

- [ ] **Step 3: Implement `priority` support and `handoff_set_priority`**
  - Add `priority: Option<String>` to `Handoff`, `Brief`, and `CreateHandoffRequest`.
  - Add `normalize_priority(raw: &str) -> Option<String>` matching `"P0" | "P1" | "P2" | "P3"` after `.trim().to_ascii_uppercase()`.
  - Update `brief_of`, `newest_copies`, and `create_spinoff_with` (validating non-empty `req.priority` and emitting `priority: <P0..P3>\n`).
  - Extract shared brief path + file validation helper used by both `close_brief_with` and `set_brief_priority_with`, add `set_front_matter_priority(text, priority: Option<&str>, today)` (updating/inserting/removing `priority:` and bumping `updated`), and add `handoff_set_priority` command registered in `cockpit/ui/src-tauri/src/lib.rs`.

- [ ] **Step 4: Run Rust tests & contract tests**
  - Run: `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml handoffs`
  - Run: `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml --test ipc_contract --test tauri_command_threading`
  - Expected: PASS (remember `ipc_contract.rs` checks `types.ts` too, so confirm full pass after Task 2 adds `handoff_set_priority` to `types.ts`).

- [ ] **Step 5: Commit Task 1**

---

### Task 2: TypeScript types, API/mock/testkit/E2E bridge, sorting, and store persistence

**Files:**
- Modify: `cockpit/ui/src/lib/sessions/types.ts`
- Modify: `cockpit/ui/src/lib/sessions/api.ts`
- Modify: `cockpit/ui/src/lib/sessions/mock.ts`
- Modify: `cockpit/ui/src/lib/sessions/testkit.ts`
- Modify: `cockpit/ui/e2e/harness/tauri-bridge.ts`
- Modify: `cockpit/ui/src/lib/sessions/handoffs.ts`
- Modify: `cockpit/ui/src/lib/sessions/explorer.ts`
- Modify: `cockpit/ui/src/lib/sessions/ui-persistence.ts`
- Modify: `cockpit/ui/src/lib/sessions/store.svelte.ts`
- Test: `cockpit/ui/src/lib/sessions/handoffs.test.ts`, `cockpit/ui/src/lib/sessions/explorer.test.ts`, `cockpit/ui/src/lib/sessions/ui-persistence.test.ts`, `cockpit/ui/src/lib/sessions/store.handoffs.svelte.test.ts`

**Interfaces:**
- Consumes: Task 1 `handoff_create` (`req.priority`) and `handoff_set_priority` (`{ folder, file, priority }`).
- Produces:
  - `HandoffPriority = 'P0' | 'P1' | 'P2' | 'P3'`, `HandoffSort = 'priority' | 'project' | 'recent'`
  - `HANDOFF_PRIORITIES`, `normalizePriority`, `priorityRank` in `handoffs.ts`
  - `ResumeRow.priority: HandoffPriority | null`, `ResumeSection.sort: HandoffSort`, `ResumeOptions.sort?: HandoffSort` in `explorer.ts`
  - `SessionsUiState.handoffSort: HandoffSort` in `ui-persistence.ts`
  - `store.handoffSort`, `store.setHandoffSort(sort)`, `store.setHandoffPriority(id, priority)` in `store.svelte.ts`

- [ ] **Step 1: Write failing unit tests**
  - `handoffs.test.ts`: `normalizePriority` (`'p0'` -> `'P0'`, `'bogus'` -> `null`) and `priorityRank` (`P0` < `P1` < `P2` < `P3` < `null`).
  - `explorer.test.ts`: `resumeSection` ordering for `sort: 'priority'` (`P0..P3` then untagged, newest-first ties), `sort: 'project'` (case-insensitive project A–Z, then priority, then newest-first), and `sort: 'recent'` (newest-first regardless of priority).
  - `store.handoffs.svelte.test.ts`: `setHandoffSort` persists `handoffSort` to `config.ui.sessions` and restores it on load; `setHandoffPriority` calls `api.handoffSetPriority`, updates `store.resumable` immediately, and rolls back if the IPC call rejects.

- [ ] **Step 2: Run Vitest on target files to verify failure**
  - Run: `npm --prefix cockpit/ui run test -- src/lib/sessions/handoffs.test.ts src/lib/sessions/explorer.test.ts src/lib/sessions/store.handoffs.svelte.test.ts`

- [ ] **Step 3: Implement types, API, mocks, bridge, pure sort logic, and store actions**
  - Wire `HandoffPriority`, `HandoffSort`, `handoffSetPriority`, `resumeSection` sorting, `ui-persistence.ts` (`handoffSort` default `'priority'`), and `store.svelte.ts` (`handoffSort`, `setHandoffSort`, `setHandoffPriority`, `createSpinoff` priority forwarding).

- [ ] **Step 4: Run Vitest + Rust `ipc_contract` + `npm run check`**
  - Expected: All PASS.

- [ ] **Step 5: Commit Task 2**

---

### Task 3: UI — `ResumeSection`, `Sidebar`, `explorer-menu`, `SpinoffDialog`, `HandoffDialog`, `Sessions`

**Files:**
- Modify: `cockpit/ui/src/lib/sessions/ResumeSection.svelte`
- Modify: `cockpit/ui/src/lib/sessions/Sidebar.svelte`
- Modify: `cockpit/ui/src/lib/sessions/explorer-menu.ts`
- Modify: `cockpit/ui/src/lib/sessions/SpinoffDialog.svelte`
- Modify: `cockpit/ui/src/lib/sessions/HandoffDialog.svelte`
- Modify: `cockpit/ui/src/views/Sessions.svelte`
- Test: `cockpit/ui/src/views/Sessions.handoffs.test.ts`

**Interfaces:**
- Consumes: Task 2 `ResumeRow.priority`, `ResumeSection.sort`, `store.handoffSort`, `store.setHandoffSort`, `store.setHandoffPriority`, `store.createSpinoff(..., { priority })`.

- [ ] **Step 1: Write failing component/view tests in `cockpit/ui/src/views/Sessions.handoffs.test.ts`**
  - Verify `ResumeSection` renders `[data-testid="handoff-priority-tag"]`, defaults to `Priority` sort (`P0` before `P2` before untagged), switching `[data-testid="handoff-sort"]` to `project` sorts A–Z by project without collapsing the section, and switching to `recent` restores newest-first.
  - Verify `HandoffDialog` `[data-testid="handoff-priority"]` updates priority via `handoffSetPriority` and shows an error without losing prior value on failure.
  - Verify `SpinoffDialog` `[data-testid="spinoff-priority"]` passes selected priority to `handoffCreate`.
  - Verify right-clicking a handoff row opens a context menu with priority options and Dismiss.

- [ ] **Step 2: Run Vitest on `Sessions.handoffs.test.ts` to verify failure**

- [ ] **Step 3: Implement UI updates**
  - `ResumeSection.svelte`: header layout with `.head-row` containing toggle button + compact `<select class="sort" data-testid="handoff-sort" aria-label="Sort ready to resume">` (`Priority`, `Project`, `Recent`); row displays priority pill (`data-testid="handoff-priority-tag"`, `data-priority={row.priority}`) and tooltip includes `Priority: P1` when set.
  - `Sidebar.svelte` + `explorer-menu.ts`: pass `sort: store.handoffSort` to `resumeSection`, add `handoffMenu(store, id, handlers)` for `h:` keys in `menuOf()` (Pick up, Set P0..P3 / Clear priority, Dismiss).
  - `SpinoffDialog.svelte`: add `<select id="spinoff-priority" data-testid="spinoff-priority">` (`None`, `P0 — Urgent`, `P1 — High`, `P2 — Medium`, `P3 — Low`), pass `priority` to `store.createSpinoff`.
  - `HandoffDialog.svelte` + `Sessions.svelte`: display priority badge in `.meta`, add inline Priority selector (`data-testid="handoff-priority"`) calling `onpriority`, wire `setBriefPriority` in `Sessions.svelte`.

- [ ] **Step 4: Run Vitest & `npm run check`**
  - Expected: PASS.

- [ ] **Step 5: Commit Task 3**

---

### Task 4: E2E coverage, full verification, and two-stage review

**Files:**
- Modify: `cockpit/ui/e2e/specs/14-native-spinoff.spec.ts`

- [ ] **Step 1: Add E2E test in `14-native-spinoff.spec.ts`**
  - Create two spinoffs in different folders with priorities (`P2` and `P0`), verify `Priority` sort puts `P0` first, change priority in `HandoffDialog` (`P2` -> `P0` / `P0` -> `P3`), switch sort to `Project` and verify alphabetical project ordering, and verify `handoff_set_priority` IPC call.

- [ ] **Step 2: Run full local verification suite**
  - `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml`
  - `cargo clippy --manifest-path cockpit/ui/src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `npm --prefix cockpit/ui run check`
  - `npm --prefix cockpit/ui run test`
  - `npm --prefix cockpit/ui run build`
  - `npx --prefix cockpit/ui playwright test e2e/specs/14-native-spinoff.spec.ts`

- [ ] **Step 3: Two-stage review gate (Decision 0005 / 0011)**
  - Stage 1: Cross-provider review (Claude Opus 5.5) of full diff against spec & security boundaries.
  - Stage 2: Independent specialized review of Rust frontmatter mutation + Svelte 5 reactivity/accessibility.
  - Fix any findings and re-run verification.

- [ ] **Step 4: Commit, push PR, verify clean, and merge to `main`**
