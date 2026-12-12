---
type: spec
status: superseded
superseded_by: ../../decisions/0010-spinoff-start-now-or-later.md
updated: 2026-12-11
---

# Spawn sessions into new tabs — design

**Date:** 2026-12-06 · **Status:** superseded in part (2026-12-11, [decision 0010](../../decisions/0010-spinoff-start-now-or-later.md): Claude-SDK MCP `spawn_session` and parent `report_to_parent` are superseded by the provider-agnostic disk registry and fire-and-forget separation; see Decision 0010 for remaining Start-now defaults built ahead under decision 0011 item 4). · **Roadmap:** O17 (work-graph
node O17a; the build is O17b + O21) · **Builds on:** the chat view (O12,
[`2026-12-03-chat-view-adapters-design.md`](2026-12-03-chat-view-adapters-design.md)) · **Touches:** O19,
O20, O21, project mode ([`2026-12-05-project-mode-orchestration-design.md`](2026-12-05-project-mode-orchestration-design.md)).

**Since 2026-12-06:** the feature is named Spinoff and O21 is merged into it as **Start later**
([decision 0010](../../decisions/0010-spinoff-start-now-or-later.md)); see Decision 0010 for what was
settled on 2026-12-11 vs what remains proposed-applied.

## What the owner asked

"It would be nice if I could spawn separate agent sessions in situations like this that popped up in new
tabs. That's a major feature that we should prioritize as soon as we're done with the basics here."
(2026-12-03). The roadmap left open who triggers it and what the new session is told.

## Words used here

- **Parent:** the session something is spawned from. **Child:** the new session.
- **Brief:** the first message the child gets, written by whoever spawns it.
- **Fork:** a copy of the parent's conversation so far, under a new session id, that then goes its own way.
  The parent is not changed.
- **Report:** text a child sends back to its parent.

## In short (proposal)

- **Both can spawn.** The owner, from the composer of any chat tab; the agent, through a tool the app gives
  it, and only after the owner presses **Start** on a card.
- **What the child is told.** Owner: by default a fork plus the owner's line, so "the bug we just saw"
  means something to it; or fresh with only that line. Agent: always fresh, with the agent's brief.
- **The tab opens right after the parent's tab, without coming to the front.** The owner stays where they
  were, keyboard included. A card in the parent says "Started *title* in a new tab" with **Go to it**.
- **Results come back in a second step** (a follow-up node after O17b): a child the agent spawned reports
  through a tool, and the owner can send any reply back by hand.
- It is a separate session, not a subagent: its own process, transcript, tab, status and cards. It keeps
  running if the parent's tab closes.

## What the owner sees and does

**Spawning it.**
- *The owner:* types `/spawn fix the flaky watcher test` in a chat tab's composer, or presses the spawn key
  (`Ctrl+Shift+O`, free today) for a one-line box. Enter starts it. A switch in the box reads **With this
  conversation** (a fork, the default) or **Fresh**. While the parent's turn runs, the fork waits: the box
  says "starts when this turn ends", and **Fresh** starts at once. The owner can spawn from any chat tab, a
  child's included.
- *The agent:* calls `spawn_session` with a title and a brief. The parent shows a card: "Start a separate
  session: *title*", the brief in full, **Start** or **Don't**. It is the only card for the call, in every
  permission mode. A child's agent cannot spawn (the tool says so).

**The new tab.** Added right after the parent's tab in the parent's group, and not selected: what is in
front stays in front and keeps the keyboard. If the parent has no open tab, the child goes at the end of the
focused group (selected only if that group was empty, as any added tab is). The child's chat opens with
"Spawned from *parent title*", a link back; its title is the one given at spawning, not its brief. From then
on it is an ordinary chat tab: its own status, cards and place in **Waiting on you**, the tray count and
`Ctrl+Shift+J`.

**In the parent.** A card where the spawn happened: the child's title, its status as the explorer shows it
(working, waiting on you, idle) and **Go to it**.

