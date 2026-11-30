// What views contribute to the shell's status bar.
//
// The shell owns the bar and renders `statusBar.items` left to right, grouped by `side`.
// A view owns its items: it calls `statusBar.set(owner, items)` whenever they change and
// `statusBar.clear(owner)` when it has nothing to say. Items outlive a view switch on
// purpose, so the bar keeps showing, say, how many sessions are waiting while another view
// is in front.

export type StatusTone = 'working' | 'waiting' | 'idle' | 'ok' | 'error' | 'info';

export interface StatusItem {
  /** Unique within the owner. */
  id: string;
  text: string;
  /** Shown as the item's tooltip. */
  title?: string;
  /** Colours a leading dot; omit for plain text. */
  tone?: StatusTone;
  side?: 'left' | 'right';
  /** In the typeface for paths. */
  mono?: boolean;
  /** y: whether a mouse clicked it, or a key. */
  onclick?: (by?: { pointer: boolean }) => void;
}

class StatusBarStore {
  #byOwner = $state<Record<string, StatusItem[]>>({});

  set(owner: string, items: StatusItem[]): void {
    this.#byOwner = { ...this.#byOwner, [owner]: items };
  }

  clear(owner: string): void {
    const { [owner]: _dropped, ...rest } = this.#byOwner;
    this.#byOwner = rest;
  }

  /** Every item, each tagged with a key that is unique across owners. */
  get items(): (StatusItem & { key: string })[] {
    return Object.entries(this.#byOwner).flatMap(([owner, items]) =>
      items.map((item) => ({ ...item, key: `${owner}:${item.id}` })),
    );
  }
}

export const statusBar = new StatusBarStore();
