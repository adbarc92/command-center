// Which sessions need the operator, and how badly. Pure: one `Standing` per session, from what is
// known about it, and the rules that put standings into sections and in order.
//
// Everything about the cache is an estimate, and so is a status the agent does not report itself.

import { cacheLabel, COLD_READOUT_WINDOW_MS } from './cache';
import { relativeTime } from './format';
import { subagentReason, type StatusInfo } from './status';
import type { CacheInfo, LiveSession, PtyInfo, SessionSummary } from './types';

/**
 * Where a session is in its cache's life:
 *   none  nothing is known, or it went cold too long ago to mention
 *   hold  the agent is working, and each turn renews the cache
 *   warm  it has stopped, and the cache still has time left
 *   last  as `warm`, in the last stretch
 *   cold  the time has run out
 */
export type CachePhase = 'none' | 'hold' | 'warm' | 'last' | 'cold';

/** What a waiting session wants. `approval`: an answer before it can go on. `turn`: a next prompt. */
/** `question`: a chat's question card, which is answered as an approval is. */
export type Need = 'approval' | 'question' | 'turn';

/** A past session has none: it is listed under its folder only. */
export type SectionId = 'waiting' | 'running' | 'idle';

/** The mark drawn for a session. Every one has a shape of its own (see StateGlyph.svelte). */
export type Glyph = 'approval' | 'turn' | 'working' | 'idle' | 'elsewhere' | 'terminal' | 'past';

export interface Standing {
  id: string;
  status: StatusInfo['status'];
  /** Why, in a few words, from `deriveStatus`. */
  reason: string;
  section: SectionId | null;
  /** Set while the status is `waiting`, also when the session has been archived. */
  need: Need | null;
  /** True when the agent itself says it is waiting; a guess from the transcript otherwise. */
  reported: boolean;
  /** Running in a terminal of this app. */
  here: boolean;
  /** Running outside this app: read only here. */
  elsewhere: boolean;
  /** Archived: in no section, and under Archived in the explorer, until it goes on or is unarchived. */
  archived: boolean;
  /** Open here and not asked anything yet. */
  ready: boolean;
  phase: CachePhase;
  /** Time left, or null when unknown or gone. */
  remainingMs: number | null;
  /** `remainingMs` as a fraction of the lifetime; 0 when there is none. */
  fraction: number;
  ttlSeconds: number | null;
  /** When the cache went cold, in the `cold` phase. */
  coldAtMs: number | null;
  /** Tokens the next message re-sends once the cache is cold. Null when not recorded. */
  atStake: number | null;
  /** Since when it has been like this. Also tells one wait from the next. */
  sinceMs: number;
  startedAtMs: number;
  /** It has stopped and its cache is warm: the seam burns. */
  burning: boolean;
}

export interface StandingInput {
  id: string;
  summary: Pick<SessionSummary, 'lastActivityMs' | 'startedAtMs' | 'cache' | 'contextTokens'> | null;
  /** The terminal hosting it here, running or ended. */
  pty: Pick<PtyInfo, 'alive' | 'startedAtMs'> | null;
  live: Pick<LiveSession, 'status' | 'statusSinceMs'> | null;
  /** What it waits on is a chat's question, not a permission. */
  question?: boolean;
  /** Background subagents spawned by this session that are still running (O20). */
  activeSubagents?: number;
  status: StatusInfo;
  elsewhere: boolean;
  /** When the operator archived it, if it still is. */
  archivedAtMs: number | null;
  nowMs: number;
}

/** A fifth of a 5 minute cache; a twelfth of longer ones, and 5 minutes at most. */
export function lastStretchMs(ttlSeconds: number): number {
  const ms = ttlSeconds * 1000;
  return ttlSeconds <= 300 ? ms / 5 : Math.min(300_000, ms / 12);
}

function needOf(input: StandingInput): Need | null {
  if (input.status.status !== 'waiting') return null;
  if (input.live?.status === 'waiting') return input.question ? 'question' : 'approval';
  return input.status.reason.startsWith('May be waiting for your approval') ? 'approval' : 'turn';
}

type CacheStanding = Pick<Standing, 'phase' | 'remainingMs' | 'fraction' | 'coldAtMs'>;

