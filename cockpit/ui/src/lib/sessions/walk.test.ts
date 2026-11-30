import { describe, expect, it } from 'vitest';
import { emptyTrail, peek, renameRecent, renameTrail, startCycle, stepCycle, touchRecent, TRAIL_MAX, visit } from './trail';
import { advance, nextTarget, renameOrigin, type Place, type Walk } from './walk';

const wait = (id: string, sinceMs = 1) => ({ id, need: 'turn' as const, sinceMs });
const place = (key: string | null): Place => ({ key, history: null });

/** Presses Next so many times from `current`, and says where that went. */
function press(list: ReturnType<typeof wait>[], current: string | null, times: number, walk: Walk | null = null) {
  const went: string[] = [];
  for (let i = 0; i < times; i++) {
    const target = nextTarget(list, current, walk);
    if (!target) break;
    walk = advance(walk, list, current, target.id, place(current && `s:${current}`));
    current = target.id;
    went.push(target.id);
  }
  return { went, walk, current };
}

describe('next', () => {
  const list = ['a', 'b', 'c'].map((id) => wait(id));

  it('visits each, most urgent first, and starts over only when all were seen', () => {
    expect(press(list, 'x', 7).went).toEqual(['a', 'b', 'c', 'a', 'b', 'c', 'a']);
  });

  it('counts the one it started from as seen', () => {
    expect(press(list, 'b', 5).went).toEqual(['a', 'c', 'a', 'b', 'c']);
  });

  it('says its place among all that wait', () => {
    expect(nextTarget(list, 'x', null)).toEqual({ id: 'a', place: 1, total: 3 });
    expect(nextTarget(list, 'a', null)).toEqual({ id: 'b', place: 2, total: 3 });
  });

  it('never names the session in front, and nothing when that is the only one', () => {
    expect(nextTarget([wait('a')], 'a', null)).toBeNull();
    expect(nextTarget([], null, null)).toBeNull();
    expect(nextTarget([wait('a')], null, null)?.id).toBe('a');
  });

  it('goes to one that has become most urgent and was not visited', () => {
    const { walk } = press(list, 'x', 1);
    expect(nextTarget([wait('new'), ...list], 'a', walk)?.id).toBe('new');
  });

  it('does not go back to a visited one because it moved up', () => {
    const { walk, current } = press(list, 'x', 2);
    expect(current).toBe('b');
    expect(nextTarget([wait('a'), wait('b'), wait('c')].reverse(), current, walk)?.id).toBe('c');
    expect(nextTarget(list, current, walk)?.id).toBe('c');
  });

  it('goes back to one that has gone on since and waits again', () => {
    const { walk, current } = press(list, 'x', 2);
    expect(nextTarget([wait('a', 9), wait('b'), wait('c')], current, walk)?.id).toBe('a');
  });

  it('copes with sessions that stop waiting in the middle', () => {
    const { walk } = press(list, 'x', 1);
    expect(nextTarget([wait('b')], 'a', walk)?.id).toBe('b');
    expect(nextTarget([], 'a', walk)).toBeNull();
  });
});

describe('where Return goes', () => {
  it('is where the first Next was pressed, however many were visited', () => {
    const { walk } = press(['a', 'b', 'c'].map((id) => wait(id)), 'x', 6);
    expect(walk!.origin).toEqual({ key: 's:x', history: null });
  });

  it('follows a tab whose terminal has moved to another session', () => {
    const { walk } = press([wait('a')], 'x', 1);
    expect(renameOrigin(walk, new Map([['s:x', 's:y']]))!.origin.key).toBe('s:y');
    expect(renameOrigin(walk, new Map([['s:q', 's:y']]))).toBe(walk);
    expect(renameOrigin(null, new Map([['s:x', 's:y']]))).toBeNull();
  });
});

describe('back and forward', () => {
  const all = () => true;
  const trail = ['a', 'b', 'c'].reduce(visit, emptyTrail);

  it('go over where the operator has been, and going somewhere new drops what is ahead', () => {
    const back = peek(trail, -1, all)!;
    expect(back.key).toBe('b');
    expect(peek(back.trail, 1, all)!.key).toBe('c');
    const moved = visit(back.trail, 'd');
    expect(moved.entries).toEqual(['a', 'b', 'd']);
    expect(peek(moved, 1, all)).toBeNull();
  });

  it('skip what cannot be shown any more, and what is in front already', () => {
    expect(peek(trail, -1, (k) => k !== 'b')!.key).toBe('a');
    expect(peek(visit(visit(trail, 'x'), 'c'), -1, (k) => k !== 'x', 'c')!.key).toBe('b');
    expect(peek(trail, -1, () => false)).toBeNull();
    expect(peek(emptyTrail, -1, all)).toBeNull();
  });

  it('take the same place twice in a row once, and remember only so many', () => {
    expect(visit(trail, 'c')).toBe(trail);
    let long = emptyTrail;
    for (let i = 0; i < 2 * TRAIL_MAX; i++) long = visit(long, `k${i}`);
    expect(long.entries).toHaveLength(TRAIL_MAX);
    expect(long.entries[long.at]).toBe(`k${2 * TRAIL_MAX - 1}`);
  });

  it('follow tabs that have been renamed', () => {
    expect(renameTrail(trail, new Map([['b', 'z']])).entries).toEqual(['a', 'z', 'c']);
    expect(renameTrail(trail, new Map([['q', 'z']]))).toBe(trail);
    expect(renameRecent(['a', 'b', 'c'], new Map([['a', 'b']]))).toEqual(['b', 'c']);
  });
});

describe('the most recent first', () => {
  it('moves a tab to the front', () => {
    expect(touchRecent(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
  });

  it('starts a round at the one before, and goes round', () => {
    const cycle = startCycle(['a', 'b', 'c'], 'a', 1)!;
    expect(cycle.keys[cycle.at]).toBe('b');
    const on = stepCycle(stepCycle(cycle, 1), 1);
    expect(on.keys[on.at]).toBe('a');
    expect(startCycle(['a', 'b', 'c'], 'a', -1)!.at).toBe(2);
    expect(startCycle(['a', 'b'], null, 1)).toEqual({ keys: ['a', 'b'], at: 0 });
    expect(startCycle(['a'], 'a', 1)).toBeNull();
  });
});
