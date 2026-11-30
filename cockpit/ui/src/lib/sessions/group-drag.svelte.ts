// The tab that is being dragged, shared by the strip it comes from and the groups it may go to.

import type { DropPlace } from './group-drop';

class TabDrag {
  key = $state.raw<string | null>(null);
  place = $state.raw<DropPlace | null>(null);

  end(): void {
    this.key = null;
    this.place = null;
  }
}

export const tabDrag = new TabDrag();
