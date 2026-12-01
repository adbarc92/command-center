// The turns of a conversation, grouped from transcript entries. Pure, and in one pass.
//
// The entries come from files whose format nobody promised, so every field may be missing, of
// another type or huge, whatever its type here says. Such a field counts as absent. A turn is
// never said to be finished on a guess: what cannot be told is still going.

import type { SessionAgent, ToolKind, ToolQuestion, TranscriptEntry } from './types';

export type Ending = 'finished' | 'interrupted' | 'cut' | 'refused' | 'failed' | null; // null: still going
export interface ToolCall {
  id: string | null;
  name: string;
  tool: ToolKind;
  target: string | null;
  input: string;
  /** Null: none yet. */
  result: string | null;
  isError: boolean;
  questions: ToolQuestion[];
}
export type TurnItem =
  | { kind: 'prose'; key: string; text: string }
  | { kind: 'work'; key: string; label: string; failed: number; calls: ToolCall[] }
  | { kind: 'said'; key: string; text: string } // sent while it was busy, / and ! commands
  | { kind: 'note'; key: string; text: string; agentId: string | null }; // an agent ended, compaction
export interface Turn {
  key: string;
  said: { key: string; text: string; atMs: number | null } | null;
  items: TurnItem[];
  ending: Ending;
  /** What the agent ended its turn with. It is not among the items. */
  summary: { key: string; text: string } | null;
  /** The operator's message that began it is not among the entries. */
  startCut: boolean;
}

type Prose = Extract<TurnItem, { kind: 'prose' }>;
type Work = Extract<TurnItem, { kind: 'work' }>;
interface Called {
  call: ToolCall;
  work: Work;
}

/** A turn being put together. */
interface Open {
  turn: Turn;
  /** The fold that a call joins, until something else is shown. */
  work: Work | null;
  /** Its calls, for results that have no id: oldest first, and from where to look. */
  withId: { list: Called[]; at: number };
  withoutId: { list: Called[]; at: number };
  /** The prose that is the summary if nothing follows. */
  closing: Prose[];
  /** The agent has a part in it. */
  answered: boolean;
}

/** Stands for entries that were not read, between two that were. Known by itself, and not by what is in it. */
export const GAP: TranscriptEntry = Object.freeze({ uuid: '', timestampMs: null, role: 'system', model: null, blocks: [] }) as TranscriptEntry;

const MAX_KEY_ID = 200;
const MAX_NOTE = 300;
/** How much of a notification is looked at. */
const NOTICE_HEAD = 4000;
const MAX_QUESTIONS = 10;
const MAX_CHOICES = 10;
/** The last moment that a date can hold. */
const MAX_DATE_MS = 8.64e15;

