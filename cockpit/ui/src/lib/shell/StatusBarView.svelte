<script lang="ts">
  // The bottom bar: Settings at its left, at the foot of the explorer whether that is there or not, or
  // the way back from it in the same place; and Next and Return, over the sheet. Its space is always
  // there, whatever it has to say.
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { tick } from 'svelte';
  import { byPointer } from '../sessions/guard';
  import NextReturn from '../sessions/NextReturn.svelte';
  import { remoteDesk } from '../remote/state.svelte';
  import { workbench } from './workbench.svelte';

  const inSettings = $derived(workbench.view === 'settings');
  const chord = $derived(workbench.store?.prefs.chord('settings') ?? '');
  /** What is over it begins there. */
  const left = $derived.by(() => {
    if (inSettings) return 'var(--settings-nav-w)';
    return workbench.store?.explorerOpen ? `min(${workbench.store.sidebarWidth}px, 60%)` : '0px';
  });

  let bar: HTMLElement;

  async function onclick(event: MouseEvent) {
    const by = { pointer: byPointer(event) };
    if (inSettings) return workbench.show('sessions', by);
    workbench.run('settings', by);
    const had = bar.contains(document.activeElement);
    await tick();
    if (had) bar.querySelector<HTMLElement>('.gear')?.focus();
  }
</script>

<footer class="statusbar ui-num" aria-label="Status bar" data-testid="status-bar" bind:this={bar}>
  <div class="foot" style:min-width={left}>
    {#if inSettings}
      <button type="button" class="ui-icon-btn gear" data-testid="nav-sessions" aria-label="Back to sessions" title="Back to sessions (Escape)" {onclick}>
        <ArrowLeft size={17} aria-hidden="true" />
      </button>
    {:else}
      <button
        type="button"
        class="ui-icon-btn gear"
        data-testid="nav-settings"
        aria-label="Settings"
        aria-keyshortcuts={workbench.store?.prefs.binding('settings').aria || undefined}
        title={chord ? `Settings (${chord})` : 'Settings'}
        {onclick}
      >
        <SettingsIcon size={17} aria-hidden="true" />
      </button>
    {/if}
  </div>
  <div class="group" data-testid="status-left">
    {#if workbench.store}<NextReturn store={workbench.store} />{/if}
  </div>
  {#if remoteDesk.signedIn.length > 0}
    <button
      type="button"
      class="remote-pill"
      data-testid="status-remote"
      title="Remote Control — signed in from {remoteDesk.signedIn.join(', ')}"
      onclick={(event) => workbench.show('settings', { pointer: byPointer(event) })}
    >
      Remote: {remoteDesk.signedIn.join(', ')}
    </button>
  {/if}
</footer>

<style>
  .statusbar {
    flex: none;
    display: flex;
    align-items: center;
    container: status / inline-size;
    height: var(--statusbar-h);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow: hidden;
  }
  .foot {
    flex: none;
    display: flex;
    padding: 0 calc(var(--row-inset) + var(--row-pad) - 7px);
  }
  .group {
    flex: 0 1 auto;
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    padding: 0 calc(var(--gutter) - var(--sp-2));
  }
  .remote-pill {
    margin-left: auto;
    margin-right: var(--sp-3);
    padding: 2px var(--sp-2);
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-0);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    white-space: nowrap;
  }
</style>
