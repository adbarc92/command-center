<script lang="ts">
  // The shell: an activity bar on the left, the view in front beside it, a status bar
  // underneath.
  //
  // It owns which view is in front. The views own their own layout and state:
  //   Sessions  (views/Sessions.svelte)   the default; always mounted, because it hosts
  //                                        live terminals, and merely hidden when not in front
  //   Settings  (views/Settings.svelte)   mounted while in front
  import { onMount } from 'svelte';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import { appConfig } from './lib/config.svelte';
  import ActivityBar, { type ActivityEntry } from './lib/shell/ActivityBar.svelte';
  import StatusBar from './lib/shell/StatusBarView.svelte';
  import Sessions from './views/Sessions.svelte';
  import Settings from './views/Settings.svelte';

  type ViewId = 'sessions' | 'settings';
  let view = $state<ViewId>('sessions');

  const entries: ActivityEntry[] = [{ id: 'sessions', label: 'Sessions', icon: SquareTerminal }];
  const pinned: ActivityEntry[] = [{ id: 'settings', label: 'Settings', icon: SettingsIcon }];

  function onSelect(id: string) {
    view = id as ViewId;
  }

  onMount(() => void appConfig.load());
</script>

<div class="workbench">
  <div class="body">
    <ActivityBar {entries} {pinned} active={view} onselect={onSelect} />

    <div class="views">
      <!-- Sessions is always mounted: it hosts live terminals. It is told when it is not in
           front so it can stop taking focus and doing layout work. -->
      <div class="view" hidden={view !== 'sessions'} data-testid="view-sessions">
        <Sessions active={view === 'sessions'} />
      </div>

      {#if view === 'settings'}
        <div class="view" data-testid="view-settings">
          <Settings />
        </div>
      {/if}
    </div>
  </div>

  <StatusBar
    onactivate={(owner) => {
      // A click on a session count opens that session; put its view in front too.
      if (owner === 'sessions') onSelect('sessions');
    }}
  />
</div>

<style>
  /* Fills #app, which app.css makes a full-height flex column. */
  .workbench {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  /* One cell. Every mounted view sits in it; the ones not in front are `hidden`. A view's
     root fills the cell without having to size itself. */
  .views,
  .view {
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
  }
  .views {
    flex: 1;
  }
  .view {
    grid-area: 1 / 1;
  }
  .view[hidden] {
    display: none;
  }
</style>
