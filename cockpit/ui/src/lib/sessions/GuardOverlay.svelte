<script lang="ts">
  // Shown over a terminal whose keys are held (guard.ts). It covers the terminal, so a click
  // releases it without reaching the program, and it changes no layout, so nothing is resized.
  import type { GuardState } from './guard';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    ptyId: string;
    guard: GuardState;
  }
  let { store, ptyId, guard }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  class="guard"
  data-testid="guard"
  onpointerdown={(e) => e.preventDefault()}
  onclick={() => store.releaseGuard(ptyId)}
>
  <p class="ui-pop" role="status">
    Keys are held, so this jump cannot answer anything. Pause, then press Enter, or click here to type.
    {#if guard.dropped > 0}
      <span class="ui-num" data-testid="guard-dropped">{guard.dropped} {guard.dropped === 1 ? 'key' : 'keys'} dropped.</span>
    {/if}
  </p>
</div>

<style>
  .guard {
    position: absolute;
    inset: 0;
    z-index: var(--z-head);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: var(--sp-4);
    cursor: pointer;
  }
  p {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
  }
</style>