**The agent's tool, as the model reads it** (proposal): *"spawn_session: start a separate Claude session in
its own tab, which the owner can talk to directly. Use it only when the owner asks for a separate session,
or for a separate piece of work the owner will want to follow or steer themselves. For delegated work you
need back in this turn, use the Agent tool instead. The owner must approve each call. Returns the new
session's id and title, or why it was not started."* Results: "Started *title* (session *id*) in a new
tab.", "Not started: the owner declined.", "Not started: *reason*" (limit, no chat possible, called from a
child, the parent stopped).

## Mechanism

### What exists today (checked in the code)

- A chat is one SDK `query()` per channel in the agent host (`cockpit/ui/agent-host/src/channel.ts`),
  opened with `sessionId` (new) or `resume`, always with a `canUseTool` callback. Host and app speak NDJSON
  (`protocol.ts`); every command but `go` names a channel (`main.ts`). Permission cards are a request/answer
  pair (`permission` → `answer`, `withdrawn`) that Rust keeps and re-serves after a page reload; a card for
  a session with no open tab is reached through **Waiting on you**.
- Starting a chat: `#startOnce` → `#startSession` makes the id up front, marks the chat `fresh` (no process
  yet) and opens its tab with `#openStarted`, which brings it to the front unless the owner has moved on;
  the first `sendFromChat` opens the channel. Pick up (O19) is this plus a unique `tag` and a first send
  (`pickUp`, `store.svelte.ts`). `addTab` appends to a group and selects only into an empty one (`groups.ts`).
- A chat is refused where `#chatRefusal` says so or Settings show sessions as terminals (`prefs.showAs`); a
  fresh chat whose open is refused falls back to a terminal started with the text (`#refuseChat`).
- New chats open in `prefs.startMode`, `auto` by default; `chat_open` takes no model (`chat-types.ts`).
- Idle channels close after 20 minutes and reopen on their next send (`agent_host/channels.rs`).
- What lasts across app restarts is under `config.ui.sessions`; the open-tab hosts are in `sessionStorage`,
  which a reload keeps and a quit loses (`store.svelte.ts`).
- The composer's `/` menu lists the SDK's commands and draws some (`/model`, `/context`, …) as the app's own
  panels (`chat/slash.ts`); `/spawn` is not among the SDK's, so the menu needs a kind for app-only commands.

### SDK facts (installed `@anthropic-ai/claude-agent-sdk` 0.3.336, `sdk.d.ts` and `sdk-tools.d.ts`)

- `createSdkMcpServer({ name, tools, alwaysLoad })` with `tool(name, description, schema, handler)`, in
  `Options.mcpServers`, runs tools inside the host process: the handler is our code. Without `alwaysLoad`
  the tools may sit behind tool search. Calls are unbounded unless a `timeout` is set.
- Tools in `allowedTools` skip the permission check; in `auto` mode the classifier otherwise decides for
  SDK MCP tools. So the spawn tool is put in `allowedTools`, and its own card is the gate.
- `Options.forkSession: true` with `resume: <parent>` opens a fork; `sessionId` then sets the fork's id.
  Forking with `resume` is confirmed by probe p13 (O13a); a chosen `sessionId` is not yet tried.
  `Options.title` names a new session (ignored on a plain resume).
- `SDKUserMessage.priority: 'later'` waits for a running turn to end, then runs as its own turn (probe p12).
  `SDKUserMessage.origin` may be `{ kind: 'peer', from, fromMode, name, fromSession }`, a message from
  another session (not yet tried).
- `system/background_tasks_changed` lists one process's live background tasks.
- The built-in Agent tool starts subagents inside the parent's process; `getSessionInfo` returns nothing for
  a subagent transcript, so a subagent cannot be resumed as a session or given a tab.

### What changes (O17b)

1. **Agent host.** Every chat channel registers the same in-process MCP server `vantage` (`alwaysLoad:
   true`, no `timeout`) with `spawn_session { title, brief }`, described as above, and lists it in
   `allowedTools`. Its handler makes a `requestId`, emits a new event `spawn { channelId, requestId, title,
   brief }`, and waits for the app's command `spawned { channelId, requestId, ok, sessionId?, error? }`. If
   the channel closes first (or the call is aborted, if the probe shows the handler learns of it), it emits
   `withdrawn` and returns "not started: the parent stopped". `open` gains `forkFrom?: string` (the parent's
   id), which becomes `resume: forkFrom, forkSession: true, sessionId: <the child's id>`, plus `title`.
