---
type: handoff
status: closed
superseded_by: 2026-12-05-pilot-start.md
repo: adbarc92/command-center
branch: docs/resume-and-chat-view-design
session: 7ddcb474-e456-40e1-a960-c521dd964cf0
goal: "Finish the session organizer's first build: run O2, the watched smoke run on Windows, and fix what it finds."
project: command-center
updated: 2026-12-05
---

# Handoff — finish the first build: O2, the watched smoke run on Windows

**Written:** 2026-12-02 (for pickup 2026-12-03)  ·  **Brief on branch:** `docs/resume-and-chat-view-design`  ·  **Work from:** `origin/main` @ `e921450`  ·  **Session:** `7ddcb474-e456-40e1-a960-c521dd964cf0`

No background operation is running.

## Goal

This repository's product is the **session organizer** (vision: [`command-center-vision.md`](../command-center-vision.md),
plan: [`ROADMAP.md`](../ROADMAP.md)). Its first build (O1) and the Workbench design (D) are **merged to
`main`** (PR #100, `e921450`, 2026-11-30) but **no person has operated it and no interactive agent
session has run inside it**. The roadmap's next step, which gates everything after it, is **O2**: fix
what first use turns up, then a **watched smoke run** where Alex operates the packaged app on Windows
and each result is recorded against a criterion written beforehand. Spec: ROADMAP §O2 (line ~189) and
the **Smoke** row under "Requires your attention" (line ~89), which lists what the run must cover.

**Stay on this.** Today's side threads are parked and have their own briefs — do not pick them up here:
resume-from-handoffs and the chat view ([`7ddcb474-…md`](7ddcb474-e456-40e1-a960-c521dd964cf0.md)),
the NEXUS doc-router overhaul and the context-budget audit (NEXUS). The roadmap's dependency note:
*"O2 gates everything after it."*

## State

- `main` has the build. CI passed for `9d768a9` (the commit before the design merge). On 2026-11-30 a
  script drove the packaged app on Windows (opened a past session, plain terminal, reload, split,
  history search, close to tray) — no person watching.
- **Docs are stale about the merge:** `docs/STATUS.md` (below its 2026-12-02 update paragraph),
  `docs/ROADMAP.md` (header, O1, D) and `docs/ROUTER.md` (line 5) still say "not merged / draft PR".
- Scripted-run assets (outside the repo): `C:\Users\barclay\.claude\handoffs\command-center-assets\`
  — `smoke6-run.ps1`, `smoke6-drive.mjs`, `hidden-desktop.ps1`, `wb-contract.md`.
- Checks: in `cockpit/ui`, `npm run check`, `npm test` (vitest), `npm run build`; Rust in
  `cockpit/ui/src-tauri` (`cargo test`); packaged build via `npm run tauri build`.
- Open PR [#103](https://github.com/adbarc92/command-center/pull/103) (three wikilinks → plain text)
  is unrelated to O2; fine to merge whenever Alex likes.

## Successor autonomy

`checkpoint-each` for anything Alex sees or does; autonomous for pre-flight checks and fixes on a
branch (PR, never merge). The watched run itself needs Alex present — it is human-gated.

## Successor's next action

1. **Worktree from `origin/main`**, outside the repo (e.g. `D:\MajorProjects\INFRASTRUCTURE\command-center-wt\o2-smoke`,
   branch `test/o2-windows-smoke`).
2. **Pre-flight (agent, alone):** run `npm run check`, `npm test`, `cargo test`; build the **packaged**
   app (O2 insists on the shipping path — GAP-132 in [`testing/PLAN.md`](../testing/PLAN.md): five
   past defects were dev-path-only); re-run the scripted run with `smoke6-run.ps1` **on the hidden
   desktop**. Fix what fails, on the branch.
3. **Write the criteria first**, in `docs/testing/o2-windows-smoke.md`: one line per item from the
   Smoke row — see and operate the window; start an interactive Claude Code session in the app;
   resume a real one; status and cache indicators change while the agent works; Next, Return and held
   keys with a waiting session; tray icon and menu; folder picker returns a chosen path; quit with
   live sessions; installed build. Each with pass/fail and a notes column. Show Alex; get his OK.
4. **Run it with Alex** using the `driving-interactive-smoke-tests` skill: you prompt one criterion at
   a time, he operates, you record. Take the README screenshot (#59) during it.
5. **After:** fix defects found (each a commit with a test where possible); record results in
   STATUS (rewrite the State summary, which also fixes the stale "not merged" text), ROADMAP §O2 and
   ROUTER line 5; PR. macOS and Linux runs follow later (no machine for them today).

## Live decisions (settled)

- O2 is next and gates later features (ROADMAP build order, set 2026-11-29).
- Test copies of the app run on the hidden desktop, never the visible one; never use the normal app
  identifier; never touch Alex's running copy; never type `/model` into a test session
  (project memory `test-runs-without-focus`).
- UI should be friendly, not businesslike (project memory) — relevant when judging what the run finds.

## ⚠️ Open questions (unresolved — do NOT settle implicitly)

1. **The watched run vs the hidden-desktop rule.** O2 needs Alex to see and operate the window; the
   rule says test copies never start on the visible desktop. Proposed (unconfirmed): pre-flight on the
   hidden desktop; the watched run on the visible desktop only when Alex says he's ready, with a
   separate app identifier. Ask him.
2. Installed build: run the installer on this machine, or a portable packaged exe? (The Smoke row
   asks for an installed build.)
3. Resume-from-handoffs was once proposed to come **before** O2; never confirmed, and the roadmap says
   O2 gates later work. Recommendation: O2 first. Confirm with Alex if he raises the resume feature.
