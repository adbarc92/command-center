// What the conversation view works out from its turns and agents before it shows them. Pure.
//
// All of it comes from files whose format nobody promised: what is missing or odd counts as absent.

import { displayText, errorText } from './format';
import { ANSWER_QUIET_MS } from './status';
import { GAP, type Ending } from './turns';
import type { SessionAgent, TranscriptEntry } from './types';

// ── the summary ──────────────────────────────────────────────────────────────

export interface SummaryParts {
  /** A short first paragraph, which is the title. */
  lead: string | null;
  body: string;
  /** A question it closes with. */
  ask: string | null;
}

const MAX_LEAD = 160;
const MAX_ASK = 400;
/** Longer ones are shown as they are. */
const MAX_SPLIT = 64_000;

/** The parts of a summary that are shown larger. Markdown that is not plain paragraphs stays together. */
export function splitSummary(text: string): SummaryParts {
  const whole: SummaryParts = { lead: null, body: text, ask: null };
  // A link may have its address in a line of its own, anywhere.
  if (text.length > MAX_SPLIT || /^ {0,3}\[[^\]\n]+\]:/m.test(text)) return whole;
  const blocks = blocksOf(text);
  if (blocks.length === 0) return whole;
  const lead = blocks[0].length <= MAX_LEAD && isParagraph(blocks[0]) ? blocks[0] : null;
  if (lead !== null) blocks.shift();
  const last = blocks.at(-1) ?? '';
  const asks = last.length <= MAX_ASK && /\?["')\]*_`]*$/.test(last) && isParagraph(last);
  if (asks) blocks.pop();
  if (lead === null && !asks) return whole;
  return { lead, body: blocks.join('\n\n'), ask: asks ? last : null };
}

/** Split at empty lines, but not in code. */
function blocksOf(text: string): string[] {
  const blocks: string[] = [];
  let lines: string[] = [];
  let fence = '';
  const close = () => {
    if (lines.length) blocks.push(lines.join('\n'));
    lines = [];
  };
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trimEnd();
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (fence) {
      if (mark.startsWith(fence)) fence = '';
    } else if (mark) fence = mark;
    if (line || fence) lines.push(line);
    else close();
  }
  close();
  return blocks;
}

