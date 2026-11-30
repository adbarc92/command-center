// Where the operator has been: back and forward, and the sessions used most recently. Keys are tab
// keys. Nothing here knows about Next and Return, which have a place of their own (walk.ts).

export const TRAIL_MAX = 50;
export const RECENT_MAX = 30;

export interface Trail {
  readonly entries: readonly string[];
  /** The entry in front; -1 when there is none. */
  readonly at: number;
}

export const emptyTrail: Trail = { entries: [], at: -1 };

/** Going somewhere new: what was ahead is gone. */
export function visit(trail: Trail, key: string): Trail {
  if (trail.entries[trail.at] === key) return trail;
  const entries = [...trail.entries.slice(0, trail.at + 1), key].slice(-TRAIL_MAX);
  return { entries, at: entries.length - 1 };
}

/** The next entry in this direction that can still be shown and is not `current`. */
export function peek(
  trail: Trail,
  by: 1 | -1,
  usable: (key: string) => boolean,
  current: string | null = trail.entries[trail.at] ?? null,
): { trail: Trail; key: string } | null {
  for (let at = trail.at + by; at >= 0 && at < trail.entries.length; at += by) {
    const key = trail.entries[at];
    if (key !== current && usable(key)) return { trail: { entries: trail.entries, at }, key };
  }
  return null;
}

export function renameTrail(trail: Trail, moves: ReadonlyMap<string, string>): Trail {
  if (!trail.entries.some((k) => moves.has(k))) return trail;
  return { entries: trail.entries.map((k) => moves.get(k) ?? k), at: trail.at };
}

// ── most recently used ───────────────────────────────────────────────────────

/** Newest first. */
export function touchRecent(recent: readonly string[], key: string): string[] {
  return [key, ...recent.filter((k) => k !== key)].slice(0, RECENT_MAX);
}

export function renameRecent(recent: readonly string[], moves: ReadonlyMap<string, string>): string[] {
  return [...new Set(recent.map((k) => moves.get(k) ?? k))];
}

/** A round of most-recent switching: held, moved through, let go. */
export interface Cycle {
  readonly keys: readonly string[];
  readonly at: number;
}

/** Null when there is nowhere else to go. The list is fixed for the round, so it does not move. */
export function startCycle(recent: readonly string[], current: string | null, by: 1 | -1): Cycle | null {
  const others = recent.filter((k) => k !== current);
  if (others.length === 0) return null;
  const keys = current === null ? others : [current, ...others];
  return { keys, at: by === -1 ? keys.length - 1 : current === null ? 0 : 1 };
}

export function stepCycle(cycle: Cycle, by: 1 | -1): Cycle {
  return { keys: cycle.keys, at: (cycle.at + by + cycle.keys.length) % cycle.keys.length };
}

/** What a tab shows has become another session: the round goes on, with it where it was. */
export function renameCycle(cycle: Cycle, moves: ReadonlyMap<string, string>): Cycle {
  if (!cycle.keys.some((k) => moves.has(k))) return cycle;
  const chosen = moves.get(cycle.keys[cycle.at]) ?? cycle.keys[cycle.at];
  const keys = renameRecent(cycle.keys, moves);
  return { keys, at: keys.indexOf(chosen) };
}
