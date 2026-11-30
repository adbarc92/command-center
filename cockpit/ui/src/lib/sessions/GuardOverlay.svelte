<script lang="ts">
  // Shown over a terminal whose keys are held (guard.ts). It covers the terminal, so a click
  // releases it without reaching the program, and it changes no layout, so nothing is resized.
  // What it says is said to screen readers by the view, once (views/Sessions.svelte).
  import { GUARD_PAUSE_MS, type GuardState } from './guard';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    ptyId: string;
    guard: GuardState;
    /** Where the words are, so that they are not over what is asked. */
    place?: 'top' | 'bottom';
  }
  let { store, ptyId, guard, place = 'top' }: Props = $props();

  /** There has been a pause: Enter lets keys through. Each key pressed starts it over. */
  let lit = $state(false);
  $effect(() => {
    void guard;
    lit = false;
    const timer = setTimeout(() => (lit = true), GUARD_PAUSE_MS);
    return () => clearTimeout(timer);
  });
</script>

<!-- The keyboard's way is Enter, which the terminal takes. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  class="guard"
  data-testid="guard"
  data-place={place}
  onpointerdown={(e) => e.preventDefault()}
  onclick={() => store.releaseGuard(ptyId)}
>
  <div class="bar ui-pop">
    <span>Keys are held, so this jump cannot answer anything.</span>
    <span class="how">
      Pause, then press
      <kbd class="ui-kbd" data-lit={lit}>Enter</kbd>
      or click here to type.
    </span>
    {#if guard.dropped > 0}
      <span class="ui-num dropped" data-testid="guard-dropped">{guard.dropped} {guard.dropped === 1 ? 'key' : 'keys'} dropped.</span>
    {/if}
  </div>
</div>

<style>
  .guard {
    position: absolute;
    inset: 0;
    z-index: var(--z-head);
    display: flex;
    flex-direction: column;
    padding: var(--sp-2) var(--sp-4) var(--sp-2) var(--sp-3);
    border: 2px dashed var(--border-strong);
    cursor: pointer;
  }
  .guard[data-place='bottom'] {
    justify-content: flex-end;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-1) var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    box-shadow: none;
    color: var(--fg);
  }
  .how {
    color: var(--fg-muted);
  }
  .dropped {
    margin-left: auto;
    color: var(--fg-muted);
  }
  kbd {
    padding: 1px var(--sp-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    color: var(--fg);
  }
  kbd[data-lit='false'] {
    color: var(--fg-muted);
    border-color: transparent;
  }
</style>
