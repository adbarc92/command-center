// Where a transcript was left, so that it can be opened there again.

/**
 * A `Transcript` is given one of these when it is made, reads it once, and from then on writes
 * to it. It is a plain object and nothing in it is reactive. To keep the place over a remount,
 * keep one per session, pass the same one each time (`place={...}`), and drop it with the tab.
 * It is written on the list's `scroll` event and a fold's `toggle` event, not on removal.
 */
export interface TranscriptPlace {
  /** At the end, where a transcript opens the first time and which it follows. */
  atEnd: boolean;
  /** The list's scroll position. Used with `anchor`, which is the better guide of the two. */
  scrollTop: number;
  /** The first entry in view, and how far below the top of the list it starts. */
  anchor: { key: string; top: number } | null;
  /** The folds that are open. */
  folds: Set<string>;
  /** How many blocks are shown, for each entry of which more were asked for. */
  shown: Record<string, number>;
}

export function newTranscriptPlace(): TranscriptPlace {
  return { atEnd: true, scrollTop: 0, anchor: null, folds: new Set(), shown: {} };
}