function isParagraph(block: string): boolean {
  return block.split('\n').every((line) => !/^(?:\s|[#>|]|[-*+]\s|\d+[.)]\s|`{3}|~{3}|[-=*_]{3,}$|[|:\s-]+$)/.test(line));
}

// ── what the operator said ────────────────────────────────────────────────────

/** Blocks that the agent's program puts around its own words in an operator's message. */
const ATTACHED = /[ \t]*<(ide_opened_file|ide_selection|browser_instruction|system-reminder)>/y;

/** A message without whole blocks of those. One that is not closed, not on a line of its own or in code stays. */
export function ownWords(text: string): string {
  const kept: string[] = [];
  const unclosed = new Set<string>();
  let removed = false;
  let fenced = false;
  let from = 0;
  while (from < text.length) {
    ATTACHED.lastIndex = from;
    const name = fenced ? undefined : ATTACHED.exec(text)?.[1];
    const close = name === undefined || unclosed.has(name) ? -1 : text.indexOf(`</${name}>`, from);
    if (close >= 0) {
      removed = true;
      from = close + name!.length + 3;
      if (text[from] === ' ') from++;
      continue;
    }
    if (name !== undefined) unclosed.add(name);
    const end = text.indexOf('\n', from);
    const line = text.slice(from, end < 0 ? text.length : end + 1);
    if (/^ {0,3}(?:`{3}|~{3})/.test(line)) fenced = !fenced;
    kept.push(line);
    from += line.length;
  }
  if (!removed) return text;
  return kept.join('').replace(/\n{3,}/g, '\n\n').trim();
}

// ── how a turn ended ─────────────────────────────────────────────────────────

const ENDINGS: Record<Exclude<Ending, 'finished' | null>, { word: string; line: string }> = {
  interrupted: { word: 'Interrupted', line: 'Interrupted before it had finished.' },
  cut: { word: 'Cut off', line: 'Cut off at the length limit, before it had finished.' },
  refused: { word: 'Refused', line: 'The model refused to go on.' },
  failed: { word: 'Failed', line: 'Stopped by an error.' },
};

/** Null for a turn that finished or goes on. */
export function endingWords(ending: Ending): { word: string; line: string } | null {
  return ending === 'finished' || ending === null ? null : ENDINGS[ending];
}

// ── agents ───────────────────────────────────────────────────────────────────

export interface AgentState {
  /** It works, as far as anybody knows: it has not finished, and its session goes on. */
  going: boolean;
  /** It has not been heard of for long. */
  silent: boolean;
  /** Null when its state cannot be told. */
  words: string | null;
}

/** `sinceMs` is when the process that runs the session was started, if that is known. */
export function agentState(
  agent: SessionAgent,
  session: { running: boolean; sinceMs: number | null; nowMs: number },
): AgentState {
  const ended = { going: false, silent: false };
  if (agent.finished === true) return { ...ended, words: 'Done' };
  // It works, or it was cut off.
  if (agent.finished !== false) return { ...ended, words: null };
  const last = numberOf(agent.lastMs);
  if (!session.running || (last !== null && session.sinceMs !== null && last < session.sinceMs)) {
    return { ...ended, words: 'Did not finish' };
  }
  if (last === null) return { going: true, silent: true, words: 'Not finished' };
  const quiet = session.nowMs - last;
  if (quiet >= ANSWER_QUIET_MS) return { going: true, silent: true, words: `No word for ${span(quiet)}` };
  const worked = session.nowMs - (numberOf(agent.startedMs) ?? session.nowMs);
  return { going: true, silent: false, words: worked < 60_000 ? 'Working' : `Working, ${span(worked)}` };
}

function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
}

const MAX_PREVIEW = 240;
const ENOUGH = 30;

/** The first words of a report, as plain text. */
export function reportPreview(report: string): string {
  if (typeof report !== 'string') return '';
  const lines: string[] = [];
  let length = 0;
  for (const raw of report.slice(0, 4000).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    // A paragraph that says enough is enough.
    if (!line && length >= ENOUGH) break;
    if (!line || /^(?:`{3}|~{3}|[-=*_|:\s]+$)/.test(line)) continue;
    lines.push(line);
    if (!/^#{1,6}\s/.test(line)) length += line.length;
  }
  const text = lines.filter((line) => !/^#{1,6}\s/.test(line));
  const plain = (text.length ? text : lines)
    .map((line) => line.replace(/^(?:#{1,6}|[-*+>]|\d+[.)])\s+/, '').replace(/\*\*|__|`/g, ''))
    .join(' ');
  return plain.length <= MAX_PREVIEW ? plain : `${plain.slice(0, MAX_PREVIEW).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

/**
 * The agents and background tasks that a chat's `task_*` messages tell of. A command that is merely
 * slow is a task as well, and is left out unless it was put in the background. `said` has what each
 * subagent said last, by the call that started it.
 */
export function taskAgents(tasks: readonly unknown[], said: ReadonlyMap<string, string>): SessionAgent[] {
  const found = new Map<string, Record<string, unknown>>();
  for (const raw of tasks) {
    const task = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const id = task.task_id;
    if (typeof id !== 'string' || !id) continue;
    const patch = typeof task.patch === 'object' ? (task.patch as Record<string, unknown> | null) : null;
    const at = typeof task.written_at === 'string' ? Date.parse(task.written_at) : NaN;
    const before = found.get(id);
    found.set(id, {
      ...before,
      ...task,
      ...patch,
      startedMs: before?.startedMs ?? numberOf(at),
      lastMs: numberOf(at) ?? before?.lastMs ?? null,
    });
  }
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return [...found].flatMap(([id, task]) => {
    if (task.task_type === 'local_bash' && task.is_backgrounded === false) return [];
    const call = text(task.tool_use_id);
    const finished = ['completed', 'failed', 'stopped', 'killed'].includes(task.status as string);
    const summary = text(task.summary);
    return {
      id,
      parentId: null,
      toolUseId: call,
      type: text(task.subagent_type),
      description: text(task.description),
      startedMs: task.startedMs as number | null,
      lastMs: task.lastMs as number | null,
      finished,
      report: (finished && summary !== text(task.description) ? summary : null) ?? (call ? (said.get(call) ?? null) : null),
      reportCut: false,
    };
  });
}

/** The agents read from the session's files, and those the chat tells of that are not among them yet. */
export function withTasks(agents: SessionAgent[], tasks: readonly SessionAgent[]): SessionAgent[] {
  if (tasks.length === 0) return agents;
  const same = (a: SessionAgent, b: SessionAgent) => a.id === b.id || (a.toolUseId !== null && a.toolUseId === b.toolUseId);
  const read = agents.map((agent) => {
    const task = tasks.find((one) => same(agent, one));
    if (!task || agent.finished === true) return agent;
    return { ...agent, finished: task.finished || agent.finished, report: agent.report ?? task.report };
  });
  return [...read, ...tasks.filter((task) => !agents.some((agent) => same(agent, task)))];
}

// ── small things ─────────────────────────────────────────────────────────────

export function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The text of an error. Never empty, and never throws, so that a failure always shows. */
export function reason(err: unknown): string {
  try {
    return errorText(err ?? '') || 'No reason was given.';
  } catch {
    return 'No reason was given.';
  }
}

/** An error's text, which may name files: what could hide in it is written out, its lines are kept. */
export function shownError(text: string): string {
  return text.split(/\r\n|\r|\n/).map(displayText).join('\n');
}

/** The first line of a text with something on it. */
export function firstLine(text: string): string {
  return displayText((text.slice(0, 4000).trimStart().split(/\r\n|\r|\n/, 1)[0] ?? '').replace(/\t/g, ' '));
}

/** The time of day, with the date when that is not today's. Null for one that a date cannot hold. */
export function shortTime(ms: number | null, nowMs: number): string | null {
  const date = new Date(numberOf(ms) ?? NaN);
  if (Number.isNaN(date.getTime())) return null;
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === new Date(nowMs).toDateString()) return time;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

// ── what was read before ─────────────────────────────────────────────────────

/** How many entries are kept at most, and how many blocks and characters are in them. */
export const MAX_KEPT = 3000;
const MAX_KEPT_BLOCKS = 4000;
const MAX_KEPT_CHARS = 16_000_000;
/** How much is left when that is too much, so that the beginning moves seldom. */
const KEPT_PART = 0.75;
/** How far a place where two lists might meet is looked into. */
const MEETING = 50;

/** What tells an entry from others: its id, or what is in it when it has none. */
function markOf(entry: unknown): string {
  if (entry === GAP) return 'gap';
  if (typeof entry !== 'object' || entry === null) return 'none';
  const { uuid, timestampMs, role, blocks } = entry as Partial<TranscriptEntry>;
  if (typeof uuid === 'string' && uuid !== '') return `u:${uuid}`;
  let inside = '';
  try {
    inside = JSON.stringify(Array.isArray(blocks) ? blocks.slice(0, 3) : blocks)?.slice(0, 300) ?? '';
  } catch {
    // It has nothing to be told by.
  }
  return `t:${String(timestampMs)}:${String(role)}:${inside}`;
}

/**
 * What was read before, with what is read now, which is the end of the file as it is now. Null when
 * the two have nothing in common, so that nobody knows whether they adjoin.
 */
export function mergeEntries(before: readonly TranscriptEntry[], list: readonly TranscriptEntry[]): TranscriptEntry[] | null {
  if (before.length === 0 || list.length === 0) return [...list];
  const old = before.map(markOf);
  const now = list.map(markOf);
  // Where the new list begins in the old one. An id may be there more than once.
  let best = -1;
  let score = 0;
  for (let i = 0; i < old.length; i++) {
    if (old[i] !== now[0]) continue;
    let run = 1;
    while (run < MEETING && i + run < old.length && run < now.length && old[i + run] === now[run]) run++;
    // As much as all that is left is as good as any.
    const full = run === Math.min(MEETING, old.length - i, now.length);
    const points = full ? MEETING + 1 : run;
    if (points > score) [best, score] = [i, points];
  }
  if (best >= 0) return [...before.slice(0, best), ...list];
  // It may begin before the old one, or before what is after a gap in it.
  for (let start = 0; start >= 0 && start < old.length; start = old.indexOf('gap', start) + 1 || -1) {
    for (let at = now.indexOf(old[start]); at >= 0; at = now.indexOf(old[start], at + 1)) {
      let run = 1;
      while (run < MEETING && start + run < old.length && at + run < now.length && old[start + run] === now[at + run]) run++;
      if (run === Math.min(MEETING, old.length - start, now.length - at)) return [...before.slice(0, start), ...list];
    }
  }
  return null;
}

function weightOf(entry: TranscriptEntry): { blocks: number; chars: number } {
  const blocks: unknown = (entry as Partial<TranscriptEntry> | null)?.blocks;
  if (!Array.isArray(blocks)) return { blocks: 0, chars: 0 };
  let chars = 0;
  for (const block of blocks as (Record<string, unknown> | null)[]) {
    for (const part of [block?.text, block?.inputPreview, block?.preview]) if (typeof part === 'string') chars += part.length;
  }
  return { blocks: blocks.length, chars };
}

/** The newest entries, as far as there is room; at least the `least` last ones. */
export function boundEntries(list: readonly TranscriptEntry[], least: number): readonly TranscriptEntry[] {
  const from = (part: number): number => {
    let blocks = 0;
    let chars = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const weight = weightOf(list[i]);
      blocks += weight.blocks;
      chars += weight.chars;
      const full = list.length - i > MAX_KEPT * part || blocks > MAX_KEPT_BLOCKS * part || chars > MAX_KEPT_CHARS * part;
      if (full && list.length - i > least) return i + 1;
    }
    return 0;
  };
  if (from(1) === 0) return list;
  let start = from(KEPT_PART);
  if (list[start] === GAP) start++;
  return list.slice(start);
}

// The reader's limits for one answer, and the most that one more entry could have added to it.
const READ_BLOCKS = 2000;
const READ_BYTES = 16 * 1024 * 1024;
const READ_FILE_BYTES = 64 * 1024 * 1024;
const ENTRY_BLOCKS = 501;
const ENTRY_BYTES = 4 * 1024 * 1024 + 4096;
/** A character is three bytes at most, in UTF-8. */
const CHAR_BYTES = 3;

/** Whether a read that was to have `count` entries has all there are, and was not stopped by a limit. */
export function isWhole(list: readonly TranscriptEntry[], count: number, fileBytes: number): boolean {
  if (list.length >= count || !(fileBytes <= READ_FILE_BYTES)) return false;
  let blocks = 0;
  for (const entry of list) blocks += weightOf(entry).blocks;
  if (blocks + ENTRY_BLOCKS > READ_BLOCKS) return false;
  try {
    return JSON.stringify(list).length * CHAR_BYTES + ENTRY_BYTES <= READ_BYTES;
  } catch {
    return false;
  }
}

// ── edits ────────────────────────────────────────────────────────────────────

export interface Diff {
  lines: { sign: ' ' | '-' | '+'; text: string }[];
  /** The input was cut short, and the end of the change with it, or the change has more lines than are drawn. */
  cut: boolean;
}

/** Lines of a change that are drawn: each is an element, and a change can be as long as a file. */
export const DIFF_MAX_LINES = 2000;

/** How many inputs' diffs are kept, so that a fold drawn again does not work its diff out again. */
const DIFFS_KEPT = 32;
const diffs = new Map<string, Diff | null>();

/**
 * What an edit changes, from its input. Null for an input that does not say. The same input gives
 * the same diff, worked out once while it is among the last `DIFFS_KEPT` asked for.
 */
export function editDiff(input: string): Diff | null {
  let diff = diffs.get(input);
  if (diff !== undefined) diffs.delete(input);
  else {
    diff = diffOf(input);
    if (diffs.size >= DIFFS_KEPT) diffs.delete(diffs.keys().next().value!);
  }
  diffs.set(input, diff);
  return diff;
}

function diffOf(input: string): Diff | null {
  let cut = false;
  let value = parsed(input);
  if (value === undefined && input.endsWith('…')) {
    cut = true;
    // Cut inside a text, most likely: it is closed, without half an escape at its end.
    value = parsed(`${input.slice(0, -1).replace(/(?<!\\)((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, '$1')}"}`);
  }
  const { old_string: before, new_string: after } = (value ?? {}) as Record<string, unknown>;
  if (typeof before !== 'string' && typeof after !== 'string') return null;
  const split = (text: unknown) => (typeof text === 'string' && text !== '' ? text.split('\n') : []);
  const [old, now] = [split(before), split(after)];
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head++;
  let tail = 0;
  while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const signed = (sign: ' ' | '-' | '+', lines: string[]) => lines.map((text) => ({ sign, text }));
  const lines = [
    ...signed(' ', old.slice(0, head)),
    ...signed('-', old.slice(head, old.length - tail)),
    ...signed('+', now.slice(head, now.length - tail)),
    ...signed(' ', old.slice(old.length - tail)),
  ];
  return { lines: lines.slice(0, DIFF_MAX_LINES), cut: cut || lines.length > DIFF_MAX_LINES };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ── how much is shown ────────────────────────────────────────────────────────
// A transcript can hold any number of parts, and showing one takes time. How many are added at a
// time is bounded: for a turn or a fold, at first and per click, and for the whole view.

export const UNIT_PARTS = 100;
const VIEW_PARTS = 2000;
/** What a read may add to a view that is full, so that a session can still be followed. */
const FRESH_PARTS = 200;

/** Something open that has parts. */
export interface Unit {
  key: string;
  size: number;
}

/**
 * How many parts of each to show, its last ones. None that are on screen are taken away, and the
 * rest of what the view may hold goes to the first units first. Every unit shows something, and
 * what was added since the last read is shown up to a bound of its own.
 */
export function partsShown(
  units: readonly Unit[],
  shown: Readonly<Record<string, number>>,
  sizeBefore: Readonly<Record<string, number>>,
  asked: Readonly<Record<string, number>>,
): Record<string, number> {
  // Of one that has grown, what was on screen still is.
  const onScreen = units.map(({ key, size }) => Math.min(shown[key] ?? 0, size));
  let fresh = FRESH_PARTS;
  let left = VIEW_PARTS - onScreen.reduce((sum, n) => sum + n, 0);
  const counts: Record<string, number> = {};
  units.forEach(({ key, size }, i) => {
    const grown = Math.max(0, size - (sizeBefore[key] ?? size));
    const wanted = Math.min(Math.max(asked[key] ?? 0, UNIT_PARTS, onScreen[i] + (key in shown ? grown : 0)), size);
    // New, or shown whole until now. Otherwise only what it has grown by is.
    const isNew = (shown[key] ?? 0) >= (sizeBefore[key] ?? 0);
    const room = Math.max(left, isNew ? fresh : Math.min(grown, fresh));
    const more = Math.max(0, Math.min(wanted - onScreen[i], room));
    fresh -= isNew ? more : Math.max(0, more - Math.max(0, left));
    left -= more;
    counts[key] = Math.max(1, onScreen[i] + more);
  });
  return counts;
}

// ── what the parts of the view share ─────────────────────────────────────────

/** Given by the view to what it shows. The keys are the parts' own, so that they outlive a read. */
export interface TalkView {
  open(key: string): boolean;
  toggle(key: string): void;
  /** How many of a unit's parts are shown. */
  shown(key: string, size: number): number;
  more(key: string, size: number): void;
  /** Leads to an agent's report. Null when there is no such agent. */
  agent(id: string): (() => void) | null;
  /** The card that says the agent waits has its question. */
  readonly asking: boolean;
  /** The agent works. */
  readonly working: boolean;
  readonly nowMs: number;
  /** A part failed to render and shows why. It is tried again when the file is read again. */
  failed(key: string, err: unknown, reset: () => void): void;
  whenNear(el: Element, callback: () => void): () => void;
  keepPlace(el: Element, change: () => void): void;
}
