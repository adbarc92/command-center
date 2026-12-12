---
type: spec
status: built
updated: 2026-11-30
---

# Conversation view and a softer look: design

**Status:** built on 2026-11-30 at the owner's word ("build A+ before the trial"). Roadmap O7 and part of D.
**Marks:** *(owner)* is the owner's decision; *(call)* is the author's, open to correction.

## Intent

When a session's turn comes back to the operator, everything needed to answer it is at hand. Today the
agent's remarks between commands scroll away among tool output, and the app reads as businesslike. It
should be easy to use and nice to look at. *(owner)*

## Goals

1. The closing summary of a turn is the most prominent thing on screen. *(owner)*
2. What the agent wrote between commands stays readable; commands are folded and can be expanded. *(owner)*
3. Subagents' reports are visible beside the conversation. *(owner)*
4. Kept from the Workbench design: the lines and the countdown, cost and context, project information. *(owner)*
5. Calm and comfortable: larger text, space, few boxes. Reference points for feel, not to copy: Claude Code
   desktop and Antigravity. *(owner)*

**Not in this work:** metrics and benchmarks (O8), model providers (O9), the inbox of cards, answering
approvals outside the terminal, worktrees, a chat front end for agents without a transcript source.

**It would be a failure if** a reply could answer an approval by accident; if a terminal changed size
because of the view; if the view said a turn was finished when it was not; or if detail the operator used in
Workbench became unreachable.

## What exists

- `session_transcript` gives the last main-chain entries, read backwards in bounded windows. Entries carry
  no stop reason, and lines marked as a sidechain are left out (`src-tauri/src/sessions.rs`).
- `Transcript.svelte` shows past sessions only, with tool input as raw JSON. A hosted session shows its
  terminal only.
- A session's subagents are in `<session>/subagents/agent-<id>.jsonl`, each with a `.meta.json` that has a
  type, a description and the id of the tool call that started it. In files seen on 2026-11-30 a finished
  agent's has `"finished": true`, and one that was cut off has no such field. Some agents end with a
  `SubagentHandback` tool call, and others with plain text. All of this is undocumented, so anything missing
  or odd must leave the view working without it.
- The live record says busy, idle, waiting or unknown (`LiveStatus`). Writes to a terminal go through
  `store.write`, which applies the approval guard and keeps their order.

## Approaches considered

