// How much room things take. Comfortable is what app.css has by itself; `data-density` on the root says
// when it is compact. `density.choice` is reactive, for what measures its rows.

import { DENSITIES, type Density } from '../preferences.svelte';

/** The choice made last, so that the window opens in it, before the settings have been read. */
const REMEMBERED = 'command-center.density';

class DensityInEffect {
  choice = $state<Density>('comfortable');

  apply(choice: Density, root: HTMLElement = document.documentElement): void {
    if (choice === 'comfortable') root.removeAttribute('data-density');
    else root.dataset.density = choice;
    this.choice = choice;
  }

  remember(choice: Density): void {
    try {
      localStorage.setItem(REMEMBERED, choice);
    } catch {
      // Without storage the window opens comfortable.
    }
  }

  restore(root?: HTMLElement): void {
    try {
      const last = localStorage.getItem(REMEMBERED);
      const choice = DENSITIES.find((d) => d === last);
      if (choice) this.apply(choice, root);
    } catch {
      // As above.
    }
  }
}

export const density = new DensityInEffect();
