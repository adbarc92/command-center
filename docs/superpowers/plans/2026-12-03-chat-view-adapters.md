# Chat View Through Adapters: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude Code sessions in Vantage show as a chat the app draws, driven through the official Agent
SDK, so the owner can stop using the VS Code extension's window.

**Architecture:** A Node helper (`cockpit/ui/agent-host/`) runs one Agent SDK `query()` per open chat. It
talks NDJSON over stdio to a Rust bridge (`src-tauri/src/agent_host/`). The bridge owns the process tree
(Windows Job Object), request states, `seq`, and the converter to `TranscriptEntry`. The Svelte chat view
reuses #102's turn model and adds a composer, cards, a status line and a failure band.

**Tech Stack:** Node 22 + TypeScript + `@anthropic-ai/claude-agent-sdk` (0.3.336, which matches the
installed CLI 2.1.336), Rust (Tauri 2, `windows-sys` 0.61, `serde_json`), Svelte 5 + vitest.

**Spec:** [`docs/superpowers/specs/2026-12-03-chat-view-adapters-design.md`](../specs/2026-12-03-chat-view-adapters-design.md)
(approved 2026-12-03). Read it before any task. Its §6 probe answers, written in Task 1, override this plan
wherever they disagree. Record the disagreement in the task's commit message.

## Global Constraints

- **Branch and worktree.**
  - Work on `feat/chat-view`, branched from `feat/daily-driver`, in worktree
    `D:\MajorProjects\INFRASTRUCTURE\command-center-wt\chat-view`.
  - Cargo target: `CARGO_TARGET_DIR=D:/MajorProjects/INFRASTRUCTURE/command-center-wt/.cargo-target-chat`.
  - Never merge. Never push without the owner's word.
- **Commits.** Conventional commits. **No `Co-Authored-By` or "Generated with" lines** (owner's global
  rule).
- **Windows only.**
  - The chat path compiles behind `#[cfg(windows)]` (Rust) and a `platform === 'windows'` check (UI).
  - On macOS and Linux, Claude sessions keep the terminal.
- **No console windows.** Every process Vantage spawns uses `CREATE_NO_WINDOW`.
- **Tests never touch the owner.**
  - Never use identifier `com.command-center.fleet` in a test build. Use `com.vantage.chattest`.
  - Never touch the owner's running Vantage.
  - Run GUI tests only on the hidden desktop
    (`C:\Users\barclay\.claude\handoffs\command-center-assets\hidden-desktop.ps1`, `Start-Hidden`).
  - Never type `/model` into any real session.
- **Probes and live tests** use the owner's real account and `~/.claude`, in scratch folders under
  `C:\Users\barclay\AppData\Local\Temp\claude\s\338252137522\scratchpad\chat-probe\`. Delete their
  transcripts afterwards: the `~/.claude/projects/<encoded scratch path>/` folders.
- **Same Claude Code.** Every `query()` sets:
  - `settingSources: ['user','project','local']`
  - `systemPrompt: {type:'preset', preset:'claude_code'}`
  - `includePartialMessages: true`
  - `pathToClaudeCodeExecutable`: the resolved installed `claude`. Never fall back to the SDK's bundled
    binary.
  - `env: {...process.env, ...profile.env, NoDefaultCurrentDirectoryInExePath: '1'}`
- **Converter caps.** Use `TEXT_MAX_CHARS` and `ENTRY_MAX_BYTES` from `sessions.rs`. Never re-declare them.
- **Idle close:** `IDLE_CLOSE_MS = 20 * 60 * 1000`.
- **Default permission mode:** `'auto'`. Probe 9 may change it to `'default'`.
- **Checks** before each commit that touches the area:
  - `cockpit/ui`: `npm run check`, `npm test`
  - `src-tauri`: `cargo test`, `cargo clippy --all-targets -- -D warnings`
  - `agent-host`: `npm test`
  - Known flaky under load: `pty::tests::a_process_that_finishes_starting_during_shutdown_is_killed`,
    `markdown.worker.test.ts`.
- **Owner pauses.** Stop and ask the owner, with a short instruction, at exactly three points:
  - Task 1's VS Code resume;
  - Task 11's uninstall;
  - Task 12's switch.

## Wire contract (shared by Tasks 2, 4, 5, 6)

This is pinned here so that each task's implementer uses the same names. Field names are camelCase on
every hop.

**Rust → helper** (one JSON per line on stdin). The first line is always `{"type":"go"}`.

```ts
type HostCommand =
  | { type: 'go' }
  | { type: 'open'; channelId: string; sessionId: string; resume: boolean; cwd: string;
      permissionMode: PermissionMode; claudePath: string; env: Record<string, string>; model?: string }
  | { type: 'send'; channelId: string; uuid: string; text: string }
  | { type: 'interrupt'; channelId: string }
  | { type: 'setMode'; channelId: string; mode: PermissionMode }
  | { type: 'setModel'; channelId: string; model: string }
  | { type: 'answer'; channelId: string; requestId: string; result: PermissionResult }
  | { type: 'query'; channelId: string; callId: string; method: QueryMethod; args: unknown[] }
  | { type: 'close'; channelId: string };
type PermissionMode = 'auto' | 'plan' | 'default' | 'acceptEdits';
type QueryMethod = 'supportedCommands' | 'supportedModels' | 'supportedAgents' | 'getContextUsage'
  | 'mcpServerStatus' | 'reconnectMcpServer' | 'toggleMcpServer';