function cacheOf(cache: CacheInfo | null, working: boolean, running: boolean, nowMs: number): CacheStanding {
  const none: CacheStanding = { phase: 'none', remainingMs: null, fraction: 0, coldAtMs: null };
  if (!cache || !(cache.ttlSeconds > 0)) return none;
  const lifetime = cache.ttlSeconds * 1000;
  const expiresAt = cache.lastTouchMs + lifetime;
  // A last touch in the future (clock skew) counts as a full cache, not more than full.
  const left = Math.min(lifetime, expiresAt - nowMs);
  if (left > 0) {
    const phase = working ? 'hold' : left <= lastStretchMs(cache.ttlSeconds) ? 'last' : 'warm';
    return { phase, remainingMs: left, fraction: left / lifetime, coldAtMs: null };
  }
  // An open session stays cold until its next message; of a past one it is soon not worth saying.
  if (working || (!running && nowMs - expiresAt > COLD_READOUT_WINDOW_MS)) return none;
  return { phase: 'cold', remainingMs: null, fraction: 0, coldAtMs: expiresAt };
}

export function standingOf(input: StandingInput): Standing {
  const { summary, pty, live, elsewhere, nowMs } = input;
  const here = !!pty?.alive;
  const rawNeed = needOf(input);
  const rawSubagents = input.activeSubagents ?? 0;
  const subagents = Number.isFinite(rawSubagents) && rawSubagents > 0 ? Math.floor(rawSubagents) : 0;
  const explicitAsk = rawNeed === 'approval' || rawNeed === 'question' || (input.status.status === 'waiting' && !!input.question);
  const status: StatusInfo =
    subagents > 0 && input.status.status !== 'working' && !explicitAsk
      ? { status: 'working', reason: subagentReason(subagents) }
      : input.status;
  const need = status.status === 'waiting' ? rawNeed : null;
  const archived = input.archivedAtMs !== null && status.status !== 'working';
  const ready = here && need === 'turn' && (summary === null || summary.lastActivityMs < pty!.startedAtMs);
  let section: SectionId | null;
  if (archived) section = null;
  else if (status.status === 'working') section = 'running';
  else if (status.status === 'waiting') section = ready ? 'idle' : 'waiting';
  else section = here || (elsewhere && live !== null) ? 'idle' : null;

  const cache = cacheOf(summary?.cache ?? null, status.status === 'working', section !== null, nowMs);
  return {
    id: input.id,
    status: status.status,
    reason: status.reason,
    section,
    need,
    reported: live?.status === 'waiting' || live?.status === 'idle',
    here,
    elsewhere,
    archived,
    ready,
    ...cache,
    ttlSeconds: summary?.cache?.ttlSeconds ?? null,
    atStake: summary?.cache?.cachedTokens ?? summary?.contextTokens ?? null,
    sinceMs: live?.statusSinceMs ?? summary?.lastActivityMs ?? pty?.startedAtMs ?? 0,
    startedAtMs: pty?.startedAtMs ?? summary?.startedAtMs ?? summary?.lastActivityMs ?? 0,
    burning:
      (section === 'waiting' && (cache.phase === 'warm' || cache.phase === 'last')) ||
      (section === 'idle' && cache.phase === 'last'),
  };
}

/**
 * Whether a session archived at `archivedAtMs` still is: not once it has gone on since, by what its
 * process reports or by what is in its transcript.
 */
export function staysArchived(
  archivedAtMs: number,
  status: StatusInfo['status'],
  summary: Pick<SessionSummary, 'lastActivityMs'> | null,
  live: Pick<LiveSession, 'statusSinceMs'> | null,
): boolean {
  if (status === 'working') return false;
  if (live?.statusSinceMs != null && live.statusSinceMs > archivedAtMs) return false;
  return !summary || summary.lastActivityMs <= archivedAtMs;
}

/**
 * How urgent a waiting session is, 0 first: its cache is in the last stretch; it needs an answer
 * to go on; its turn ended and the cache is warm; nothing is known of its cache; it has gone cold.
 */
export function urgency(s: Standing): number {
  if (s.phase === 'last') return 0;
  if (s.need === 'approval' || s.need === 'question') return 1;
  if (s.phase === 'warm') return 2;
  return s.phase === 'cold' ? 4 : 3;
}

