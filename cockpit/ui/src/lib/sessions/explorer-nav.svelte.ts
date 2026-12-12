// The explorer's keyboard: one row is in the tab order, the arrow keys walk all of them, also those
// that are not drawn, and the keyboard stays with its row when the list changes under it.

import { tick } from 'svelte';
import { parentKey } from './explorer';

export interface NavSource {
  /** Every row, in order. */
  keys: () => readonly string[];
  /** The tab in front. */
  front: () => string | null;
  root: () => HTMLElement | null;
}

export class ExplorerNav {
  #source: NavSource;
  /** The row that had the keyboard last. */
  at = $state<string | null>(null);

  constructor(source: NavSource) {
    this.#source = source;
  }

  /** The row in the tab order: the last one used, what is in front, or the first session. */
  readonly stop: string | null = $derived.by(() => {
    const keys = this.#source.keys();
    for (const key of [this.at, this.#source.front()]) if (key !== null && keys.includes(key)) return key;
    return keys.find((k) => k.startsWith('s:') || k.startsWith('t:')) ?? keys[0] ?? null;
  });

  find(key: string): HTMLElement | null {
    const rows = this.#source.root()?.querySelectorAll<HTMLElement>('[data-nav]') ?? [];
    return Array.from(rows).find((el) => el.dataset.nav === key) ?? null;
  }

  /** The row that the keyboard is in, or whose buttons it is in. */
  focused(): string | null {
    const root = this.#source.root();
    const el = document.activeElement;
    if (!root || !el || !root.contains(el)) return null;
    return el.closest<HTMLElement>('[data-row]')?.dataset.row ?? null;
  }

  /** Gives a row the keyboard. That it is the stop is what gets it drawn, wherever it is. */
  async focus(key: string | null | undefined): Promise<void> {
    if (key === null || key === undefined || !this.#source.keys().includes(key)) return;
    this.at = key;
    await tick();
    this.find(key)?.focus();
  }

  /** Brings the row of what has come to the front into view, and makes it the stop. */
  async reveal(key: string): Promise<void> {
    if (this.focused() === null) this.at = null;
    await tick();
    this.find(key)?.scrollIntoView?.({ block: 'nearest' });
  }

  /**
   * After the list has changed under the keyboard: its row may be drawn somewhere else now, or be
   * gone. Nothing happens unless the keyboard was lost by it.
   */
  restore(had: { key: string; index: number }): void {
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const keys = this.#source.keys();
    const key = keys.includes(had.key) ? had.key : keys[Math.min(had.index, keys.length - 1)];
    if (key === undefined) return;
    this.at = key;
    void tick().then(() => {
      // What was started from the row may have taken the keyboard meanwhile.
      if (document.activeElement === null || document.activeElement === document.body) this.find(key)?.focus();
    });
  }

  /** Arrow keys, Home and End. */
  key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target.tagName === 'SELECT' || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
    const key = target.closest<HTMLElement>('[data-row]')?.dataset.row;
    if (key === undefined) return;
    const keys = this.#source.keys();
    const at = keys.indexOf(key);
    const onRow = target.dataset.nav === key;
    const expanded = onRow ? target.getAttribute('aria-expanded') : null;
    if (event.key === 'ArrowDown') void this.focus(keys[at + 1]);
    else if (event.key === 'ArrowUp') void this.focus(keys[at - 1]);
    else if (event.key === 'Home') void this.focus(keys[0]);
    else if (event.key === 'End') void this.focus(keys.at(-1));
    else if (event.key === 'ArrowRight') {
      if (expanded === 'false') target.click();
      else if (expanded === 'true') void this.focus(keys[at + 1]);
    } else if (event.key === 'ArrowLeft') {
      // From one of a row's buttons, back to the row.
      if (!onRow) void this.focus(key);
      else if (expanded === 'true') target.click();
      else void this.focus(parentKey(keys, key));
    } else return;
    event.preventDefault();
  }
}
