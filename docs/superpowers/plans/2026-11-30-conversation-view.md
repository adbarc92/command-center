# Conversation view implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox
> (`- [ ]`) syntax. An implementer takes one task, in the worktree they are given, and no other files than
> those listed. Read the spec first.

**Goal:** Read and answer a session in the app: its turn with the summary first, commands folded, agents beside.

**Architecture:** Rust gives the transcript lines what grouping needs and reads subagents; `turns.ts` (pure)
groups them; a conversation view renders the groups in the slot that terminals and transcripts already share;
the terminal stays mounted under it at its own size. The look changes existing tokens.

**Tech stack:** Tauri 2, Rust, Svelte 5 runes, TypeScript, vitest with testing-library, xterm.js 6.

**Spec:** `docs/superpowers/specs/2026-11-30-conversation-view-design.md`

## Global constraints

- A reply can never answer an approval by accident. A terminal is never resized by a switch of view.
- The view never says a turn is finished when it is not. Transcript formats are undocumented: anything
  missing, odd or huge leaves the rest working.
- All transcript text is untrusted: prose only through `markdownRenderer`, everything else as text nodes.
- Rust: validated ids, no links followed, bounded reads and replies, blocking pool, as `sessions.rs` does now.
- Test first; each new test seen to fail. `npm run check`, `npx vitest run`, `cargo fmt/clippy -D warnings/test`.
- WCAG AA contrast in dark and light. Windows, macOS and Linux. No new dependencies.
- Invented names in tests and mocks. No private names, paths or attribution lines. Match the house style:
  short comments in plain words, two-space indent, 120 columns.

## Interface (Task 0, frozen: `src/lib/sessions/types.ts`, `api.ts`, `mock.ts`, `testkit.ts`)

```ts
export type UserLineKind = 'operator' | 'command' | 'shell' | 'compaction' | 'interruption' | 'notification' | 'other';
export type ToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'question' | 'other';
export interface ToolQuestion { text: string; choices: string[] }
export type TranscriptBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_use'; id: string | null; name: string; inputPreview: string; tool: ToolKind; target: string | null; questions: ToolQuestion[] }
  | { kind: 'tool_result'; toolUseId: string | null; preview: string; isError: boolean };
// TranscriptEntry gains:
//   stopReason: string | null;     assistant lines, as written
//   userKind: UserLineKind | null; role user or system lines
//   apiError: boolean;             a line the agent wrote in place of an answer
export interface SessionAgent {
  id: string; parentId: string | null; toolUseId: string | null;
  type: string | null; description: string | null;
  startedMs: number | null; lastMs: number | null;
  /** Null: cannot be told. */
  finished: boolean | null;
  report: string | null; reportCut: boolean;
}
// SessionsApi: sessionAgents(storeKey: string, id: string): Promise<SessionAgent[]>
// Command: session_agents { storeKey, id } -> SessionAgent[]
// session_transcript: unchanged arguments; with no maxEntries it reads back to the last operator line, up to the hard limits.
```

`turns.ts` (Task 2 produces, Task 3 consumes):

```ts
export type Ending = 'finished' | 'interrupted' | 'cut' | 'refused' | 'failed' | null; // null: still going
export interface ToolCall { id: string | null; name: string; tool: ToolKind; target: string | null; input: string; result: string | null; isError: boolean; questions: ToolQuestion[] }
export type TurnItem =
  | { kind: 'prose'; key: string; text: string }
  | { kind: 'work'; key: string; label: string; failed: number; calls: ToolCall[] }
  | { kind: 'said'; key: string; text: string }                    // sent while it was busy, / and ! commands
  | { kind: 'note'; key: string; text: string; agentId: string | null }; // an agent ended, compaction
export interface Turn { key: string; said: { key: string; text: string; atMs: number | null } | null; items: TurnItem[]; ending: Ending; summary: { key: string; text: string } | null; startCut: boolean }
export function groupTurns(entries: readonly TranscriptEntry[], agents?: readonly SessionAgent[]): Turn[]
export function workLabel(calls: readonly ToolCall[]): string // "Ran 2 commands, read 3 files, started 1 agent"
export function agentsOf(turn: Turn, agents: readonly SessionAgent[]): SessionAgent[] // newest first, nested after their parent
```

Store (Task 4 produces, Tasks 3, 5, 6 consume): `viewOf(key: string): 'conversation' | 'terminal'`,
`canConverse(key: string): boolean`, `setView(key: string, view, opts?: ByPointer): void`,
`offersConversation(key: string): boolean`, and `write(...)` returns `boolean` (false: not sent).
Commands `toggleView` (Ctrl+Shift+T, Cmd+Shift+T) and `reply` (Ctrl+Shift+M, Cmd+Shift+M).

## Review focus

1. A transcript mid-write (half a last line, a tool call without its result): the turn is shown as going on.
2. A turn that ended, then went on because a background agent finished: one summary, the newer.
3. The agent starts asking while the operator is typing a reply: nothing is sent, the draft stays.
4. A session with thousands of entries or a 2 MB tool result: the view stays responsive and bounded.
5. The window is resized, split or themed while the terminal is covered: its size and colours are right on return.

