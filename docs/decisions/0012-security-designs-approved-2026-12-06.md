# Security designs approved; watched runs scheduled; graph CI

## Current state

Status: decided 2026-12-06 by the owner's own answers (quoted below), except item 3, which waits on one
question.

**Decision:**
1. **Gates G-O9, G-O4 and G-R pass.** The owner approves the model-providers spec (O9a, #137), the
   session-daemon spec (O4a, #138) and the Remote Control spec (R-spec, #140), each with every recommended
   answer as written in the spec. Builds O9b and O4b start now. R-build waits for the O13c and O5b lanes to land,
   because of file overlap; this is ordering, not a hold.
2. **O2b (watched Windows run): today.** Agents prepare the installer and a short checklist first. **O2d:** Linux
   is prepared on this machine (WSL); macOS waits for a Mac.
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
