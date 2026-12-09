# Performance checks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the checks of the performance-foundation design before any fix: counter tests that expose per-fragment work growing with session length, and a soak run of the real app that gates the daily-copy rebuild.

**Architecture:** Counter tests mount `Conversation.svelte` in vitest and count the entries handed to `groupTurns`/`mergeLive` and the Markdown renders per streamed fragment; they are `it.fails` today and flip to `it` with the fixes. The soak runs a test-identifier build on the hidden desktop against an isolated `CLAUDE_CONFIG_DIR`, with a fake `claude` that replays stream-json at a set rate, and judges `tools/perf/monitor.mjs` samples against `tools/perf/budgets.json`.

**Tech Stack:** Svelte 5, vitest + @testing-library/svelte, Tauri 2 (WebView2), Node 22 (built-in WebSocket), PowerShell 7.

**Spec:** `docs/superpowers/specs/2026-12-06-performance-foundation-design.md`. The fixes get their own plan after the daily copy's profiles are read (spec step 1).

## Global Constraints

- Counter tests count, never time: "no timings".
- Soak: hidden desktop, DevTools port, `--disable-features=CalculateNativeWinOcclusion`, `visibilityState === 'visible'` asserted throughout.
- Soak load: 11 channels with long sessions, one of them a 5,000-entry single turn; 10 minutes of replay.
- Samples after a forced GC: renderer CPU, JS heap, DOM nodes, private bytes per process.
- Budgets: idle under 5% of a core, streaming under 25%, slopes of heap and private bytes under 50 MB per 10 minutes. One budgets file.
- `scripts/vantage-daily.ps1 build` refuses to promote a build that fails the soak; `-SkipSoak` skips it (Alex, provisionally, 2026-12-06).
- Never touch the owner's data: test identifier `com.vantage.perftest`, `CLAUDE_CONFIG_DIR` and WebView2 user data in the lane's scratch folder, never `~/.claude`.
- Lane rules: no edits to `docs/STATUS.md`, `docs/handoffs/`, the work graph or the roadmap (pre-push guard K8).

## Review Focus

1. The fake `claude` drifts from the real stream-json protocol, so the soak measures a path real sessions never take: Task 3 replays control responses from the recorded samples and Task 4 fails the run if no `message` or `partial` chat event reached the page.
2. The hidden desktop hides the page and the soak reads low: Task 4 fails the run on any sample whose `visibilityState` is not `visible`.
3. A soak that leaves the test app, node or WebView2 running (global rule: headless browsers must not outlive their script): Task 4 kills the process tree in `finally` and asserts no process with the scratch path in its command line is left.
4. The soak touching the owner's sessions: Task 4 asserts the app's projects dir resolves inside scratch before replay starts.
5. A slow machine failing the budget by noise: Task 4 judges the CPU of the whole streaming window, not a peak, and slopes by least squares over all samples.

---

### Task 1: Counter tests for per-fragment work

**Files:**
- Create: `cockpit/ui/src/lib/sessions/Conversation.scaling.test.ts`

**Interfaces:**
- Consumes: `fakeApi`, `FakeClock`, `memoryConfig`, `summary`, `settle` from `testkit.ts`; `SessionsStore` from `store.svelte.ts`; `agent`/`agentSays`/`operator` from `talk-testkit.ts`; `mount` pattern of `Conversation.test.ts:35-60`; the `extra` prop of `Conversation.svelte:46-51`.
- Produces: `bigSession(entries: number, shape: 'turns' | 'one-turn'): TranscriptEntry[]` exported from the test file's sibling `cockpit/ui/src/lib/sessions/testing/big-session.ts`, reused by Task 3.

- [ ] **Step 1: Write the tests**

`vi.mock('./turns', ...)` and `vi.mock('./chat.svelte', ...)` with `importOriginal`, wrapping `groupTurns` and `mergeLive` in `vi.fn` that record `args[0].length`; `vi.mock('./markdown-renderer', ...)` returning a renderer whose `render` counts calls and resolves `'<p>x</p>'`. Mount with `extra = { live: () => live, partials }` where `partials` is a `SvelteMap`.

```ts
it.fails('a fragment regroups only the open turn (many turns)', async () => {
  // bigSession(5000, 'turns'), then 20 fragments to partials 'm1:0', settle() after each
  expect(maxGroupTurnsInputPerFragment).toBeLessThanOrEqual(openTurnSize + 1);
});
it.fails('a fragment regroups only the open turn (one giant turn)', ...); // bigSession(5000, 'one-turn'); bound: 50
it.fails('a fragment renders Markdown at most once per frame', async () => {
  // 20 fragments in one tick, then settle()
  expect(renderCallsDuringFragments).toBeLessThanOrEqual(1);
});
it('a fragment does not change what is shown other than the open turn', ...); // DOM text of all closed turns equal before/after
```

