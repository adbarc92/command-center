---
type: spec
status: built
updated: 2026-12-06
---

# Steering a running agent: how a message sent mid-turn reaches it — design

**Date:** 2026-12-06 · **Status:** built (O13c in PR #155, O13d in PR #170 and PR #171; "Send now" deferred)
· **Roadmap:** O13 (work-graph node O13b; O13c builds it) · **Inputs:** the O13a probe (PR #113, research
finding 1 in [`2026-12-05-project-mode-orchestration-design.md`](2026-12-05-project-mode-orchestration-design.md)),
the chat view design [`2026-12-03-chat-view-adapters-design.md`](2026-12-03-chat-view-adapters-design.md),
and the type definitions of the pinned Agent SDK 0.3.336 (`agent-host/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`).

## What the probe changed

O13's premise was "Claude Code only queues". On the pinned SDK that is not so, and the chat view already
steers without knowing it:

- `channel.ts` sends every message with no `priority`. Such a message behaves as `'next'` does: it is read
  **in the same turn, after the running tool call finishes** (probe p01 with no priority, p12 with `'next'`).
  The composer's hint already says "Claude will read this after its current step".
- What is missing is the choice. The owner cannot hold a message for the end of the turn (`'later'`), cannot
  make the agent read it while a long command runs, cannot see whether a message has been read, and cannot
  take back one unread message without stopping everything (Esc).

So O13 needs no second harness (O14). It needs three ways to send, a visible state per message, and
per-message cancel, all on primitives the SDK has.

## What the owner sees

While the agent is idle, nothing changes: Enter (and either chord below) sends, and the message starts a turn.

While the agent works, the composer offers three ways to send. Proposed keys (open question 3; Cmd for
Ctrl on macOS, as in `keys.ts`):

| Way | Key | What happens | SDK |
|---|---|---|---|
| **Steer** | Enter | Read after the current step: once the running tool call ends, in the same turn. Today's behaviour. | `priority: 'next'` |
| **Queue** | Ctrl+Enter | Waits until the agent has finished the turn and written its reply, then runs. Changes nothing about the current work. | `priority: 'later'` |
| **Send now** | Ctrl+Shift+Enter | Read within seconds. A long command is moved to the background: it **keeps running and can still change files**. | see Mechanism 2 |
| **Stop** | Esc | As today: the turn is interrupted, a running command is killed, and every unread message comes back to the composer. | `interrupt({cancelQueued:true})` |

The hint under the composer names the three keys while the agent works, in one line.

Each message sent while the agent works shows in the conversation at once, as now, with a small tag:

- **Steer · waiting for <tool> to finish** (or "for Claude's next step" when no tool runs) until the agent
  reads it; then the tag goes and the line takes its
  place inside the running turn. Unread lines of any kind stay outside the turn, below it, so none looks read
  before it is (today `turns.ts` puts every `queued` line inside the open turn at once).
- **Queued · runs after this turn.** Queued lines sit together under the running turn, in send order. Several
  may run together as one turn (the probe has not settled this; see Tests).
- **Sent now** until read. Work moved to the background shows in the task list as running, with a Stop on
  it; when it ends, the agent is told and may go on by itself.

**Cancel one message:** each unread line (steer, queued or sent now) has a ×. The text returns to the composer
when the CLI confirms the cancel; if the agent read it first, the line says "Already read" and stays.
Cancelling a sent-now message does not bring moved work back to the foreground; it keeps running.
**Upgrade a steer:** a steer waiting on a long tool call offers "Send now" on its line (Mechanism 4).

**Esc** stops the turn and unread messages, not work already moved to the background; that has its own Stop
in the task list.

## Mechanism

UI (`cockpit/ui/src/lib/sessions/`) → Rust (`src-tauri/src/agent_host/`) → helper (`agent-host/src/`) → SDK.

1. **Send carries a delivery.** `chat_send(channelId, uuid, text, delivery)` with `delivery` one of
   `steer | queue | now`; `ChatChannel.send` takes it from the key. Rust passes it on in
   `HostCommand::Send`; `protocol.ts` gains `delivery` on `send`. `Channel.send` maps steer to
   `priority: 'next'` and queue to `'later'`. While the channel is idle the UI sends `steer`.
   **Every typed message carries `origin: {kind:'human'}`**: the SDK's type notes say a host wrapping keyboard
   input must stamp it (`SDKMessageOrigin`), and the probe showed `'now'` without it waits for the tool.
2. **Send now has two candidate mechanisms; a probe picks one** (open question 2).
   - **A: `priority: 'now'` + human origin.** Probed for shell work: the command moved to the background
     within 2.5-3.5 s, the turn **ended without its own reply**, the agent answered the message, and when the
     command ended a notification started one more turn. Not probed for subagents or MCP tools; the `priority`
     field has no doc comment in the `.d.ts`, so their handling is unconfirmed.
   - **B: the message with `'next'`, then `q.backgroundTasks(toolUseId)`.** `backgroundTasks` is public and
     typed (`sdk.d.ts`, Query): it moves a running shell command or subagent (not an MCP call) to the
     background, the blocked tool call returns at once, and "the turn continues". The order matters: send the
     steer first and wait for its `queued` frame, so it is in the queue when the tool returns; then
     background each call of the current step by its id (with no id, every foreground task moves, parallel
     subagents included). It throws when background tasks are turned off: the line then says "Can't send
     now" and stays a steer. It returns `false` when the id matches no foreground task (the call has just
     ended, or is an MCP call): the line stays a steer, with nothing more to say. The turn keeps its reply.
     Not probed.
   - *Recommend B if the probe confirms it:* the turn is not cut short and nothing new must be drawn for a
     missing reply. If B is chosen, a running MCP call still holds the steer; the line says so.
