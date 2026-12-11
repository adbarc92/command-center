import { describe, expect, it } from 'vitest';
import {
  alertFor,
  COALESCE_MS,
  EXTERNAL_ALERT_COOLDOWN_MS,
  flush,
  initialAlerts,
  MAX_SEEN,
  observe,
  waiterOf,
  wanted,
  whyWaiting,
  type AlertScreen,
  type AlertSettings,
  type AlertState,
  type Waiter,
} from './alerts';
import { standingOf, type StandingInput } from './attention';
import { T0, ptyInfo, summary } from './testkit';

const ON: AlertSettings = { enabled: true, onlyInBackground: true };
const EVERYWHERE: AlertSettings = { enabled: true, onlyInBackground: false };
const OFF: AlertSettings = { enabled: false, onlyInBackground: true };
const AWAY: AlertScreen = { focused: false, isShown: () => false };
const looking = (...shown: string[]): AlertScreen => ({ focused: true, isShown: (id) => shown.includes(id) });

/** A session that waits, in a wait that began at `sinceMs`. */
function w(id: string, sinceMs = T0, over: Partial<Waiter> = {}): Waiter {
  return { id, episode: `turn:${sinceMs}`, sinceMs, project: id, why: 'Finished its turn', sure: true, ...over };
}

/** Watching since T0, with `before` already waiting then. */
function watching(before: Waiter[] = []): AlertState {
  return observe(initialAlerts, before, AWAY, ON, T0);
}

/** One look at `now`, then the batch flushed once it is due. */
function lookThenFlush(state: AlertState, waiting: Waiter[], screen = AWAY, settings = ON, now = T0 + 1000) {
  const looked = observe(state, waiting, screen, settings, now);
  return flush(looked, screen, settings, now + COALESCE_MS);
}

describe('why a session waits', () => {
  const base = { need: null, reported: false, reason: '', elsewhere: false } as const;
  it('says it plainly, from what is known of it', () => {
    expect(whyWaiting({ ...base, need: 'approval', reported: true })).toBe('Needs your answer to go on');
    expect(whyWaiting({ ...base, need: 'approval', reported: false })).toBe('May need your approval to go on');
    expect(whyWaiting({ ...base, need: 'turn', reason: 'Your turn' })).toBe('Finished its turn');
    expect(whyWaiting({ ...base, need: 'turn', reason: 'No reply for a while' })).toBe('Has not replied for a while');
    expect(whyWaiting({ ...base, need: 'turn', reason: 'Your turn, in another window', elsewhere: true })).toBe(
      'Finished its turn, in another window',
    );
  });

  it('is taken with the wait from where the session stands', () => {
    const input: StandingInput = {
      id: 'a',
      summary: summary({ lastActivityMs: T0 - 60_000 }),
      pty: ptyInfo({ startedAtMs: T0 - 3_600_000 }),
      live: { status: 'waiting', statusSinceMs: T0 - 5000 },
      status: { status: 'waiting', reason: 'Needs your answer' },
      elsewhere: false,
      archivedAtMs: null,
      nowMs: T0,
    };
    expect(waiterOf(standingOf(input), 'alpha')).toEqual({
      id: 'a',
      episode: `approval:${T0 - 5000}`,
      sinceMs: T0 - 5000,
      project: 'alpha',
      why: 'Needs your answer to go on',
      sure: true,
    });
  });
});

