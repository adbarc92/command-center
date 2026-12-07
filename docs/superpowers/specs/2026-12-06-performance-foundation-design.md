# Performance foundation: measure the real app, fix the chat-view hot path, make speed a tested budget

Status: proposed; approved provisionally 2026-12-06 by Alex ("Yes to both provisionally"); step 1 measures the running daily copy.
Decision: [0013](../../decisions/0013-performance-foundation-fix-in-place.md) (option A, decided by Alex 2026-12-06).

## Intent

Alex: "I want this app to be as performant as it possibly can. We're going to be doing a lot of work,
so I don't want to keep building on a shoddy foundation." A native UI is wanted later (decision 0013);
this work keeps Tauri and Svelte and makes speed something the build checks, so it can't quietly rot.

## What was found (2026-12-06)

- The daily copy, up 24 hours, hosting 11 chat-view sessions through the agent host: WebView2 renderer
  B at 107% of a core (more than one thread busy) and 500 MB; renderer A, a different process started
  12:02 that day, at 7.8 GB and growing about 1.5 GB an hour, 18% of a core; GPU process 38%. Rust
  process 74 MB, 9%. Which renderer serves which page is not known yet.
- A fresh test copy on the hidden desktop, same config, plus three terminals streaming a fake agent UI
  at 12 redraws a second: 5-7% of a core, 30-90 MB of JS heap. Terminals and the poll loop are cheap.
- Suspects in the chat view, by reading and one benchmark. None is proven to be *the* cause yet:
  1. **Every chat view is mounted, hidden ones too** (`Sessions.svelte` keyed slots, `away`), so each
     of 11 sessions runs its whole pipeline on each of its own streamed fragments.
  2. **Each fragment regroups the whole session.** `Conversation.svelte` `heard` → `mergeLive` over
     transcript plus `live` → `groupTurns` over every entry → Svelte diffs every turn; plus
     `agentsByTurn` and forced layout (`spotNow`/`land`). Data part alone, benchmarked: 1.6 ms per
     fragment at 250 entries, 9.6 ms at 2,000, linear (transcript per view is capped at 2,000).
  3. **Each fragment re-renders the whole growing message as Markdown** in the worker, then
     `keepPlace` measures and `flushSync`s: quadratic in message length.
  4. **`ChatChannel.live` is never trimmed** and is deep `$state`; adding is quadratic
     (`findIndex` through the proxy: 2,000 entries took 4 s to build).
  - Memory: none of these plausibly reaches 7.8 GB alone. Unexplained until measured.

## Goals

1. CPU per streamed fragment does not grow with session length, and hidden views cost nothing.
2. Memory of a long-running app stays bounded.
3. Budgets that fail: tests in CI, and a soak run that refuses a daily-copy rebuild that misses them.

Non-goals: the native rewrite (later); terminal rendering and the Rust backend (measured cheap).

## Approaches

- **Chosen: measure first, then fix the suspects in order of measured cost.**
  - Step 1, measure the real thing: a heap snapshot, `Performance.getMetrics` and a CPU profile of a
    long-running app with many chat sessions. Either the daily copy restarted with a DevTools port (the
    owner's call: a restart ends its 11 hosted sessions, which can be resumed, and an open port lets
    any local process drive the app while it is open), or a test copy loaded to match it (below).
  - Step 2, fixes, each with its own counter test:
    - hidden views stop deriving (or are not mounted beyond a small recent set);
    - grouping is memoised over the settled entries and only the last turn is regrouped with the
      partial, spliced in; a property test checks it equals `groupTurns(all)` for: finished turn plus
      partial, GAP plus partial, empty transcript plus partial, pending message plus partial;
    - streaming Markdown renders on a short cadence (one frame) instead of per fragment;
    - `live` is trimmed through a callback the view calls right after it assigns a transcript read, by
      everything `mergeLive` hides (transcript keys, batched keys, entries behind a tail read), with a
      test of an interrupted queue of 2-3 messages; `live` becomes `$state.raw` with a key index, and
      every change is a reassignment (cheap only because trimming keeps it small).