3. **Per-message state comes from the CLI.** The stream carries `command_lifecycle` frames per sent uuid:
   `queued`, `started`, `completed`, `cancelled` (in `samples/p01-queue-interrupt.ndjson`); `convert.rs`
   drops them today and must pass them on. Rust keeps, per
   channel, each sent uuid with its text and state, and emits `ChatEvent::Delivery {uuid, state}`. A uuid
   listed in a turn's `result` (`user_message_uuids`) counts as `completed` even if no frame said so. Entries
   are dropped once final and when the channel closes. The unread ones go into `ChatSnapshot`, and
   `ChatEvent::Requeue` carries their texts, so a reload loses neither (today the texts live only in the
   UI's `#sent`). A steer read mid-turn also lands in the transcript as a
   `queued_command` attachment whose `source_uuid` is the sent uuid; the existing dedupe keys handle it.
4. **Cancel one message.** New `HostCommand::Cancel {channelId, uuid}`; the helper calls
   `q.cancelAsyncMessage(uuid)`, which exists on the Query at runtime but not in the `.d.ts` (cast it, as
   `interrupt({cancelQueued})` is cast today). **The returned boolean is only a hint**: per the SDK notes it is
   `false` also when the message is still held back (it is cancelled later) and when the uuid stands for a
   batch already merged into one turn (the whole batch is dropped). So: **a `cancelled` frame for one of our
   uuids with no `started` before it requeues its text**, once per uuid, whatever path cancelled it (this
   cancel, Esc's `cancelled` list, a batch drop). A uuid that has `started` is read: a later `cancelled`
   (Esc sends one for the prompt of the interrupted turn, p01) changes nothing, and the line says "Already
   read". (`updateQueuedMessage` also exists at runtime, untyped; not used without a probe.)
   **Upgrading a waiting steer to Send now** depends on the choice in point 2. Under B the steer is already
   the queued `'next'` message, so the upgrade only calls `backgroundTasks` on the step's calls; nothing is
   cancelled or resent. Under A, Rust marks the uuid "upgrading" (so its `cancelled` frame does not requeue
   the text), cancels it, waits for `cancelled`, then sends the same text with `'now'` under a **new** uuid;
   if `started` comes instead, nothing is resent and the line says "Already read".
5. **Status stays `running` while a message of ours is unfinished or work runs in the background.** Today
   `running` ends at each turn's `result`, so between two turns the composer would think the agent idle, and
   after Send now an idle close (20 minutes, `IDLE_CLOSE_MS`) could kill the moved work and lose its
   notification. Rust keeps the channel busy while any sent uuid is not yet `completed` or `cancelled`, and,
   for the idle close only, while background tasks run. That needs `background_tasks_changed`, which
   `convert.rs` drops today (it passes only `task_*`); the set is reset when the process restarts. A turn
   that starts with no send already sets `running` on its first message.
6. **Unread messages come back when the session ends.** Today only messages held before `system/init` are
   requeued when a channel ends. Extend `requeue_held` to every sent uuid not yet `started` when the channel
   closes or the helper dies.
7. **Esc is unchanged:** `interrupt({cancelQueued:true})`; its `cancelled` uuids come back as `Requeue`,
   under the once-per-uuid rule of point 4.

**What replaces the refuted primitive.** `'now'` without an origin does not interrupt (probe). It is replaced
by Send now (Mechanism 2, with the human origin) when the work should go on, and by Esc then send when the
work should be killed. No separate "interrupt and resume" is needed.

Out of scope: `shouldQuery:false` and `forkSession` (side questions and the orchestrator, O14 and project
mode). If O13c uses `shouldQuery:false`, the CLI's bare `result` frame for it must not end a turn.

## Edge cases

| Case | Steer (`next`) | Queue (`later`) | Send now |
|---|---|---|---|
| **Tool call in flight** (a long build) | Waits for it, possibly minutes; the tag names the tool, and the line offers "Send now". The SDK notes say a WebFetch or WebSearch call can step aside for a sent message (`detachedToolCall` on `tool_use_result`; **not probed** for which priorities); its result then comes in a later turn, so show the call as still running, not failed. | Waits for the end of the turn. | Shell work moves to the background and keeps running. |
| **Subagents running** | Waits for the whole Agent call. | Waits. | B moves the subagent aside (typed); A unprobed. A message reaches only the main agent, never the subagent. |
| **Permission card open** | The step has not finished: the message waits behind the owner's answer (**not probed**). The steer for that call is the card's Deny with a note, which the agent reads as the reason (`chat/answers.ts` already sends it). | Waits. | **Not probed.** |
| **Several unread messages** | Steers read at one step may arrive merged (**not probed** mid-turn; `batchedKeys` covers merged lines after an interrupt). | May run merged as one turn (p01 saw two waiting messages start together). | As steer. |
| **Esc with unread messages** | All come back to the composer, joined. | Same. | Same; background work keeps running until stopped in the task list. |
| **Session ends** (crash, close) | Unread messages come back to the composer (Mechanism 6). | Same. | Background work ends with the process; the task list says so. |
| **Page reload** | Lines and texts come back from the snapshot (Mechanism 3). | Same. | Same. |
| **Agent finishes before the message is read** | It starts a turn of its own, as today. | Same. | Same. |

## Tests

Before building, a short probe (extends `agent-host/src/probe/`, same scratch setup as `p12`), each case
recorded as a sample in `agent-host/samples/` so the tests below replay real frames:

- `origin:{kind:'human'}` on `next` and `later`, mid-turn and to an idle session: same behaviour as without it.
- Two and three `'later'` messages during one turn: separate turns or one merged turn.
- Two `'next'` messages read at one step: merged or separate.
- Send now, A and B, while shell work, a subagent and an MCP tool run; for A, the cut-short turn's `result`;
  for B, that a steer queued before `backgroundTasks(toolUseId)` is read when the tool returns.
- `next` and Send now while a permission card is pending.
- `cancelAsyncMessage` on an unread `later`, on a `next` already read, and on the representative of a merged
  batch; record the boolean and the lifecycle frames of each.

Then, in O13c:

- **Helper** (`npm test` in `agent-host`): `send` maps each delivery to its priority and always sets the human
  origin; `cancel` calls `cancelAsyncMessage` and reports its answer; Send now does what the probe chose.
- **Rust** (`cargo test`): `Delivery` follows recorded lifecycle frames; a `cancelled` frame requeues even
  when the boolean was `false`, but not after `started` (Esc on p01's sample returns no read prompt); one
  requeue per uuid when a frame and Esc's list both name it; an upgrade under A resends only after
  `cancelled`, under a new uuid, and does not also requeue the text (under B it only backgrounds); `running` holds between two turns and ends at a `result` listing our uuids; no idle close while
  background work runs; unread uuids requeue on close and helper death; snapshot and `Requeue` carry texts.
- **UI** (`npx vitest run`): each key picks its delivery; unread lines stay outside the turn; tags follow
  `Delivery`; × returns the text; "Already read" keeps the line; a reload keeps queued lines and their texts.
- **Hidden-desktop run** of the test build: during a `ping -n 30`, send one of each, cancel a queued one, then
  Esc with one unread; check the conversation and the composer.
- **Owner smoke:** steer and queue in a real session.

## Open questions for the owner (recommendations, not decisions)

1. **What Enter does while the agent works.** Steer (today's behaviour) or queue. *Recommend steer:* the owner
   asked for steering over queueing ("a Copilot 'steering'-type manner rather than queuing messages").
2. **Send now: offer it, and which kind.** It leaves moved work running, seen only in the task list.
   *Recommend offering it* behind a deliberate key and on a waiting steer's line, never as the default, and
   *mechanism B* (the turn keeps its reply) if the probe confirms it; else A.
3. **Keys.** Ctrl+Enter queue, Ctrl+Shift+Enter send now, or a small menu on the send button.
   *Recommend the keys, plus the menu so they can be found.*
4. **A message sent while a card is open.** Let it wait behind the answer, or treat it as "Deny, and tell
   Claude this". *Recommend wait,* and keep Deny with a note on the card, as the CLI does: denying by typing
   in the composer would surprise.
5. **What Esc stops.** The turn and every unread message (today), or the turn only, leaving queued messages to
   run. *Recommend the first, as today:* stop means stop, and the texts are not lost.

Not covered here: steering a project-mode node. The same ways apply to a node that runs as its own session;
a subagent cannot be steered.

## Design Critique Log

### Critique Round 1

Independent reviewer, checked against `sdk.d.ts`, `sdk.mjs`, the probe and the code. Blocking: (1) a `false`
from `cancelAsyncMessage` can mean "held" or "whole merged batch dropped", so requeue-on-`true` would lose
texts → requeue on the `cancelled` lifecycle frame, boolean only a hint; (2) "each queued message runs as
its own turn" was unsupported (p01 saw two start together) → now "may run merged", probe case added;
(3) after Send now an idle close could kill background work → idle close waits for background tasks;
(4) the steer upgrade could double-send → resend only after `cancelled`, under a new uuid. Advisory, taken:
`backgroundTasks()` as a typed alternative to `'now'` (now mechanism B, recommended if probed); claims of
"documented" subagent/MCP handling and of "no priority means next" restated to their actual evidence; status
rule keyed on "not yet completed or cancelled"; per-uuid texts in the snapshot so a reload keeps them; Esc
does not stop background work (Stop in the task list); × on sent-now lines; table shortened for the owner.

### Critique Round 2

Fresh reviewer. Blocking: (1) Esc sends a `cancelled` frame for the prompt of the interrupted turn, which was
already read, so "requeue on any `cancelled`" would return read text → requeue only with no `started`
before it, once per uuid; (2) in B, a steer pushed after `backgroundTasks()` can miss the drain → send the
steer first, wait for `queued`, then background; (3) `backgroundTasks()` with no id moves every task and
throws when background tasks are off → pass the `toolUseId`, show "Can't send now" on the throw;
(4) `turns.ts` would show unread lines inside the turn as if read → unread lines stay outside the turn.
Advisory, taken: a `result`'s `user_message_uuids` also completes uuids so status cannot stick; `Requeue`
carries texts so a reload keeps them; one requeue per uuid as a Rust test; `background_tasks_changed` is
dropped by `convert.rs` today (said so); Cmd on macOS; chords send normally when idle; the project-mode
question cut to one line.

### Critique Round 3

Fresh reviewer, also looking for contradictions between sections. Blocking: (1) the steer upgrade would both
requeue the text (its own `cancelled` frame) and resend it → under A the uuid is marked "upgrading" and not
requeued; (2) under B a waiting steer is already the queued `'next'` message, so cancel-and-resend is wrong
there → under B the upgrade only calls `backgroundTasks`. Advisory, taken: `backgroundTasks` returning `false`
leaves a plain steer; every call of the step is backgrounded, not one; tag wording when no tool runs; open
question 5's recommendation made unambiguous; cancelling a sent-now message does not bring work back; probe
the human origin on idle sends too; the WebFetch/WebSearch step-aside marked not probed; `convert.rs` drops
`command_lifecycle` today (said so). The reviewer judged the doc ready for the owner once (1) and (2) were
fixed.
