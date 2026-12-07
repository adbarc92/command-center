import { describe, expect, it } from 'vitest';
import {
  buildSections,
  cacheWords,
  glyphOf,
  isColdTurn,
  lastStretchMs,
  solidAt,
  soonestLast,
  standingOf,
  stateWords,
  staysArchived,
  type Standing,
  type StandingInput,
} from './attention';
import { T0, ptyInfo, summary } from './testkit';

const MIN = 60_000;
const START = T0 - 3 * 3_600_000;
const cache = (leftMs: number, ttlSeconds = 3600) => ({ lastTouchMs: T0 + leftMs - ttlSeconds * 1000, ttlSeconds, cachedTokens: 80_000 });

function input(over: Partial<StandingInput> = {}): StandingInput {
  return {
    id: 'a',
    summary: summary({ lastActivityMs: T0 - 10 * MIN, cache: cache(20 * MIN) }),
    pty: ptyInfo({ startedAtMs: START }),
    live: { status: 'idle', statusSinceMs: T0 - 10 * MIN },
    status: { status: 'waiting', reason: 'Your turn' },
    elsewhere: false,
    archivedAtMs: null,
    nowMs: T0,
    ...over,
  };
}
const standing = (over: Partial<StandingInput> = {}): Standing => standingOf(input(over));
/** A waiting session with so much time left on its cache (null: nothing known). */
function waiting(id: string, leftMs: number | null, over: Partial<StandingInput> = {}, ttl = 3600): Standing {
  return standing({ id, summary: summary({ id, lastActivityMs: T0 - 10 * MIN, cache: leftMs === null ? null : cache(leftMs, ttl) }), ...over });
}
const approval: Partial<StandingInput> = { live: { status: 'waiting', statusSinceMs: T0 - MIN }, status: { status: 'waiting', reason: 'Needs your answer' } };