- [ ] **Step 2: Run them**

Run: `cd cockpit/ui && npx vitest run src/lib/sessions/Conversation.scaling.test.ts`
Expected: 4 passed (the three `it.fails` pass because their assertions fail today). If an `it.fails` test reports "expected to fail", the current code already meets it: make it `it` and say so in the commit.

- [ ] **Step 3: Run the whole suite**

Run: `cd cockpit/ui && npm test 2>&1 | tail -5`
Expected: all pass.

- [ ] **Step 4: Commit** `test(perf): Count per-fragment work in the conversation (fails until fixed)`

### Task 2: Monitor samples what the budgets need

**Files:**
- Modify: `tools/perf/monitor.mjs`

**Interfaces:**
- Produces: options `--gc` (call `HeapProfiler.collectGarbage` on every target before sampling) and `--every-sec <n>`; each `samples.ndjson` row gains `visibility` (page `document.visibilityState`) and `privateBytes: { [pid]: number }` for every pid in `processes`, read with one `pwsh -NoProfile -Command "Get-Process -Id ... | ForEach-Object { ... PrivateMemorySize64 }"` per sample; export `readSamples(file: string): Sample[]` for Task 4 by moving the sampling into `tools/perf/monitor-lib.mjs` and keeping `monitor.mjs` as the CLI.

- [ ] **Step 1: Write `tools/perf/monitor-lib.test.mjs`** (node:test): `readSamples` on a two-row fixture returns two rows with `privateBytes` and `visibility`; a row with a missing pid yields `privateBytes[pid] === undefined`, not a throw.
- [ ] **Step 2: Run** `node --test tools/perf/` and see it fail (no module).
- [ ] **Step 3: Implement**, then run against a hidden test copy: `pwsh %TEMP%\vantage-lanes\perf\launch.ps1`, `node tools/perf/monitor.mjs 9341 <scratch>\mon --every-sec 10 --gc` for 30 s. Expected: 3+ rows, each with `visibility: "visible"` and a `privateBytes` entry for the renderer.
- [ ] **Step 4: Run** `node --test tools/perf/`. Expected: pass. Kill the test copy's tree.
- [ ] **Step 5: Commit** `feat(perf): Sample visibility and private bytes, with forced GC`

### Task 3: Fake claude and long sessions

**Files:**
- Create: `tools/perf/fake-claude/package.json` (`{"type":"commonjs"}`), `tools/perf/fake-claude/claude.js`, `tools/perf/fake-claude/claude.cmd` (npm-shim shape that `followCmdShim` in `cockpit/ui/agent-host/src/claude-path.ts:14` follows: `"%dp0%\claude.js" %*`), `tools/perf/sessions.mjs`
- Test: `tools/perf/fake-claude.test.mjs`

**Interfaces:**
- Consumes: the recorded protocol in `cockpit/ui/agent-host/samples/*.ndjson` (`dir: in|out`, `msg`); `bigSession` shapes from Task 1 as the model for entry shapes.
- Produces: `claude.js` speaks stream-json on stdin/stdout as the samples show: answers each `control_request` with the recorded `control_response` of the same subtype; on each user message streams one turn of `FAKE_CLAUDE_DELTAS` (default 200) `stream_event` text deltas at `FAKE_CLAUDE_RATE` per second (default 30), then the `assistant` message and a `result`; appends the user and assistant lines to `$CLAUDE_CONFIG_DIR/projects/<cwd-key>/<session>.jsonl` the way the real transcript reads. `sessions.mjs make <configDir> <cwd> <count> <entries>` writes `count` transcripts, the first a single turn of `entries` entries, the rest `entries/5` in turns; prints the session ids as JSON.

- [ ] **Step 1: Write the test:** spawn `node claude.js --output-format stream-json --input-format stream-json --resume <id>` with `FAKE_CLAUDE_RATE=1000`, send the recorded initialize request and one user message; assert: an initialize `control_response`, at least 200 `stream_event` lines, one `result`, and the transcript file gained 2 lines.
- [ ] **Step 2: Run** `node --test tools/perf/` and see it fail.
- [ ] **Step 3: Implement** `claude.js` and `sessions.mjs`.
- [ ] **Step 4: Run** `node --test tools/perf/`. Expected: pass.
- [ ] **Step 5: Commit** `feat(perf): Add a fake claude that streams at a set rate, and long test sessions`

### Task 4: The soak run

**Files:**
- Create: `tools/perf/budgets.json`, `tools/perf/soak.ps1`, `tools/perf/soak-drive.mjs`, `tools/perf/judge.mjs`
- Test: `tools/perf/judge.test.mjs`

