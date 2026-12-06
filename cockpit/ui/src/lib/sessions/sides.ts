// The side panes beside the sheet (the session list and the graph pane) yield to the sheet's floor
// (`--main-min-w`): when both are wide, each is shown narrower than its saved width. Their dividers
// read and drag from the width shown, and go no wider than the sheet has room to give up.

/** What a side pane's divider shows and how far it goes. */
export interface SideFit {
  /** The width shown; the saved one before anything is measured. */
  width: number;
  /** As narrow as it may be dragged: its own least, or the width shown when squeezed under that. */
  min: number;
  /** As wide as it may be dragged: its own most, or what the sheet can give up; never under `min`. */
  max: number;
}

/**
 * `shown` is the pane's measured width and `slack` how far the sheet is above its floor; 0 for
 * `shown` when nothing is laid out (the saved width stands).
 */
export function fitSide(saved: number, min: number, max: number, shown: number, slack: number): SideFit {
  if (!(shown > 0)) return { width: saved, min, max };
  const width = Math.round(shown);
  const least = Math.min(min, width);
  // Saved, a width is never under its least: without room for that, the pane is held where it is.
  const room = Math.max(width, Math.floor(shown + Math.max(0, slack)));
  return { width, min: least, max: room < min ? least : Math.max(least, Math.min(max, room)) };
}

/** The pane is shown narrower than it is saved, with the sheet at its floor: the floor squeezes it. */
export const squeezed = (saved: number, shown: number, slack: number): boolean =>
  shown > 0 && slack < 1 && Math.round(shown) < saved;