const byId = (a: Standing, b: Standing) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const expiry = (s: Standing) => s.remainingMs ?? Infinity;
const compare = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);

export function compareWaiting(a: Standing, b: Standing): number {
  return (
    urgency(a) - urgency(b) ||
    // Of two as urgent, the one that can be answered here.
    Number(a.elsewhere) - Number(b.elsewhere) ||
    compare(expiry(a), expiry(b)) ||
    a.sinceMs - b.sinceMs ||
    byId(a, b)
  );
}

/** A finished turn whose cache is gone: nothing more is lost by leaving it. */
export function isColdTurn(s: Standing): boolean {
  return s.section === 'waiting' && s.need === 'turn' && s.phase === 'cold';
}

export interface Sections {
  /** Most urgent first. */
  waiting: Standing[];
  running: Standing[];
  idle: Standing[];
  /** Plain terminals, which are listed under Idle, newest first. */
  terminals: PtyInfo[];
}

/** Running and idle ones are in an order that does not change while they run. */
const settled = (a: Standing, b: Standing) =>
  Number(a.elsewhere) - Number(b.elsewhere) || b.startedAtMs - a.startedAtMs || byId(a, b);

export function buildSections(standings: Iterable<Standing>, terminals: readonly PtyInfo[]): Sections {
  const sections: Sections = { waiting: [], running: [], idle: [], terminals: [] };
  for (const s of standings) if (s.section) sections[s.section].push(s);
  sections.waiting.sort(compareWaiting);
  sections.running.sort(settled);
  sections.idle.sort(settled);
  sections.terminals = terminals.slice().sort((a, b) => b.startedAtMs - a.startedAtMs);
  return sections;
}

/** The waiting session that goes cold next, once it is in its last stretch. */
export function soonestLast(waiting: readonly Standing[]): Standing | null {
  let found: Standing | null = null;
  for (const s of waiting) if (s.phase === 'last' && (!found || expiry(s) < expiry(found))) found = s;
  return found;
}

/** Where the one solid fill on screen is: the strip over its terminal, its row, or the status bar. */
export type SolidPlace = 'strip' | 'row' | 'status';

export function solidAt(
  waiting: readonly Standing[],
  screen: { isShown: (id: string) => boolean; isListed: (id: string) => boolean },
): { id: string; where: SolidPlace } | null {
  const s = soonestLast(waiting);
  if (!s) return null;
  return { id: s.id, where: screen.isShown(s.id) ? 'strip' : screen.isListed(s.id) ? 'row' : 'status' };
}

// ── words ────────────────────────────────────────────────────────────────────

export function glyphOf(s: Standing): Glyph {
  if (s.section === 'waiting' || (s.archived && s.need !== null)) return s.need === 'approval' || s.need === 'question' ? 'approval' : 'turn';
  if (s.elsewhere && s.section) return 'elsewhere';
  if (s.section === 'running') return 'working';
  return s.section === 'idle' ? 'idle' : 'past';
}

/** What the session wants or is doing, in a few words. Never more than is known. */
export function stateWords(s: Standing): string {
  let words: string;
  if (s.section === 'running') words = 'Working';
  else if (s.ready) words = 'Ready, nothing asked yet';
  else if (s.need === 'approval' || s.need === 'question') words = s.reported ? 'Needs your answer' : 'May need your approval';
  else if (s.need === 'turn') words = 'Your turn';
  else words = s.section === 'idle' ? 'Idle' : 'Past session';
  if (s.archived) words = `Archived: ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
  return s.elsewhere && s.section ? `${words}, in another window` : words;
}

/** "0:44 left", "17m left", "cold 22 min ago"; '' when there is nothing to say. An estimate. */
export function cacheWords(s: Standing, nowMs: number): string {
  if (s.phase === 'none') return '';
  if (s.phase === 'cold') return s.coldAtMs === null ? 'cold' : `cold ${relativeTime(s.coldAtMs, nowMs)}`;
  // While the agent works each turn renews it, so it does not tick at anyone.
  if (s.phase === 'hold') return `${Math.max(1, Math.floor(s.remainingMs! / 60_000))}m left`;
  return `${cacheLabel(s.remainingMs!)} left`;
}