- Rejected: throttling fragments alone (adds lag; cost still grows with length). Rejected for now:
  virtualising the turn list (drawing is not the measured cost; revisit if the draw budget fails).

## The checks (built before the fixes)

- **Counter tests (vitest, CI):** deterministic, no timings. Mount a Conversation over a 5,000-entry
  session, including one giant single turn; count entries passed to `groupTurns`/`mergeLive` and
  Markdown renders per fragment; assert they stay at or below the open turn's size. A hidden view
  must do zero work per fragment.
- **Soak run (`tools/perf/`, script plus one budgets file):** a test-identifier build on the hidden
  desktop with a DevTools port and `--disable-features=CalculateNativeWinOcclusion`, asserting
  `visibilityState === 'visible'` throughout. A fake agent host preloads 11 channels with long
  sessions (one 5,000-entry single turn), then replays recorded events (`agent-host/samples`, scaled)
  for 10 minutes. Samples, after a forced GC each time: renderer CPU, JS heap, DOM nodes, private
  bytes per process. Budgets: idle under 5% of a core, streaming under 25%, slopes (not end points) of
  heap and private bytes under 50 MB per 10 minutes. `scripts/vantage-daily.ps1 build` runs it and
  refuses to promote a build that fails. CI on a Windows runner is a follow-up.

## Code cited

Chat views stay mounted while hidden: cockpit/ui/src/views/Sessions.svelte:699. Every fragment
regroups the session: cockpit/ui/src/lib/sessions/Conversation.svelte:89-93. `live` is deep state
and never trimmed: cockpit/ui/src/lib/sessions/chat.svelte.ts:35, with the quadratic add at
cockpit/ui/src/lib/sessions/chat.svelte.ts:311-314. The page-side watcher:
tools/perf/monitor.mjs:1.

## Questions for the owner

1. How to measure step 1: the running daily copy restarted with a DevTools port, or a test copy loaded
   to match it? Recommend the running copy (most faithful). Answered 2026-12-06: "Let's do the running
   copy".
2. Should a failed soak run stop `vantage-daily.ps1 build` from promoting the build? Recommend yes:
   that is what makes the budget bite; `-SkipSoak` for emergencies. Answered 2026-12-06: yes,
   provisionally ("Yes to both provisionally").
3. How many hidden chat views stay mounted? Recommend the 3 most recently shown, so switching back is
   instant and the rest cost nothing. Answered 2026-12-06: yes, provisionally.

## Left to the builder

How the fake agent host replays, sample scaling, and the size of the "recently shown" set of mounted
views. Afterwards the other four Vantage items (agents-working section, copy buttons, Stop button,
speech to text) go on this foundation, each on its own branch.

## Design Critique Log

### Critique Round 1

An independent Opus review (2026-12-06) found: (1) trimming `live` by transcript key alone breaks
batched queued messages; (2) the channel never sees a transcript, and trimming inside a `$derived` is
not allowed; (3) a partial reopens the last turn in `groupTurns`, so "only the open turn" still grows
for orchestrator sessions; (4) the root cause was under-supported: the benchmark measured only the
merge; 107% is more than one thread; Markdown re-renders, forced layout and the 11 mounted hidden
views were missed; the 7.8 GB is a different renderer and unexplained; (5) timing-ratio tests flake,
the hidden desktop may hide the page, JS heap misses native memory, and a manual soak does not "fail
the build"; (6) `$state.raw` needs reassignment. Resolutions: all taken. The doc now measures before
fixing, lists the suspects without naming one cause, trims through a view callback using everything
`mergeLive` hides, memoises grouping with an equivalence test, uses counter tests, and makes the soak
gate the daily rebuild with occlusion disabled and forced-GC slopes.
