// Replying to an agent from its conversation: when it may be done, how it is sent, and the drafts.
//
// Enter at an approval chooses its first answer; a bracketed paste there is ignored. So the text goes
// as a paste, which is harmless wherever it lands, and Enter goes after it, by itself, only if the
// agent has been idle since before the paste. An idle agent has nothing to ask. Whatever else is
// found, or cannot be found out in time, Enter is not sent and the text stays in the prompt.

import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { Clock, SessionsStore } from './store.svelte';
import { pasteText } from './terminal';
import type { LiveSession, LiveStatus, PtyInfo } from './types';

/**
 * Between the paste and the second look. The agent's program takes in a paste in pieces and joins
 * those that come within about a tenth of a second; an Enter among them would become part of it.
 * Three times that, and still short enough not to be noticed as a wait.
 */
export const SETTLE_MS = 300;
/** What the first look may take. Nothing has been sent yet, so there is time. */
export const READ_MS = 2000;
/** What the second one may. The agent could have begun to ask since it was read: no older than this. */
export const READ_AGAIN_MS = 500;
/** What a write may take until the terminal has it. */
export const WRITE_MS = 2000;
/** The longest text that is sent. A longer one is better off in a file. */
export const TEXT_MAX = 20_000;
export const DRAFTS_MAX = 50;
/** All drafts together. */
export const DRAFT_CHARS_MAX = 1_000_000;

// ── the text ─────────────────────────────────────────────────────────────────

/** What the agent is given for a text: one message, whatever it ends with. */
export function replyText(text: string): string {
  const clean = pasteText(text).trimEnd();
  // After a backslash Enter would begin a line, and at a name being typed take a suggestion.
  return /(?:\\|(?:^|\s)[@/#]\S*)$/.test(clean) ? `${clean} ` : clean;
}

export type TextProblem = 'empty' | 'command' | 'long';

/** Why a text cannot be sent, or null. What begins with `/` or `!` opens menus a conversation cannot show. */
export function textProblem(text: string): TextProblem | null {
  const clean = replyText(text);
  if (clean.trim() === '') return 'empty';
  if (/^[\s​-‏⁠﻿]*[/!／！]/.test(clean)) return 'command';
  return clean.length > TEXT_MAX ? 'long' : null;
}

// ── the agent ────────────────────────────────────────────────────────────────

/**
 * What the live record says of the session in a terminal. Only a record of both counts, and idle
 * only while nothing else runs there: two agents in one terminal cannot be told apart from here.
 */
export function statusHere(
  live: readonly LiveSession[],
  { ptyId, sessionId }: Pick<PtyInfo, 'ptyId' | 'sessionId'>,
): { status: LiveStatus; sinceMs: number | null } {
  const inside = live.filter((r) => r?.ptyId === ptyId);
  if (inside.some((r) => r.status === 'waiting')) return { status: 'waiting', sinceMs: null };
  const own = inside.filter((r) => sessionId !== null && r.sessionId === sessionId);
  if (own.length === 1) {
    const [{ status, statusSinceMs }] = own;
    if (status === 'busy') return { status, sinceMs: statusSinceMs };
    // Without a time it cannot be told later whether it has been idle all along.
    if (status === 'idle' && typeof statusSinceMs === 'number' && inside.length === 1) return { status, sinceMs: statusSinceMs };
  }
  return { status: 'unknown', sinceMs: null };
}

export type Place = 'none' | 'held' | LiveStatus;

/** What stands at the foot of a conversation. Where an answer is due, that is said before anything else. */
export function placeOf({ pty, held, live }: { pty: PtyInfo | null; held: boolean; live: readonly LiveSession[] }): Place {
  if (!pty?.alive || pty.sessionId === null) return 'none';
  const { status } = statusHere(live, pty);
  return held && (status === 'idle' || status === 'busy') ? 'held' : status;
}

// ── sending ──────────────────────────────────────────────────────────────────

export type Why =
  | TextProblem
  | Exclude<LiveStatus, 'idle'>
  /** Another one is being sent. */
  | 'under-way'
  | 'held'
  /** The agent could not be looked at, or not in time. */
  | 'late'
  /** It is idle again: in between it was not. */
  | 'changed'
  /** The terminal is still taking something else. */
  | 'terminal'
  /** The paste, or Enter, was not taken, or not in time. */
  | 'write'
  | 'enter';

export type Outcome =
  | { kind: 'sent' }
  /** Nothing was written. */
  | { kind: 'kept'; why: Why }
  /** The text may be in the terminal's prompt, and was not sent as far as is known. */
  | { kind: 'stranded'; why: Why }
  /** The operator, the session or the process has gone. No Enter. */
  | { kind: 'gone'; pasted: boolean };

type Port = Pick<SessionsStore, 'api' | 'clock' | 'ptys' | 'live' | 'guardOf' | 'writeNow'>;

export interface Reply {
  ptyId: string;
  sessionId: string;
  text: string;
  /** Asked before each step: whether the operator is still where it was sent from. */
  still(): boolean;
}

export async function sendReply(port: Port, reply: Reply): Promise<Outcome> {
  const problem = textProblem(reply.text);
  if (problem) return { kind: 'kept', why: problem };
  const { sending } = draftsOf(port);
  if (sending.has(reply.ptyId)) return { kind: 'kept', why: 'under-way' };
  sending.add(reply.ptyId);
  try {
    return await steps(port, reply);
  } finally {
    sending.delete(reply.ptyId);
  }
}

async function steps(port: Port, reply: Reply): Promise<Outcome> {
  const { ptyId, text } = reply;
  const stop = (now: Exclude<Standing, 'idle'>, pasted: boolean): Outcome =>
    now === 'gone' ? { kind: now, pasted } : { kind: pasted ? 'stranded' : 'kept', why: now };

  let now = standing(port, reply);
  if (now !== 'idle') return stop(now, false);
  const before = await look(port, reply, READ_MS);
  now = standing(port, reply);
  if (now !== 'idle') return stop(now, false);
  if (before === null) return { kind: 'kept', why: 'late' };
  if (before.status !== 'idle') return { kind: 'kept', why: before.status };

  const pasted = await within(port.clock, WRITE_MS, () => port.writeNow(ptyId, `\x1b[200~${replyText(text)}\x1b[201~`));
  if (pasted === 'refused') return { kind: 'kept', why: 'terminal' };
  if (pasted !== 'sent') return { kind: 'stranded', why: 'write' };
  await wait(port.clock, SETTLE_MS);

  now = standing(port, reply);
  if (now !== 'idle') return stop(now, true);
  const after = await look(port, reply, READ_AGAIN_MS);
  now = standing(port, reply);
  if (now !== 'idle') return stop(now, true);
  if (after === null) return { kind: 'stranded', why: 'late' };
  if (after.status !== 'idle') return { kind: 'stranded', why: after.status };
  if (after.sinceMs !== before.sinceMs) return { kind: 'stranded', why: 'changed' };

  // Nothing is awaited between the last look at it all and this.
  const entered = await within(port.clock, WRITE_MS, () => port.writeNow(ptyId, '\r'));
  if (entered === 'sent') return { kind: 'sent' };
  return { kind: 'stranded', why: entered === 'refused' ? 'terminal' : 'enter' };
}

type Standing = 'gone' | 'held' | LiveStatus;

/** What can be told at once. The polls may know of something that the last look came too early for. */
function standing(port: Port, { ptyId, sessionId, still }: Reply): Standing {
  const pty = port.ptys.find((p) => p.ptyId === ptyId);
  if (!still() || !pty?.alive || pty.sessionId !== sessionId) return 'gone';
  if (port.guardOf(ptyId)) return 'held';
  return statusHere([...port.live.values()], pty).status;
}

/** Reads the live record afresh. Null when that fails, or takes so long that what it says may be over. */
async function look(port: Port, reply: Reply, ms: number) {
  const list: unknown = await within(port.clock, ms, () => port.api.sessionsLive());
  return Array.isArray(list) ? statusHere(list, reply) : null;
}

/** What a call answers within this time. Null when it fails or takes longer: what it says then is not heard. */
function within<T>(clock: Clock, ms: number, call: () => Promise<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const from = clock.now();
    const end = (value: T | null) => {
      clock.clearInterval(timer);
      // Timers stand still in a machine that sleeps, and are held back in a window out of sight.
      resolve(clock.now() - from > ms ? null : value);
    };
    const timer = clock.setInterval(() => end(null), ms);
    (async () => call())().then(end, () => end(null));
  });
}

