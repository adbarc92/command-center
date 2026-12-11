// Telling the operator, outside the window, that a session is waiting for them. Pure: what waits
// now, what the screen shows and what the operator chose go in; what to say, if anything, comes out.
//
// A session waits when it is listed under Waiting on you (attention.ts), and one wait is told from
// the next as Next tells them apart (walk.ts `episode`). Each wait is told of once at most, when it
// begins, and only if the operator cannot see it then; one that leaves the list and comes back is
// the same wait. Waits that began before the app was watching are never told of, nor waits that are
// only guessed at (see `Waiter.sure`). Waits that begin within a moment of each other are told of
// in one alert.

import type { Standing } from './attention';
import { episode } from './walk';

/** Waits that begin this close after the first are told of together. */
export const COALESCE_MS = 2000;

/** Minimum gap between OS alerts for waiters sharing a `cooldownKey` (e.g., one external source). */
export const EXTERNAL_ALERT_COOLDOWN_MS = 60_000;

/** Upper bound on inactive entries retained in `AlertState.seen`. */
export const MAX_SEEN = 500;

export interface AlertSettings {
  /** Notifications at all. */
  enabled: boolean;
  /** Only while the window does not have the focus; otherwise also for a session out of sight. */
  onlyInBackground: boolean;
}

/** A session that waits, as an alert speaks of it. */
export interface Waiter {
  id: string;
  /** Which of its waits this is. */
  episode: string;
  /** When the wait began, as far as is known. */
  sinceMs: number;
  /** Its folder, by the name the operator knows it by. */
  project: string;
  /** Why it waits, in one plain line. */
  why: string;
  /**
   * The agent says it waits, or the transcript shows its turn finished. Not so for a tool call
   * that has gone quiet, or a reply slow to come, without a word from the agent: a long build or
   * test run looks the same. Only sure waits are told of.
   */
  sure: boolean;
  /** Optional per-source rate-limit bucket (used for untrusted external feeds). */
  cooldownKey?: string;
}

export interface AlertScreen {
  /** The app's window has the focus. */
  focused: boolean;
  /** The session is in front in one of the groups. */
  isShown: (id: string) => boolean;
}

export interface Alert {
  title: string;
  body: string;
  ids: string[];
  /** Flash the taskbar button too: the window does not have the focus. */
  flash: boolean;
}

export interface AlertState {
  /** When watching began; null until the first look. */
  watchingSinceMs: number | null;
  /** The wait each waiting session is in, as last seen. */
  waits: ReadonlyMap<string, string>;
  /** The last wait seen of every session that has waited while the app ran, waiting now or not. */
  seen: ReadonlyMap<string, string>;
  /** Waits to tell of, and when. */
  batch: { dueAtMs: number; waiters: readonly Waiter[] } | null;
  /** Per-cooldownKey suppression timestamps (ms), updated when an alert fires. */
  cooledUntil?: ReadonlyMap<string, number>;
}

export const initialAlerts: AlertState = { watchingSinceMs: null, waits: new Map(), seen: new Map(), batch: null };

/** Why a session waits, in one plain line. Never more than is known. */
export function whyWaiting(s: Pick<Standing, 'need' | 'reported' | 'reason' | 'elsewhere'>): string {
  let why: string;
  if (s.need === 'approval' || s.need === 'question') why = s.reported ? 'Needs your answer to go on' : 'May need your approval to go on';
  else if (s.reason.startsWith('No reply for a while')) why = 'Has not replied for a while';
  else why = 'Finished its turn';
  return s.elsewhere ? `${why}, in another window` : why;
}

/** A guess from the transcript is sure only for a finished turn (see `Waiter.sure`). */
function isSure(s: Pick<Standing, 'need' | 'reported' | 'reason'>): boolean {
  return s.reported || (s.need === 'turn' && !s.reason.startsWith('No reply for a while'));
}

export function waiterOf(s: Standing, project: string): Waiter {
  return { id: s.id, episode: episode(s), sinceMs: s.sinceMs, project, why: whyWaiting(s), sure: isSure(s) };
}

/** Whether a wait that begins now is to be told of. */
export function wanted(id: string, screen: AlertScreen, settings: AlertSettings): boolean {
  if (!settings.enabled) return false;
  if (!screen.focused) return true;
  return !settings.onlyInBackground && !screen.isShown(id);
}