describe('which waits are sure enough to tell of', () => {
  /** A session in a terminal here, last written to at `lastActivityMs`, looked at `nowMs`. */
  function standing(over: Partial<StandingInput>, lastEntry: 'assistant_text' | 'tool_use' | 'tool_result' = 'assistant_text') {
    const nowMs = over.nowMs ?? T0;
    const lastActivityMs = nowMs - 30 * 60_000;
    const input: StandingInput = {
      id: 'a',
      summary: summary({ lastEntry, lastActivityMs, fileMtimeMs: lastActivityMs }),
      pty: ptyInfo({ startedAtMs: T0 - 3_600_000 }),
      live: null,
      status: { status: 'waiting', reason: 'Your turn' },
      elsewhere: false,
      archivedAtMs: null,
      nowMs,
      ...over,
    };
    return waiterOf(standingOf(input), 'alpha');
  }

  it('are those the agent reports, and turns the transcript shows finished', () => {
    expect(standing({ live: { status: 'waiting', statusSinceMs: T0 - 5000 }, status: { status: 'waiting', reason: 'Needs your answer' } }).sure).toBe(true);
    expect(standing({ live: { status: 'idle', statusSinceMs: T0 - 5000 }, status: { status: 'waiting', reason: 'Your turn' } }).sure).toBe(true);
    expect(standing({ status: { status: 'waiting', reason: 'Your turn' } }).sure).toBe(true);
  });

  it('are not a tool call that has gone quiet, nor a reply that is slow to come, without a report', () => {
    // A long build or test run looks the same as a tool call held for approval.
    const tool = standing({ status: { status: 'waiting', reason: 'May be waiting for your approval' } }, 'tool_use');
    expect(tool).toMatchObject({ why: 'May need your approval to go on', sure: false });
    const slow = standing({ status: { status: 'waiting', reason: 'No reply for a while' } }, 'tool_result');
    expect(slow).toMatchObject({ why: 'Has not replied for a while', sure: false });
  });
});

describe('whether a wait is told of', () => {
  it('is always so while the window is in the background', () => {
    expect(wanted('a', AWAY, ON)).toBe(true);
    expect(wanted('a', AWAY, EVERYWHERE)).toBe(true);
  });

  it('is never so for a session in front of the operator while the window has the focus', () => {
    expect(wanted('a', looking('a'), ON)).toBe(false);
    expect(wanted('a', looking('a'), EVERYWHERE)).toBe(false);
  });

  it('is so for one out of sight in a focused window only when asked for', () => {
    expect(wanted('a', looking('b'), ON)).toBe(false);
    expect(wanted('a', looking('b'), EVERYWHERE)).toBe(true);
  });

  it('is never so with notifications off', () => {
    expect(wanted('a', AWAY, OFF)).toBe(false);
    expect(wanted('a', looking(), { enabled: false, onlyInBackground: false })).toBe(false);
  });
});

