// Telling the operator, outside the window, that a session is waiting for them. Pure: what waits
// now, what the screen shows and what the operator chose go in; what to say, if anything, comes out.
//
// A session waits when it is listed under Waiting on you (attention.ts), and one wait is told from
// the next as Next tells them apart (walk.ts `episode`). Each wait is told of once at most, when it
// begins, and only if the operator cannot see it then. Waits that began before the app was watching
// are never told of. Waits that begin within a moment of each other are told of in one alert.

import type { Standing } from './attention';
import { episode } from './walk';

/** Waits that begin this close after the first are told of together. */
export const COALESCE_MS = 2000;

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
  /** Waits to tell of, and when. */
  batch: { dueAtMs: number; waiters: readonly Waiter[] } | null;
}

export const initialAlerts: AlertState = { watchingSinceMs: null, waits: new Map(), batch: null };

/** Why a session waits, in one plain line. Never more than is known. */
export function whyWaiting(s: Pick<Standing, 'need' | 'reported' | 'reason' | 'elsewhere'>): string {
  let why: string;
  if (s.need === 'approval') why = s.reported ? 'Needs your answer to go on' : 'May need your approval to go on';
  else if (s.reason.startsWith('No reply for a while')) why = 'Has not replied for a while';
  else why = 'Finished its turn';
  return s.elsewhere ? `${why}, in another window` : why;
}

export function waiterOf(s: Standing, project: string): Waiter {
  return { id: s.id, episode: episode(s), sinceMs: s.sinceMs, project, why: whyWaiting(s) };
}

/** Whether a wait that begins now is to be told of. */
export function wanted(id: string, screen: AlertScreen, settings: AlertSettings): boolean {
  if (!settings.enabled) return false;
  if (!screen.focused) return true;
  return !settings.onlyInBackground && !screen.isShown(id);
}

/**
 * The state after a look at what waits now. The first look only learns what already waits. After
 * that, a wait that has begun since the last look, and since watching began, is put in the batch if
 * it is wanted. Waits in the batch that have ended are taken out.
 */
export function observe(
  state: AlertState,
  waiting: readonly Waiter[],
  screen: AlertScreen,
  settings: AlertSettings,
  nowMs: number,
): AlertState {
  const waits = new Map(waiting.map((w) => [w.id, w.episode]));
  if (state.watchingSinceMs === null) return { watchingSinceMs: nowMs, waits, batch: null };
  const since = state.watchingSinceMs;
  const begun = waiting.filter((w) => state.waits.get(w.id) !== w.episode && w.sinceMs >= since);
  const kept = (state.batch?.waiters ?? []).filter((w) => waits.get(w.id) === w.episode);
  const added = begun.filter((w) => wanted(w.id, screen, settings));
  const waiters = [...kept, ...added];
  const dueAtMs = kept.length > 0 ? state.batch!.dueAtMs : nowMs + COALESCE_MS;
  return { watchingSinceMs: since, waits, batch: waiters.length > 0 ? { dueAtMs, waiters } : null };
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
  const tell = batch.waiters.filter((w) => state.waits.get(w.id) === w.episode && wanted(w.id, screen, settings));
  return { state: { ...state, batch: null }, alert: tell.length > 0 ? alertFor(tell, screen.focused) : null };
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