function wait(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = clock.setInterval(() => {
      clock.clearInterval(timer);
      resolve();
    }, ms);
  });
}

// ── drafts ───────────────────────────────────────────────────────────────────

/** What became of a draft. `keeps`: also when it is changed. */
export interface DraftNote {
  readonly text: string;
  readonly keeps: boolean;
}

interface Draft {
  readonly text: string;
  /** The terminal it was written for. */
  readonly ptyId: string;
  readonly note: DraftNote | null;
}

/** What has been written and not sent, by tab. In memory only. */
export class Drafts {
  /** The terminals that one is on its way to. */
  readonly sending = new SvelteSet<string>();
  /** The one written last is the last. */
  #drafts = new SvelteMap<string, Draft>();

  get size(): number {
    return this.#drafts.size;
  }

  text(key: string): string {
    return this.#drafts.get(key)?.text ?? '';
  }

  noteOf(key: string): DraftNote | null {
    return this.#drafts.get(key)?.note ?? null;
  }

  write(key: string, ptyId: string, text: string): void {
    const note = this.noteOf(key);
    this.#drafts.delete(key);
    if (text === '') return;
    this.#drafts.set(key, { text, ptyId, note: note?.keeps ? note : null });
    let chars = 0;
    for (const draft of this.#drafts.values()) chars += draft.text.length;
    for (const [old, draft] of [...this.#drafts]) {
      if (old === key || (this.#drafts.size <= DRAFTS_MAX && chars <= DRAFT_CHARS_MAX)) break;
      this.#drafts.delete(old);
      chars -= draft.text.length;
    }
  }

  note(key: string, note: DraftNote | null): void {
    const draft = this.#drafts.get(key);
    if (draft) this.#drafts.set(key, { ...draft, note });
  }

  /** It went to the agent. What has been written since stays. */
  sent(key: string, text: string): void {
    if (this.text(key) === text) this.#drafts.delete(key);
    else this.note(key, null);
  }

  /** A terminal has gone on with another session: what was written for it comes along. */
  follow(key: string, ptyId: string, runsHere: (key: string) => boolean): void {
    if (this.#drafts.has(key)) return;
    const from = [...this.#drafts].reverse().find(([other, draft]) => draft.ptyId === ptyId && !runsHere(other));
    if (!from) return;
    this.#drafts.delete(from[0]);
    this.#drafts.set(key, from[1]);
  }
}

const allDrafts = new WeakMap<object, Drafts>();

/** The drafts of one store's tabs. They outlive the boxes they were written in. */
export function draftsOf(store: object): Drafts {
  let drafts = allDrafts.get(store);
  if (!drafts) allDrafts.set(store, (drafts = new Drafts()));
  return drafts;
}
