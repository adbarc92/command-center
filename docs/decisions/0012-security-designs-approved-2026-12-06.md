# Security designs approved; watched runs scheduled; graph CI

## Current state

Status: decided 2026-12-06 by the owner's own answers (quoted below), except item 3, which waits on one
question; item 2 refined the same day.

**Decision:**
1. **Gates G-O9, G-O4 and G-R pass.** The owner approves the model-providers spec (O9a, #137), the
   session-daemon spec (O4a, #138) and the Remote Control spec (R-spec, #140), each with every recommended
   answer as written in the spec. Builds O9b and O4b start now. R-build waits for the O13c and O5b lanes to land,
   because of file overlap; this is ordering, not a hold.
2. **O2b (watched Windows run): fix packaging first, then run.** The installer leaves out agent-host, so chats
   fail on a clean install; that is fixed first (lane o2c-pkg), with no copy-in workaround. The run installs
   over the 2026-12-03 test install in `%LOCALAPPDATA%\Vantage` (the daily copy is untouched), uninstalls
   afterwards keeping app data, and may spend three short Claude messages. Agents prepare the installer and the
   checklist (`docs/testing/o2-windows.md`, #154). **O2d:** Linux is prepared on this machine (WSL); macOS waits
   for a Mac.
3. **Work-graph CI:** the owner chose to copy `workgraph.mjs` into this repository instead of creating a
   `CLAUDEKIT_TOKEN` secret. Not yet applied: the repository is public, and constraint K4 says content from
   private repositories is never copied into it, so the copy would publish that script. The owner is asked
   once to confirm.

**Open questions:** item 3, confirm publishing `workgraph.mjs` (lifting K4 for that one file).

## History

### 2026-12-06 — decided: security designs, watched runs, graph CI
- Who: the owner, answering questions put to them with recommendations.
- What: the owner's words, each choosing the option marked recommended. Security specs: "Approve all as
  recommended (Recommended)". O2b: "Today, prep it now (Recommended)". Graph CI: "Copy it into vantage
  (Recommended)". O2d: "Linux via WSL/VM now, Mac later (Recommended)".
- Evidence: the owner inbox (`tools/owner-inbox.mjs`), which ranked these the most-blocking items.

### 2026-12-06 — refined: the O2b run waits for a packaging fix
- Who: agents proposed (session 8da77011 put three questions with recommendations); the owner decided.
- What: preparing the run found that the installer leaves out agent-host, so chats fail on a clean install.
  Run plan, offered: run today with a copy-in workaround (recommended), or fix packaging first. The owner
  chose to fix packaging first, not the recommendation. Install over the 2026-12-03 test install in
  `%LOCALAPPDATA%\Vantage`, leaving the daily copy alone: the owner chose the recommendation. After the run:
  uninstall and keep app data (recommended), which also accepts the cost of three short Claude messages
  (checklist question 4). Session 8da77011 started lane o2c-pkg (`fix/o2c-package-agent-host`).
- Evidence: the owner's words as relayed verbatim by session 8da77011 to session 31fabd3c (the asking
  session's transcript holds the original): "Fix packaging first, then run"; "Yes, install over it
  (Recommended)"; "Uninstall, keep app data (Recommended)". Checklist: `docs/testing/o2-windows.md` (#154,
  questions 1-4).