2. **Rust and the app's interface** (`agent_host/protocol.rs`, `requests.rs`, `channels.rs`, `api.ts`,
   `chat-types.ts`, `chat_open`): pass `spawn` and `spawned` through, and keep a pending spawn card like a
   permission card, re-served after a reload and dropped on `withdrawn`. Pressing **Start** marks the card
   accepted at once, so a withdrawal that crosses it still reports "started" and nothing starts twice.
   `chat_open` gains `model`, `title` and `forkFrom`; `forkFrom` is used on the first open only, and a
   reopen after an idle close resumes the child plainly. A child opens with the parent channel's current
   permission mode, which Rust keeps.
3. **Store.** `spawn(seed)` with a seed `{ parentId, by: 'owner' | 'agent', title, brief, context: 'fresh'
   | 'fork' }`; folder, profile and model come from the parent. It refuses, with the reason, where no chat
   is possible (`#chatRefusal`, `prefs.showAs`), where the limits are reached (checked before the card and
   again at Start), and for an agent whose own session is a child; so the tool is the same in every chat. It
   goes through `#startOnce` with a unique `tag` (two spawns in one message both start), and `#startSession`
   gains a placement option: for a spawn the tab is placed by a new layout step `addTabAfter(layout, key,
   parentKey)` instead of `#openStarted`. The chat host keeps `forkFrom` until its first open. Then the
   brief is sent. The link `{ childId → parentId, by, at }` is kept under `config.ui.sessions` (so it lasts
   across restarts, capped like the other remembered lists) and renamed by its own step when either
   session's id changes, open tab or not. A link that is lost leaves the child an ordinary session: no
   "Spawned from" line, and its agent could spawn.
4. **UI.** The app-only `/spawn` command in the `/` menu (a user skill named `spawn` keeps `/spawn`; the key
   still works), the spawn key and box, the spawn card, the "Spawned from" line, the parent's card.

### Why not the built-in subagents

A background subagent already runs beside its parent, but it lives in the parent's process, ends with it,
cannot be resumed as a session, and the owner cannot talk to it. O17 asks for a session the owner can work
with in its own tab; only a separate `query()` gives that.

### Work-graph notes (for whoever next refreshes the graph; this lane does not edit it)

O17b's `writes` lacks `cockpit/ui/agent-host/` (step 1 and the probe case), which O13a's `writes` also
holds. O17a's `writes` names `spawn-sessions-design.md`; the spec is this file.

## Results back (proposal for a follow-up node, after O17b)

O17b's done-when needs only the start, the context and the tab. Results back are a second step:

- **The agent's child reports when it says so.** All chats get a second tool, `report_to_parent { text }`
  (it answers "no parent" in a session without one), and an agent's brief gets a closing line: "When you
  are done, call report_to_parent with what the parent needs." A chat child never "ends" by itself (it goes
  idle and can be talked to again), so the report is the child's own call, not a guess from its status.
- **Delivery:** a `send` to the parent with `priority: 'later'` and `origin: { kind: 'peer', from, fromMode,
  name, fromSession }`, drawn as "Report from *title*". It starts a parent turn, as a finished background
  subagent does. The Start card then says: "Its report will start a turn here without asking." A report
  cancelled by Stop goes back to pending, not into the composer. A parent whose channel is closed reopens
  as any send does, unless that needs the running-elsewhere question; then the report waits on the parent's
  card.
- **If no report comes:** when the child fails, or its tab is closed without a report, the parent gets
  "*title* stopped without a report".
- **By hand:** **Send to parent** on any reply of any child. The text waits in the parent's tab ("1 report
  to send", removable) and goes in front of the owner's next message there; it starts no turn by itself.
- **Trust:** a child that read untrusted text (web pages, issues) could steer its parent through a report.
  Question 4 asks whether reports should wait for the owner instead.

## How it fits O20 and O21

