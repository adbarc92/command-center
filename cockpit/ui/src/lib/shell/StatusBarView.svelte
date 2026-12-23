<script lang="ts">
  import { Badge } from '../ui';
  // The bottom bar: Settings at its left, at the foot of the explorer whether that is there or not, or
  // the way back from it in the same place; and Next and Return, over the sheet. Its space is always
  // there, whatever it has to say. At its right, plan usage (C7b): the most used window while the
  // setting is on, and the way to the panel either way.
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import Gauge from '@lucide/svelte/icons/gauge';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { tick } from 'svelte';
  import { byPointer } from '../sessions/guard';
  import NextReturn from '../sessions/NextReturn.svelte';
  import { remoteDesk } from '../remote/state.svelte';
  import { WARN_AT_PERCENT } from '../usage/logic';
  import PlanUsagePanel from '../usage/PlanUsagePanel.svelte';
  import { planUsage, type PlanUsageStore } from '../usage/store.svelte';
  import { workbench } from './workbench.svelte';

  interface Props {
    /** The plan usage on show: the app's own, unless a test gives another. */
    usage?: Pick<PlanUsageStore, 'running' | 'reading' | 'loading' | 'rows' | 'highest' | 'refresh'>;
  }
  let { usage = planUsage }: Props = $props();

  /** The plan usage panel is open. */
  let usageOpen = $state(false);
  const top = $derived(usage.highest);
  const usageSays = $derived.by(() => {
    if (!usage.running) return 'Plan usage (off)';
    if (!top) return 'Plan usage';
    return `Plan usage: ${top.label} ${top.percentText} used${top.note ? `, ${top.note}` : ''}`;
  });

  const inSettings = $derived(workbench.view === 'settings');
  const inBrief = $derived(workbench.view === 'brief');
  const awayFromSessions = $derived(inSettings || inBrief);
  const chord = $derived(workbench.store?.prefs.chord('settings') ?? '');
  /** What is over it begins there. */
  const left = $derived.by(() => {
    if (inSettings) return 'var(--settings-nav-w)';
    if (inBrief) return '0px';
    return workbench.store?.explorerOpen ? `min(${workbench.store.sidebarWidth}px, 60%)` : '0px';
  });

  let bar: HTMLElement;

  async function onclick(event: MouseEvent) {
    const by = { pointer: byPointer(event) };
    if (awayFromSessions) return workbench.show('sessions', by);
    workbench.run('settings', by);
    const had = bar.contains(document.activeElement);
    await tick();
    if (had) bar.querySelector<HTMLElement>('.gear')?.focus();
  }
</script>

<footer class="statusbar ui-num" aria-label="Status bar" data-testid="status-bar" bind:this={bar}>
  <div class="foot" style:min-width={left}>
    {#if awayFromSessions}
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
      onclick={(event) => workbench.show('settings', { pointer: byPointer(event), tab: 'advanced' })}
    >
      Remote: {remoteDesk.signedIn.join(', ')}
    </button>
  {/if}
  <button
    type="button"
    class="usage"
    data-plan-usage-button
    data-testid="status-plan-usage"
    data-level={top?.level ?? 'none'}
    aria-label={usageSays}
    aria-haspopup="dialog"
    aria-expanded={usageOpen}
    title={usageSays}
    onclick={() => (usageOpen = !usageOpen)}
  >
    <Gauge size={15} aria-hidden="true" />
    {#if top}
      <span class="figure">{top.percentText}</span>
      {#if top.level === 'warning'}
        <Badge data-tone="waiting">{WARN_AT_PERCENT}%+</Badge>
      {:else if top.level === 'limit'}
        <Badge data-tone="error">limit</Badge>
      {/if}
    {/if}
  </button>
</footer>
<!-- Outside the bar, which clips what is in it. -->
{#if usageOpen}
  <PlanUsagePanel
    {usage}
    onclose={() => (usageOpen = false)}
    onsettings={() => {
      usageOpen = false;
      workbench.show('settings', { tab: 'providers' });
    }}
  />
{/if}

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
  .usage {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 100%;
    margin-left: auto;
    padding: 0 var(--sp-3);
    border: 0;
    background: none;
    color: var(--fg-muted);
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    white-space: nowrap;
  }
  .remote-pill + .usage {
    margin-left: 0;
  }
  .usage:hover,
  .usage[aria-expanded='true'] {
    background: var(--surface-3);
    color: var(--fg);
  }
  .usage[data-level='warning'] {
    color: var(--fg);
  }
  .usage[data-level='limit'] {
    color: var(--st-error);
  }
</style>