/** One pass over the entries, oldest first. `live`: some process runs the session, or may. */
export function groupTurns(entries: readonly TranscriptEntry[], agents: readonly SessionAgent[] = [], live = true): Turn[] {
  const opened: Open[] = [];
  const agentIdOf = agentFinder(agents);
  /** Calls by id, the newest last. An id may be there more than once. */
  const calls = new Map<string, Called[]>();
  const seen = new Map<string, number>();
  /** What comes next does not adjoin what there is. */
  let parted = false;

  for (const raw of listOf(entries)) {
    if (raw === GAP) {
      parted = opened.length > 0;
      calls.clear();
      continue;
    }
    const entry = fieldsOf(raw);
    const blocks = listOf(entry.blocks).map(fieldsOf);
    // Uuids may repeat or be missing, so each is numbered among its equals. The uuid comes last, so that
    // nothing in it can make one key look like another.
    const uuid = stringOf(entry.uuid).slice(0, MAX_KEY_ID);
    const count = seen.get(uuid) ?? 0;
    seen.set(uuid, count + 1);
    const key = (part: number | 'turn') => `${count}:${part}:${uuid}`;

    const start = (said: Turn['said']): Open => {
      // Where the first one begins changes from read to read, and it is the same turn all the same.
      const first = said === null && opened.length === 0;
      const turn: Turn = { key: first ? 'cut' : key('turn'), said, items: [], ending: null, summary: null, startCut: said === null };
      const open: Open = { turn, work: null, withId: { list: [], at: 0 }, withoutId: { list: [], at: 0 }, closing: [], answered: false };
      if (parted) opened.at(-1)!.turn.items.push({ kind: 'note', key: `gap:${turn.key}`, text: 'What came after this is not shown', agentId: null });
      parted = false;
      opened.push(open);
      return open;
    };
    const before = (): Open | undefined => (parted ? undefined : opened.at(-1));
    const current = (): Open => before() ?? start(null);
    const show = (item: Exclude<TurnItem, Work>) => {
      const open = current();
      open.work = null;
      open.turn.items.push(item);
    };

    if (entry.role === 'assistant') {
      const prose: Prose[] = [];
      let hasCall = false;
      for (const [i, block] of blocks.entries()) {
        const text = block.kind === 'text' ? stringOf(block.text) : '';
        const isCall = block.kind === 'tool_use';
        if (!isCall && block.kind !== 'thinking' && !text.trim()) continue;
        // Whatever the agent adds after an ending means that it went on.
        const last = before();
        if (last) end(last, null);
        if (isCall) {
          hasCall = true;
          const open = current();
          if (!open.work) {
            open.work = { kind: 'work', key: key(i), label: '', failed: 0, calls: [] };
            open.turn.items.push(open.work);
          }
          const call = callOf(block);
          const called = { call, work: open.work };
          open.work.calls.push(call);
          (call.id === null ? open.withoutId : open.withId).list.push(called);
          if (call.id !== null) {
            const same = calls.get(call.id);
            if (same) same.push(called);
            else calls.set(call.id, [called]);
          }
        } else if (text) {
          const item: Prose = { kind: 'prose', key: key(i), text };
          prose.push(item);
          show(item);
        }
      }
      if (prose.length > 0 || hasCall) current().answered = true;
      const ending = endingOf(entry, prose.length > 0, hasCall);
      if (ending) end(current(), ending, prose);
      continue;
    }

    let hasResults = false;
    const texts: string[] = [];
    for (const block of blocks) {
      if (block.kind === 'text' && stringOf(block.text).trim()) texts.push(stringOf(block.text));
      if (block.kind !== 'tool_result') continue;
      hasResults = true;
      const id = idOf(block.toolUseId);
      const called = id === null ? nextOf(before()) : newestOf(calls.get(id));
      if (!called) continue;
      called.call.result = stringOf(block.preview);
      called.call.isError = block.isError === true;
      if (called.call.isError) called.work.failed++;
    }

    const words = texts.join('\n\n');
    switch (entry.userKind) {
      case 'operator':
        if (words || !hasResults) start({ key: key(0), text: words, atMs: timeOf(entry.timestampMs) });
        break;
      case 'queued': {
        if (!words) break;
        // Delivered while the agent works; or after it has ended, when it goes on because of this.
        const last = before();
        if (last && last.turn.ending === null) show({ kind: 'said', key: key(0), text: words });
        else start({ key: key(0), text: words, atMs: timeOf(entry.timestampMs) });
        break;
      }
      case 'command':
      case 'shell': {
        const text = typedOf(words);
        if (!text) break;
        // A skill or a prompt of the operator's own: nothing else begins the turn.
        if (opened.length === 0) start({ key: key(0), text, atMs: timeOf(entry.timestampMs) });
        else show({ kind: 'said', key: key(0), text });
        break;
      }
      case 'compaction':
        show({ kind: 'note', key: key(0), text: 'The conversation was compacted', agentId: null });
        break;
      case 'notification':
        show({ kind: 'note', key: key(0), text: noticeOf(words), agentId: agentIdOf(words) });
        break;
      case 'interruption':
        end(current(), 'interrupted');
        break;
    }
  }

  // How far the agent has got: what is before that, it has gone on past.
  const answered = opened.findLastIndex((open) => open.answered);
  return opened.map((open, i) => close(open, i < answered || (!live && i < opened.length - 1)));
}

function end(open: Open, ending: Ending, prose: Prose[] = []) {
  open.turn.ending = ending;
  open.closing = ending === 'finished' ? prose : [];
}

/** How an entry of the agent's ends its turn, if it does. */
function endingOf(entry: Fields, hasProse: boolean, hasCall: boolean): Ending {
  if (entry.apiError === true) return 'failed';
  if (hasCall) return null;
  switch (entry.stopReason) {
    case 'end_turn':
      // The thinking of the last message is a line of its own, before that of the prose.
      return hasProse ? 'finished' : null;
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'cut';
    case 'refusal':
      return 'refused';
    default:
      return null;
  }
}

