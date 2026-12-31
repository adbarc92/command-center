<script lang="ts">
  // The top bar: the explorer, back and forward, and the go-to field. The window frame is the
  // system's. Settings is at the bottom left (StatusBarView.svelte).
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Compass from '@lucide/svelte/icons/compass';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import Radar from '@lucide/svelte/icons/radar';
  import Search from '@lucide/svelte/icons/search';
  import Sunrise from '@lucide/svelte/icons/sunrise';
  import { dailyBrief } from '../brief/store.svelte';
  import { launchRadar } from '../radar/store.svelte';
  import { byPointer } from '../sessions/guard';
  import type { CommandId } from '../sessions/keys';
  import { workbench } from './workbench.svelte';

  const chord = (id: CommandId) => workbench.store?.prefs.chord(id) ?? '';
  const aria = (id: CommandId) => workbench.store?.prefs.binding(id).aria || undefined;
  const hint = (label: string, id: CommandId) => (chord(id) ? `${label} (${chord(id)})` : label);
  const inSessions = $derived(workbench.view === 'sessions');
  const inRadar = $derived(workbench.view === 'radar');
  const inIntel = $derived(workbench.view === 'intel');
  const inBrief = $derived(workbench.view === 'brief');
  const radarAttention = $derived(launchRadar.attentionDot());
  const briefAttention = $derived(dailyBrief.attentionCount(workbench.store));
</script>

<header class="topbar" data-testid="topbar">
  <div class="side">
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Explorer"
      aria-expanded={inSessions && !!workbench.store?.explorerOpen}
      aria-keyshortcuts={aria('toggleExplorer')}
      title={hint('Show or hide the explorer', 'toggleExplorer')}
      disabled={!workbench.can('toggleExplorer') || !inSessions}
      onclick={(e) => workbench.run('toggleExplorer', { pointer: byPointer(e) })}
    >
      <PanelLeft size={16} aria-hidden="true" />
    </button>
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Back"
      aria-keyshortcuts={aria('back')}
      title={hint('Back', 'back')}
      disabled={!workbench.can('back')}
      onclick={(e) => workbench.run('back', { pointer: byPointer(e) })}
    >
      <ArrowLeft size={15} aria-hidden="true" />
    </button>
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Forward"
      aria-keyshortcuts={aria('forward')}
      title={hint('Forward', 'forward')}
      disabled={!workbench.can('forward')}
      onclick={(e) => workbench.run('forward', { pointer: byPointer(e) })}
    >
      <ArrowRight size={15} aria-hidden="true" />
    </button>
  </div>
  <button
    type="button"
    class="goto"
    data-testid="goto"
    aria-haspopup="dialog"
    aria-keyshortcuts={aria('switcher')}
    title={hint('Go to a session, folder or command', 'switcher')}
    disabled={!workbench.can('switcher')}
    onclick={(e) => workbench.run('switcher', { pointer: byPointer(e) })}
  >
    <Search size={14} aria-hidden="true" />
    <span class="ui-truncate">Go to a session, folder or command</span>
    <span class="ui-spacer"></span>
    {#if chord('switcher')}<kbd class="ui-kbd" aria-hidden="true">{chord('switcher')}</kbd>{/if}
  </button>
  <div class="side end">
    <button
      type="button"
      class="brief-btn"
      class:active={inRadar}
      data-testid="nav-launch-radar"
      aria-pressed={inRadar}
      aria-keyshortcuts={aria('launchRadar')}
      title={hint('Launch Radar — zero-token portfolio readiness and queue', 'launchRadar')}
      onclick={(e) => workbench.run('launchRadar', { pointer: byPointer(e) })}
    >
      <Radar size={14} aria-hidden="true" />
      <span>Radar</span>
      {#if radarAttention}
        <span class="dot" data-testid="launch-radar-dot" aria-label="Launch Radar items need attention"></span>
      {/if}
    </button>
    <button
      type="button"
      class="brief-btn"
      class:active={inIntel}
      data-testid="nav-intel-view"
      aria-pressed={inIntel}
      aria-keyshortcuts={aria('intelView')}
      title={hint('Strategy & Intel — zero-token charter, scorecards and digests', 'intelView')}
      onclick={(e) => workbench.run('intelView', { pointer: byPointer(e) })}
    >
      <Compass size={14} aria-hidden="true" />
      <span>Intel</span>
    </button>
    <button
      type="button"
      class="brief-btn"
      class:active={inBrief}
      data-testid="nav-daily-brief"
      aria-pressed={inBrief}
      aria-keyshortcuts={aria('dailyBrief')}
      title={hint('Daily Brief — morning orientation and decisions', 'dailyBrief')}
      onclick={(e) => workbench.run('dailyBrief', { pointer: byPointer(e) })}
    >
      <Sunrise size={14} aria-hidden="true" />
      <span>Daily Brief</span>
      {#if briefAttention > 0}
        <span class="dot" data-testid="daily-brief-dot" aria-label={`${briefAttention} items awaiting attention`}></span>
      {/if}
    </button>
  </div>
</header>

<style>
  .topbar {
    flex: none;
    display: grid;
    grid-template-columns: minmax(max-content, 1fr) minmax(var(--goto-min-w), var(--goto-w)) minmax(0, 1fr);
    align-items: center;
    gap: var(--sp-3);
    height: var(--topbar-h);
    padding: 0 calc(var(--row-inset) + var(--row-pad) - 7px);
    background: var(--surface-1);
  }
  .side {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }
  .side.end {
    justify-content: flex-end;
  }
  .brief-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: calc(var(--control-h) - 4px);
    padding: 0 var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: transparent;
    font: inherit;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    cursor: pointer;
    white-space: nowrap;
  }
  .brief-btn:hover {
    background: var(--row-hover);
    color: var(--fg);
  }
  .brief-btn.active {
    background: var(--surface-3);
    border-color: var(--border);
    color: var(--fg);
  }
  .brief-btn .dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--accent);
    flex: none;
  }
  .goto {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    height: max(var(--control-sm-h), calc(var(--control-h) - 6px));
    min-width: 0;
    padding: 0 var(--sp-3);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius);
    background: var(--row-hover);
    box-shadow: inset 0 1px 0 var(--surface-sheen);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
    cursor: pointer;
    transition:
      background var(--dur-fast) var(--ease-out),
      border-color var(--dur-fast) var(--ease-out),
      color var(--dur-fast) var(--ease-out);
  }
  .goto:hover:not(:disabled) {
    background: var(--surface-3);
    border-color: var(--border);
    color: var(--fg);
  }
  .goto:disabled {
    color: var(--fg-faint);
    cursor: default;
  }
  .goto .ui-kbd {
    color: inherit;
  }
</style>
