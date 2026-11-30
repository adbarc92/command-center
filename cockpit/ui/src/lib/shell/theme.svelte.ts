// The theme in effect. `data-theme` on the root overrides the system's; without it, app.css follows
// `prefers-color-scheme`. `theme.resolved` is reactive, for what cannot be styled with CSS (xterm).

import type { ThemeChoice } from '../preferences.svelte';

const LIGHT = '(prefers-color-scheme: light)';

class Theme {
  choice = $state<ThemeChoice>('system');
  #systemLight = $state(false);
  readonly resolved: 'dark' | 'light' = $derived.by(() =>
    this.choice === 'system' ? (this.#systemLight ? 'light' : 'dark') : this.choice,
  );

  /** Follows the system until the returned function is called. */
  watch(): () => void {
    const query = typeof window === 'undefined' ? undefined : window.matchMedia?.(LIGHT);
    if (!query) return () => {};
    const read = () => (this.#systemLight = query.matches);
    read();
    query.addEventListener('change', read);
    return () => query.removeEventListener('change', read);
  }

  apply(choice: ThemeChoice, root: HTMLElement = document.documentElement): void {
    if (choice === 'system') root.removeAttribute('data-theme');
    else root.dataset.theme = choice;
    this.choice = choice;
  }
}

export const theme = new Theme();