describe('where a session stands', () => {
  it('is waiting when its turn has ended, with what the cache has left', () => {
    expect(standing()).toMatchObject({ section: 'waiting', need: 'turn', here: true, phase: 'warm', remainingMs: 20 * MIN, burning: true, reported: true });
    expect(standing().fraction).toBeCloseTo(1 / 3);
  });

  it('needs an answer when the agent says it waits, or a tool call has been quiet', () => {
    expect(standing(approval)).toMatchObject({ need: 'approval', reported: true });
    const guess = standing({ live: null, status: { status: 'waiting', reason: 'May be waiting for your approval' } });
    expect(guess).toMatchObject({ need: 'approval', reported: false });
    expect([stateWords(standing(approval)), stateWords(guess)]).toEqual(['Needs your answer', 'May need your approval']);
  });

  it('is running while it works, here or elsewhere, and then nothing burns', () => {
    const working = { status: { status: 'working' as const, reason: 'Busy' }, live: { status: 'busy' as const, statusSinceMs: null } };
    expect(standing(working)).toMatchObject({ section: 'running', phase: 'hold', burning: false, need: null });
    const there = standing({ ...working, pty: null, elsewhere: true });
    expect(there).toMatchObject({ section: 'running', here: false, elsewhere: true });
    expect([glyphOf(there), stateWords(there)]).toEqual(['elsewhere', 'Working, in another window']);
  });

  it('is in no section while archived, whatever it wants, and keeps its mark', () => {
    const archived = standing({ ...approval, archivedAtMs: T0, summary: summary({ cache: cache(2 * MIN) }) });
    expect(archived).toMatchObject({ section: null, archived: true, need: 'approval', phase: 'last', burning: false });
    expect([glyphOf(archived), stateWords(archived)]).toEqual(['approval', 'Archived: needs your answer']);
    const past = standing({ pty: null, live: null, status: { status: 'idle', reason: 'Not running here' }, archivedAtMs: T0 });
    expect([past.section, past.archived, glyphOf(past), stateWords(past)]).toEqual([null, true, 'past', 'Archived: past session']);
    // Once it works it is not.
    expect(standing({ archivedAtMs: T0, status: { status: 'working', reason: 'Busy' } })).toMatchObject({ section: 'running', archived: false });
  });

  it('is idle while nothing has been asked of it', () => {
    expect(standing({ summary: null })).toMatchObject({ section: 'idle', ready: true, phase: 'none' });
    expect(standing({ pty: ptyInfo({ startedAtMs: T0 }) })).toMatchObject({ section: 'idle', ready: true });
    // An approval is never "ready".
    expect(standing({ ...approval, pty: ptyInfo({ startedAtMs: T0 }) })).toMatchObject({ section: 'waiting', ready: false });
    expect(standing({ status: { status: 'idle', reason: 'Open, quiet' } }).section).toBe('idle');
  });

  it('is in no section once it has ended, or is only open elsewhere for all anyone knows', () => {
    const ended = { pty: ptyInfo({ alive: false }), live: null, status: { status: 'idle' as const, reason: 'Ended' } };
    expect(standing(ended)).toMatchObject({ section: null, burning: false });
    expect(glyphOf(standing(ended))).toBe('past');
    expect(standing({ pty: null, elsewhere: true, live: { status: 'idle', statusSinceMs: null }, status: { status: 'idle', reason: '' } }).section).toBe('idle');
  });

  it('burns in the last stretch also while idle, and never once cold', () => {
    expect(standing({ status: { status: 'idle', reason: 'Open, quiet' }, summary: summary({ cache: cache(2 * MIN) }) })).toMatchObject({ section: 'idle', phase: 'last', burning: true });
    expect(waiting('a', -MIN)).toMatchObject({ phase: 'cold', remainingMs: null, fraction: 0, coldAtMs: T0 - MIN, burning: false });
    expect(waiting('a', null)).toMatchObject({ phase: 'none', burning: false });
  });

  it('a running session stays cold; a past one soon has nothing to say', () => {
    const cold = summary({ cache: cache(-5 * 3_600_000) });
    expect(standing({ summary: cold }).phase).toBe('cold');
    const past = { pty: null, live: null, status: { status: 'idle' as const, reason: 'Not running here' } };
    expect(standing({ ...past, summary: cold }).phase).toBe('none');
    expect(standing({ ...past, summary: summary({ cache: cache(-20 * MIN) }) }).phase).toBe('cold');
    // For an hour after it expired, to the millisecond.
    const expired = (agoMs: number) => standing({ ...past, summary: summary({ cache: cache(-agoMs, 300) }) });
    expect([expired(0), expired(3_600_000), expired(3_600_001)].map((s) => s.phase)).toEqual(['cold', 'cold', 'none']);
    expect([expired(0), expired(3_600_001)].map((s) => cacheWords(s, T0))).toEqual(['cold just now', '']);
  });

  it('counts down from the last touch plus the lifetime, the same for 5 minutes and an hour', () => {
    const touched = (agoMs: number, ttlSeconds: number) =>
      standing({ summary: summary({ cache: { lastTouchMs: T0 - agoMs, ttlSeconds, cachedTokens: 1 } }) });
    expect(touched(MIN, 300)).toMatchObject({ remainingMs: 4 * MIN, fraction: 0.8 });
    expect(cacheWords(touched(MIN, 300), T0)).toBe('4:00 left');
    expect([touched(150_000, 300), touched(1_800_000, 3600)].map((s) => s.fraction)).toEqual([0.5, 0.5]);
    expect(touched(10 * 3_600_000, 3600)).toMatchObject({ remainingMs: null, fraction: 0, phase: 'cold' });
  });

  it('follows the countdown through a whole 5 minute lifetime', () => {
    const at = (leftMs: number) => waiting('a', leftMs, {}, 300).phase;
    expect([300_000, 60_001, 60_000, 1, 0].map(at)).toEqual(['warm', 'warm', 'last', 'last', 'cold']);
  });

  it('counts a cache touched in the future as full, and ignores one without a lifetime', () => {
    expect(waiting('a', 90 * MIN)).toMatchObject({ remainingMs: 60 * MIN, fraction: 1 });
    expect(standing({ summary: summary({ cache: { lastTouchMs: T0, ttlSeconds: 0, cachedTokens: 1 } }) }).phase).toBe('none');
  });
});

