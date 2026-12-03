# The Claude Code status-line cache countdown is removed; Vantage's countdown is the one kept

## Current state

Status: implemented 2026-12-03, on the owner's machine (outside this repository).

**Decision:** remove the status line `claude-cache-countdown` from the owner's Claude Code setup: the status
line, its Stop and UserPromptSubmit hooks, its tool folder and its state files. Vantage's own countdown,
which reads each session's cache lifetime from its transcript, is the one kept.

**Open questions:** none.

## History

### 2026-12-03 — raised: the two cache indicators are wildly out of sync
- Who: Alex raised it; an agent investigated.
- What: the status line hard-codes a 295-second lifetime from its Stop hook's timestamp. Vantage detects
  1 hour or 5 minutes from the transcript's cache writes. All main-chain cache writes in four recent
  sessions were 1-hour. In 59 idle gaps of 5–60 minutes the next call read the cache every time, so the
  status line said "cold" while the cache was warm. Vantage overstates by 13–37 seconds, because it counts
  from the reply, not the request.
- Evidence: Alex: "the cache indicator plugin and our own Vantage indicator are wildly out of sync.
  Investigate with a subagent." Code: `statusline.py:20` (`TTL = 295`), `cockpit/ui/src-tauri/src/sessions.rs`
  ~1161-1170 (last touch and TTL detection).

### 2026-12-03 — decided: remove the status-line countdown completely
- Who: Alex decided; the agent implemented.
- What: the statusLine entry and both hooks were removed from `~/.claude/settings.json` and
  `~/.claude/settings.local.json`; backups are kept in the session scratchpad. The tool folder
  `~/.claude/tools/claude-cache-countdown`, which was clean and pushed to
  github.com/adbarc92/claude-cache-countdown, was deleted, along with 542 `state/cache-timer-*.json` files.
- Evidence: Alex: "Remove the status-line countdown completely. We won't be long for the CLI."
