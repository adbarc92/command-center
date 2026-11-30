<script lang="ts">
  // The facts of a session that do not change while one works, in a popover under the strip. It
  // floats over the terminal, which keeps its size.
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

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="details ui-pop" data-testid="details" {onkeydown}>
  <Inspector {store} {tab} onhide={onclose} {onend} {onresume} />
</div>

<style>
  .details {
    position: absolute;
    top: 100%;
    right: var(--sp-2);
    z-index: var(--z-pop);
    width: min(360px, calc(100% - 2 * var(--sp-2)));
    max-height: min(560px, 60vh);
    display: flex;
    overflow: auto;
  }
</style>