// PermissionResult is the SDK's own type, passed through unchanged.
```

**Helper → Rust** (one JSON per line on stdout).

```ts
type HostEvent =
  | { type: 'ready'; sdkVersion: string; claudeVersion: string | null }
  | { type: 'sdk'; channelId: string; message: unknown }            // a raw SDKMessage; Rust converts it
  | { type: 'permission'; channelId: string; requestId: string; toolName: string; input: unknown;
      title?: string; reason?: string; blockedPath?: string; suggestions?: unknown[];
      suppressAlwaysAllowRule?: boolean; toolUseId: string }
  | { type: 'question'; channelId: string; requestId: string; toolUseId: string; questions: unknown[] }
  | { type: 'withdrawn'; channelId: string; requestId: string }
  | { type: 'stillQueued'; channelId: string; uuids: string[] }      // from interrupt()
  | { type: 'queryResult'; channelId: string; callId: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'closed'; channelId: string; reason: 'requested' | 'ended' | 'error'; error?: string }
  | { type: 'pid'; channelId: string; pid: number }                  // each claude child
  | { type: 'error'; channelId?: string; message: string };
```

**Rust → UI**: the Tauri event `chat://event`, carrying `{channelId, seq, event: ChatEvent}`.

```ts
type ChatEvent =
  | { type: 'message'; entries: KeyedEntry[]; parentToolUseId: string | null }
  | { type: 'partial'; messageId: string; blockIndex: number; text: string }
  | { type: 'permission' | 'question'; request: PendingRequest }
  | { type: 'withdrawn'; requestId: string; why: 'aborted' | 'helperRestarted' }
  | { type: 'status'; status: 'running' | 'idle' | 'waiting'; mode: PermissionMode }
  | { type: 'usage'; model: string | null; contextUsed: number | null; contextMax: number | null }
  | { type: 'turnFailed'; text: string; subtype: string }
  | { type: 'requeue'; uuids: string[] }                 // unread messages back to the composer
  | { type: 'task'; task: unknown }                      // task_started / task_notification, for the agents panel
  | { type: 'sessionChanged'; sessionId: string }
  | { type: 'closed'; reason: string }
  | { type: 'error'; message: string };
interface KeyedEntry extends TranscriptEntry { key: string }
```

**Tauri commands** (registered in `lib.rs` under a `// CHAT VIEW` comment):

| Command | Returns |
|---|---|
| `chat_open {channelId, sessionId, resume, cwd, profileId, permissionMode}` | `()` |
| `chat_send {channelId, uuid, text}` | `()` |
| `chat_interrupt {channelId}` | `()` |
| `chat_set_mode {channelId, mode}` | `()` |
| `chat_set_model {channelId, model}` | `()` |
| `chat_answer {channelId, requestId, result}` | `'ok' \| 'stale'` |
| `chat_query {channelId, method, args}` | the value |
| `chat_close {channelId}` | `()` |
| `chat_attach {channelId}` | `{seq, sessionId, status, mode, pending: PendingRequest[]}` |
| `chats_list` | `{channelId, sessionId, status}[]` |

## Review Focus

1. **A session already running in VS Code or the CLI when the owner first sends from a chat tab** must
   ask through `#askToResume`, never resume behind VS Code's back. The test goes in Task 10.
2. **`node` or `claude` missing, or a profile with an unknown argument,** leaves the session as a terminal
   with the reason shown, not a broken chat. The test goes in Task 10.
3. **The helper crashing mid-turn with a card pending** withdraws the card. The failure band says the turn
   stopped while waiting, and the next send reopens with `resume: true`. Tests go in Tasks 5 and 7.
4. **Typing `/` in a tab with no channel yet** starts no process. The menu shows the last
   `supportedCommands()` cached for that folder, or `/clear` and `/compact` plus "Send a message first to
   load your commands". The test goes in Task 8.
5. **An idle close while the composer holds unsent text,** or while a card is pending (which must block
   the close), loses nothing. Tests go in Tasks 5 and 8.

---

## Milestone 0: probes (go/no-go gate)

### Task 1: Helper package and probe run

**Files:**
- Create `cockpit/ui/agent-host/package.json`:
  - name `vantage-agent-host`, `"type": "module"`;
  - dependency `@anthropic-ai/claude-agent-sdk` pinned to exactly `0.3.336`;
  - devDependencies `typescript`, `vitest`, `@types/node`;
  - scripts `build` = `tsc -p .`, `test` = `vitest run`, `probe` = `node dist/probe/run.js`.
- Create `cockpit/ui/agent-host/tsconfig.json`: `module`/`moduleResolution` `nodenext`, `outDir` `dist`,
  `strict`.
- Create `cockpit/ui/agent-host/src/claude-path.ts`: `resolveClaude(): Promise<string>`. It finds the
  installed `claude` and follows an npm `.cmd` shim to the `cli.js` or native exe that it runs.
- Create `cockpit/ui/agent-host/src/probe/run.ts`, plus one file per case under `src/probe/cases/`.
- Create `cockpit/ui/agent-host/samples/*.ndjson`. These are recorded streams, committed.
- Modify the spec: add `### 6a. Probe results` under §6.
- Add `cockpit/ui/agent-host/dist/` and `node_modules/` to `.gitignore`.

**Interfaces:**
- Produces `resolveClaude()`, which Task 2 uses.
- Produces the `samples/<case>.ndjson` files, which Tasks 3, 6 and 7 use. Each line is
  `{"t": <ms since start>, "dir": "out"|"in", "msg": <SDKMessage | the canUseTool call or answer>}`.

- [ ] **Step 1:** Create the worktree and branch.

  ```bash
  git -C D:/MajorProjects/INFRASTRUCTURE/command-center-wt/daily-driver worktree add ../chat-view -b feat/chat-view
  ```

  Then run `npm install` in `cockpit/ui/agent-host`.
