<script lang="ts">
  // The shell's bottom bar. Views contribute items through the `statusBar` store; the shell
  // adds two of its own on the right: the fleet daemon's state (only once the optional fleet
  // engine has been started, or the autostart the operator asked for failed) and the app
  // version.
  import { version } from '../../../package.json';
  import { fleet } from '../store.svelte';
  import { fleetControl, FLEET_ADDRESS } from './fleetControl.svelte';
  import { fleetCounts } from './fleetStatus';
  import { statusBar, type StatusItem, type StatusTone } from './statusbar.svelte';

  interface Props {
    /** Brings the Fleet view to the front (the fleet item is a button). */
    onopenfleet?: () => void;
    /** Called with a contributed item's owner just before its own click handler runs, so
     *  the shell can bring that owner's view to the front. */
    onactivate?: (owner: string) => void;
  }

  let { onopenfleet, onactivate }: Props = $props();

  /** The owner is the part of the key before the first colon (see `statusBar.items`). */
  function activate(i: StatusItem & { key: string }) {
    onactivate?.(i.key.slice(0, i.key.indexOf(':')));
    i.onclick?.();
  }

  const left = $derived(statusBar.items.filter((i) => i.side !== 'right'));
  const right = $derived(statusBar.items.filter((i) => i.side === 'right'));

  const fleetItem = $derived.by((): { text: string; title: string; tone: StatusTone } | null => {
    if (fleetControl.starting) {
      return { text: 'Fleet: starting', title: 'The fleet daemon is starting.', tone: 'working' };
    }
    if (fleet.started) {
      if (!fleet.daemon) {
        return {
          text: 'Fleet: daemon unreachable',
          title: `The fleet daemon is not answering at ${FLEET_ADDRESS}. Open the Fleet view to retry.`,
          tone: 'error',
        };
      }
      const { running, needYou, total } = fleetCounts(fleet.list);
      const waiting = needYou === 1 ? '1 needs you' : `${needYou} need you`;
      return {
        text: needYou ? `Fleet: ${running} running, ${waiting}` : `Fleet: ${running} running`,
        title: `Fleet daemon connected at ${FLEET_ADDRESS}. ${total} ${total === 1 ? 'unit' : 'units'}, $${fleet.totalBurn.toFixed(2)} spent. Open the Fleet view.`,
        tone: needYou ? 'waiting' : running ? 'working' : 'ok',
      };
    }
    // A failed autostart is reported here, because the operator may never open the Fleet
    // view. A failed press of that view's button is shown there, next to the button.
    if (fleetControl.startError && fleetControl.startOrigin === 'app') {
      return { text: 'Fleet: not started', title: fleetControl.startError, tone: 'error' };
    }
    return null;
  });
</script>

{#snippet item(i: StatusItem & { key: string })}
  {#if i.onclick}
    <button type="button" class="item" title={i.title} data-testid="status-item" data-key={i.key} onclick={() => activate(i)}>
      {#if i.tone}<span class="ui-dot" data-tone={i.tone}></span>{/if}
      <span class="ui-truncate">{i.text}</span>
    </button>
  {:else}
    <span class="item" title={i.title} data-testid="status-item" data-key={i.key}>
      {#if i.tone}<span class="ui-dot" data-tone={i.tone}></span>{/if}
      <span class="ui-truncate">{i.text}</span>
    </span>
  {/if}
{/snippet}

<footer class="statusbar ui-num" aria-label="Status bar" data-testid="status-bar">
  <div class="group left" data-testid="status-left">
    {#each left as i (i.key)}{@render item(i)}{/each}
  </div>
  <div class="group right" data-testid="status-right">
    {#each right as i (i.key)}{@render item(i)}{/each}
    {#if fleetItem}
      <button type="button" class="item" title={fleetItem.title} data-testid="status-fleet" onclick={() => onopenfleet?.()}>
        <span class="ui-dot" data-tone={fleetItem.tone}></span>
        <span class="ui-truncate">{fleetItem.text}</span>
      </button>
    {/if}
    <span class="item version" title="Command Center {version}" data-testid="status-version">v{version}</span>
  </div>
</footer>

<style>
  .statusbar {
    flex: none;
    display: flex;
    align-items: stretch;
    justify-content: space-between;
    gap: var(--sp-3);
    height: var(--statusbar-h);
    background: var(--surface-1);
    border-top: 1px solid var(--border);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    overflow: hidden;
  }
  .group {
    display: flex;
    align-items: stretch;
    min-width: 0;
  }
  .right {
    flex: none;
    max-width: 60%;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 0 var(--sp-2);
    border: 0;
    background: transparent;
    white-space: nowrap;
  }
  .item .ui-dot {
    width: 6px;
    height: 6px;
  }
  button.item {
    cursor: pointer;
  }
  button.item:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .version {
    color: var(--fg-subtle);
  }
</style>
