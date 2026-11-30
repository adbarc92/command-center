<script lang="ts">
  // The shell: the top bar, the view in front, a status bar underneath.
  //
  // It owns which view is in front. The views own their own layout and state:
  //   Sessions  (views/Sessions.svelte)   the default; always mounted, because it hosts
  //                                        live terminals, and merely hidden when not in front
  //   Settings  (views/Settings.svelte)   mounted while in front
  import { onMount } from 'svelte';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { appConfig } from './lib/config.svelte';
  import { Preferences } from './lib/preferences.svelte';
  import { errorText } from './lib/sessions/format';
  import StatusBar from './lib/shell/StatusBarView.svelte';
  import { density } from './lib/shell/density.svelte';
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
  // Until the settings are read, the theme is the one that was in effect last (see main.ts). So it
  // is while they cannot be read, unless one is chosen meanwhile. The density likewise.
  const chosen = $derived((appConfig.value.ui.workbench ?? {}) as { theme?: unknown; density?: unknown });
  $effect(() => {
    if (!appConfig.loaded || (appConfig.readFailed && chosen.theme === undefined)) return;
    theme.apply(prefs.theme);
    if (!appConfig.readFailed) theme.remember(prefs.theme);
  });
  $effect(() => {
    if (!appConfig.loaded || (appConfig.readFailed && chosen.density === undefined)) return;
    density.apply(prefs.density);
    if (!appConfig.readFailed) density.remember(prefs.density);
  });

  let retrying = $state(false);
  async function retryConfig() {
    retrying = true;
    await appConfig.retry();
    retrying = false;
  }
</script>

<div class="workbench">
  <TopBar {entries} active={view} onselect={(id, by) => workbench.show(id as Destination, by)} />
  {#if appConfig.error}
    <!-- Above every view: while it shows, what the operator changes is not being kept. -->
    <div class="config-error" role="alert" data-testid="config-error">
      <TriangleAlert size={14} aria-hidden="true" />
      <span class="text">
        {appConfig.error.replace(/[.\s]*$/, '.')}
        {#if appConfig.readFailed}Until they can be read, the built-in launch profiles are used.{/if}
      </span>
      <button type="button" class="ui-btn small" data-testid="config-retry" disabled={retrying} onclick={retryConfig}>
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  {/if}

  <main class="views">
    <!-- Sessions is always mounted: it hosts live terminals. It is told when it is not in
         front so it can stop taking focus and doing layout work. -->
    <div class="view" hidden={view !== 'sessions'} data-testid="view-sessions">
      <Sessions active={view === 'sessions'} />
    </div>

    {#if view === 'settings'}
      <div class="view" data-testid="view-settings">
        <!-- Only this one: a view that fails is taken down, and Sessions holds the terminals. -->
        <svelte:boundary>
          <Settings />
          {#snippet failed(error, reset)}
            <div class="ui-empty" role="alert" data-testid="settings-failed">
              <h2>Settings could not be shown</h2>
              <p>{errorText(error)}</p>
              <p>Your sessions keep running.</p>
              <button type="button" class="ui-btn" onclick={reset}>Try again</button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}
  </main>

  <StatusBar
    onactivate={(owner, by) => {
      // A click on a session count opens that session; put its view in front too.
      if (owner === 'sessions') workbench.show('sessions', by);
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
