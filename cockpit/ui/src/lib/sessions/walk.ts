// Walking the sessions that wait on the operator.
//
// Next     goes to the most urgent one not visited yet, and starts over only when all were seen.
//          A session that has gone on and waits again has not been seen since.
// Return   the first Next pins where the operator was, and one press goes back there, however
//          many were visited. Going somewhere by hand ends the walk, and the pin with it.

import type { Standing } from './attention';

/** Where the operator was: a tab, or the history view over it. */
export interface Place<H = unknown> {
  key: string | null;
  history: H | null;
}

export interface Walk<H = unknown> {
  origin: Place<H>;
  /** Visited sessions, by id, with the wait they were visited in. */
  seen: ReadonlyMap<string, string>;
}

export interface NextTarget {
  id: string;
  /** Its place among all that wait, from 1, most urgent first. */
  place: number;
  total: number;
}

type Waiting = Pick<Standing, 'id' | 'need' | 'sinceMs'>;

/** Tells one wait of a session from its next. Its cache running down is the same wait. */
export function episode(s: Waiting): string {
  return `${s.need}:${s.sinceMs}`;
}

function wasSeen(walk: Walk | null, s: Waiting): boolean {
  return walk?.seen.get(s.id) === episode(s);
}

/** Where Next goes. `waiting` is most urgent first, `current` the session in front. */
export function nextTarget(waiting: readonly Waiting[], current: string | null, walk: Walk | null): NextTarget | null {
  const others = waiting.filter((s) => s.id !== current);
  const target = others.find((s) => !wasSeen(walk, s)) ?? others[0];
  if (!target) return null;
  return { id: target.id, place: waiting.indexOf(target) + 1, total: waiting.length };
}

/** The walk after going to `target`. `from` is where the operator was. */
export function advance<H>(
  walk: Walk<H> | null,
  waiting: readonly Waiting[],
  current: string | null,
  target: string,
  from: Place<H>,
): Walk<H> {
  const at = waiting.find((s) => s.id === target);
  const here = waiting.find((s) => s.id === current);
  // Everything else has been seen: this is the start of another round.
  const again = !!at && wasSeen(walk, at);
  const seen = new Map(again ? [] : (walk?.seen ?? []));
  for (const s of again ? [at] : [here, at]) if (s) seen.set(s.id, episode(s));
  return { origin: walk?.origin ?? from, seen };
}

/** What a tab shows has become another session. */
export function renameOrigin<H>(walk: Walk<H> | null, moves: ReadonlyMap<string, string>): Walk<H> | null {
  const to = walk?.origin.key ? moves.get(walk.origin.key) : undefined;
  return walk && to !== undefined ? { ...walk, origin: { ...walk.origin, key: to } } : walk;
}
