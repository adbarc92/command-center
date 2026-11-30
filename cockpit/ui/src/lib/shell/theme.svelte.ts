// The theme in effect. `data-theme` on the root overrides the system's; without it, app.css follows
// `prefers-color-scheme`. `theme.resolved` is reactive, for what cannot be styled with CSS (xterm).

import { THEME_CHOICES, type ThemeChoice } from '../preferences.svelte';

/** The choice made last, so that the window opens in it, before the settings have been read. */
const REMEMBERED = 'command-center.theme';
const LIGHT = '(prefers-color-scheme: light)';

class Theme {
  choice = $state<ThemeChoice>('system');
  #systemLight = $state(false);
  /** What the system asks for. */
  readonly system: 'dark' | 'light' = $derived.by(() => (this.#systemLight ? 'light' : 'dark'));
  readonly resolved: 'dark' | 'light' = $derived.by(() => (this.choice === 'system' ? this.system : this.choice));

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

  remember(choice: ThemeChoice): void {
    try {
      localStorage.setItem(REMEMBERED, choice);
    } catch {
      // Without storage the window opens in the system's theme.
    }
  }

  restore(root?: HTMLElement): void {
    try {
      const last = localStorage.getItem(REMEMBERED);
      const choice = THEME_CHOICES.find((c) => c === last);
      if (choice) this.apply(choice, root);
    } catch {
      // As above.
    }
  }
}

export const theme = new Theme();
