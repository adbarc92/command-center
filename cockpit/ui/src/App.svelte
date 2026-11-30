<script lang="ts">
  // The shell: the top bar, the view in front, a status bar underneath.
  //
  // It owns which view is in front. The views own their own layout and state:
  //   Sessions  (views/Sessions.svelte)   the default; always mounted, because it hosts
  //                                        live terminals, and merely hidden when not in front
  //   Settings  (views/Settings.svelte)   mounted while in front
  import { onMount } from 'svelte';
  import { appConfig } from './lib/config.svelte';
  import { Preferences } from './lib/preferences.svelte';
  import StatusBar from './lib/shell/StatusBarView.svelte';
  import { theme } from './lib/shell/theme.svelte';
  import TopBar, { type NavEntry } from './lib/shell/TopBar.svelte';
  import { workbench, type Destination } from './lib/shell/workbench.svelte';
  import Sessions from './views/Sessions.svelte';
  import Settings from './views/Settings.svelte';

  const prefs = new Preferences(appConfig);
  workbench.show('sessions');
  const view = $derived(workbench.view);

  const entries: NavEntry[] = $derived([
    { id: 'sessions', label: 'Sessions' },
    { id: 'settings', label: 'Settings', chord: prefs.chord('settings') },
  ]);

  onMount(() => {
    void appConfig.load();
    const unwatch = theme.watch();
    const unregister = workbench.register({ settings: { run: () => workbench.show('settings') } });
    return () => {
      unwatch();
      unregister();
    };
  });
  $effect(() => theme.apply(prefs.theme));

  let retrying = $state(false);
  async function retryConfig() {
    retrying = true;
    await appConfig.retry();
    retrying = false;
  }
</script>

<div class="workbench">
  <TopBar {entries} active={view} onselect={(id) => workbench.show(id as Destination)} />
  {#if appConfig.error}
    <!-- Above every view: while it shows, what the operator changes is not being kept. -->
    <div class="config-error" role="alert" data-testid="config-error">
      <span class="text">
        {appConfig.error}
        {#if appConfig.readFailed}Until they can be read, the built-in launch profiles are used.{/if}
      </span>
      <button type="button" class="ui-btn" data-testid="config-retry" disabled={retrying} onclick={retryConfig}>Retry</button>
    </div>
  {/if}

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

  <StatusBar
    onactivate={(owner) => {
      // A click on a session count opens that session; put its view in front too.
      if (owner === 'sessions') workbench.show('sessions');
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
  .config-error {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-2) var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .config-error .text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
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