- [ ] **Step 2:** Write `run.ts`.
  - It makes a fresh scratch git folder per case under the scratchpad's `chat-probe\`.
  - It runs the case and writes `samples/<case>.ndjson`.
  - It prints a one-line answer per case.
  - It ends by listing the `~/.claude/projects/` folders it created, for cleanup.
- [ ] **Step 3:** Write the cases. Use the spec §6 numbering for case names, `p01-queue-interrupt` to
  `p11-idle-memory`. Each case asserts nothing; it records. Use cheap prompts (for example "run
  `ping -n 30 127.0.0.1` with Bash"), never `/model`.
  - **p05:** also start `claude -p` in the same folder with `--output-format stream-json`, and diff the
    `system/init` lists (tools, mcp_servers, slash_commands, skills, plugins).
  - **p06** spawns `run.ts` as a child and hard-kills it with `taskkill /F /PID`, not `/T`. It then lists
    survivors by command line through `Get-CimInstance Win32_Process`. Run p06 after Task 4 has built the
    job too (its Step 6).
  - **p08** sends with a known `uuid`, then reads the session's JSONL. It reports how the uuids and ids
    match for these:
    - the user message;
    - the mid-turn (`queued_command`) message;
    - each assistant block (`message.id` + index);
    - each tool result (`tool_use_id`).
- [ ] **Step 4:** Run `npm run build && npm run probe`. Expected: 11 sample files and 11 answer lines.
- [ ] **Step 5:** Write `### 6a. Probe results` in the spec: one line per probe, its answer, and which
  "if no" rule now applies.
  - **Probe 8** decides the dedupe key. Write the exact rule as a table: entry kind, then its key.
  - **Probe 9** decides the default mode.
- [ ] **Step 6: Owner pause 1.** Ask the owner to open the p07 session in the VS Code extension, send
  "say ok", and say whether it resumed with history.

  > *"Open VS Code in `<p07 folder>`, open Claude Code's past sessions, pick `<title>`, send 'say ok', and
  > tell me whether you saw the earlier messages."*

  Then run the helper side: resume a session that VS Code wrote.
- [ ] **Step 7: Gate.** If probe 5, 6 or 7 failed with no quick fix, stop. Report to the owner and do not
  start Task 2.
- [ ] **Step 8:** Delete the probe transcripts that Step 2 listed. Commit the package, the samples and the
  spec update:

  ```bash
  git commit -m "feat(agent-host): probe the Agent SDK and record real streams"
  ```

  Add an update to `docs/decisions/0001-chat-view-through-adapters.md` History: "probes done; gate
  passed or failed", with the results.

---

## Milestone 1: the switch

### Task 2: The helper

**Files:**
- Create `agent-host/src/protocol.ts`: `HostCommand`, `HostEvent` and `PermissionMode`, exactly as in the
  wire contract.
- Create `agent-host/src/main.ts`: the stdin and stdout loop.
- Create `agent-host/src/channel.ts`: `class Channel`.
- Create `agent-host/src/input-queue.ts`: `class InputQueue implements AsyncIterable<SDKUserMessage>`.
- Test: `agent-host/test/channel.test.ts` and `agent-host/test/main.test.ts`.

**Interfaces:**
- Consumes `resolveClaude()`, but Rust passes `claudePath` in `open`, so the helper only uses
  `resolveClaude()` for the version log.
- Produces the `HostEvent` stream on stdout.
- `Channel` is constructed as `new Channel(cmd: OpenCommand, emit: (e: HostEvent) => void,
  queryFn: typeof query)`. `queryFn` is injected so that tests pass a fake.

- [ ] **Step 1: Write the failing tests.** Use a fake `queryFn` that yields messages from
  `samples/p01-queue-interrupt.ndjson` and calls `canUseTool` where the sample does.
  - `main ignores everything before go`: commands sent before `{"type":"go"}` produce no `query()` call.
  - `main exits when stdin closes`: closing stdin resolves `main()`.
  - `console.log goes to stderr`: after `main()` starts, `console.log('x')` writes nothing to stdout.
  - `canUseTool emits permission and waits`: the returned promise is pending until `answer` arrives, then
    resolves to exactly the `result` sent.
  - `AskUserQuestion becomes a question event`: `toolName === 'AskUserQuestion'` emits `question` with
    `questions` and not `permission`.
  - `abort emits withdrawn`: aborting the `signal` emits `{type:'withdrawn', requestId}`, and a later
    `answer` for that id is ignored.
  - `send carries the app's uuid`: `send {uuid:'u1'}` yields an `SDKUserMessage` with `uuid === 'u1'`.
  - `interrupt reports stillQueued`: emits `stillQueued` with the uuids that `interrupt()` returned. If
    probe 1 found no `still_queued`, the test asserts `uuids: []` and Rust's fallback applies (Task 5).
  - `query returns queryResult`: `{type:'query', method:'supportedCommands'}` emits `queryResult`
    `ok:true`. A method not in `QueryMethod` emits `ok:false`.
  - `open with an unknown option still opens`: the version mismatch is logged, not fatal.
- [ ] **Step 2:** Run `npm test` in `agent-host`. Expected: FAIL, modules missing.
- [ ] **Step 3:** Implement `protocol.ts`, `input-queue.ts`, `channel.ts` and `main.ts`.
  - `Channel` calls `queryFn({prompt: inputQueue, options})`, with options from the Global Constraints
    plus `cwd`, `permissionMode`, `model`, and either `resume` or `sessionId`.
  - Every SDK message is emitted as `sdk`.
  - Report each `claude` child's pid as `pid`, by the means probe 6 found: the SDK's process or a
    `spawnClaudeCodeProcess` wrapper.
  - `main.ts` logs `ready` with both versions.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(agent-host): channels over NDJSON with permission and question requests`.

### Task 3: The converter in Rust

**Files:**
- Create `src-tauri/src/agent_host/convert.rs`.
- Modify `src-tauri/src/sessions.rs`:
  - expose `pub(crate) fn transcript_entry` (line ~1797);
  - expose `TranscriptLine` deserialization as `pub(crate) fn line_from_value(v: &serde_json::Value) ->
    Option<TranscriptLine>`;
  - add `pub(crate) fn dedupe_key(line: &TranscriptLine, block_index: usize) -> String`, using probe 8's
    table.
- Test: inline `#[cfg(test)] mod tests` in `convert.rs`, using the samples through
  `include_str!("../../../agent-host/samples/…")`.

**Interfaces:**
- Produces `pub fn convert(msg: &serde_json::Value) -> Converted`, where:

  ```rust
  pub enum Converted {
      Message { entries: Vec<KeyedEntry>, parent_tool_use_id: Option<String> },
      Partial { message_id: String, block_index: usize, text: String },
      Status(SdkStatus),
      Usage(Usage),
      TurnFailed { text: String, subtype: String },
      Task(serde_json::Value),
      SessionChanged(String),
      Ignore,
  }
  ```

- Produces `pub struct KeyedEntry { #[serde(flatten)] entry: TranscriptEntry, key: String }`.
- The transcript reader (`session_transcript`) also returns a `key` on each entry, from `dedupe_key`, so
  the UI dedupes both sides with one rule. This adds an optional `key?: string` to the TS
  `TranscriptEntry` in `types.ts`.

- [ ] **Step 1: Write the failing tests.**
  - `assistant blocks convert like the transcript`: for every assistant message in
    `p08-identity.ndjson`, the `entries` equal what `session_transcript` gives for the same line of the
    recorded JSONL, with the same `key`.
  - `queued message keys to the app uuid`: the mid-turn message in `p01` converts to a key equal to the
    uuid the probe sent.
  - `oversized text is capped`: a synthetic assistant text of `TEXT_MAX_CHARS + 10` chars comes out at the
    same capped length as the transcript reader gives.
  - `stream_event text delta becomes Partial`.
  - `result with error subtype becomes TurnFailed`, using `p10-failure.ndjson`, with the text the probe
    recorded.
  - `parent_tool_use_id is carried`.
  - `compact_boundary and unknown types become Ignore or Status, never panic`.
  - `transcript entries carry the same key`.
- [ ] **Step 2:** Run `cargo test agent_host::convert`. Expected: FAIL.
- [ ] **Step 3:** Implement. Build `TranscriptEntry` only through `sessions::transcript_entry`.
- [ ] **Step 4:** Run `cargo test`. Expected: PASS, with the earlier `sessions` tests unchanged.
- [ ] **Step 5:** Commit: `feat(chat): convert Agent SDK messages to transcript entries with dedupe keys`.

### Task 4: The helper process, the job and framing

**Files:**
- Create `src-tauri/src/agent_host/mod.rs`, which holds module declarations and `pub struct AgentHost`.
- Create `src-tauri/src/agent_host/job.rs`, behind `#[cfg(windows)]`: `pub struct Job`, with
  `Job::new() -> io::Result<Job>` and `job.assign(child: &std::process::Child) -> io::Result<()>`.
- Create `src-tauri/src/agent_host/framing.rs`: `pub fn read_events(r: impl BufRead, on:
  impl FnMut(HostEvent), log: impl FnMut(&str))`.
- Create `src-tauri/src/agent_host/protocol.rs`: serde mirrors of `HostCommand` and `HostEvent`.
- Modify `src-tauri/Cargo.toml`: add the `windows-sys` features `Win32_System_JobObjects` and
  `Win32_Security`.
- Modify `src-tauri/src/lib.rs`: `mod agent_host;`.

**Interfaces:**
- Produces `AgentHost::spawn(helper_dir: &Path, node: &Path) -> io::Result<HelperProcess>`. It:
  - spawns `node <helper_dir>/dist/main.js` with `CREATE_NO_WINDOW` and piped stdio;
  - assigns the job;
  - then writes `{"type":"go"}`.
- `HelperProcess` has `send(&HostCommand)` and an event receiver `mpsc::Receiver<HostEvent>`.
  - A reader thread runs `read_events`.
  - A stderr thread appends to `<app log dir>/agent-host.log`.
- `helper_dir()` is the `agent-host` folder beside `std::env::current_exe()`. If it is missing and
  `cfg!(debug_assertions)`, it falls back to `<CARGO_MANIFEST_DIR>/../agent-host`.
- `node` is found with `pty::resolve::find_program("node", …)`.

- [ ] **Step 1: Write the failing tests.**
  - `framing skips non-JSON lines and logs them`: the input `"hello\n{\"type\":\"ready\",…}\n"` yields one
    `ready` and one log line.
  - `framing survives a line split across reads`.
  - `job has kill-on-close and no breakaway`: query the job's
    `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`. It has `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` set, and neither
    `BREAKAWAY_OK` nor `SILENT_BREAKAWAY_OK`.
  - `dropping the job kills a grandchild`: spawn `cmd /c start /b ping -n 100 127.0.0.1` in the job and
    drop the `Job`. Within 2 s no `ping.exe` with that parent chain is alive.
  - `go is the first line written`: use a fake helper, `node -e` echoing stdin to a temp file.
- [ ] **Step 2:** Run `cargo test agent_host`. Expected: FAIL.
- [ ] **Step 3:** Implement. Create the job with `CreateJobObjectW` and set
  `SetInformationJobObject(JobObjectExtendedLimitInformation)` with only `KILL_ON_JOB_CLOSE`. Assign with
  `AssignProcessToJobObject` before writing `go`.
- [ ] **Step 4:** Run `cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): run the agent helper inside a kill-on-close job`.
- [ ] **Step 6:** Re-run probe p06 against a debug app build that hosts a real channel. Hard-kill the app
  with `taskkill /F /PID <app>` (no `/T`). Expected: no `claude`, MCP server or background `ping` left. If
  any survive, stop: this is a gate failure (spec §6).

### Task 5: Channels, requests and Tauri commands

**Files:**
- Create `src-tauri/src/agent_host/channels.rs`: `pub struct Channels`, the per-channel state. That
  holds:
  - `seq`, `session_id`, `status`, `mode`;
  - `pending: IndexMap<String, PendingRequest>`;
  - `last_activity`, `last_sent_text`;
  - `unread: Vec<(uuid, text)>`, used only if probe 1 found no `still_queued`.
- Create `src-tauri/src/agent_host/requests.rs`: `pub enum RequestState { Pending, Answered, Withdrawn }`,
  and `answer(&mut self, id) -> Result<(), Stale>`.
- Create `src-tauri/src/agent_host/commands.rs`: the Tauri commands from the wire contract.
- Modify `src-tauri/src/lib.rs`: register the commands; start nothing at setup.
- Modify `src-tauri/src/live.rs`: chat pids join `hosted`. Change `fn hosting_pty(…)` to
  `fn hosting(…) -> Option<Host>`, where:

  ```rust
  enum Host { Pty(String), Chat(String) }
  ```

  `LiveSession` gains `host_kind: Option<'pty' | 'chat'>` next to its pty id.
- Modify `src-tauri/src/pty/mod.rs`: `live_pids` is renamed or extended so that `sessions_live` also gets
  the chat pids from `Channels`.

**Interfaces:**
- Consumes `HelperProcess` (Task 4) and `convert` (Task 3).
- Produces the Tauri commands and `chat://event` from the wire contract.
- `Channels::sweep_idle(now)`:
  - closes channels idle for `IDLE_CLOSE_MS` whose status is not `running` and that have no pending
    request;
  - a background thread calls it every 60 s.
- On helper exit, every channel:
  - withdraws its pending requests with `why: 'helperRestarted'`;
  - sets status to `idle`;
  - marks the channel `reopen_on_send`.
  The next `chat_send` respawns the helper and sends `open` with `resume: true`, then the message, and
  holds the send until `open` is acknowledged by the first `sdk` `system/init`.
- `status` is derived: `waiting` if any request is pending, otherwise `running` from the SDK's turn start
  until its `result`, otherwise `idle`.
- A network check: `chat_open` refuses a `\\host\share` cwd that `reach.rs` hasn't approved, reusing the
  pty path's check.

- [ ] **Step 1: Write the failing tests.** Use a fake helper: a `HelperProcess` built over in-memory pipes
  that replays the samples.
  - `seq increases per channel and attach returns the current one`.
  - `answer after withdraw returns stale`.
  - `second answer returns stale`: the first wins.
  - `helper exit withdraws pending with helperRestarted and marks reopen`.
  - `send after a helper exit reopens with resume and holds the message until init`.
  - `sweep_idle closes idle channels but never one with a pending request or a running turn`.
  - `status is waiting while a request is pending`.
  - `interrupt requeues still-queued messages`: `stillQueued {uuids}` becomes a `requeue` event with the
    same uuids.
  - `chat pids count as hosted, not running elsewhere`: in `live.rs`, a session whose `claude` pid is a
    chat pid gets `host_kind: chat`.
  - `chat_open refuses an unapproved UNC cwd`.
- [ ] **Step 2:** Run `cargo test agent_host live`. Expected: FAIL.
- [ ] **Step 3:** Implement.
  - `chat_open` reads the profile from config (`config.rs`) and builds `claudePath` and `env`.
  - The profile's args are translated by `fn chat_args(profile) -> Result<(), String>`. It drops
    `--session-id`, `--resume` and `{sessionId}`. Any other argument returns `Err(reason)`, which reaches
    the UI as the reason the session stays a terminal.
- [ ] **Step 4:** Run `cargo test` and `cargo clippy --all-targets -- -D warnings`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): channels with request states, seq, idle close and chat hosts`.

### Task 6: The UI's channel client

**Files:**
- Create `src/lib/sessions/chat-types.ts`: `ChatEvent`, `KeyedEntry`, `PendingRequest`, `PermissionMode`
  and `ChatSnapshot`, as in the wire contract.
- Modify `src/lib/sessions/api.ts`: add to `SessionsApi` the methods `chatOpen`, `chatSend`,
  `chatInterrupt`, `chatSetMode`, `chatSetModel`, `chatAnswer`, `chatQuery`, `chatClose`, `chatAttach`,
  `chatsList` and `onChatEvent(cb) → unlisten`. Add them to `mock.ts` too.
- Create `src/lib/sessions/chat.svelte.ts`: `class ChatChannel`.
- Test: `src/lib/sessions/chat.svelte.test.ts`, using event fixtures in
  `src/lib/sessions/testing/chat-events/*.json`. Hand-derive the fixtures from the samples: one file per
  probe case, the `ChatEvent`s that Task 5 emits for it.

**Interfaces:**
- `new ChatChannel(api, sessionId, channelId)` exposes:
  - **State:**
    - `live: KeyedEntry[]`
    - `partials: Map<string, string>`, keyed by `${messageId}:${blockIndex}`
    - `pending: PendingRequest[]`
    - `status`, `mode`, `usage`
    - `failure: {text, subtype} | null`
    - `tasks: unknown[]`
    - `requeued: string[]`, the texts to return to the composer
  - **Methods:**
    - `attach()`
    - `send(text): Promise<void>`, which makes the uuid with `crypto.randomUUID()` and shows the message
      at once as an entry with `key = uuid` and `pending: true`
    - `interrupt()`, `answer(id, result)`, `setMode`, `setModel`, `query(method, …args)`, `retry()`
      (re-sends the last sent text), `close()`
  - `merge(transcript: TranscriptEntry[]): TranscriptEntry[]`: the transcript plus those live entries
    whose `key` is not in it. **The transcript's version wins.**
- `attach()` listens first, then calls `chatAttach`, and drops buffered events with `seq <= snapshot.seq`.

- [ ] **Step 1: Write the failing tests.**
  - `events at or below the snapshot seq are dropped`.
  - `merge keeps the transcript's version of a key and appends the rest in order`.
  - `own message shows at once and is replaced by its transcript line`, using p08's key rule.
  - `partial is replaced when its final block arrives`.
  - `withdrawn helperRestarted sets failure to the stopped-while-waiting text`. The text is exactly:
    "The turn stopped while waiting for your answer. Send a message to continue."
  - `requeue moves texts to requeued`.
  - `stale answer marks the request` with `answeredElsewhere: true` and removes it after the card shows.
  - `turnFailed sets failure`, and `retry` re-sends the same text.
- [ ] **Step 2:** Run `npx vitest run src/lib/sessions/chat.svelte.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run check && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): channel client with seq, dedupe and failures`.

### Task 7: Cards

**Files:**
- Create `src/lib/sessions/chat/PermissionCard.svelte`, `QuestionCard.svelte` and `PlanCard.svelte`.
- Create `src/lib/sessions/chat/answers.ts`, with these pure builders:
  - `allowOnce(req)`
  - `allowSession(req)`, which sets the suggestions' `destination` to `'session'`
  - `allowAlways(req)`, which keeps each suggestion's own destination
  - `deny(req, note?)`, giving `{behavior:'deny', message: note || 'The operator denied this.'}`
  - `answerQuestions(req, answers)`, giving
    `{behavior:'allow', updatedInput:{questions, answers}}`
  - `approvePlan(req, mode: 'auto' | 'default')`
  - `keepPlanning(req, note?)`
- Test: `src/lib/sessions/chat/answers.test.ts` and `cards.test.ts`.

**Interfaces:**
- Each card takes `{ request: PendingRequest, onanswer: (result) => void, oninterrupt: () => void }`.
- `PlanCard`'s "Yes, and use auto mode" sends `approvePlan(req,'auto')` and then `setMode('auto')`. "Yes,
  and approve edits myself" sends `approvePlan` and then `setMode('default')`. If probe 2's result
  differs, follow §6a.

- [ ] **Step 1: Write the failing tests.**
  - `allowSession rewrites every suggestion destination to session`.
  - `Always allow is hidden when suppressAlwaysAllowRule`.
  - `keys 1-4 answer only when the card has focus`: a `1` keydown dispatched on the composer does
    nothing.
  - `keyboard arrival holds keys`: when the card gains focus by keyboard, `guard.ts` `hold()` is applied,
    and an immediate `1` does nothing.
  - `Esc on a card denies and interrupts`: `onanswer(deny)` is called, then `oninterrupt`.
  - `question card returns label, label[] and Other text` in the `answers` map, keyed by the question
    text.
  - `a stale card shows "Already answered" and disables its buttons`.
- [ ] **Step 2:** Run vitest. Expected: FAIL.
- [ ] **Step 3:** Implement, using the existing palette classes and `MarkdownBlock.svelte` for the plan.
- [ ] **Step 4:** Run `npm run check && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): permission, question and plan cards`.

### Task 8: Composer, `/` menu and panels

**Files:**
- Create `src/lib/sessions/chat/Composer.svelte`.
- Create `src/lib/sessions/chat/slash.ts`: the menu model.
- Create `src/lib/sessions/chat/SlashPanel.svelte`, which holds the model, context, MCP and agents
  panels.
- Create `src/lib/sessions/chat/ModeChip.svelte`.
- Test: `src/lib/sessions/chat/slash.test.ts` and `Composer.test.ts`.

**Interfaces:**
- `slash.ts`:
  - `buildMenu(commands: SdkCommand[] | null, query: string): MenuItem[]`
  - `MenuItem = {name, description, kind: 'panel' | 'run' | 'send' | 'unavailable'}`
- `PANELS = {'/model':'model', '/context':'context', '/mcp':'mcp', '/agents':'agents'}`
- `RUN = ['/clear', '/compact']`
- `send` is for skills and custom commands. `unavailable` is for any other built-in, labelled "not in chat
  yet".
- The menu reads `supportedCommands()` from the channel. With no channel, it reads
  `localStorage['vantage.slash.' + cwd]`, which is written whenever a channel returns commands.
- The composer's props:
  - `{ channel: ChatChannel | null, cwd: string, onsend: (text) => Promise<void> }`
  - `onsend` opens the channel when it is null (Task 10).

- [ ] **Step 1: Write the failing tests.**
  - `menu lists panels, run, send and unavailable kinds`, built from `p04`'s recorded
    `supportedCommands()`.
  - `typing / with no channel starts nothing`: no `chatOpen` call on the mock api, and the menu shows the
    cached list, or `/clear`, `/compact` and "Send a message first to load your commands".
  - `Enter sends, Shift+Enter adds a line`.
  - `Esc while running interrupts and keeps the text`.
  - `requeued texts return to the composer`: they are prepended, separated by a blank line.
  - `the composer keeps its text when the channel closes for idle`.
  - `while running it says when the message will be read`. The text follows §6a probe 1: "Claude will read
    this after its current step" or "…when this turn ends".
  - `/model panel lists supportedModels and calls setModel`, using the mock.
  - `mode chip shows the mode the channel reports and calls setMode`. With no channel, it shows the
    `startMode` setting.
- [ ] **Step 2:** Run vitest. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run check && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): composer with a slash menu and native panels`.

### Task 9: The chat view

**Files:**
- Create `src/lib/sessions/chat/ChatView.svelte`.
- Create `src/lib/sessions/chat/StatusLine.svelte` and `FailureBand.svelte`.
- Modify `src/lib/sessions/Conversation.svelte`:
  - accept `extra?: { live: () => TranscriptEntry[]; partials: Map<string,string> }`, merged through
    `ChatChannel.merge` before `groupTurns`;
  - accept a `composer` snippet slot in place of `ReplyBox`.
- Modify `src/lib/sessions/AgentsPanel.svelte`: also accept `tasks` from the channel.
- Test: `src/lib/sessions/chat/ChatView.test.ts`.

**Interfaces:**
- `ChatView` props: `{ store, summary, place, channel: ChatChannel | null }`. It renders:
  - `Conversation`, with `extra` from the channel;
  - the cards for `channel.pending`, above the composer;
  - `StatusLine`, showing the model (click opens the model panel) and the context used;
  - `FailureBand`, showing the failure text and a Retry button;
  - the `Composer`.

- [ ] **Step 1: Write the failing tests.** Use the `sessions-world` fixtures and the chat-event fixtures.
  - `edits are folded and their diff opens on demand`: an `Edit` tool call renders folded with no diff in
    the DOM. Opening it shows `old_string` and `new_string` as a diff.
  - `subagent messages go to the agents panel, not the main turn`.
  - `pending card shows above the composer`.
  - `failure band shows text and Retry calls channel.retry`.
  - `status line shows model and context` from a `usage` event.
  - `a reload re-renders pending cards from attach`.
- [ ] **Step 2:** Run vitest. Expected: FAIL.
- [ ] **Step 3:** Implement. Reuse `WorkFold.svelte` for folded edits and render the diff from the tool
  input on expand. Open buttons use `store.openLink` → `open_in_editor`.
- [ ] **Step 4:** Run `npm run check && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): the chat view`.

### Task 10: Store wiring, settings and switching

**Files:**
- Modify `src/lib/preferences.svelte.ts`:
  - replace `openIn: 'terminal' | 'conversation'` with `showAs: 'chat' | 'terminal'`, default `'chat'`.
    Migrate a saved `openIn: 'conversation'` to `'chat'`, and a saved `'terminal'` to `'terminal'`;
  - add `startMode: PermissionMode`, default `'auto'`.
- Modify the Settings UI (`src/lib/shell/settings.ts` and its view): add "Show Claude sessions as" and
  "Start Claude sessions in", with the labels auto / plan / ask / accept edits.
- Modify `src/lib/sessions/store.svelte.ts`:
  - add `chats: Map<sessionId, ChatChannel>` and `chatFor(sessionId)`;
  - add `hostOf(sessionId): {kind:'pty'|'chat', id, alive} | null`;
  - make `runningElsewhere`, `hostedIds`, `#liveOf` and the waiting count consult `hostOf`. A chat with a
    pending request counts as `status: 'waiting'`, with `need: 'approval'` or `'question'`;
  - add `sendFromChat(sessionId, text)`. Use it for the first send, which goes through `#askToResume` when
    `#liveOf` says the session is running elsewhere, then `chatOpen` and `chatSend`;
  - make `toggleHost(sessionId)` (Ctrl+Shift+T) refuse while `pending.length > 0`, with "Answer the card
    first". While `status === 'running'`, it confirms "Switching stops the current turn." When done, it
    closes one host and resumes in the other;
  - make Pick up open a chat tab and `sendFromChat` the handoff's prompt.
- Modify `src/lib/sessions/keys.ts`: add `{ id: 'toggleHost', label: 'Switch chat / terminal', chord:
  both('Ctrl+Shift+T') }`.
- Modify the tab body component that chooses `TerminalPane` or `Conversation`:
  - Claude-profile sessions on Windows with `showAs === 'chat'` and a chat-able profile render
    `ChatView`.
  - Others are unchanged.
  - A non-chat-able profile shows the reason once in the tab ("This profile passes `--foo`, so it opens
    in the terminal").
- Test: extend `store.svelte.test.ts` and `preferences.svelte.test.ts`.

**Interfaces:**
- Consumes `ChatChannel` (Task 6), `ChatView` (Task 9), and the `chat_open` error string for non-chat-able
  profiles (Task 5).

- [ ] **Step 1: Write the failing tests.**
  - `opening a Claude session tab starts no process`: no `chatOpen` or `ptySpawn` call.
  - `first send asks when the session runs elsewhere`, and sends nothing if the operator declines. This is
    Review Focus 1.
  - `first send opens with resume for an existing session and sessionId for a new one`.
  - `missing node or claude, or an unknown profile arg, keeps the terminal with the reason`. This is
    Review Focus 2.
  - `a chat with a pending request counts in waiting and raises the alert`.
  - `toggleHost is refused while a card is pending and confirms while running`.
  - `openIn conversation migrates to showAs chat`.
  - `Pick up sends the handoff prompt into a chat`.
  - `on non-Windows, Claude sessions open in the terminal`.
  - `a chat-hosted session counts as hosted here`: Next/Return, the explorer's live row and Changes treat
    it like a pty-hosted one.
  - `sessionChanged moves the chat tab to the new session id`, after `/clear`.
- [ ] **Step 2:** Run vitest. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the full checks: `npm run check`, `npm test`, `cargo test`, clippy. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(chat): chat is the default view for Claude sessions`.

### Task 11: Daily-copy launcher

**Files:**
- Create `scripts/vantage-daily.ps1`, with the verbs `build`, `run` and `run -Previous`.
- Create `scripts/vantage-daily.md`: a short how-to, linked from `docs/ROUTER.md`.

**Interfaces:**
- Base folder: `$env:LOCALAPPDATA\Vantage-daily\`, which holds `builds\{next,current,previous}\` and
  `target\`.
- **`build`:**
  - Runs in `D:\MajorProjects\INFRASTRUCTURE\command-center-wt\daily-driver\cockpit\ui`.
  - Runs `npm ci`, then
    `npx tauri build --debug --no-bundle` with `CARGO_TARGET_DIR=<base>\target`.
  - Runs `npm run build` in `agent-host`.
  - Copies `target\debug\app.exe`, which is the cargo binary's name, into `builds\next\` as
    `Vantage.exe`.
  - Copies `agent-host\{dist,package.json,package-lock.json}` into `builds\next\agent-host\`, then runs
    `npm ci --omit=dev` there.
  - Smoke-checks with
    `node builds\next\agent-host\dist\main.js --version`, which prints the SDK version and exits 0.
  - Rotates `current` → `previous` and `next` → `current`.
  - Refuses to rotate while `current\Vantage.exe` is running. It tells the owner to quit Vantage first.
- **`run`** starts `builds\current\Vantage.exe` with `-WindowStyle Hidden` for the console. **`run
  -Previous`** starts `builds\previous\Vantage.exe`.
- **Shortcut.** `build` creates `Vantage (daily).lnk` in the Start menu the first time; it points to
  `pwsh -NoProfile -WindowStyle Hidden -File …\vantage-daily.ps1 run`.

- [ ] **Step 1:** Write the script. Add `--version` handling to `agent-host/src/main.ts`, with a test in
  `main.test.ts`: `--version prints and exits`.
- [ ] **Step 2:** Run `pwsh scripts/vantage-daily.ps1 build`, with `$env:LOCALAPPDATA` pointed at a scratch
  folder so the owner's is untouched. Expected: `builds\current\Vantage.exe` and
  `builds\current\agent-host\node_modules\@anthropic-ai\claude-agent-sdk` exist.
- [ ] **Step 3:** Run `build` a second time. Expected: `previous` holds the first build.
- [ ] **Step 4:** Commit: `feat(scripts): a daily-copy launcher that builds and keeps the previous build`.

### Task 12: End-to-end on the hidden desktop, then the switch

**Files:**
- Create `docs/testing/chat-view-e2e.md`: the written checks, with their results.
- Create `scripts/chat-e2e/`, adapted from `smoke6-run.ps1` and `smoke6-drive.mjs` in
  `C:\Users\barclay\.claude\handoffs\command-center-assets\`.

- [ ] **Step 1:** Build a test copy with the identifier override:

  ```bash
  npx tauri build --debug --no-bundle --config '{"identifier":"com.vantage.chattest","productName":"Vantage Chat Test"}'
  ```

  Place `agent-host` beside it, as Task 11 does.
- [ ] **Step 2:** On the hidden desktop, in scratch git folders, drive these over the WebView2 DevTools
  port and record each result in `chat-view-e2e.md`:
  1. A new session. Send "list the files here". Expect turns, folded tool work and an idle status.
  2. A permission card. In `default` mode, ask for `ping -n 2 127.0.0.1`. The card shows, the session
     appears in Waiting, and Allow once runs it.
  3. A question card. Ask Claude to use AskUserQuestion with two options. Choose one; Claude sees the
     label.
  4. Interrupt during a pending card. Esc denies and interrupts, and the composer is free.
  5. Send while busy. During `ping -n 20`, send a second message. It shows at once, appears once in the
     transcript, and is read per §6a.
  6. Resume from the CLI and back. Run `claude -p "say a"` in the folder, then send from chat with
     `resume`. History shows both; then `claude --resume <id> -p "say b"` works.
  7. Hard-kill the test app (`taskkill /F /PID`). No `claude`, `node` or MCP process remains.
  8. The `/` menu. Panels open for `/context`, `/mcp` and `/agents`. **Do not open `/model` against a real
     session;** check it against the mock only.
  9. Ctrl+Shift+T while a card is pending is refused. While idle, the session switches to the terminal,
     which shows the same session.
- [ ] **Step 3:** Clean up. Kill the test app with `taskkill /T /F`, confirm that no `node`, `claude` or
  `msedgewebview2` processes remain on the test profile, and delete the scratch transcripts.
- [ ] **Step 4:** Fix failures. Each fix becomes a commit with a test in the owning task's test file; then
  re-run the failed checks.
- [ ] **Step 5:** Commit: `test(chat): hidden-desktop end-to-end checks`.
- [ ] **Step 6: Owner pause 2.** Run `scripts/vantage-daily.ps1 build` against the real
  `$env:LOCALAPPDATA`. Then ask the owner:

  > *"Quit Vantage, uninstall it from Settings → Apps (your sessions and settings stay), then start
  > 'Vantage (daily)' from the Start menu."*

- [ ] **Step 7: Owner pause 3, the switch.** Ask the owner to work a real session in chat, and to say what
  breaks. Update `docs/STATUS.md`, `docs/ROADMAP.md` (O12 → ✅ milestone 1 built), and decision record
  0001's History with the owner's words.
