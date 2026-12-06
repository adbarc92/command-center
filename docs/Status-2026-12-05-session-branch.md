# Status — session-branch entries, 2026-12-02 to 2026-12-05 (frozen)

_Frozen history. These entries were written to `docs/STATUS.md` on the session-pickup branch
`docs/resume-and-chat-view-design` (head `0668d2d`), which never merged; `main` carried its own entries for
the same days. Kept here so nothing from that branch is lost. The living file is [`STATUS.md`](STATUS.md)._

## State summary on the branch at `0668d2d`


- **Updated:** 2026-12-05
- **Branch:** `docs/resume-and-chat-view-design`
- **Focus:** Run the project-mode pilot with automated review and agent merges
- **Next steps:**
  - Follow docs/handoffs/latest.md. First: on feat/chat-view make the cache-expiry warning amber (reuse the palettes' --d-wait/--l-wait values), remove amber tokens still unused after that, update app.css.test.ts's no-amber test to allow only the cache-risk tokens, hidden-test, then rebase onto main, push, PR, automated review, merge. Then merge #108 and feat/graph-parser the same way, refresh the work graph, run the pilot (O11b then O11c, probe in parallel).


## Session log (branch only)

### 2026-12-05 — Run the project-mode pilot with automated review and agent merges
- **Branch:** `docs/resume-and-chat-view-design`
- #107 merged (75c2470)
- PR #108 open (design draft, decision 0005, roadmap O20-O22, STATUS)
- O11a on feat/graph-parser (not pushed)
- archive/yellow fixes on feat/chat-view (6371b3e, 256a70e, d891fee, d664cdb
- not pushed)
- owner answers recorded in decisions 0003/0004 (d664cdb)
- global rule edited in claude-kit AGENTS.global.md (uncommitted)

### 2026-12-05 — Run the project-mode pilot: orchestrate O11b, O11c and a steering/fork probe through the work graph with automated review and agent merges, logging the measures
- **Branch:** `docs/resume-and-chat-view-design`
- #107 merged to main (75c2470): conversation view, rename, resume (now O19), notifications, chat view
- #102 closed with it. O11a graph parser done on feat/graph-parser (7c77b15, 9e97e9a
- worktree E:/MajorProjects/INFRASTRUCTURE/vantage-wt/graph-parser
- not pushed). Archive-as-Copilot and yellow-only-for-cache-risk done on feat/chat-view (6371b3e, 256a70e, d891fee
- worktree D:/MajorProjects/INFRASTRUCTURE/command-center-wt/chat-view
- npm test 2269/2269
- hidden-tested
- not pushed). Design draft + decision 0005 + roadmap O20-O22 + STATUS in PR #108 (branch docs/project-mode-design). Global rule changed in C:/Users/barclay/repos/claude-kit/AGENTS.global.md (uncommitted
- that repo is on feat/cross-provider-agent-kit with an unrelated dirty bin/repo-state.mjs).
- **Handoff:** [`handoffs/2026-12-05-pilot-start.md`](handoffs/2026-12-05-pilot-start.md) (then `latest.md`)

### 2026-12-04 — Hand the owner a tested chat view: rebuild the daily copy once they quit it, then they take it for a spin
- **Branch:** `docs/resume-and-chat-view-design`
- Both reported bugs fixed on feat/chat-view (worktree D:/MajorProjects/INFRASTRUCTURE/command-center-wt/chat-view), head 03f6171, NOT pushed: Invalid store key 8ec1c8f, default folder setting 64614e6, plus 8076fee and 03f6171 found in hidden testing. All 10 checks passed on hidden-desktop test build com.vantage.chattest (check 9 only on first build
- check 10 via hard kill). At 03f6171: npm check clean, npm test 2248/2249 (Conversation.kept.test.ts timeout under load, 34/34 alone), cargo/clippy clean at 64614e6. Report: .superpowers/sdd/2026-12-03-chat-view-adapters/hidden-smoke-report.md (gitignored). Daily copy NOT yet rebuilt with these.
- **Handoff:** [`docs/handoffs/a09d4220-f399-44a0-9be6-1b1ad243b537.md`](handoffs/a09d4220-f399-44a0-9be6-1b1ad243b537.md)

### 2026-12-04 — Get Vantage's chat view into the owner's hands: smoke test the daily copy, fix what real use turns up (owner: prioritize fast iteration above all else)
- **Branch:** `docs/resume-and-chat-view-design`
- Chat view tasks 1-11 of 12 built on feat/chat-view (worktree D:/MajorProjects/INFRASTRUCTURE/command-center-wt/chat-view), head 4fa10ce, NOT pushed since 8160c52
- ledger .superpowers/sdd/2026-12-03-chat-view-adapters/progress.md (gitignored) and final-fix-report.md
- final opus review done and its 5 findings fixed in 4fa10ce, its 10 minors unfixed
- checks at 4fa10ce per fix agent: npm check clean, UI 2238, agent-host 24, cargo 333, clippy clean
- daily copy rebuilt at LOCALAPPDATA/Vantage-daily/builds/current with Start-menu shortcut 'Vantage (daily)'
- the app has never been launched
- feat/daily-driver merged into feat/chat-view
- **Handoff:** [`docs/handoffs/a09d4220-f399-44a0-9be6-1b1ad243b537.md`](handoffs/a09d4220-f399-44a0-9be6-1b1ad243b537.md)

### 2026-12-03 — Finish features, close VS Code gaps, concerted test (in progress)

Pushed #102 with the dead-window fix. Started the Vantage rename, resume-from-handoffs and a VS Code
gap audit as one workflow (`wf_517b7c2b-ae7`). Gemini postponed in favour of cross-provider work
later. Brief: [`handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md`](handoffs/86589275-a136-4922-9fa3-db1b54ba0ec5.md).

### 2026-12-02 (later) — Resume design paused for a documentation overhaul run from NEXUS

Settled: a picked-up handoff stays listed until it closes. The owner then asked for research on
Obsidian vaults / LLM wikis as a context router; the report (NEXUS, "Build one router, not one
vault") was accepted, and the overhaul handed to an agent working in NEXUS (branch
`docs/doc-router-overhaul`). By session end it had opened claude-kit #49 (graph.mjs + cross-machine
map), #50 (handoff front matter, claim/close), #51 (clone/pull NEXUS at session start; draft,
stacked on #49), command-center #103 and NEXUS #69 (draft) — all CI green, none merged or installed.
Merge order and remaining steps: NEXUS brief `docs/handoffs/2026-12-02-doc-router-overhaul.md`.
Owner rulings: NEXUS is the private vault; agents manage the library's shape via PRs. A throwaway
spike vault was built at `D:\AppLibraries\Obsidian\AgentWiki`. Handoff:
[`handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md`](handoffs/7ddcb474-e456-40e1-a960-c521dd964cf0.md).

### 2026-12-02 — Two new features opened for design: resume from handoffs, and a chat view

The owner decided to reverse the "terminal, not a chat view" decision (*"I want a prettier interface
to look at, which means adapters"*) and asked for a new feature: picking up any handoff that has
remaining work with a new agent. For that feature they chose to have handoffs mark their own status,
which means changing the handoff skill, `repo-state`, end-session and swarm-handoff. No design doc yet;
the conversation continues from
[`handoffs/09c43980-7d7a-466a-a870-864baef840d8.md`](handoffs/09c43980-7d7a-466a-a870-864baef840d8.md).
Measured the same day: about 10 VS Code windows use ~11.5 GB; this app's footprint is still unmeasured.

