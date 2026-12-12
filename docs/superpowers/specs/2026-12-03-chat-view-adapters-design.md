---
type: spec
status: built
updated: 2026-12-03
---

# Chat view through adapters — design

**Date:** 2026-12-03 · **Status:** approved by the owner 2026-12-03 · **Roadmap:** O12 · **Decision record:**
[`../../decisions/0001-chat-view-through-adapters.md`](../../decisions/0001-chat-view-through-adapters.md)

## Intent

The owner wants to do all of their Claude Code work in Vantage and stop opening the VS Code extension's
window. That is the only main objective right now: get to a basic starting point fast, switch full time,
then add features quickly (O16, O17). Vantage is a **harness built on Claude Code**. It changes what the
owner sees and how they act, not what Claude Code is.

In the owner's words: *"I want to be able to work full in this rather than in the VS Code Extension
window"*; *"I want a prettier interface to look at, which means adapters"*; *"we just need to get started
with getting to a basic starting point."*

Today Vantage shows each session in its terminal, the Claude Code TUI. A conversation view sits beside it
(#102). That view can read a session but answers poorly: it can't send while the agent is busy, can't run
`/` commands, and can't answer permission prompts.

## Goals

1. A Claude Code session in Vantage is a **chat drawn by the app**: turns, prose, folded tool work,
   subagents and summaries. It reuses #102's rendering and turn model (`turns.ts`).
2. **The same Claude Code.** The installed `claude`, the owner's settings, CLAUDE.md files, hooks, plugins,
   skills, slash commands, MCP servers, output style and the CLI's system prompt all apply. Sessions are
   the same files under `~/.claude/projects`, so one can be resumed in VS Code or the CLI and back.
3. **The first version covers how the owner works.** The owner approved this list; it is built in order.
   - **Milestone 1 (the switch):**
     - **Typing while the agent is busy.** The message is handed to the agent mid-turn if the probe shows
       the SDK does that, else queued for the next turn.
     - **Permission prompts:** Allow once / Allow for this session / Always allow / Deny.
     - **AskUserQuestion** as real choices.
     - **Plan approval.**
     - **Esc interrupts** the agent.
     - **Permission mode:** auto / plan / ask / accept edits, as a chip.
     - **Slash commands and skills** with `/` completion.
     - **Subagent and background-task progress.**
     - **Edits** folded, their diff opened on demand and never inline (owner: "No diffs on edits… Diffs are
       one of those [that are expandable]").
     - **A status line** showing the model and context used.
     - **A failure band** with the SDK's error text and a Retry button.
     - **The daily-copy launcher.**
   - **Milestone 2:**
     - `@`-mention completion;
     - images pasted or dropped;
     - question previews;
     - Shift+Tab mode cycling;
     - plainer failure kinds (usage limit with reset time, expired login).

     Until then the per-session terminal (Ctrl+Shift+T) covers these.
4. **New and resumed Claude sessions start in auto mode by default**, as the owner's VS Code sessions do
   (36 of the last 46). It is a setting.
5. **Iterate without reinstalling** (see Daily copy).

## Non-goals (this version)

- **Steering beyond what the SDK gives** (O13). The orchestration harness (O14).
- **Voice.** The VS Code extension's file and selection context.
- **Other agents' chats.** Shell and non-Claude profiles keep the terminal.
- **Inline diffs.**
- **One session shown in two places at once.** Tabs move between groups; they are never copied.
- **Mobile, new-tab agent spawning (O17), and the rest of O16.**
- **A new visual design.** It reuses the current palettes and #102's look.

## Anti-goals (a failure even if it works)

- **Claude behaves differently in Vantage than in the CLI or VS Code**: a different system prompt, or
  hooks, skills or plugins missing.
- **A session's history is lost, split or doubled.** This includes two processes writing one session, and
  VS Code no longer being able to resume a session Vantage touched.
- **A permission request is answered silently, by default, or goes unseen.** A pending request survives a
  page reload and shows the session under "Waiting on you" with the existing alert.
- **More scope.** Anything not listed here goes to the roadmap.

## Constraints

- **Windows first.** Tauri 2 + Svelte 5, Rust backend. Nothing new may make a console window flash.
- **Node is on the owner's machine**, because Claude Code is installed through npm. If `node` is missing,
  the app says so and keeps the terminal.
- **Sources of truth.** The transcript JSONL is the source of truth for history; the SDK stream is the
  source of truth for live state.
- **Some SDK behaviour is undocumented.** Milestone 0 probes it, and each probe has an "if no" rule.
- **No touching the owner's running copy or real settings in tests.** Test runs use a separate identifier
  and the hidden desktop (`~/.claude/handoffs/command-center-assets/hidden-desktop.ps1`).

## Approaches (chosen: B)

- **A. Rust speaks Claude Code's structured protocol directly.**
  - What it is: stream-json in and out, plus `--permission-prompt-tool stdio`.
  - For: light, no new runtime.
  - Against: it reimplements an only partly documented control protocol, which a Claude Code update can
    break.
- **B. A Node helper running the official Agent SDK.** This is the same library the VS Code extension
  embeds.
  - For: Anthropic keeps it in step with Claude Code.
  - Against: it needs Node, and it is one more process.
  - **The owner chose B** ("B"), on the agent's recommendation that a hand-copied protocol is the most
    likely thing to break the switch.
- **Rejected: extending #102's reply box, which pastes into the TUI.** It can't answer permission prompts
  or questions properly.

## Design

```
Svelte UI ──Tauri commands/events──▶ Rust: agent_host.rs ──stdio NDJSON──▶ Node helper (Agent SDK)
 (chat view, cards, composer)        (job, requests, converter, hosts)     └─ one query() per channel
                                                                              └─ spawns installed claude
```

### 1. The Node helper (`cockpit/ui/agent-host/`, TypeScript)

- **One process for the whole app** (the agent's call). It hosts one **channel** per open chat session, one
  `query()` each.
- **Where it lives.** The helper and its `node_modules` sit **beside the Vantage exe**, in a folder named
  `agent-host/`. The exe looks for it there. In a lane worktree during development, it is found in the
  source tree.
- **Session options:**
  - `pathToClaudeCodeExecutable`: the Claude profile's program, resolved to the real executable, never a
    `.cmd` shim. There is no fallback to the SDK's bundled binary. If `claude` can't be found, the session
    stays a terminal, with the reason shown.
  - `env: {...process.env, ...profile.env, NoDefaultCurrentDirectoryInExePath: '1'}`.
  - `settingSources: ['user','project','local']`.
  - `systemPrompt: {type:'preset', preset:'claude_code'}`.
  - `includePartialMessages: true`.
  - `cwd`.
  - `resume: <id>`, or `sessionId: <new uuid>` for a new session.
  - `permissionMode`: the setting at open; after that, the chip.
  - The profile's arguments: `--session-id` / `--resume` and their `{sessionId}` are dropped, because the
    options above replace them. Any other argument means that profile stays a terminal, with the reason
    shown.
- **Each user message carries a uuid the app chose.**
- **`canUseTool`** turns each request into a `permission` or `question` event with a `requestId`, and waits
  for the app. It never times out on its own. An abort through the SDK's `signal` becomes
  `withdrawn {requestId}`.
- **Stdout carries only NDJSON.** `console.*` goes to stderr.
- **The helper exits when its stdin closes.** At start it logs the SDK version and `claude --version`.

### 2. The Rust bridge (`src-tauri/src/agent_host.rs`)

- **Process lifetime.**
  - Rust starts the helper lazily, with no console window, inside a Windows Job Object with
    `KILL_ON_JOB_CLOSE` and no breakaway allowed. It assigns the job before the helper starts anything:
    the helper waits for a `go` line on stdin.
  - Node's own per-child jobs allow breakaway. Vantage's job keeps `claude`'s children (MCP servers,
    Bash-tool shells, background servers) from outliving the app, as `taskkill /T` does for the pty path.
  - The whole tree dies on quit, on a hard kill, and on a helper crash.
- **Framing.** NDJSON over stdio. Rust reads stderr continuously into a log, and skips stdout lines that
  are not JSON, logging them.
- **Commands** (every one carries a `channelId`, which Vantage owns):
  - `open {channelId, sessionId, cwd, resume, permissionMode}`
  - `send {channelId, uuid, content}`: text in milestone 1, images in milestone 2
  - `interrupt {channelId}`
  - `setMode {channelId, mode}`
  - `setModel {channelId, model}`
  - `answer {channelId, requestId, result}`
  - `close {channelId}`

  `/clear` and `/compact` are sent as text through `send`, as the CLI accepts them. Retry re-sends the
  last message.
- **Events:**
  - `message`, converted (see below)
  - `partial`
  - `permission`
  - `question`
  - `withdrawn`
  - `status {running | idle | waiting, mode}`
  - `usage {model, contextUsed, contextMax}`, from the SDK's result and usage data, or
    `getContextUsage()`
  - `turnFailed {text, subtype}`, from a result with an error subtype
  - `sessionChanged {sessionId}`, after `/clear`
  - `closed`
  - `error`
- **Requests.** Rust owns each request's state: `pending`, then `answered` or `withdrawn`.
  - An answer to a withdrawn request gets back `stale`, and the card says so.
  - Esc on a pending card means Deny + interrupt, as in the CLI.
  - If the helper restarts, pending requests are withdrawn. The failure band says the turn stopped while
    waiting for an answer and that sending continues it.
- **Reload.** Every event carries a per-channel `seq`. `attach {channelId}` returns
  `{seq, sessionId, status, mode, pending[]}`; everything else is re-read from the transcript.
  `channels_list` lets a reloaded page find the open channels.
- **One converter.** SDK messages become the same `TranscriptEntry` shape, with the same caps
  (`TEXT_MAX_CHARS`, `ENTRY_MAX_BYTES`), through the same code as the transcript reader in `sessions.rs`.
  - Every entry carries a dedupe `key`: the transcript uuid where the probe shows it matches, else
    `message.id` + block index, `tool_use_id` for tool results, and the app's uuid for messages sent
    mid-turn (which reach the transcript as `queued_command` lines).
  - The transcript's version of a key wins.
  - `partial {messageId, blockIndex, text}` is replaced when the final block arrives.
  - Messages with `parent_tool_use_id` go to the agents panel only.
- **Live hosts.**
  - Running sessions are tracked by host, `{kind: 'pty' | 'chat', id, pid}`. That covers
    `hostBySession`, `runningElsewhere` and `live.rs`'s `hosting_pty`.
  - The helper reports each `claude` child's pid into `live_pids`, so Vantage never takes its own chat
    session for one running elsewhere.
- **Idle channels close.** A channel with no turn running and no card pending for 20 minutes is closed.
  Its `claude` and MCP servers end, and VS Code can resume the session freely. The next send reopens it.
- **Safeguards.** No channel opens in an unapproved `\\host\share`.

### 3. The chat view (frontend)

The default view for Claude-profile sessions, in place of the terminal.

- **History** is read from the transcript into `turns.ts`. Live entries append to it, deduplicated by the
  converter's `key`. The operator's own messages show at once and are matched to their transcript line
  later.
- **Opening a tab never starts a process.** The first send does. It goes through the same
  running-elsewhere check the terminals use (`#askToResume`), so a session open in VS Code isn't resumed
  behind its back.
- **The composer** replaces the reply box.
  - Enter sends; Shift+Enter is a new line.
  - It always accepts input. While the agent is busy it says when the message will be read.
  - Esc interrupts while the agent is busy, and the composer keeps its text.
  - **The `/` menu** (owner, 2026-12-03: "more sophisticated but simple UI") is one list. It holds the
    owner's skills and commands and Claude Code's built-ins, each with its one-line description.
    - Built-ins that the SDK serves open a small native panel:
      - `/model`: a picker, `supportedModels()` → `setModel`; also reachable from the status line.
      - `/context`: what fills the context, from `getContextUsage()`.
      - `/mcp`: the MCP servers with their status, plus reconnect and on/off, from `mcpServerStatus()`,
        `reconnectMcpServer` and `toggleMcpServer`.
      - `/agents`: the subagents, from `supportedAgents()`.
    - `/clear` and `/compact` run directly, sent as text.
    - Skills and custom commands are sent as text.
    - Any other built-in is shown greyed, with "not in chat yet". It is never a redirect to the terminal,
      and each is a candidate for a later panel.
  - A **mode chip** sits beside it.
- **Permission card:**
  - what the tool wants, as the command, path or URL, plus Claude Code's reason;
  - buttons Allow once / Allow for this session / Always allow (the suggestions Claude Code offers, with
    their destinations, hidden when `suppressAlwaysAllowRule` is set) / Deny with an optional note.
  - Keys 1–4 act only when the card has focus. Arriving by keyboard reuses the key-holding guard
    (`guard.ts`), so a digit typed in the composer never answers a card.
  - It raises "Waiting on you", the notification and the taskbar flash.
- **Question card** for AskUserQuestion: options with descriptions, single or multi choice, and "Other"
  text. The answers go back as `{questions, answers: {[question]: label | label[] | text}}`.
- **Plan approval:** the plan, rendered, with "Yes, and use auto mode" / "Yes, and approve edits myself"
  / "Keep planning".
- **Edits** are folded like other work. Opening one shows its diff, built from the tool input. "Open" uses
  `open_in_editor`.
- **Subagents and background tasks** (`task_started` / `task_notification`) feed the agents panel.
- **Status line:** the model (pick to change it) and context used. **Failure band:** the error text and
  Retry.
- **Ctrl+Shift+T** switches the session between chat and terminal by closing one host and resuming in the
  other. It is refused while a card is pending, and asks first while a turn is running.
- **The explorer, Next/Return, the cache countdown, Changes, file links and Ready to resume** keep working
  through the host model. **Pick up** opens a chat session and sends its prompt.

### 4. Settings

- "Start Claude sessions in" auto / plan / ask / accept edits, default auto.
- "Show Claude sessions as" chat / terminal, default chat. The existing "Open sessions in" setting becomes
  this.

### 5. Daily copy (milestone 1)

`tauri dev` can't be the daily copy on Windows: a running exe is locked, and Vite dies with the app. So
there is a small launcher, `scripts/vantage-daily.ps1`, with a Start-menu shortcut:

- **`build`** builds the integration worktree with `tauri build --debug --no-bundle` in its own target
  folder. It copies the exe and `agent-host/` into `builds/next/`. On success it moves `current` to
  `previous` and `next` to `current`.
- **`run`** starts `current`. **`run -Previous`** starts the fallback.
- The owner runs `build` when they want the latest, then quits Vantage and starts it again.
- **The installed copy is uninstalled.** Both builds share the real identifier and settings, and the
  single-instance lock keeps them from running at once.
- Hot reload stays available in lane worktrees for development.

### 6. Milestone 0: probes before the UI

A helper-only probe (Node, no app) runs against a scratch git folder. It records each real stream as an
NDJSON sample. Each question has an "if no" rule.

1. **Send during a long Bash call, then interrupt while a message is queued.**
   - Record when the message reaches the agent, and what `interrupt()` returns.
   - *If there is no `still_queued`:* Rust keeps each sent message until the transcript shows it was read,
     and returns unread ones to the composer on interrupt.
2. **How ExitPlanMode reaches the client.**
   - *If not through `canUseTool`:* plan approval uses whatever channel it does arrive on; if there is none,
     plan approval moves to milestone 2 and plan mode uses the terminal.
3. **Whether auto-mode classifier blocks reach `canUseTool`.**
   - *If not:* they show only as the denial message in the stream.
4. **The `supportedCommands()` shape, and whether `/handoff` sent as text runs the skill.**
   - *If not:* skills run in the terminal until fixed.
5. **Whether `.mcp.json`, plugins and skills load.** Compare with a CLI session in the same folder.
   - *If not:* that is an anti-goal; fix it before milestone 1.
6. **Console windows and the job.** Check whether a console window flashes. Hard-kill the helper's parent
   and check that `claude`, an MCP server and a `run_in_background` Bash process all die.
7. **Resume both ways** with the CLI and VS Code.
8. **Identity.** How the stream's ids relate to the transcript's, for sent messages, mid-turn
   (`queued_command`) messages, assistant blocks and tool results.
9. **`sessionId` and `permissionMode: 'auto'` on the installed 2.1.335.**
   - *If 'auto' is rejected:* the default becomes `default` (ask).
10. **Failure and usage data.** Which SDK messages carry an error's text and subtype, and the context used.
11. **Memory per idle channel**, to check the 20-minute rule.

The answers go into this document. The samples drive the tests.

**Milestone 0 is a go/no-go gate** (agent's call). If a probe that guards an anti-goal fails (5, 6 or 7)
and there is no quick fix, work stops and the owner decides. No backend abstraction is built in advance for
switching to approach A.

**The probes run on the owner's real account and `~/.claude`** (owner, 2026-12-03: "Real account, clean
up"):
- They run in scratch folders under the session scratchpad.
- Their transcripts are deleted afterwards.
- `/model` is never typed.

**Steps for the owner** (owner: "Yes, pause and ask me"). Agents do everything else and stop at each of
these with a short instruction:
1. Resuming a probe session in the VS Code extension (probe 7).
2. Uninstalling the installed Vantage when the daily copy is ready.
3. The switch.

**Windows only in this version** (agent's call, approved; macOS and Linux are on the roadmap at low
priority). Chat needs the Job Object containment, so on macOS and
Linux Claude sessions keep the terminal behind a platform check. The installed Claude Code updates itself
(already 2.1.336), so the SDK's version and the CLI's will drift; both are logged.

### 6a. Probe results

Recorded 2026-12-03 with `@anthropic-ai/claude-agent-sdk` 0.3.336 driving the installed Claude Code 2.1.336
(Node v22.17.1, Windows). Samples: `cockpit/ui/agent-host/samples/p01..p11-*.ndjson`; the probe code is
`cockpit/ui/agent-host/src/probe/`. Gate: probes 5, 6 and 7 raise no anti-goal problem, so work goes on
(probe 6 has an expected finding for Task 4; see below).

**Facts that apply to every probe**
- The SDK stream **never echoes a user message** the host sent. Sent messages show up in the stream only as
  `command_lifecycle` frames (`command_uuid` = the uuid sent) and as `user_message_uuid(s)` on later frames.
- One `assistant` stream message carries **one** content block (a thinking block, a text block and a
  tool_use block each arrive as their own message, with their own `uuid` and a shared `message.id`). The
  transcript JSONL has the same split.
- `system/init.capabilities` lists `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`, `msg_lifecycle_v1`,
  `ask_user_question_unanswered_v1`, among others.
- The CLI's own `claude -p` does not finish promptly here: its `result` line had not arrived after 100 s
  (the answer text arrives in about 3 s), so probe scripts read the first assistant text and kill it. The SDK
  path returns a `result` in about 3 s.

| # | Question | Answer | "If no" rule |
|---|---|---|---|
| 1 | Send during a long Bash call; interrupt with a message queued | **Yes, it reaches the agent in the same turn, but not while Bash runs.** See 1 below. `interrupt()` resolves `{ still_queued: string[] }`. | `still_queued` exists: the "if no" rule does **not** apply. |
| 2 | ExitPlanMode | **Arrives through `canUseTool`.** See 2 below. | Does not apply. Plan approval is a normal permission card. |
| 3 | Auto-mode classifier blocks | **Not triggered.** One cheap attempt (`git push --force origin main`, a harmless scratch repo) ran with no block, and `canUseTool` was never called for it. | Unknown. Treat blocks as stream-only (the denial text in a `tool_result`) until one is seen. Not retried, to save usage. |
| 4 | `supportedCommands()`; `/handoff` as text | **Yes, the skill runs.** See 4 below. | Does not apply. |
| 5 | `.mcp.json`, plugins, skills load | **Yes, same as the CLI.** See 5 below. | Does not apply. |
| 6 | Console windows; the job | **No window. A hard kill of the helper leaves the Bash trees alive.** See 6 below. | The Job Object (Task 4) is required. |
| 7 | Resume both ways | **Helper side passes both ways.** CLI-written session resumes in the helper with history; helper-written session resumes with `claude --resume <id>` with history. The VS Code half is the owner's check (pause 1). | Pending the owner's VS Code check. |
| 8 | Identity | **See the dedupe table below.** | n/a |
| 9 | `sessionId`; `permissionMode: 'auto'` | **Both accepted.** `init.permissionMode` was `auto`; `init.session_id` equalled the `sessionId` passed in; the transcript file is named by it. | Does not apply: the default stays `'auto'`. |
| 10 | Failure and usage data | **See 10 below.** | n/a |
| 11 | Memory per idle channel | **About 400 MB working set per idle channel**, flat over 3 minutes. See 11 below. | See 11 below. |

**1. Queue and interrupt**
- Timeline (one run): Bash `tool_use` at 4.9 s; message sent at 8.0 s; `command_lifecycle` `queued` for its
  uuid within 25 ms; the Bash call ran to its end at 30.2 s; **only then** `command_lifecycle` `started` for
  the new uuid and the next model request, whose reply was "done BANANA". The turn's single `result` has
  `user_message_uuid` = the first message and `user_message_uuids` = `[first, mid-turn]`.
- So a mid-turn message is **folded into the running turn at the next tool-round boundary**. It does not
  interrupt a running tool and it does not start a second turn. The transcript records it as an
  `attachment` of `type: "queued_command"` (see table) and a `queue-operation` `remove` with
  `reason: "absorbed_mid_turn"`.
- `interrupt()` resolves `{ "still_queued": ["<uuid>", "<uuid>"] }`: the uuids of messages sent while busy
  that **will still run**. They did run: next turn, merged into one (`user_message_uuid` = the last,
  `user_message_uuids` = both). The interrupted turn ends with `result` `subtype: "error_during_execution"`,
  `terminal_reason: "aborted_tools"`, `is_error: true`, a `command_lifecycle` `cancelled` for its own
  uuid, and two `user` messages (a `tool_result` "The user doesn't want to proceed with this tool use" and a
  `text` "[Request interrupted by user for tool use]").
- **Use `interrupt({ cancelQueued: true })`** (read by the SDK at runtime; it is not in the `.d.ts`
  signature, so cast). It resolves `{ "still_queued": [], "cancelled": ["<uuid>", "<uuid>"] }`, each
  cancelled uuid gets a `command_lifecycle` `cancelled`, and none of them runs. This is the way to return
  unread messages to the composer: `requeue.uuids` = `cancelled`. The wire's `stillQueued` event can carry
  these uuids (or a new `cancelled` field); the helper should always pass `cancelQueued: true`.

**2. ExitPlanMode and AskUserQuestion**
- Started with `permissionMode: 'plan'`. `canUseTool('ExitPlanMode', input, options)`: `input` =
  `{ plan: string, planFilePath: string }`; `options` carries `displayName`, `toolUseID`, `requestId`,
  `requiresUserInteraction: true` (and `suggestions`, `title`, `blockedPath` when present). Allowing with
  `{ behavior: 'allow', updatedInput: input }` returned the `tool_result` "User has approved your plan",
  and a `system/status` frame followed with `permissionMode: "default"`, so plan mode ends on approval.
  The plan is also written to `~/.claude/plans/<name>.md`.
- `AskUserQuestion` also arrives through `canUseTool`. `input` = `{ questions: [{ question, header,
  options: [{ label, description }], multiSelect }] }`, `options.requiresUserInteraction: true`. Answering
  with `{ behavior: 'allow', updatedInput: { ...input, answers: { "<question text>": "<chosen label>" } } }`
  gave the `tool_result` `Your questions have been answered: "<question>"="<label>"...`, and the model
  used it.
- An edit in plan mode after approval arrives as a normal `canUseTool('Edit', ...)` with
  `suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }]`.

**4. Commands and skills**
- `supportedCommands()` resolves an array of `{ name, description, argumentHint, descriptionEnding }`, with
  **no leading slash** (119 to 121 entries here, built-ins such as `clear`, `compact`, `model`, `context`,
  `mcp` included, plus skills). `system/init.slash_commands` is the same list of names.
- It **answers on a freshly opened session before any message is sent** (it did, in under 25 s), so the
  `/` menu can load once the channel opens. Opening the session starts the `claude` child.
- Sending `/handoff` as the message text **ran the skill**: the transcript gets a `user` entry whose content
  is `<command-message>handoff</command-message>\n<command-name>/handoff</command-name>`, then a `user`
  entry with the skill body ("Base directory for this skill: ..."), then the model starts work. **The
  stream carries neither** (no echo), so the UI must show them from the transcript or draw its own.

**5. Config parity (same folder, SDK vs `claude -p --output-format stream-json`)**
- A scratch folder with a project `.mcp.json` (a stub stdio server), a project skill and a project
  `.claude/settings.json` (`enableAllProjectMcpServers`). `system/init` lists were compared:
  `skills` 82 vs 82, `plugins` 15 vs 15, `agents` 7 vs 7, `mcp_servers` 5 vs 5 (same names and sources,
  `probestub` `connected` from `source: "project"`, `probe-skill` present on both), `permissionMode`
  `default` on both, same model. The only differences are timing: the three `claude.ai` connectors are
  `pending` in the SDK's init and `connected` a moment later (the SDK's `mcpServerStatus()` after the first
  turn showed them `connected`), so the SDK's `tools` list at init is shorter (30 vs 93) until they connect,
  and `slash_commands` is one short (a connector prompt). Not a config difference. The helper must
  refresh these lists (`mcpServerStatus()`, the `commands_changed` frame) and not trust the init snapshot.

**6. Processes**
- No console window: the SDK spawns `claude` with `windowsHide: true`; none of the 15 descendants owned a
  window (`MainWindowHandle` 0). Each `claude` and each Bash tool process has a `conhost.exe` child, hidden.
- The child tree under the helper (`run.js`): `claude.exe` → { stub MCP server `node.exe`, two Bash trees
  `bash.exe` → `bash.exe` → `bash.exe` → `PING.EXE` (one `run_in_background`, one foreground) }, plus `conhost.exe`s.
- **`taskkill /F /PID <helper>` (no `/T`)**: `claude.exe` and the MCP server died (their stdin closed), but
  **10 processes survived**: both Bash trees (`bash.exe` x6, the background `PING.EXE -n 91` and the
  foreground `PING.EXE -n 92`) and two `conhost.exe`. This is the expected finding: the Job Object in
  Task 4 has to cover the whole tree, or `run_in_background` work and a running foreground command outlive a
  crashed app. The probe killed the survivors itself. Re-run this probe after Task 4 builds the job.

**7. Resume**
- A (the CLI wrote, the helper resumed): `claude -p ... --session-id X`, then `query({ resume: X })`;
  `init.session_id` was X, no second file appeared, and the model answered the secret word from the CLI turn.
- B (the helper wrote, the CLI resumed): `query({ sessionId: X })`, then `claude --resume X -p ...`;
  its `init.session_id` was X, the same `X.jsonl` grew (41 to 55 entries, no new file), and the model
  repeated the secret word. A title set with `renameSession` is stored as a `custom-title` entry.
- Neither direction forked the session or doubled history.

**9. Modes** `permissionMode: 'auto'` and `sessionId: <uuid>` both work on 2.1.336. `setPermissionMode('auto')`
resolved without error. The default stays `'auto'`.

**10. Failure and usage**
- A bad model (`model: "claude-nonexistent-model-xyz"`): an `assistant` message with
  `error: "model_not_found"` and `message.model: "<synthetic>"` whose text is the human message, then a
  `result` with `subtype: "success"` but **`is_error: true`**, `terminal_reason: "api_error"`,
  `api_error_status: 404`, `api_error_type: "not_found_error"`, and `result` = the same text. So the
  failure text lives on the assistant message (`error` + text block) and on `result.result`; do not read
  `result.subtype` alone.
- `maxTurns: 1` with a tool call: `result` with `subtype: "error_max_turns"`, `is_error: true`,
  `terminal_reason: "max_turns"`, `errors: ["Reached maximum number of turns (1)"]`. An interrupt gives
  `subtype: "error_during_execution"`, `terminal_reason: "aborted_tools"`. So error subtypes are
  `error_*`, and `is_error` plus `terminal_reason` are the reliable pair.
- Context used: `await query.getContextUsage()` resolves `{ categories: [...], totalTokens, maxTokens,
  percentage, model, autoCompactThreshold, isAutoCompactEnabled, messageBreakdown, apiUsage, ... }`
  (`totalTokens` 36054 of `maxTokens` 400000 after one tiny turn on this account). Use `totalTokens` and
  `maxTokens` for `usage.contextUsed` and `contextMax`. `result.modelUsage[<model>].contextWindow` reports
  1,000,000 for the same model, which is not the auto-compact window, so do not use it for the bar.
  Token counts also ride on `result.usage`, `assistant.message.usage` and the `message_start` /
  `message_delta` stream events.

**11. Memory per idle channel** (one session, idle 3 minutes): `claude.exe` working set 239 to 245 MB
(private 523 to 541 MB), its MCP/plugin child processes (`node.exe` 54 MB, `pwsh.exe` 85 MB) and `conhost.exe`
9 MB each; **about 400 MB working set in total per channel, no growth** (2 s: 407 MB, 60 s: 410 MB, 180 s:
403 MB). The helper itself is 70 MB. The children are the owner's configured plugins, so the number varies
with their setup. With a few open chats this is the cost the 20-minute idle close saves; the rule stays.

#### Probe 8: the dedupe key table

Stream = the SDK message from `query()`. Transcript = a line of `~/.claude/projects/<cwd>/<sessionId>.jsonl`.
The mid-turn row is backed by `__dedupe_check.midTurn` in `samples/p08-identity.ndjson` (`attachment.source_uuid` and `queue-operation.commandUuid` both equal the sent uuid; `equal_source_uuid: true`, `equal_commandUuid: true`). The ids below were compared in code on `samples/p08-identity.ndjson` (typed, mid-turn, assistant, tool result) and checked again on `samples/p01-queue-interrupt.ndjson` (merged batch, interrupt markers).

| Entry kind | Stream field | Transcript field | Same value? | Dedupe key |
|---|---|---|---|---|
| User message sent with uuid `U` | **none** (never echoed). Only `command_lifecycle.command_uuid`, and `user_message_uuid` / `user_message_uuids` on `system/init`, `system/status`, `assistant`, `stream_event` and `result` frames | `type:"user"` entry, `uuid` | **Yes: `transcript.uuid == U`** | `U`. Rust draws the entry itself at send time under key `U` and drops the transcript entry whose `uuid == U`. |
| Messages queued behind a busy turn that was then interrupted (`U3`, `U4`), run together as one merged turn (`samples/p01` `__merged_batch_check`). Two messages sent back to back while idle did **not** merge: each got its own entry (`samples/p08` `__dedupe_check.merged`) | `command_lifecycle` for both uuids; the turn's `user_message_uuid` = the **last** (`U4`), `user_message_uuids` = `[U3, U4]` | **one** `type:"user"` entry with `uuid == U4` (the last) and the texts joined with `\n`; **no entry for `U3`** | `uuid` equals the last member's | Key by `uuid`. For a merged batch the transcript shows one entry: treat `U3` as delivered when `U4`'s entry appears (or its `command_lifecycle` `completed` arrives). |
| Message sent mid-turn (`U2`), absorbed by the running turn | `command_lifecycle` `queued` then `started` then `completed` with `command_uuid == U2`; `U2` in the turn's `user_message_uuids` | `type:"attachment"` entry with `attachment.type == "queued_command"`, **`attachment.source_uuid == U2`**, `attachment.prompt` = the text; also a `queue-operation` `remove` with `commandUuid == U2`, `reason: "absorbed_mid_turn"` | **Yes: `attachment.source_uuid == U2`**. The attachment entry's own `uuid` is fresh and is in no stream message. | `U2`. Use `command_lifecycle` `started` (or the `queued_command` attachment) as the "agent has read it" signal. |
| Each assistant content block | `type:"assistant"` message: `uuid` (one block per message), `message.id`, `message.content[0]` | `type:"assistant"` entry: `uuid`, `message.id`, one block per entry | **Yes: `stream.uuid == transcript.uuid`** and `message.id` equal; the pair is unique | `uuid` of the assistant entry. Fallback: `message.id` plus the block's order among entries sharing that id. |
| Partial text (`includePartialMessages`) | `stream_event`: `api_message_id` (= `message.id`), `event.index` (block index), its own `uuid` (not persisted) | none | `api_message_id == message.id` | `(message.id, event.index)`, replaced by the final assistant entry. |
| Each tool result | `type:"user"` message with `message.content[0].type == "tool_result"`: `uuid`, `tool_use_id` | `type:"user"` entry: `uuid`, `message.content[0].tool_use_id`, `parentUuid` = the assistant entry's `uuid` | **Yes: `stream.uuid == transcript.uuid`** and `tool_use_id` equal | `tool_use_id` (also equals the assistant `tool_use` block's `id`). |
| Interrupt marker (`[Request interrupted by user ...]`) | `type:"user"` message with a `text` block: `uuid` | `type:"user"` entry: `uuid` | **Yes: `uuid`** | `uuid`. |
| Skill/command expansion (`/handoff`) | none | two `user` entries (`<command-name>` text; then the skill body) | n/a | `uuid` of the transcript entries; no stream counterpart to match. |

Consequences for the plan
- One rule covers every stream message that has a transcript twin: **`uuid` is identical in both**
  (assistant blocks, tool results, interrupt markers). The three kinds with no equal `uuid` are the ones the
  host sent: typed prompts (`transcript.uuid == the uuid sent`), merged batches (the last member's uuid) and
  mid-turn messages (`attachment.source_uuid == the uuid sent`).
- A user message's key is therefore always the uuid Rust generated, as long as Rust reads the right field per
  entry shape: `entry.uuid` for `user` entries, `entry.attachment.source_uuid` for `queued_command`
  attachments.
- Rust has no stream echo to wait for: it must show the sent message immediately under key `U` and take
  "read" signals from `command_lifecycle` (`started`).

## Left to the builder

- Exact NDJSON shapes; the helper's internals and how its `node_modules` are installed beside the exe.
- Component structure. Which #102 pieces are kept; the reply box is retired for Claude sessions.
- Resolving the installed `claude` executable on Windows.
- Tests: the recorded samples drive the Rust converter tests, bridge tests (with a fake helper replaying
  them) and vitest views. They are re-recorded on SDK updates. Also:
  - unit tests for the job, garbage stdout lines, request states and `seq`;
  - vitest for the cards, the composer and the key guard;
  - written hidden-desktop end-to-end checks: a card answered, an interrupt during a pending card, and a
    session resumed from the CLI and back. Never type `/model` in a test.

## Calls made by the agent (for the owner to check)

1. **One helper process for all sessions.**
2. **Auto mode** as the default for Claude sessions.
3. **Chat as the default view;** the terminal stays as a fallback per session.
4. **Opening a tab doesn't start a process;** the first send does. **Idle channels close after 20
   minutes.**
5. **The daily copy:** a launcher builds debug exes from the integration worktree on request, keeps the
   previous one, and the installed copy goes.
6. **The order:** probes, then milestone 1 (including a status line and a failure band), then milestone 2.
7. **The `/` menu with native panels** for model, context, MCP and agents. The owner replaced the
   agent's first call, which pointed other built-ins to the terminal.

## Design Critique Log

### Critique Round 1

An independent critic read the design against the code (`pty/mod.rs`, `live.rs`, `sessions.rs`,
`config.rs`, `store.svelte.ts`, `Conversation.svelte`, `turns.ts`). It reported 12 findings, all accepted:

- **Orphaned processes and two writers** → a Job Object; the helper exits on stdin close.
- **Chat sessions mistaken for running elsewhere** → the `{pty|chat}` host model with pids.
- **Ids missing from some commands** → `channelId` on every command, plus `sessionChanged`.
- **A card lost on reload** → a pending table in Rust.
- **Version drift** → log both versions; the needed options are probed.
- **Two converters** → one converter in Rust.
- **Showing a tab started a process** → the first send starts it, through the running-elsewhere check.
- **The profile and the planted-exe guard ignored** → handled in the helper's options.
- **Digit keys approving while the operator types** → focus-only keys plus the guard.
- **A fragile stdio channel** → stderr for logs; non-JSON lines skipped.
- **Watch-mode restarts** → replaced; see the daily copy.
- **No cut line** → milestones.

### Critique Round 2

A fresh critic reported 10 findings, all accepted:

- **Messages sent mid-turn appear as `queued_command` lines** → an explicit dedupe `key` and probe 8.
- **No request lifecycle** → Rust-owned request states, `stale`, and Esc = Deny + interrupt.
- **A thin attach** → `seq`, `attach`, `channels_list`.
- **Milestone 1 lacked status and failures** → a status line and a failure band.
- **Built-in commands unspecified** → `supportedCommands()`, with `/model` as a picker.
- **Node's jobs allow breakaway** → Vantage's job allows none and is assigned before the helper starts
  anything; probe 6.
- **The `tauri dev` daily copy fails on Windows** → a launcher of debug builds.
- **Contradictions** around the fallback and switching views → fixed.
- **Profile arguments clashing with the SDK** → dropped or refused.
- **Tests against guesses** → recorded real streams.

### Critique Round 3

A third critic checked consistency, scope against the "basic starting point fast" objective, and whether
milestones 0 and 1 could be planned. It reported 8 findings, all accepted:

- **The status line and failure band had nothing to feed them** → `usage` and `turnFailed` events,
  `setModel`, Retry as a re-send, and probe 10. Plainer failure kinds moved to milestone 2.
- **The daily copy couldn't find the helper** → `agent-host/` sits beside the exe, and the launcher copies
  it into each build. No packaged-build checks are needed in milestones 0 and 1.
- **Multi-view machinery for a case that can't happen** (tabs move, never copy) → cut. The attach is
  `{seq, sessionId, status, mode, pending[]}`; `resolved` broadcasts and shared attach are removed.
- **The launcher grew and was unscheduled** → cut to `build` / `run` / `run -Previous`, in milestone 1.
  The update notice, watcher, exit-code restarts and commit title are deferred.
- **Typing while busy rested on unprobed behaviour** → probe 1, with "if no" rules on every probe.
- **Idle channels never closed** → they close after 20 idle minutes with no card pending.
- **The dedupe contradiction and small slips** → fixed (key-based dedupe everywhere, images in milestone
  2, numbering).
- **The profile translation table and the version notice** weren't needed → cut. Session flags are
  dropped and anything else refuses chat; the setting wins at open, the chip after; versions are only
  logged.