**O20** (a turn is the owner's only when every subagent has finished). O20 judges one session by its own
process: its result has come and none of its own background tasks is live. A child is another process, so
it never appears in that list, and the child's own tab follows O20 like any session. Proposal (question 5):
the parent is **not** shown as "working" while its children run; its card shows their status instead. A
child can sit on a card for hours, and the owner can talk to the parent meanwhile, so holding the parent
would mostly hide that it is free. If the owner wants it, O20 can derive it from the links O17 stores ("an
agent-spawned child with no report yet"); neither changes the other's code.

**O21** (queued "in utero" sessions from handoffs). A queued session is a start that waits for the owner
and comes to the front when started, often with no chat parent (the handoff's writer may be a terminal or
VS Code session). It can reuse `#startOnce` and the brief-as-first-send pattern that Pick up and `spawn`
share; how it starts sessions, and whether the handoff's writer becomes a parent, is O21's design. A
**Start later** choice in the spawn box would belong to O21, not here.

**Project mode.** An orchestrator could start node sessions the same way, each in a tab the owner can zoom
into. Not part of O17.

## Edge cases

- **The owner forks while the parent's turn runs.** The fork waits for the turn to end (so the copy holds
  the whole turn and the request that led to it); **Fresh** starts at once. Starting a fork mid-turn would
  need a cut point the app cannot read reliably from its live stream.
- **The agent spawns mid-turn.** Always fresh, so nothing is cut: the brief must say what the child needs.
- **The parent closes, ends or idles out** while the child runs. The child goes on.
- **No answer to the spawn card.** It waits, as a permission card does, and the parent's turn waits with it.
  Stop or the parent's channel closing withdraws it.
- **Too many.** At most 3 children working (running or waiting on you) per parent and 6 in the app
  (question 7); past that the tool returns "limit reached" and the box says why.
- **Same folder.** Parent and child share one working tree and can step on each other's files. First build:
  same folder; a brief can ask the child to make its own worktree (question 6).
- **No chat possible** (not Windows, sessions shown as terminals, a non-Claude profile): spawning is
  refused there, with the reason, rather than falling back to a terminal.
- **Tool list and cache.** The `vantage` tool is the same in every Vantage chat, so a fork can reuse the
  parent's cached prompt. But Vantage chats now have one tool more than the same session in VS Code or the
  CLI, so each move between them misses the prompt cache once.
- **App quits.** Chats end with the app (Job Object), children included. Links are kept.

## How to test it

- **Probe** (agent host, real CLI, haiku, a new case beside p12-p14): the `vantage` tool with `alwaysLoad`
  and `allowedTools` is seen and called, with no permission card, in `auto`, `default`, `acceptEdits` and
  `plan` modes (if `plan` blocks it, spawning is off in plan mode); whether an interrupt reaches the
  handler as an abort; `resume` + `forkSession` with a chosen `sessionId`; for the follow-up, a `'later'`
  message with a `peer` origin reaches an idle and a busy session, and what Stop does to it.
- **Agent host unit tests** (vitest, `test/fake.ts`): `spawn` and `spawned`; a channel close withdraws the
  card; `open` with `forkFrom` passes `resume`, `forkSession` and `sessionId`.
- **Rust** (`cargo test`): the new event and command round-trip; a pending spawn card is re-served after a
  reload; Start then a crossing withdrawal reports started once; a reopen after idle does not fork again.
- **Store tests** (vitest, `testkit.ts`): the child's tab lands after the parent's and `selectedTab` and
  focus do not change; with no parent tab it lands at the end of the focused group; two spawns in one
  message start two sessions; refusals (child's agent, limits, no chat); an owner fork waits for the turn
  to end; the link survives a restart and a session id change; the child's title is the given one.
- **A view test** for the spawn card, the parent's card and the "Spawned from" line.
- **Hidden-desktop GUI test** of the test build, then O17b's owner smoke: spawn one session mid-conversation
  and come back to the parent.

## Open questions for the owner

1. **Who can spawn?** Recommend: both you and the agent; the agent only after you press Start on its card.
2. **What is the new session told?** Recommend: when you spawn, a copy of the conversation so far plus your
   line (a fork: it knows what the parent knew, but starts with a full context, which costs more), or fresh
   if you switch it; when the agent spawns, a fresh session with the agent's brief.
3. **Does the new tab come to the front?** Recommend: no. It opens next to the parent's tab; **Go to it** on
   the card, or `Ctrl+Tab`, takes you there.
4. **What comes back, and when?** (follow-up node) Recommend: an agent-spawned session reports when it says
   it is done, and that wakes the parent without asking you; anything else only when you press **Send to
   parent**, and it waits for your next message there. The alternative: every report waits for you to send
   it on, which is safer against a child misled by what it read, and costs your attention.
5. **Does the parent count as still working while a child it spawned runs (O20)?** Recommend: no, for now;
   the parent's card shows the children's status.
6. **Same folder or a separate worktree for the child?** Recommend: same folder now; a worktree option later.
7. **Limits.** Recommend: 3 children working per parent, 6 in the app; a child's agent cannot spawn, though
   you can spawn from a child's tab.
8. **Terminal (non-chat) sessions.** Recommend: not in the first build. The CLI can fork into a new terminal
   (`--resume <id> --fork-session`), so your spawn could come to terminals later; the agent's tool needs the
   chat view.

## Design Critique Log

Three independent reviewers, each reading the code, the SDK types and the revision before theirs.

### Critique Round 1

Ten findings, all addressed. The agent's spawn could run with no card (new chats default to `auto`, where a
classifier decides for MCP tools): the card is now the tool's own, the tool sits in `allowedTools`. Tab
placement did not match `addTab` and `#openStarted`: a new `addTabAfter` step and a unique start `tag`. A
`toolUseId` the handler cannot see: dropped; the host makes the `requestId`, Rust keeps pending spawns like
cards. Reports as plain owner messages, cancellable by Stop, and opening an unprompted dialog: `peer` origin,
put back on Stop, held instead of asking. `shouldQuery:false` notes: replaced by holding the text for the
owner's next send. Fork APIs mixed and interface changes missing: listed. O20 hold clashing with the idle
close and "first reply" being arbitrary: no hold for now; reports by an explicit tool call. O21 seed and
"Start later": left to O21. Tool search hiding the tool and the `/` menu kind: `alwaysLoad`, a new menu kind.
Scope and undefined terms: a "Words used here" section and a first cut.

### Critique Round 2

Ten findings, all addressed. Two cards per spawn in `default` mode: the tool is in `allowedTools`, the probe
checks all four modes for exactly one card. "Ended" undefined for a chat child: reports are the child's own
call; "working" defined. No working timeout or cancel path: withdrawal on close and abort, late Start
ignored. The `peer` origin lacked `from`/`fromMode`, and reports could steer the parent: fields added, the
trust question put to the owner. Which tool a child gets was not stored: the same tools in every chat, and
the store refuses a child's spawn. `spawn` does not generalise `pickUp`, and O21 should not be designed here:
both corrected. A parent with no open tab: placement and card routing given. Untested fork cuts and agent
forks: agents spawn fresh only. Prompt-cache cost misread: same tools everywhere, the VS Code cost admitted.
Scope: reports moved to a follow-up node; title not taken from the brief.

### Critique Round 3

Eight findings, all addressed. The store plan contradicted itself (`#startOnce` always calls `#openStarted`,
and a host `fork` command had no channel or reply): forks now open through `open` with `forkFrom`
(`resume` + `forkSession` + the store's own id), and `#startSession` gets a placement option. The 9/11-minute
timers had no reason and raced with Start: removed; Start marks the card accepted. Links in `sessionStorage`
would be lost at quit: kept under `config.ui.sessions` with their own rename. The work graph's `writes` do
not match: noted for the next refresh (this lane may not edit the graph). No guidance on when the agent
should use the tool: its description is now in the spec. The fork cut point came from the wrong source: an
owner fork waits for the turn to end, so no cut is needed. Parent id in the brief and O21-only fields:
removed. Edge cases: an empty group, the terminal fallback for refused chats, when limits are checked; the
macOS chord dropped.