**Interfaces:**
- Consumes: `readSamples` (Task 2), `fake-claude/`, `sessions.mjs` (Task 3), `hidden-desktop.ps1` (copy it into `tools/perf/` from `%USERPROFILE%\.claude\handoffs\command-center-assets\`; it is not in the repo).
- Produces: `budgets.json` = `{"idleCorePct":5,"streamingCorePct":25,"heapSlopeMBPer10Min":50,"privateSlopeMBPer10Min":50,"minutes":10,"channels":11,"bigSessionEntries":5000}`; `judge(samples, budgets, windows): { ok: boolean, lines: string[] }` in `judge.mjs`; `soak.ps1 -Exe <app.exe> [-Minutes n] [-Port 9343]` exits 0 on pass, 1 on a broken budget, 2 when the run itself was invalid (page not visible, no chat events seen, owner data path detected).

- [ ] **Step 1: Write `judge.test.mjs`:** CPU from `cpuTime` deltas of the `renderer` processes over a window's wall time; slopes by least squares in MB per 10 minutes; a flat series passes; a 100 MB/10 min heap series fails with a line naming `heapSlopeMBPer10Min`; a sample with `visibility: "hidden"` makes the result invalid.
- [ ] **Step 2: Run** `node --test tools/perf/judge.test.mjs`, see it fail; implement `judge.mjs`; run again, pass.
- [ ] **Step 3: Implement `soak.ps1`:** scratch `%TEMP%\vantage-lanes\perf\soak-<time>`; env `CLAUDE_CONFIG_DIR`, `WEBVIEW2_USER_DATA_FOLDER`, `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=<Port> --disable-features=CalculateNativeWinOcclusion"`, `PATH` with `tools/perf/fake-claude` first; the app config in `%APPDATA%\com.vantage.perftest\config.json` naming the scratch project folder (copy the shape of the owner's config, never its contents). Launch with `Start-Hidden`, start the monitor (`--every-sec 30 --gc`), run `soak-drive.mjs`, judge, and in `finally` kill the app tree and the monitor and assert nothing with the scratch path is left running.
- [ ] **Step 4: Implement `soak-drive.mjs <port> <sessions.json> <minutes>`:** over the DevTools port, `invoke('chat_open', { req })` for each session (`ChatOpenRequest`, `cockpit/ui/src/lib/sessions/chat-types.ts:95`, `resume: true`), reload so the store adopts them, open each tab once so its view mounts, wait 60 s (idle window), then every 20 s `chat_send` one message to the next channel round-robin until the time is up (streaming window); write the two windows' start and end times to `windows.json`; fail (exit 2) if no `chat://event` of type `message` or `partial` was seen (count them with a page-side listener installed before the first send).
- [ ] **Step 5: Run it** on this branch's build: `pwsh tools/perf/soak.ps1 -Exe cockpit\ui\src-tauri\target\debug\app.exe`. Expected today: exit 1, naming `streamingCorePct` or a slope (the unfixed hot path), with a valid run. Record the numbers in the commit message.
- [ ] **Step 6: Commit** `feat(perf): Add the soak run and its budgets`

### Task 5: The daily rebuild runs the soak

**Files:**
- Modify: `scripts/vantage-daily.ps1`, `scripts/vantage-daily.md`

**Interfaces:**
- Consumes: `tools/perf/soak.ps1` (Task 4), run from `$Source`.

- [ ] **Step 1:** Add `[switch]$SkipSoak`. After the build and the agent-host check, before rotating `current` to `previous`: unless `-SkipSoak`, run `pwsh -File (Join-Path $Source 'tools\perf\soak.ps1') -Exe <next>\Vantage.exe`; on a non-zero exit, throw `"The soak run failed (exit N); the build stays in next. Its report: <path>. -SkipSoak to promote anyway."` and leave `current` alone.
- [ ] **Step 2:** Document `-SkipSoak` and the gate in `vantage-daily.md`.
- [ ] **Step 3: Verify** with a stub: point `-Source` at a worktree whose `tools/perf/soak.ps1` is `exit 1`, run `build`, see the throw and `current` unchanged; with `-SkipSoak`, see it promoted. Use a scratch `LOCALAPPDATA` override if the script allows it; otherwise run against the real one only with the owner's daily copy quit, and say so.
- [ ] **Step 4: Commit** `feat(perf): Refuse to promote a daily build that fails the soak`

## Self-review notes

- Spec coverage: counter tests (Task 1), forced-GC samples incl. DOM nodes and private bytes (Task 2; DOM nodes are already in the page metrics), fake agent load with 11 channels and a 5,000-entry single turn (Tasks 3-4), occlusion and visibility (Task 4), budgets in one file (Task 4), the daily gate with `-SkipSoak` (Task 5). The hidden-view-does-no-work test needs the fix's mount policy; it goes in the fix plan. CI on a Windows runner stays a follow-up, as the spec says.
