// Where a conversation was left, so that it can be opened there again.

/**
 * A `Conversation` is given one of these when it is made, reads it once, and from then on writes
 * to it. It is a plain object and nothing in it is reactive. To keep the place over a remount,
 * keep one per session, pass the same one each time (`place={...}`), and drop it with the tab.
 * It is written as the operator scrolls, opens and closes, not on removal.
 */
export interface TranscriptPlace {
  /** Where a conversation opens the first time, and which it follows: the newest summary, or the end. */
  atEnd: boolean;
  /** The scroll position. Used with `anchor`, which is the better guide of the two. */
  scrollTop: number;
  /** The first part in view, and how far below the top it starts. */
  anchor: { key: string; top: number } | null;
  /** The turns, folds and reports that are open. */
  folds: Set<string>;
  /** How many parts are shown, for each turn or fold of which more were asked for. */
  shown: Record<string, number>;
  /** How many entries were asked for to see earlier turns. Null: no more than the first read gives. */
  asked: number | null;
}

export function newTranscriptPlace(): TranscriptPlace {
  return { atEnd: true, scrollTop: 0, anchor: null, folds: new Set(), shown: {}, asked: null };
}
