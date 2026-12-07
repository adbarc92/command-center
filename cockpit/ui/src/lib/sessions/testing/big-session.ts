// Long sessions for the performance checks. Test support only; nothing in the app imports this file.

import { agentSays, calls, operator, results } from '../talk-testkit';
import type { TranscriptEntry } from '../types';

/**
 * A session of exactly `entries` entries whose last turn is still going on.
 * `turns`: many short turns (a question, a call, its result, a step, an answer), the last one open.
 * `one-turn`: one question, then calls, results and steps, all of it a single turn.
 */
export function bigSession(entries: number, shape: 'turns' | 'one-turn'): TranscriptEntry[] {
  const list: TranscriptEntry[] = [];
  let n = 0;
  if (shape === 'one-turn') {
    list.push(operator('Do the big job'));
    while (list.length < entries) {
      const id = `call-${++n}`;
      for (const next of [() => calls({ id, target: `step ${n}` }), () => results(id), () => agentSays(`Step ${n} is done.`)]) {
        if (list.length < entries) list.push(next());
      }
    }
    return list;
  }
  while (list.length < entries) {
    const id = `call-${++n}`;
    const turn = [
      () => operator(`Question ${n}`),
      () => calls({ id, target: `look ${n}` }),
      () => results(id),
      () => agentSays(`Looking at ${n}.`),
      () => agentSays(`Answer ${n}.`, { stopReason: 'end_turn' }),
    ];
    for (const next of turn) if (list.length < entries) list.push(next());
  }
  // The last turn goes on: it has not ended.
  const end = list.at(-1)!;
  if (end.stopReason === 'end_turn') list[list.length - 1] = agentSays('Still looking.', { uuid: end.uuid });
  return list;
}

/** How many entries the last turn has: from the operator's last question to the end. */
export function openTurnSize(list: readonly TranscriptEntry[]): number {
  const start = list.findLastIndex((entry) => entry.role === 'user' && entry.userKind === 'operator');
  return list.length - Math.max(start, 0);
}
