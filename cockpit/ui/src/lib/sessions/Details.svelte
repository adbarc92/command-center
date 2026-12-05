<script lang="ts">
  // The facts of a session that do not change while one works, in a popover under the strip. It
  // floats over the terminal, which keeps its size. The keyboard goes into it when it opens, and
  // back where it was when it closes; a click anywhere else closes it.
  import { onMount } from 'svelte';
  import Inspector from './Inspector.svelte';
  import type { SessionsStore, TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    tab: TabView;
    onclose: () => void;
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, tab, onclose, onend, onresume }: Props = $props();

  let box: HTMLDivElement;

  let key: string | null = null;
  $effect(() => {
    key = tab.key;
  });

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    box.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const at = event.target as Element;
      // The button in the strip closes it itself, and a question over the page is not elsewhere.
      if (!box.contains(at) && !at.closest?.('[data-details-button], [role="dialog"]')) onclose();
    };
    window.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      // Another tab has come to the front. Coming back must not open it again.
      if (key !== null && store.detailsFor === key) store.toggleDetails(key);
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost || box.contains(document.activeElement)) previous?.focus?.();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }

  /** What it starts takes the keyboard, so this gives it up first. */
  function closing<T>(act: (what: T) => void): (what: T) => void {
    return (what) => {
      onclose();
      act(what);
    };
  }
</script>

<div class="details ui-pop" role="dialog" aria-label="Details" tabindex="-1" data-testid="details" bind:this={box} {onkeydown}>
  <Inspector {store} {tab} onhide={onclose} onend={closing(onend)} onresume={closing(onresume)} />
</div>

<style>
  .details {
    position: absolute;
    top: calc(100% - var(--seam-h));
    right: var(--sp-2);
    z-index: var(--z-pop);
    width: min(400px, calc(100% - 2 * var(--sp-2)));
    max-height: min(680px, 100vh - 220px);
    display: flex;
    overflow: auto;
  }
  .details:focus-visible {
    outline-offset: -1px;
    outline-width: 1px;
  }
</style>
