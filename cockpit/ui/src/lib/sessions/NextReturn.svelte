<script lang="ts">
  // Next and Return, in the status bar. Each always names where it goes; Next also says its place
  // among all that wait.
  import { workbench } from '../shell/workbench.svelte';
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  const next = $derived(store.next);
  const back = $derived(store.returnPlace);
  const solid = $derived(next !== null && store.solid?.where === 'status' && store.solid.id === next.standing.id);
</script>

{#if next}
  <button
    type="button"
    class="item"
    class:ui-solid={solid}
    data-testid="next"
    title={`${stateWords(next.standing)}\nNext session waiting on you (${store.prefs.chord('next')})`}
    onclick={(e) => workbench.run('next', { pointer: byPointer(e) })}
  >
    <StateGlyph glyph={glyphOf(next.standing)} />
    <span class="ui-truncate">Next: {next.title}</span>
    <span class="ui-count" data-phase={solid ? undefined : next.standing.phase}>{cacheWords(next.standing, store.now)}</span>
    <span class="ui-num" data-testid="next-place">{next.place} of {next.total}</span>
    <kbd class="ui-kbd">{store.prefs.chord('next')}</kbd>
  </button>
{:else}
  <span class="item" data-testid="next-none">
    {store.sections.waiting.length ? 'Nothing else is waiting on you' : 'Nothing is waiting on you'}
  </span>
{/if}
{#if back}
  <button
    type="button"
    class="item"
    data-testid="return"
    title={`Return to where you were (${store.prefs.chord('return')})`}
    onclick={(e) => workbench.run('return', { pointer: byPointer(e) })}
  >
    <span class="ui-truncate">Return to {back.title}</span>
    <kbd class="ui-kbd">{store.prefs.chord('return')}</kbd>
  </button>
{/if}

<style>
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 420px;
    padding: 0 var(--sp-2);
    border: 0;
    border-radius: 0;
    white-space: nowrap;
  }
  .item:not(.ui-solid) {
    background: transparent;
  }
  button.item {
    cursor: pointer;
  }
  button.item:hover:not(.ui-solid) {
    background: var(--surface-3);
    color: var(--fg);
  }
  .ui-solid .ui-kbd,
  .ui-solid .ui-count {
    color: inherit;
  }
</style>
