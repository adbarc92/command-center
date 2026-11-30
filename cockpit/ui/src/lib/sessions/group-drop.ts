// Where a tab that is being dragged would go. Pure: rectangles in, a place out. Dragging uses
// pointer events, because a native drag does not reach the page in every one of the app's webviews.

import type { Direction } from './groups';

export interface GroupBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Where its row of tabs ends. */
  tabsBottom: number;
  tabs: readonly { key: string; left: number; right: number }[];
}

/**
 * `tab`: among a group's tabs, at this place, not counting the tab itself. `whole`: into the group.
 * `side`: into a group of its own after this one.
 */
export type DropPlace =
  | { group: number; kind: 'tab'; at: number; markPx: number }
  | { group: number; kind: 'whole' }
  | { group: number; kind: 'side'; direction: Direction };

/** How far into a group the part begins where a tab that is let go opens to the side. */
const SIDE_FROM = 0.55;

/** How far the pointer moves before a press on a tab is a drag. */
export const DRAG_FROM_PX = 6;

export interface Room {
  /** How many groups there is room for. */
  max: number;
  /** How two groups are laid out. */
  direction: Direction;
}

/** Null where letting go would change nothing. */
export function dropAt(x: number, y: number, key: string, boxes: readonly GroupBox[], room: Room): DropPlace | null {
  const from = boxes.findIndex((b) => b.tabs.some((t) => t.key === key));
  const group = boxes.findIndex((b) => x >= b.left && x < b.right && y >= b.top && y < b.bottom);
  if (from < 0 || group < 0) return null;
  const box = boxes[group];

  if (y < box.tabsBottom) {
    const others = box.tabs.filter((t) => t.key !== key);
    const before = others.findIndex((t) => x < (t.left + t.right) / 2);
    const at = before < 0 ? others.length : before;
    if (group === from && at === box.tabs.findIndex((t) => t.key === key)) return null;
    const markPx = at < others.length ? others[at].left : (others[others.length - 1]?.right ?? box.left);
    return { group, kind: 'tab', at, markPx };
  }

  const alone = boxes[from].tabs.length === 1;
  // A group goes with its last tab, and makes room.
  const others = boxes.length - (alone && group !== from ? 1 : 0);
  if (others < room.max && !(alone && group === from)) {
    const direction = others + 1 > 2 ? 'row' : room.direction;
    const into =
      direction === 'row'
        ? (x - box.left) / (box.right - box.left)
        : (y - box.tabsBottom) / (box.bottom - box.tabsBottom);
    if (into >= SIDE_FROM) return { group, kind: 'side', direction };
  }
  return group === from ? null : { group, kind: 'whole' };
}