function boundSeen(prev: ReadonlyMap<string, string>, waits: ReadonlyMap<string, string>): Map<string, string> {
  const seen = new Map([...prev, ...waits]);
  if (seen.size <= MAX_SEEN) return seen;
  for (const key of seen.keys()) {
    if (seen.size <= MAX_SEEN) break;
    if (!waits.has(key)) seen.delete(key);
  }
  return seen;
}

function inCooldown(w: Waiter, cooledUntil: ReadonlyMap<string, number> | undefined, nowMs: number): boolean {
  return Boolean(w.cooldownKey && (cooledUntil?.get(w.cooldownKey) ?? 0) > nowMs);
}

/**
 * The state after a look at what waits now. The first look only learns what already waits. After
 * that, a sure wait not seen before, begun since watching began, is put in the batch if it is
 * wanted. Waits in the batch that have ended are taken out.
 */
export function observe(
  state: AlertState,
  waiting: readonly Waiter[],
  screen: AlertScreen,
  settings: AlertSettings,
  nowMs: number,
): AlertState {
  const waits = new Map(waiting.map((w) => [w.id, w.episode]));
  const seen = boundSeen(state.seen, waits);
  const cooledUntil = state.cooledUntil;
  if (state.watchingSinceMs === null) return { watchingSinceMs: nowMs, waits, seen, batch: null, cooledUntil };
  const since = state.watchingSinceMs;
  const begun = waiting.filter((w) => state.seen.get(w.id) !== w.episode && w.sinceMs >= since);
  const kept = (state.batch?.waiters ?? []).filter((w) => waits.get(w.id) === w.episode);
  const added = begun.filter((w) => w.sure && !inCooldown(w, cooledUntil, nowMs) && wanted(w.id, screen, settings));
  const waiters = [...kept, ...added];
  const dueAtMs = kept.length > 0 ? state.batch!.dueAtMs : nowMs + COALESCE_MS;
  return { watchingSinceMs: since, waits, seen, batch: waiters.length > 0 ? { dueAtMs, waiters } : null, cooledUntil };
}

/**
 * Once the batch is due: the alert for the waits in it that still go on and are still wanted, and
 * the state without the batch. Before then, or with nothing to tell, no alert.
 */
export function flush(
  state: AlertState,
  screen: AlertScreen,
  settings: AlertSettings,
  nowMs: number,
): { state: AlertState; alert: Alert | null } {
  const batch = state.batch;
  if (!batch || nowMs < batch.dueAtMs) return { state, alert: null };
  const tell = batch.waiters.filter(
    (w) => state.waits.get(w.id) === w.episode && !inCooldown(w, state.cooledUntil, nowMs) && wanted(w.id, screen, settings),
  );
  if (tell.length === 0) return { state: { ...state, batch: null }, alert: null };
  let cooledUntil = state.cooledUntil;
  const keys = [...new Set(tell.map((w) => w.cooldownKey).filter((k): k is string => Boolean(k)))];
  if (keys.length > 0) {
    const next = new Map<string, number>();
    if (cooledUntil) {
      for (const [k, until] of cooledUntil) {
        if (until > nowMs) next.set(k, until);
      }
    }
    for (const k of keys) next.set(k, nowMs + EXTERNAL_ALERT_COOLDOWN_MS);
    cooledUntil = next;
  }
  return { state: { ...state, batch: null, cooledUntil }, alert: alertFor(tell, screen.focused) };
}

/** "alpha", "alpha and beta", "alpha, beta and gamma". */
function listed(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function alertFor(waiters: readonly Waiter[], focused: boolean): Alert {
  const ids = waiters.map((w) => w.id);
  const flash = !focused;
  if (waiters.length === 1) {
    const [w] = waiters;
    return { title: `${w.project || 'A session'} is waiting for you`, body: w.why, ids, flash };
  }
  const projects = [...new Set(waiters.map((w) => w.project).filter(Boolean))];
  const body = projects.length > 0 ? `In ${listed(projects)}` : 'Open Vantage to see them';
  return { title: `${waiters.length} sessions are waiting for you`, body, ids, flash };
}