/** What is known only once everything has been read. `past`: what it left open will not go on. */
function close({ turn, closing }: Open, past: boolean): Turn {
  let pending = false;
  for (const item of turn.items) {
    if (item.kind !== 'work') continue;
    item.label = workLabel(item.calls);
    pending ||= item.calls.some(({ result }) => result === null);
  }
  if (pending && !(past && turn.ending === 'finished') && turn.ending !== 'interrupted' && turn.ending !== 'failed') turn.ending = null;
  if (turn.ending === 'finished') {
    const summed = new Set<TurnItem>(closing);
    turn.items = turn.items.filter((item) => !summed.has(item));
    turn.summary = { key: closing[0].key, text: closing.map(({ text }) => text).join('\n\n') };
  }
  return turn;
}

/** The call that a result without an id is for: the oldest open one, first of those that have no id either. */
function nextOf(open: Open | undefined): Called | undefined {
  if (!open) return undefined;
  for (const queue of [open.withoutId, open.withId]) {
    while (queue.at < queue.list.length) {
      const called = queue.list[queue.at++];
      if (called.call.result === null) return called;
    }
  }
  return undefined;
}

/** The newest call of one id that has no result. Those that have one are not looked at again. */
function newestOf(same: Called[] | undefined): Called | undefined {
  for (let called = same?.pop(); called; called = same?.pop()) {
    if (called.call.result === null) return called;
  }
  return undefined;
}

const LABELS: readonly (readonly [ToolKind, verb: string, one: string, many: string, now: string])[] = [
  ['command', 'ran', 'command', 'commands', 'running'],
  ['read', 'read', 'file', 'files', 'reading'],
  ['edit', 'edited', 'file', 'files', 'editing'],
  ['search', 'ran', 'search', 'searches', 'running'],
  ['web', 'opened', 'web page', 'web pages', 'opening'],
  ['agent', 'started', 'agent', 'agents', 'starting'],
  ['question', 'asked', 'question', 'questions', 'asking'],
  ['other', 'used', 'other tool', 'other tools', 'using'],
];