describe('alerts', () => {
  it('say nothing of sessions that were already waiting when the app started', () => {
    const first = observe(initialAlerts, [w('a', T0 - 60_000)], AWAY, ON, T0);
    expect(first).toMatchObject({ watchingSinceMs: T0, batch: null });
    // Still the same wait, and one that began before watching did, seen for the first time.
    const { alert } = lookThenFlush(first, [w('a', T0 - 60_000), w('b', T0 - 30_000)]);
    expect(alert).toBeNull();
  });

  it('say nothing of a wait that changes to another begun before the app started', () => {
    // What the agent reports comes after the first scan, and may move the start of the wait.
    const state = watching([w('a', T0 - 60_000)]);
    const { alert } = lookThenFlush(state, [w('a', T0 - 90_000, { episode: `approval:${T0 - 90_000}` })]);
    expect(alert).toBeNull();
  });

  it('say nothing of a wait that is only guessed at', () => {
    const { alert, state } = lookThenFlush(watching(), [w('a', T0 + 500, { episode: `approval:${T0 + 500}`, sure: false })]);
    expect(alert).toBeNull();
    expect(state.batch).toBeNull();
  });

  it('tell of a session that starts waiting, with its project and why', () => {
    const { alert } = lookThenFlush(watching(), [w('a', T0 + 500, { project: 'alpha', why: 'Needs your answer to go on' })]);
    expect(alert).toEqual({ title: 'alpha is waiting for you', body: 'Needs your answer to go on', ids: ['a'], flash: true });
  });

  it('wait a moment before telling, and tell then', () => {
    const looked = observe(watching(), [w('a', T0 + 500)], AWAY, ON, T0 + 1000);
    expect(flush(looked, AWAY, ON, T0 + 1000 + COALESCE_MS - 1).alert).toBeNull();
    expect(flush(looked, AWAY, ON, T0 + 1000 + COALESCE_MS).alert?.ids).toEqual(['a']);
  });

  it('tell of each wait once', () => {
    const first = lookThenFlush(watching(), [w('a', T0 + 500)]);
    expect(first.alert).not.toBeNull();
    const again = lookThenFlush(first.state, [w('a', T0 + 500)], AWAY, ON, T0 + 10_000);
    expect(again.alert).toBeNull();
  });

  it('tell of the next wait of the same session once it has gone on and waits again', () => {
    const told = lookThenFlush(watching(), [w('a', T0 + 500)]).state;
    const working = observe(told, [], AWAY, ON, T0 + 5000);
    expect(working.waits.has('a')).toBe(false);
    const { alert } = lookThenFlush(working, [w('a', T0 + 6000)], AWAY, ON, T0 + 7000);
    expect(alert?.ids).toEqual(['a']);
  });

  it('say nothing of a wait that comes back to the list after leaving it', () => {
    // Archived, or missed by one poll, and then back: the same wait, which has been told of.
    const told = lookThenFlush(watching(), [w('a', T0 + 500)]).state;
    const aside = observe(told, [], AWAY, EVERYWHERE, T0 + 5000);
    expect(lookThenFlush(aside, [w('a', T0 + 500)], looking(), EVERYWHERE, T0 + 6000).alert).toBeNull();
    // Nor of one that left before it was told of: the operator acted on it.
    const looked = observe(watching(), [w('b', T0 + 500)], AWAY, ON, T0 + 1000);
    const gone = observe(looked, [], AWAY, ON, T0 + 1500);
    expect(lookThenFlush(gone, [w('b', T0 + 500)], AWAY, ON, T0 + 2000).alert).toBeNull();
  });

  it('tell of a new wait that follows the last without a look in between', () => {
    // It was answered and finished its turn between two polls.
    const told = lookThenFlush(watching(), [w('a', T0 + 500, { episode: `approval:${T0 + 500}` })]).state;
    const { alert } = lookThenFlush(told, [w('a', T0 + 3000)], AWAY, ON, T0 + 4000);
    expect(alert?.ids).toEqual(['a']);
  });

  it('drop a wait that ends before it is told of', () => {
    const looked = observe(watching(), [w('a', T0 + 500)], AWAY, ON, T0 + 1000);
    const gone = observe(looked, [], AWAY, ON, T0 + 1500);
    expect(gone.batch).toBeNull();
    expect(flush(gone, AWAY, ON, T0 + 10_000).alert).toBeNull();
  });

  it('say nothing of a session the operator is looking at when it starts waiting, nor later', () => {
    const seen = observe(watching(), [w('a', T0 + 500)], looking('a'), ON, T0 + 1000);
    expect(seen.batch).toBeNull();
    // The operator then leaves the window: that wait has been seen.
    const { alert } = lookThenFlush(seen, [w('a', T0 + 500)], AWAY, ON, T0 + 5000);
    expect(alert).toBeNull();
  });

  it('say nothing while the window has the focus, unless asked to for sessions out of sight', () => {
    expect(lookThenFlush(watching(), [w('a', T0 + 500)], looking('b'), ON).alert).toBeNull();
    const told = lookThenFlush(watching(), [w('a', T0 + 500)], looking('b'), EVERYWHERE).alert;
    expect(told).toMatchObject({ ids: ['a'], flash: false });
  });

  it('say nothing of a wait the operator has come to look at before it is told of', () => {
    const looked = observe(watching(), [w('a', T0 + 500)], AWAY, ON, T0 + 1000);
    expect(flush(looked, looking('a'), ON, T0 + 1000 + COALESCE_MS).alert).toBeNull();
    // Nor once the window has the focus, when only the background is asked for.
    expect(flush(looked, looking(), ON, T0 + 1000 + COALESCE_MS).alert).toBeNull();
  });

  it('say nothing with notifications off, and nothing of what began meanwhile once they are on', () => {
    const off = observe(watching(), [w('a', T0 + 500)], AWAY, OFF, T0 + 1000);
    expect(off.batch).toBeNull();
    expect(lookThenFlush(off, [w('a', T0 + 500)], AWAY, ON, T0 + 5000).alert).toBeNull();
    // Turned off while one is about to be told of.
    const looked = observe(watching(), [w('b', T0 + 500)], AWAY, ON, T0 + 1000);
    expect(flush(looked, AWAY, OFF, T0 + 1000 + COALESCE_MS).alert).toBeNull();
  });

  it('tell of several that begin within a moment of each other in one', () => {
    const one = observe(watching(), [w('a', T0 + 500, { project: 'alpha' })], AWAY, ON, T0 + 1000);
    const waiting = [w('a', T0 + 500, { project: 'alpha' }), w('b', T0 + 1500, { project: 'beta' }), w('c', T0 + 1600, { project: 'gamma' })];
    const three = observe(one, waiting, AWAY, ON, T0 + 2000);
    // The first to begin sets when they are told of.
    expect(flush(three, AWAY, ON, T0 + 1000 + COALESCE_MS - 1).alert).toBeNull();
    const { alert, state } = flush(three, AWAY, ON, T0 + 1000 + COALESCE_MS);
    expect(alert).toEqual({
      title: '3 sessions are waiting for you',
      body: 'In alpha, beta and gamma',
      ids: ['a', 'b', 'c'],
      flash: true,
    });
    expect(state.batch).toBeNull();
  });

  it('tell of one that begins after the last was told of in an alert of its own', () => {
    const first = lookThenFlush(watching(), [w('a', T0 + 500)]);
    const { alert } = lookThenFlush(first.state, [w('a', T0 + 500), w('b', T0 + 8000)], AWAY, ON, T0 + 9000);
    expect(alert).toMatchObject({ title: 'b is waiting for you', ids: ['b'] });
  });

  it('tell of those in a burst that still wait when it is told of', () => {
    const looked = observe(watching(), [w('a', T0 + 500), w('b', T0 + 600)], AWAY, ON, T0 + 1000);
    const { alert } = lookThenFlush(looked, [w('b', T0 + 600)], AWAY, ON, T0 + 1500);
    expect(alert?.ids).toEqual(['b']);
  });

  it('bounds inactive seen entries to MAX_SEEN and enforces per-source cooldownKey throttling', () => {
    let state = watching();
    for (let i = 0; i < MAX_SEEN + 100; i++) {
      state = observe(state, [w(`x:src/item-${i}`, T0 + 1000 + i, { episode: 'ext:waiting' })], AWAY, OFF, T0 + 2000 + i);
    }
    expect(state.seen.size).toBeLessThanOrEqual(MAX_SEEN);

    const first = lookThenFlush(
      watching(),
      [w('x:src/1', T0 + 500, { episode: 'ext:waiting', cooldownKey: 'src' })],
      AWAY,
      ON,
      T0 + 1000,
    );
    expect(first.alert?.ids).toEqual(['x:src/1']);

    const duringCooldown = lookThenFlush(
      first.state,
      [w('x:src/2', T0 + 10_000, { episode: 'ext:waiting', cooldownKey: 'src' })],
      AWAY,
      ON,
      T0 + 11_000,
    );
    expect(duringCooldown.alert).toBeNull();

    const afterCooldown = lookThenFlush(
      duringCooldown.state,
      [w('x:src/3', T0 + EXTERNAL_ALERT_COOLDOWN_MS + 5000, { episode: 'ext:waiting', cooldownKey: 'src' })],
      AWAY,
      ON,
      T0 + EXTERNAL_ALERT_COOLDOWN_MS + 6000,
    );
    expect(afterCooldown.alert?.ids).toEqual(['x:src/3']);
  });
});

describe('what an alert says', () => {
  it('names one project once, and a session without a folder plainly', () => {
    expect(alertFor([w('a', T0, { project: 'alpha' }), w('b', T0, { project: 'alpha' })], false).body).toBe('In alpha');
    expect(alertFor([w('a', T0, { project: 'alpha' }), w('b', T0, { project: 'beta' })], false).body).toBe('In alpha and beta');
    expect(alertFor([w('a', T0, { project: '' })], true)).toMatchObject({ title: 'A session is waiting for you', flash: false });
    expect(alertFor([w('a', T0, { project: '' }), w('b', T0, { project: '' })], false).body).toBe('Open Vantage to see them');
  });
});
