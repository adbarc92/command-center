// What the conversation view works out from its turns and agents before it shows them. Pure.
//
// All of it comes from files whose format nobody promised: what is missing or odd counts as absent.

import { displayText, errorText } from './format';
import { ANSWER_QUIET_MS } from './status';
import type { Ending } from './turns';
import type { SessionAgent } from './types';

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
  working: boolean;
  /** Null when its state cannot be told. */
  words: string | null;
}

/** `sinceMs` is when the process that runs the session was started, if that is known. */
export function agentState(
  agent: SessionAgent,
  session: { running: boolean; sinceMs: number | null; nowMs: number },
): AgentState {
  const none: AgentState = { working: false, words: null };
  if (agent.finished === true) return { working: false, words: 'Done' };
  // It works, or it was cut off.
  if (agent.finished !== false) return none;
  const last = numberOf(agent.lastMs);
  if (!session.running || (last !== null && session.sinceMs !== null && last < session.sinceMs)) {
    return { working: false, words: 'Did not finish' };
  }
  if (last === null || session.nowMs - last >= ANSWER_QUIET_MS) return none;
  const started = numberOf(agent.startedMs);
  const minutes = started === null ? 0 : Math.floor((session.nowMs - started) / 60_000);
  if (minutes < 1) return { working: true, words: 'Working' };
  return { working: true, words: `Working, ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`}` };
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
  readonly nowMs: number;
  /** A part failed to render and shows why. It is tried again when the file is read again. */
  failed(key: string, err: unknown, reset: () => void): void;
  whenNear(el: Element, callback: () => void): () => void;
  keepPlace(el: Element, change: () => void): void;
}
