<script lang="ts">
  // The shell's bottom bar. Views contribute items through the `statusBar` store; the shell
  // adds the app version on the right.
  import { version } from '../../../package.json';
  import { byPointer } from '../sessions/guard';
  import NextReturn from '../sessions/NextReturn.svelte';
  import StateGlyph from '../sessions/StateGlyph.svelte';
  import { workbench } from './workbench.svelte';
  import { statusBar, type StatusItem } from './statusbar.svelte';

  interface Props {
    /** Called with a contributed item's owner just before its own click handler runs, so
     *  the shell can bring that owner's view to the front. */
    onactivate?: (owner: string, by: { pointer: boolean }) => void;
  }

  let { onactivate }: Props = $props();

  /** The owner is the part of the key before the first colon (see `statusBar.items`). */
  function activate(event: MouseEvent, i: StatusItem & { key: string }) {
    const by = { pointer: byPointer(event) };
    onactivate?.(i.key.slice(0, i.key.indexOf(':')), by);
    i.onclick?.(by);
  }

  const left = $derived(statusBar.items.filter((i) => i.side !== 'right'));
  const right = $derived(statusBar.items.filter((i) => i.side === 'right'));
</script>

{#snippet item(i: StatusItem & { key: string })}
  {#if i.onclick}
    <button type="button" class="item" title={i.title} data-testid="status-item" data-key={i.key} onclick={(e) => activate(e, i)}>
      {#if i.glyph}<StateGlyph glyph={i.glyph} size={12} />{/if}
      <span class="ui-truncate">{i.text}</span>
    </button>
  {:else}
    <span class="item" class:mono={i.mono} title={i.title} data-testid="status-item" data-key={i.key}>
      {#if i.glyph}<StateGlyph glyph={i.glyph} size={12} />{/if}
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
    container: status / inline-size;
    height: var(--statusbar-h);
    padding: 0 var(--row-inset);
    background: var(--surface-1);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow: hidden;
  }
  .group {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }
  .left {
    flex: 0 1 auto;
  }
  /* Where something is gives way before what there is to do. */
  .right {
    flex: 0 100 auto;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    height: calc(var(--statusbar-h) - 8px);
    padding: 0 var(--sp-2);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    white-space: nowrap;
  }
  .left .item {
    flex: none;
  }
  button.item {
    cursor: pointer;
  }
  button.item:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .item.mono {
    font-family: var(--font-mono);
  }
  .version {
    flex: none;
    color: var(--fg-subtle);
  }
  @container status (max-width: 1000px) {
    .right .item:not(.version) {
      display: none;
    }
  }
</style>