describe('the last stretch', () => {
  it('is a fifth of 5 minutes, a twelfth of an hour, and 5 minutes at most', () => {
    expect([300, 3600, 60, 7200].map((s) => lastStretchMs(s) / 1000)).toEqual([60, 300, 12, 300]);
    expect([waiting('a', 60_000, {}, 300).phase, waiting('a', 60_001, {}, 300).phase]).toEqual(['last', 'warm']);
  });
});

describe('the order of those that wait', () => {
  const order = (list: Standing[]) => buildSections(list, []).waiting.map((s) => s.id);

  it('is the last stretch, then answers, then finished turns: warm, unknown, cold', () => {
    const list = [
      waiting('cold', -MIN),
      waiting('unknown', null),
      waiting('warm', 40 * MIN),
      waiting('answer', 50 * MIN, approval),
      waiting('last', 4 * MIN),
    ];
    expect(order(list)).toEqual(['last', 'answer', 'warm', 'unknown', 'cold']);
    expect(order(list.reverse())).toEqual(['last', 'answer', 'warm', 'unknown', 'cold']);
  });

  it('puts an answer before a finished turn however little time that has, short of the last stretch', () => {
    expect(order([waiting('turn', 6 * MIN), waiting('answer', null, approval), waiting('cold-answer', -MIN, approval)])).toEqual([
      'answer',
      'cold-answer',
      'turn',
    ]);
  });

  it('among equals: those here first, then the sooner cold, then the longer waiting', () => {
    expect(order([waiting('b', 30 * MIN), waiting('a', 20 * MIN)])).toEqual(['a', 'b']);
    expect(order([waiting('there', 10 * MIN, { pty: null, elsewhere: true }), waiting('here', 30 * MIN)])).toEqual(['here', 'there']);
    const since = (id: string, at: number) => waiting(id, null, { live: { status: 'idle', statusSinceMs: at } });
    expect(order([since('new', T0 - MIN), since('old', T0 - 9 * MIN)])).toEqual(['old', 'new']);
    expect(order([waiting('b', null), waiting('a', null)])).toEqual(['a', 'b']);
  });

  it('knows the turns that nothing more is lost by leaving', () => {
    expect([waiting('a', -MIN), waiting('a', -MIN, approval), waiting('a', MIN)].map(isColdTurn)).toEqual([true, false, false]);
  });
});

describe('the other sections', () => {
  it('keep an order that does not change while sessions run, plain terminals apart', () => {
    const at = (id: string, startedAtMs: number) =>
      standing({ id, pty: ptyInfo({ startedAtMs }), status: { status: 'working', reason: 'Busy' }, live: null });
    const { running, terminals } = buildSections(
      [at('old', 1), at('new', 3), at('mid', 2)],
      [ptyInfo({ ptyId: 'x', startedAtMs: 1 }), ptyInfo({ ptyId: 'y', startedAtMs: 2 })],
    );
    expect(running.map((s) => s.id)).toEqual(['new', 'mid', 'old']);
    expect(terminals.map((t) => t.ptyId)).toEqual(['y', 'x']);
  });
});