## Tasks

### Task 1: the reader (Rust)
**Files:** `cockpit/ui/src-tauri/src/sessions.rs`, `src/lib.rs` (register), a new `src/agents.rs` if it helps.
- [ ] Tests on literal lines for each `userKind` (recorded shapes with content replaced: look at real files under
  `~/.claude/projects`, copy none of their text), tool ids and kinds, targets (file name, first line of a command,
  pattern; 120 characters), questions (text and choices whole or absent, at most 10 questions of 10 choices), `stopReason`, `apiError`.
- [ ] Test: with no `maxEntries`, a long last turn is read back to its operator line; past the hard limits it stops.
- [ ] Tests for `session_agents`: meta present, missing, not JSON, `finished` true or absent; the report as last text or
  as a `SubagentHandback` call's text; nested; links, directories and odd names ignored; at most 200 agents, 64 KB a
  report (`reportCut`), tails only; a missing folder is an empty list.
- [ ] Implement; fmt, clippy, tests; commit.

### Task 2: grouping (`src/lib/sessions/turns.ts`, `turns.test.ts`)
- [ ] Tests: only `operator` lines start a turn; consecutive calls and results fold, across entries, until prose; results
  matched by id, or by order without one; labels in the order command, read, edit, search, web, agent, question, other with
  singular and plural; failed count; `end_turn` is finished with its prose as the summary; `max_tokens` cut, `refusal` refused,
  `apiError` failed, interruption interrupted, none with a summary; a later ending takes the summary and the older one
  becomes prose; a pending call means going on; a first turn without its operator line is `startCut`; thinking is left out;
  notes for compaction and agents; the five review-focus shapes 1, 2 and 4 (10,000 entries in under 200 ms).
- [ ] Implement; commit.

### Task 3: the conversation (`Conversation.svelte`, `TurnView.svelte`, `WorkFold.svelte`, `AgentsPanel.svelte`, `WaitingCard.svelte`, tests)
Replaces `Transcript.svelte` for past sessions and keeps what its tests demand (bounds, place kept, links, text safety).
- [ ] Tests by what is on screen: the last turn open and earlier ones one line each; the summary in its card; folds closed and
  opening with keyboard and mouse; a failed command said on the closed fold; agents panel absent without agents, else newest
  first, opening a report; "2 agents still working" on a summary; an ending that is not finished says how; opens with the top
  of the summary in sight, and never moves while the operator has scrolled; a waiting card only from the live record
  (`standing`/live status `waiting`), with the question and choices; markdown through the renderer only.
- [ ] Props: `{ store, summary, pty: PtyInfo | null, error, place }`. Commit.

### Task 4: hosted sessions (`store.svelte.ts`, `views/Sessions.svelte`, `TerminalPane.svelte`, `ContextStrip.svelte`, `keys.ts`, tests)
- [ ] Tests: what is shown by default (new: terminal, then an offer after the first ended turn; resumed and re-attached: conversation
  when it has one; plain terminals and unreadable sources: terminal); the choice kept per session and over a restart; never a
  switch by itself while the terminal has the keyboard; switching resizes nothing (count `fit`s that change size and `ptyResize`
  calls: none) and a new session starts at its true size; a real resize while covered applies once; theme change while covered;
  by keyboard to the terminal of a session that waits holds its keys also when it was in front, by pointer not; ended processes
  keep Resume and Close; focus lands on the conversation; `write` says when it did not send.
- [ ] Implement with the terminal laid out but covered (`visibility: hidden`, `inert`), not `display: none`, while its tab is in front. Commit.

### Task 5: the look (`app.css`, `Sidebar`, `LiveSections`, `ExplorerLiveRow`, `ExplorerFolders`, `SessionRow`, `ContextStrip`, `Seam`, `TabStrip`, status bar, `AppearanceSettings`, `preferences.svelte.ts`)
- [ ] Text 15 px, the mockup's calm: one accent, amber for the operator's turn and countdown, rounded controls, few lines. Head is a
  fixed height: tabs, then title line (title; folder and branch; time left of its lifetime; context; cost), then the line.
- [ ] `Comfortable` (default) and `Compact` in Appearance, saved; tests. The terminal has its own size token, unchanged by either.
- [ ] Contrast tests on tokens in both themes (AA); existing tests kept or changed with the reason in the commit. Folder names are not cut
  where there is room. Screens at 980, 1440 and 2560 in both themes, looked at. Commit.

### Task 6: the reply box (`ReplyBox.svelte`, `reply.ts`, tests), after the experiment
- [ ] Experiment, recorded in the spec: a real agent in a scratch folder, default permission mode, at an approval, a question, a menu, a
  trust prompt and while busy: what a bracketed paste alone does, and what the live record says. If a paste can choose anything,
  or such a prompt is reported idle or busy, restrict as the spec says.
- [ ] Tests for every rule under "The reply box" in the spec and review focus 3. Implement; commit.

### Task 7: together
- [ ] Merge; whole suites; an independent whole-branch review; fix; packaged build; a script drives a real agent session through
  conversation, folds, agents, switch, reply and approval; screens looked at; documents; draft pull request; the trial copy replaced.
