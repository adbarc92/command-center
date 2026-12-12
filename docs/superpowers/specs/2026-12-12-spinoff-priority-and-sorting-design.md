# Spinoff Priority & Project Sorting — Short Design

**Date:** 2026-12-12 · **Status:** proposed (owner approved Approach A and `P0`–`P3` tiers on 2026-12-12) · **Size:** Small change · **Builds on:** Provider-agnostic Spinoff Registry (`#196`, [Decision 0010](../../decisions/0010-spinoff-start-now-or-later.md))

---

## Intent & Why

When 15+ queued spinoffs and handoffs accumulate across multiple repositories, strict newest-first order buries high-leverage work under whichever repo was touched most recently, and makes it hard to scan everything queued for a single project. Adding a disk-backed `priority` tier (`P0`–`P3`) and a persisted sort selector (`Priority` / `Project` / `Recent`) to **Ready to resume** lets the operator pull the highest-leverage task first or group work by project without leaving the sidebar.

## Goals, Non-Goals, Anti-Goals

- **Goals:**
  - Read and write an optional `priority` frontmatter field (`P0`, `P1`, `P2`, `P3`) in `docs/handoffs/*.md` (omitted when unset; parsed case-insensitively).
  - Set `priority` when creating a spinoff (`SpinoffDialog` / `handoff_create`) and update or clear it on any existing brief (`HandoffDialog` + row context menu → new `handoff_set_priority` Rust command).
  - Add a compact persisted sort control (`Priority`, `Project`, `Recent`) in **Ready to resume** (`ResumeSection.svelte`, persisted at `config.ui.sessions.handoffSort`, defaulting to `priority`).
  - Show a compact `P0`–`P3` badge on each brief row and in `HandoffDialog`.
  - After landing the feature, backfill initial `P0`–`P3` values onto the 15 remaining open briefs across repos.
- **Non-goals:**
  - Multi-axis impact/effort scoring, custom numeric weights, or drag-and-drop manual ordering.
  - Collapsible per-project sub-headers inside **Ready to resume** (can be layered later if needed).
  - Filtering **Ready to resume** by a single project (the existing sidebar text filter already matches folder/project names).
- **Anti-goals:**
  - Storing priorities privately in `config.json` (violates Decision 0010's single disk-backed source of truth shared by Vantage, CLI skills, and `O24`).
  - Weakening symlink/UNC/path-validation guards when mutating brief front matter on disk.

## Constraints

- **Single source of truth (Decision 0010):** `priority` lives in the brief's flat YAML front matter (`docs/handoffs/*.md`), read and written atomically in Rust (`cockpit/ui/src-tauri/src/handoffs.rs:43`, `cockpit/ui/src-tauri/src/handoffs.rs:850`) with the exact same `reach::stays_here`, `reject_symlink`, and `validate_brief_name` guards as `handoff_close`.
- **Cross-worktree deduplication:** Updating a brief's priority bumps `updated` (if older than today) so the edited copy wins deduplication over stale copies in sibling worktrees.
- **300 px sidebar density & keyboard nav:** The sort control fits cleanly on the `Ready to resume` header (`cockpit/ui/src/lib/sessions/ResumeSection.svelte:47`) without breaking `ExplorerNav` flat row navigation (`cockpit/ui/src/lib/sessions/explorer.ts:64`) or pushing running sessions down.
- **IPC & Playwright contract:** Any new Tauri command (`handoff_set_priority`) must be registered in `lib.rs`, typed in `types.ts`/`api.ts`, stubbed in `mock.ts`/E2E bridge, and pass `ipc_contract.rs` and `tauri_command_threading.rs`.

## Approaches Considered

1. **Approach A (Picked): Frontmatter `priority` + header sort (`Priority` / `Project` / `Recent`) with flat rows.**
   - *Tradeoffs:* Keeps the 300 px sidebar compact and `ExplorerNav` simple, preserves Decision 0010's disk-backed source of truth, and supports inline editing from `HandoffDialog` and row context menu.
2. **Approach B: Same frontmatter & editing, with collapsible per-project sub-headers in `Project` mode.**
   - *Tradeoffs:* Stronger visual grouping for large queues, at the cost of extra vertical height and new collapsible-group keyboard nav state in `explorer.ts`.
3. **Approach C: Vantage-local priority map in `config.json`.**
   - *Tradeoffs:* Avoids editing tracked markdown files in other repos, but breaks Decision 0010 — CLI skills and `O24` cannot see or set priority.

**Why A:** Owner picked Approach A (with `P0`–`P3` discrete tiers) for its simplicity, narrow-sidebar readability, and shared disk source of truth.

## Decided by Owner

- **Priority scale:** 4 discrete tiers (`P0` highest → `P3` lowest, untagged below `P3`).
- **Approach:** Approach A (disk-backed frontmatter `priority`, flat rows with header sort toggle `Priority` / `Project` / `Recent`, editable in Vantage).

## Left to the Builder (Proposed Defaults)

- **Frontmatter syntax & normalization:** Write uppercase `priority: P0`..`P3` (omit key when cleared); accept `p0`–`p3` case-insensitively on read, ignoring invalid values gracefully.
- **Sort tie-breakers:**
  - `priority`: `P0 < P1 < P2 < P3 < unset`, then newest-first (`updated` / `mtimeMs`), then `id`.
  - `project`: project display name (`localeCompare`, case-insensitive), then priority rank, then newest-first.
  - `recent`: newest-first (`updated` / `mtimeMs`), matching current behavior.
- **Creation default:** `SpinoffDialog` priority selector defaults to unset (`None`) so quick spinoffs stay friction-free; `HandoffDialog` and row context menu offer `P0` / `P1` / `P2` / `P3` / `Clear`.
- **Visual styling:** Compact pill tag next to project/Spinoff badges (`P0` accent/urgent tint, `P1` warm/strong border, `P2`/`P3` muted border).
- **Optimistic store update:** `store.setHandoffPriority(id, priority)` updates `this.handoffs` immediately and bumps `#handoffLook.gen` (same race-guard pattern as `closeHandoff`).

## Open Questions (Follow-up)

1. **Backfill existing 15 open briefs:** Apply an initial `P0`–`P3` pass across the 15 open briefs in local repos right after merge, or let the owner assign them interactively in Vantage? *(Recommended: apply an owner-confirmed initial pass so **Ready to resume** is immediately rank-ordered.)*
2. **Collapsible project sub-headers later:** Keep **Project** sort as flat alphabetically ordered rows, or layer collapsible per-project sub-headers once queues exceed ~25 items? *(Recommended: keep flat rows for now and revisit only if queue density grows.)*