describe('the one solid fill', () => {
  const list = [waiting('a', 4 * MIN), waiting('b', 2 * MIN), waiting('c', 40 * MIN)];
  const at = (shown: boolean, listed: boolean) => solidAt(list, { isShown: () => shown, isListed: () => listed });

  it('is on the waiting session that goes cold next, wherever that can be seen', () => {
    expect(soonestLast(list)?.id).toBe('b');
    expect(at(true, true)).toEqual({ id: 'b', where: 'strip' });
    expect(at(false, true)).toEqual({ id: 'b', where: 'row' });
    expect(at(false, false)).toEqual({ id: 'b', where: 'status' });
  });

  it('is nowhere while nothing is in its last stretch', () => {
    expect(solidAt([waiting('c', 40 * MIN), waiting('d', -MIN)], { isShown: () => true, isListed: () => true })).toBeNull();
  });
});

describe('archiving', () => {
  const s = summary({ lastActivityMs: T0 - MIN });
  it('lasts until the session goes on, by its process or by its transcript', () => {
    expect(staysArchived(T0, 'waiting', s, null)).toBe(true);
    expect(staysArchived(T0, 'waiting', s, { statusSinceMs: T0 - 5 })).toBe(true);
    expect(staysArchived(T0, 'working', s, null)).toBe(false);
    expect(staysArchived(T0, 'waiting', summary({ lastActivityMs: T0 + 1 }), null)).toBe(false);
    expect(staysArchived(T0, 'waiting', s, { statusSinceMs: T0 + 1 })).toBe(false);
    expect(staysArchived(T0, 'waiting', null, null)).toBe(true);
  });
});

describe('the time, in words', () => {
  it('says "left" or "cold … ago", and only whole minutes while the agent works', () => {
    expect(cacheWords(waiting('a', 44_000, {}, 300), T0)).toBe('0:44 left');
    expect(cacheWords(waiting('a', 17 * MIN), T0)).toBe('17m left');
    expect(cacheWords(waiting('a', -22 * MIN), T0)).toBe('cold 22 min ago');
    expect(cacheWords(waiting('a', null), T0)).toBe('');
    const working = waiting('a', 3 * MIN + 20_000, { status: { status: 'working', reason: 'Busy' } }, 300);
    expect(cacheWords(working, T0)).toBe('3m left');
  });
});

describe('subagent-gated turn status (O20)', () => {
  it('keeps a stopped main session in running while background subagents run', () => {
    const two = standing({ activeSubagents: 2 });
    expect(two).toMatchObject({
      status: 'working',
      reason: '2 subagents running',
      section: 'running',
      need: null,
      phase: 'hold',
      burning: false,
    });
    expect(glyphOf(two)).toBe('working');
    expect(stateWords(two)).toBe('Working');

    const one = standing({
      status: { status: 'idle', reason: 'Open, quiet' },
      activeSubagents: 1,
    });
    expect(one).toMatchObject({
      status: 'working',
      reason: '1 subagent running',
      section: 'running',
      need: null,
    });

    const sections = buildSections([two], []);
    expect(sections.waiting).toEqual([]);
    expect(sections.running.map((s) => s.id)).toEqual(['a']);
  });

  it('flips back to waiting ("Your turn") when subagents finish', () => {
    const done = standing({ activeSubagents: 0 });
    expect(done).toMatchObject({
      status: 'waiting',
      reason: 'Your turn',
      section: 'waiting',
      need: 'turn',
      burning: true,
    });
    expect(stateWords(done)).toBe('Your turn');
  });

  it('still waits on the operator for explicit approval or question cards while subagents run', () => {
    const ask = standing({ ...approval, activeSubagents: 2 });
    expect(ask).toMatchObject({
      status: 'waiting',
      reason: 'Needs your answer',
      section: 'waiting',
      need: 'approval',
    });

    const question = standing({ ...approval, question: true, activeSubagents: 1 });
    expect(question).toMatchObject({
      status: 'waiting',
      reason: 'Needs your answer',
      section: 'waiting',
      need: 'question',
    });

    const guess = standing({
      live: null,
      status: { status: 'waiting', reason: 'May be waiting for your approval' },
      activeSubagents: 2,
    });
    expect(guess).toMatchObject({
      status: 'waiting',
      section: 'waiting',
      need: 'approval',
    });
  });
});
