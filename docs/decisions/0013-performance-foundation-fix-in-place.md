# Fix Vantage's performance in place, with tested budgets; a native UI comes later

## Current state

Status: decided 2026-12-06; partially implemented (PR #171 landed hidden-view mount cap, multi-turn memoization, rAF layout coalescing, and bounded `ChatChannel.live`; this PR adds the Decision 0013 record, scaling counter tests, and `tools/perf/` soak harness).

**Decision:** Keep Tauri and Svelte. Find and fix what makes the UI burn CPU and leak memory at idle,
and add automated performance budgets that fail the build when broken (idle CPU and memory, memory
growth over a soak, time to switch sessions and draw a long transcript). A native UI rewrite (option B)
is wanted eventually but not now, because it would take too long.

**Open questions:** none.

## History

### 2026-12-06 — raised: is the foundation fast enough

- Who: Alex raised it; the agent measured.
- What: Alex asked whether Vantage is a web app and said: "I want this app to be as performant as it
  possibly can. We're going to be doing a lot of work, so I don't want to keep building on a shoddy
  foundation." The agent measured the running daily copy (started 2026-12-05 17:55) at idle over 10
  seconds.
- Evidence: Rust process 74 MB, 9% of one core. WebView2 renderer A at 7.8 GB working set (8.2 GB
  private), up from nothing since 12:02 that day, 18% of a core. Renderer B 500 MB at 107% of a core.
  GPU process 38% of a core. All children of the same WebView2 browser process under
  `%LOCALAPPDATA%\com.command-center.fleet\EBWebView`.

### 2026-12-06 — options: fix in place or rewrite natively

- Who: the agent proposed both options and recommended A; Alex decided.
- What: A: keep Tauri and Svelte, profile and fix the leak and the busy loop, and add automated limits
  that fail the build; switch only if the numbers show WebView2 itself is the ceiling. B: rewrite the UI
  natively (egui, Slint or WinUI): a higher ceiling, but about 52,000 lines of UI to redo, a new
  terminal and Markdown rendering, and today's problem is the code, which a rewrite doesn't by itself
  prevent.
- Evidence: conversation of 2026-12-06.

### 2026-12-06 — decided: A now, B eventually

- Who: Alex decided.
- What: option A, with B as a later goal.
- Evidence: Alex's words: "Start with A, eventually we'll want to do B, but that will take too long
  right now".
