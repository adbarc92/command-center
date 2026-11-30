import { describe, expect, it } from 'vitest';
import { dropAt, type GroupBox, type Room } from './group-drop';

/** A group 400 wide and 500 high from this left edge, with tabs 100 wide. */
function box(left: number, keys: string[]): GroupBox {
  return {
    left,
    top: 0,
    right: left + 400,
    bottom: 500,
    tabsBottom: 32,
    tabs: keys.map((key, i) => ({ key, left: left + i * 100, right: left + (i + 1) * 100 })),
  };
}
const two: Room = { max: 2, direction: 'row' };
const three: Room = { max: 3, direction: 'row' };

describe('where a dragged tab would go', () => {
  it('along its own tabs: before the first one whose middle is further on, or after the last', () => {
    const boxes = [box(0, ['a', 'b', 'c'])];
    expect(dropAt(260, 10, 'a', boxes, two)).toEqual({ group: 0, kind: 'tab', at: 2, markPx: 300 });
    expect(dropAt(240, 10, 'a', boxes, two)).toEqual({ group: 0, kind: 'tab', at: 1, markPx: 200 });
    expect(dropAt(10, 10, 'c', boxes, two)).toEqual({ group: 0, kind: 'tab', at: 0, markPx: 0 });
    expect(dropAt(399, 10, 'a', boxes, two)).toMatchObject({ at: 2 });
  });

  it('nowhere when letting go would change nothing, or outside the groups', () => {
    const boxes = [box(0, ['a', 'b'])];
    expect(dropAt(60, 10, 'a', boxes, two)).toBeNull();
    expect(dropAt(140, 10, 'b', boxes, two)).toBeNull();
    expect(dropAt(100, 300, 'a', boxes, two)).toBeNull();
    expect(dropAt(-5, 300, 'a', boxes, two)).toBeNull();
    expect(dropAt(100, 300, 'gone', boxes, two)).toBeNull();
  });

  it('among the tabs of another group', () => {
    expect(dropAt(410, 10, 'a', [box(0, ['a', 'b']), box(400, ['c'])], two)).toEqual({ group: 1, kind: 'tab', at: 0, markPx: 400 });
    expect(dropAt(700, 10, 'a', [box(0, ['a', 'b']), box(400, ['c'])], two)).toMatchObject({ at: 1, markPx: 500 });
  });

  it('to the side, from the far part of a group, while there is room', () => {
    const one = [box(0, ['a', 'b'])];
    expect(dropAt(300, 300, 'a', one, two)).toEqual({ group: 0, kind: 'side', direction: 'row' });
    expect(dropAt(100, 400, 'a', one, { max: 2, direction: 'column' })).toEqual({ group: 0, kind: 'side', direction: 'column' });
    expect(dropAt(300, 100, 'a', one, { max: 2, direction: 'column' })).toBeNull();
    // The only tab there is has nothing to be beside.
    expect(dropAt(300, 300, 'a', [box(0, ['a'])], two)).toBeNull();
  });

  it('into the whole of another group when there is no room for one more', () => {
    const boxes = [box(0, ['a', 'b']), box(400, ['c', 'd'])];
    expect(dropAt(750, 300, 'a', boxes, two)).toEqual({ group: 1, kind: 'whole' });
    expect(dropAt(350, 300, 'a', boxes, two)).toBeNull();
    expect(dropAt(750, 300, 'a', boxes, three)).toEqual({ group: 1, kind: 'side', direction: 'row' });
    expect(dropAt(450, 300, 'a', boxes, three)).toEqual({ group: 1, kind: 'whole' });
  });

  it('a group that loses its only tab makes room', () => {
    const boxes = [box(0, ['a']), box(400, ['c', 'd'])];
    expect(dropAt(750, 300, 'a', boxes, two)).toEqual({ group: 1, kind: 'side', direction: 'row' });
    // Three are always side by side.
    expect(dropAt(1150, 300, 'a', [box(0, ['a', 'b']), box(400, ['c']), box(800, ['d'])], { max: 3, direction: 'column' })).toEqual({ group: 2, kind: 'whole' });
    expect(dropAt(750, 300, 'a', boxes, { max: 3, direction: 'column' })).toBeTruthy();
  });
});