| | What | Trade-off |
|---|---|---|
| **A. Conversation is the surface** *(owner's choice)* | Read and reply in the app; the terminal is one key away | A reply must be turned into terminal input safely |
| B. Inbox of cards | Answer from summaries without opening | Includes A; largest. Can follow later |
| C. Softer Workbench | Summary above the terminal | Smallest, but the terminal stays the centre |

## The screen

```
┌ sessions ────────┬ Fix flaky reconnect test ─────── Show terminal ┬ Agents ───────────┐
│ Your turn        │ atlas-api · fix/ws-reconnect                   │ Review the change │
│ ● Fix flaky …    │ 44m left of 1 h · 108k context · $6.27         │   The fix is right│
│   ▬▬▬▬▬▬▬──      │ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬─────────                    │ Look for others   │
│ ● Migrate …      │                           ╭ your message ╮     │   One more test … │
│   ▬──            │ I'll reproduce it first …                      │ Full suite        │
│ Working          │ › Ran 2 commands, read 3 files                 │   working, 3 min  │
│ ○ Rate limiting  │ Found it. The wait is sometimes …              │                   │
│ Folders          │ ╔══════════════════════════════════╗           │                   │
│   atlas-api      │ ║ The reconnect test is fixed.     ║           │                   │
│   billing        │ ║ … summary, largest text …        ║           │                   │
│                  │ ╚══════════════════════════════════╝           │                   │
│                  │ [ Reply to the agent               ] [Send]    │                   │
└──────────────────┴────────────────────────────────────────────────┴───────────────────┘
```

**Session list.** As today (waiting first, then running, idle, folders), larger and quieter. Each live
session keeps its line and countdown, the reason it waits, and its folder. Order is the app's existing
urgency order. Folders keep their sessions, opened on demand. *(call)*

**Header.** Title; folder and branch; time left of the cache's lifetime, context and cost; the line. Model,
profile and the rest stay in Details. *(owner for the kinds of fact, call for the rest)*

**Conversation.**
- A turn starts at the operator's own message and ends at the next one. Text the harness injects does not
  start a turn; a subagent finishing shows as one quiet line that leads to its report. *(call)*
- All of the agent's prose is shown at reading size. Consecutive tool calls and results fold into one line
  that says what they were ("Ran 2 commands, read 3 files"). One that failed says so without opening.
- The **summary** is the prose of the last entry of a turn that the agent ended by itself (`end_turn`). It
  is the largest text, in the one raised card. A turn stopped by a length limit, a refusal, an API error or
  an interruption has no summary card: its last prose stays ordinary text under a line saying how it
  stopped. An agent that ends while its background agents still work has a summary that says how many; if
  it goes on, the newer ending becomes the summary and the older one ordinary prose.
- Where the **live record** says the agent waits, that place holds a card saying so, with a question's text
  and choices when the transcript has them whole, and one button: **Answer in terminal**. A guess ("May be
  waiting") shows a plain line and no card.
- Messages sent while the agent was busy, slash commands and `!` commands are shown where the transcript
  has them; only the operator's own prose starts a turn. Compaction is one quiet line.
- When it becomes the operator's turn, the view opens with the top of the summary in sight and, as far as
  it fits, the text before it. It never moves while the operator is reading.
- Earlier turns are shown as a single line each until opened. *(call)*

**Agents.** Reports of the current turn's subagents, newest first: description, state, and the first lines
of the report; opening one shows all of it. Earlier turns' agents are below, folded. With none, the panel is
not shown. In a narrow window it folds under the conversation. A state that cannot be told says nothing. *(call)*

**Terminal.** One key and one button switch between the conversation and the terminal, remembered per
session. Plain terminals, and agents whose sessions the app cannot read, always show the terminal. The
terminal keeps running, keeps its size while covered, and is never resized by the switch. *(call)*
- The terminal and the conversation fill the same rectangle of their group. The agents panel and the reply
  box are inside the conversation's part of it and cover nothing of the terminal's. Tabs, header and bottom
  bar always keep their space, so none of them changes that rectangle by coming or going. The terminal is
  laid out (not `display: none`) while covered, so a new session starts at its true size. Real changes of
  the window, a split or a divider apply to it at once, covered or not, once per change as today.
- It keeps its own text size: neither the new sizes nor Compact change it.

**Which of the two is shown.** A new session shows its terminal until its first turn has ended, and then
offers the conversation by a button; it never switches by itself while the terminal has the keyboard. A
resumed or re-attached session shows the conversation when it has one. A choice made by hand is kept per
session, also over a restart. When a hosted process has ended the conversation stays, with Resume and Close
in its header; the retained output stays under Show terminal. *(call)*

**Keyboard.** Arriving in a conversation puts the keyboard on the conversation (it scrolls), never in the
reply box. A key of its own, and a click, go to the box. There Enter sends, Shift+Enter starts a new line,
and Escape leaves it with the draft kept. An Enter that is held down from elsewhere never sends. *(call)*

**Tabs and the rest.** Tabs appear when more than one session is open, in
space that is always there. Splits, Next and Return, the
switcher and History keep their keys. The bottom bar stays, and
names Next and the counts only while something waits. *(call)*

**Look.** Text at 15 px, the summary at 16 to 20; one calm accent; amber only for the operator's turn and
the countdown; lines and boxes only where they separate or raise something; rounded controls. Dark and light
get equal care, and contrast meets WCAG AA. A **Compact** setting restores today's sizes. Existing design
tokens are changed, not duplicated. *(call)*

## The reply box

It is shown only for a session hosted here. **It sends only when the live record says *idle*.** While it says
*busy*, the box can be written in and says that it can be sent when the agent has finished. When it says
*waiting*, or nothing is known, **Answer in terminal** stands in its place, with the draft kept.

*Tried on 2026-11-30 with Claude Code 2.1.332 on Windows, in a pty, default permission mode:*

| At | Record | A bracketed paste alone | Enter after it would |
|---|---|---|---|
| an approval | waiting | is ignored (`1`, `2`, `y`, words) | choose the first answer, "Yes" |
| a question | waiting | goes into its free-text answer | answer |
| a menu (`/model`) | waiting | is ignored | choose |
| the trust prompt | no record | is ignored | choose the default, "No, exit" |
| busy | busy | goes into the prompt | queue the message |
| idle | idle | goes into the prompt | send it |

So a paste is safe and Enter is not: a busy agent can ask at any moment, and an Enter meant for the prompt would
then approve. An idle one asks nothing until it is given something, except where a background agent's end sets it
going again; the second look in step 3 leaves that a window of milliseconds. Sending while busy is left out.

1. On Send the live record is read again; if it is not idle, nothing is sent and the draft stays.
2. The text goes as one bracketed paste through `store.write`, cleaned as pasted text is today.
3. The record is read once more; Enter is sent only if it is still idle and has been since before step 1.
   Otherwise the terminal is shown with the text in its prompt, and the box says so.
4. The approval guard: while keys are held, the box cannot be used and says so; a draft is never dropped.
   Going to the terminal by keyboard counts as an arrival, so it holds keys if the agent waits, also when the
   session was already in front; by pointer it does not. The overlay is shown over the terminal as today.
   The store's write must tell its caller when something was not sent.
5. A text that begins with `/` or `!` is not sent: the box says to use the terminal. Such input opens menus
   the conversation cannot show. *(call)*

Text already in the terminal's prompt cannot be seen by the app; the pasted text then joins it. Drafts survive switching
sessions and are not saved to disk. *(call)*

## Data

- `TranscriptEntry` gains the stop reason and the kind of a user line (operator, queued, command, `!`,
  compaction, interruption, notification, other), worked out in Rust where the raw line is. Tool uses and
  results gain their id, a kind and a short target; a question's text and choices come as their own bounded
  field, not from the cut preview. Fixtures are recorded from real files with the content replaced.
- A read goes back to the start of the last turn that the operator began, up to the present hard limits;
  past them the view says the turn's start is not shown and offers more. Earlier turns are read when opened.
  While an agent works it is read again at most every two seconds. *(call; was: only what was appended)*
- A new command lists a session's subagents: id, description, type, started, last activity, finished or
  not known, and the report. It is asked for again while a session in front works or the folder's time
  changes. An agent belongs to the turn of the call that started it, however late it ends; a nested one is
  shown under its parent. Same rules as transcripts: validated ids, no links followed, bounded reads and
  replies, errors that leave the rest working.
- The turn grouping is a pure module with tests, so it does not depend on the view.
- The view refreshes when the file changes, as transcripts do. Prose appears when the agent's entry is
  written, not letter by letter; while it works, a line says so and the terminal is one key away.

## Order of work

1. The reader's new fields, turn grouping and the subagent reader, with tests on recorded shapes. Test the
   paste and prompt questions with a real agent in a scratch folder.
2. Conversation view for past sessions (replaces the transcript view), with folded commands and summary.
3. The same for hosted sessions, with the terminal switch and the agents panel.
4. Header, list, tabs and the look, dark and light, with Compact.
5. The reply box.

Each step is usable on its own. All of it is one draft pull request after #100 merges. Size: large.

## How it is checked

Tests for the grouping, the reader (odd, missing and huge files), and every rule of the reply box, each
shown to fail without its code. The packaged app driven by a script with a real agent session in a scratch
folder, which is a first for this app. Screens looked at in dark and light at 980, 1440 and 2560 wide. Then
the owner uses it.

## Left to the builder

Component boundaries, exact sizes and colours within the rules above, animation, and the words on fold lines.