/** What a fold says while it is closed: "Ran 2 commands, read 3 files, started 1 agent". */
export function workLabel(calls: readonly ToolCall[]): string;
/** The same for a turn that may go on: `working` tells whether calls without a result are being made now. */
export function workLabel(calls: readonly ToolCall[], working: boolean): string;
export function workLabel(calls: readonly ToolCall[], working?: boolean): string {
  const done = new Map<ToolKind, number>();
  const open = new Map<ToolKind, number>();
  for (const { tool, result } of calls) {
    const counts = working !== undefined && result === null ? open : done;
    counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  const say = (counts: Map<ToolKind, number>, words: (verb: string, what: string, now: string, kind: ToolKind) => string) =>
    LABELS.flatMap(([kind, verb, one, many, now]) => {
      const count = counts.get(kind);
      return count ? words(verb, `${count} ${count === 1 ? one : many}`, now, kind) : [];
    });
  const label = [
    ...say(done, (verb, what) => `${verb} ${what}`),
    ...say(open, (_, what, now, kind) => (working || kind === 'question' ? `${now} ${what}` : `${what} without a result`)),
  ].join(', ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** The agents that a turn started, newest first, each followed by those it started itself. */
export function agentsOf(turn: Turn, agents: readonly SessionAgent[]): SessionAgent[] {
  const started = new Set<string>();
  for (const item of turn.items) {
    if (item.kind === 'work') for (const { id } of item.calls) if (id !== null) started.add(id);
  }
  const all = listOf(agents)
    .filter((agent): agent is SessionAgent => idOf(fieldsOf(agent).id) !== null)
    .sort((a, b) => (startOf(a) === startOf(b) ? 0 : startOf(b) - startOf(a)));
  const children = new Map<string, SessionAgent[]>();
  for (const agent of all) {
    const parent = idOf(agent.parentId);
    if (parent === null) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(agent);
    else children.set(parent, [agent]);
  }
  const own = all.filter(({ toolUseId }) => typeof toolUseId === 'string' && started.has(toolUseId));

  // Those that come after another one, as its own.
  const nested = new Set<SessionAgent>();
  const ids = own.map(({ id }) => id);
  const expanded = new Set<string>();
  for (let id = ids.pop(); id !== undefined; id = ids.pop()) {
    if (expanded.has(id)) continue;
    expanded.add(id);
    for (const child of children.get(id) ?? []) {
      nested.add(child);
      ids.push(child.id);
    }
  }

  // Agents that name each other as parents are all nested, so those are begun with last.
  const stack = [...own.filter((agent) => !nested.has(agent)), ...own.filter((agent) => nested.has(agent))].reverse();
  const listed = new Set<SessionAgent>();
  for (let agent = stack.pop(); agent; agent = stack.pop()) {
    if (listed.has(agent)) continue;
    listed.add(agent);
    const below = children.get(agent.id) ?? [];
    children.delete(agent.id);
    for (let i = below.length - 1; i >= 0; i--) stack.push(below[i]);
  }
  return [...listed];
}

function startOf({ startedMs }: SessionAgent): number {
  return typeof startedMs === 'number' && Number.isFinite(startedMs) ? startedMs : -Infinity;
}

/** Finds the agent that a notification names, by the call that started it or by its id. */
function agentFinder(agents: readonly SessionAgent[]): (notice: string) => string | null {
  const byCall = new Map<string, string>();
  const ids = new Set<string>();
  for (const agent of listOf(agents).map(fieldsOf)) {
    const id = idOf(agent.id);
    if (id === null) continue;
    ids.add(id);
    const started = idOf(agent.toolUseId);
    if (started !== null && !byCall.has(started)) byCall.set(started, id);
  }
  return (notice) => {
    const head = headOf(notice);
    const id = between(head, 'task-id');
    return byCall.get(between(head, 'tool-use-id')) ?? (ids.has(id) ? id : null);
  };
}

/** A notification, as far as its result, which is an agent's own words. */
function headOf(notice: string): string {
  return notice.slice(0, NOTICE_HEAD).split('<result>', 1)[0];
}

/** What a notification says, in one short line. */
function noticeOf(notice: string): string {
  const head = headOf(notice).trim();
  const text = between(head, 'summary') || (head.startsWith('<') ? '' : head.split(/[\r\n]/, 1)[0]);
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return 'A background task reported';
  if (line.length <= MAX_NOTE) return line;
  return `${line.slice(0, MAX_NOTE - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/** A command as it was typed. Empty for what one printed. */
function typedOf(words: string): string {
  if (!words.startsWith('<')) return words;
  const name = between(words, 'command-name');
  if (name) return `${name} ${between(words, 'command-args')}`.trim();
  const input = between(words, 'bash-input');
  if (input) return `! ${input}`;
  return /^<(?:local-command-|bash-std)/.test(words) ? '' : words;
}

/** What is inside the first such tag, trimmed. Empty without one. */
function between(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  if (start < 0) return '';
  const from = start + tag.length + 2;
  const to = text.indexOf(`</${tag}>`, from);
  return to < 0 ? '' : text.slice(from, to).trim();
}

function callOf(block: Fields): ToolCall {
  return {
    id: idOf(block.id),
    name: stringOf(block.name),
    tool: LABELS.find(([kind]) => kind === block.tool)?.[0] ?? 'other',
    target: idOf(block.target),
    input: stringOf(block.inputPreview),
    result: null,
    isError: false,
    questions: questionsOf(block.questions),
  };
}

/** Whole or none: a question that lacks a choice would mislead. */
function questionsOf(value: unknown): ToolQuestion[] {
  const list = listOf(value);
  if (list.length > MAX_QUESTIONS) return [];
  const questions: ToolQuestion[] = [];
  for (const { text, choices } of list.map(fieldsOf)) {
    if (typeof text !== 'string' || !Array.isArray(choices) || choices.length > MAX_CHOICES) return [];
    if (!choices.every((choice) => typeof choice === 'string')) return [];
    questions.push({ text, choices: [...choices] });
  }
  return questions;
}

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields {
  return typeof value === 'object' && value !== null ? (value as Fields) : {};
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function idOf(value: unknown): string | null {
  return stringOf(value) || null;
}

function timeOf(value: unknown): number | null {
  return typeof value === 'number' && Math.abs(value) <= MAX_DATE_MS ? value : null;
}
