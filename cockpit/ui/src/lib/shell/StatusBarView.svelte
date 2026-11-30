<script lang="ts">
  // The shell's bottom bar. Views contribute items through the `statusBar` store; the shell
  // adds the app version on the right.
  import { version } from '../../../package.json';
  import NextReturn from '../sessions/NextReturn.svelte';
  import { workbench } from './workbench.svelte';
  import { statusBar, type StatusItem } from './statusbar.svelte';

  interface Props {
    /** Called with a contributed item's owner just before its own click handler runs, so
     *  the shell can bring that owner's view to the front. */
    onactivate?: (owner: string) => void;
  }

  let { onactivate }: Props = $props();

  /** The owner is the part of the key before the first colon (see `statusBar.items`). */
  function activate(i: StatusItem & { key: string }) {
    onactivate?.(i.key.slice(0, i.key.indexOf(':')));
    i.onclick?.();
  }

  const left = $derived(statusBar.items.filter((i) => i.side !== 'right'));
  const right = $derived(statusBar.items.filter((i) => i.side === 'right'));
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
    {#if workbench.store}<NextReturn store={workbench.store} />{/if}
    {#each left as i (i.key)}{@render item(i)}{/each}
  </div>
  <div class="group right" data-testid="status-right">
    {#each right as i (i.key)}{@render item(i)}{/each}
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
    background: var(--surface-2);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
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
