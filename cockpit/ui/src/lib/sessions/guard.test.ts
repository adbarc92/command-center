import { describe, expect, it } from 'vitest';
import { byPointer, dropInput, GUARD_PAUSE_MS, hold, isArmed, isMouseReport, isTerminalReply, pressKey, shouldHold } from './guard';

describe('which arrivals are held', () => {
  it('a keyboard jump to where an answer is awaited, by default', () => {
    const at = (pointer: boolean, awaitsAnswer: boolean) => shouldHold({ mode: 'approval', pointer, awaitsAnswer });
    expect([at(false, true), at(false, false), at(true, true), at(true, false)]).toEqual([true, false, false, false]);
  });

  it('every keyboard jump, or none, as set; never a mouse click', () => {
    for (const awaitsAnswer of [true, false]) {
      expect(shouldHold({ mode: 'every', pointer: false, awaitsAnswer })).toBe(true);
      expect(shouldHold({ mode: 'every', pointer: true, awaitsAnswer })).toBe(false);
      expect(shouldHold({ mode: 'never', pointer: false, awaitsAnswer })).toBe(false);
    }
  });
});

describe('held keys', () => {
  it('are counted, and dropped', () => {
    let state = hold(0);
    for (const [i, key] of ['y', '1', ' ', 'Escape'].entries()) state = pressKey(state, { key }, 50 * (i + 1))!;
    expect(state.dropped).toBe(4);
  });

  it('are let through by Enter only after a pause, measured from the jump and from the last key', () => {
    expect(GUARD_PAUSE_MS).toBe(600);
    const jumped = hold(1000);
    expect(pressKey(jumped, { key: 'Enter' }, 1599)).toEqual({ quietSinceMs: 1599, dropped: 1 });
    expect(pressKey(jumped, { key: 'Enter' }, 1600)).toBeNull();
    const typing = pressKey(jumped, { key: 'y' }, 1500)!;
    expect(pressKey(typing, { key: 'Enter' }, 2000)).toMatchObject({ dropped: 2 });
    expect(pressKey(typing, { key: 'Enter' }, 2100)).toBeNull();
    expect([isArmed(typing, 2099), isArmed(typing, 2100)]).toEqual([false, true]);
  });

  it('are not let through by any other key, however long the pause', () => {
    for (const key of ['y', '1', ' ', 'Tab', 'Escape', 'ArrowDown']) expect(pressKey(hold(0), { key }, 60_000)).not.toBeNull();
  });

  it('an Enter held down from before neither counts as a pause nor lets them through', () => {
    let state = hold(0);
    for (let t = 30; t < 3000; t += 30) state = pressKey(state, { key: 'Enter', repeat: true }, t)!;
    expect(state.dropped).toBe(0);
    expect(pressKey(state, { key: 'Enter', repeat: true }, 10_000)).not.toBeNull();
    expect(pressKey(state, { key: 'Enter' }, state.quietSinceMs + 600)).toBeNull();
  });

  it('a key that an input method composes with neither lets them through nor counts: what is composed does', () => {
    const state = hold(0);
    expect(pressKey(state, { key: 'Enter', composing: true }, 5000)).toEqual({ quietSinceMs: 5000, dropped: 0 });
    expect(pressKey(state, { key: 'Process', composing: true }, 5000)).toEqual({ quietSinceMs: 5000, dropped: 0 });
  });

  it('modifiers alone are no keys', () => {
    const state = hold(0);
    for (const key of ['Shift', 'Control', 'Alt', 'Meta']) expect(pressKey(state, { key }, 100)).toBe(state);
  });

  it('what is pasted, dropped or composed counts as one, and is not a pause', () => {
    expect(dropInput(hold(0), 500)).toEqual({ quietSinceMs: 500, dropped: 1 });
  });
});

describe('what a terminal sends by itself', () => {
  it.each(['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[12;40R', '\x1b[?2026;2$y', '\x1b[8;40;120t', '\x1b[I', '\x1b[O', '\x1bP1$r0m\x1b\\', '\x1b]11;rgb:1a1a/1e1e/2222\x07', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '\x1b[0n\x1b[1;1R'])(
    'is told apart from typing: %j',
    (data) => expect(isTerminalReply(data)).toBe(true),
  );

  it.each(['y', '1', '\r', '\n', '\x1b', '\x1b[A', '\x1b[Z', '\x1bOA', '\x03', '\x1b[3~', '\x1b[200~y\x1b[201~', '\x1b[Iy', 'y\x1b[0n', '\x1b[0n\r', '\x1b]0;x\x07\r'])(
    'is not mistaken for it: %j',
    (data) => expect(isTerminalReply(data)).toBe(false),
  );

  it('knows mouse reports', () => {
    expect(['\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[M !!', 'y', '\x1b[A'].map(isMouseReport)).toEqual([true, true, true, false, false]);
  });
});

describe('a click', () => {
  it('that a key made is not a pointer click', () => {
    expect([byPointer({ detail: 1 }), byPointer({ detail: 2 }), byPointer({ detail: 0 })]).toEqual([true, true, false]);
  });
});
