<script lang="ts">
  // Most-recent switching: the arrow keys move, Enter switches. With a key of its own (recent,
  // recentBack), that key moves as well, and letting go of what is held with it switches. Mounted
  // while a round is under way (`store.cycling`). It takes the keyboard meanwhile, so nothing reaches
  // the terminal it was opened from.
  import { onMount, tick } from 'svelte';
  import { byPointer } from './guard';
  import { commandFor } from './keys';
  import type { SessionsStore } from './store.svelte';
  import { goTo, intoView, onBeside } from './switcher-go';
  import SwitcherPlace from './SwitcherPlace.svelte';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  const cycle = $derived(store.cycling);
  let list = $state<HTMLElement | null>(null);

  /** Letting go of any of these ends the round: the modifiers of the key that moves it. */
  const held = $derived.by(() => {
    const chord = store.prefs.binding('recent').parsed ?? store.prefs.binding('recentBack').parsed;
    return new Set([chord?.ctrl && 'Control', chord?.alt && 'Alt', chord?.meta && 'Meta'].filter(Boolean) as string[]);
  });

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    list?.focus();
    // Where it leads to takes the keyboard after this.
    return () => previous?.focus?.();
  });

  $effect(() => {
    if (!cycle) return;
    const { at } = cycle;
    void tick().then(() => intoView(`cycle-${at}`));
  });

  function moveTo(n: number) {
    while (store.cycling && store.cycling.at !== n) store.cycle(n > store.cycling.at ? 1 : -1);
  }

  /** Ends the round where it is. */
  async function commit(pointer: boolean) {
    const at = store.cycling;
    if (at?.keys[at.at] === store.inFront) return store.endCycle(false);
    // Gone from the screen first: then what it gives the keyboard back to is not what it goes to.
    await goTo(store, { pointer }, () => store.endCycle(true, { pointer }));
  }

  function onkeydown(event: KeyboardEvent) {
    const id = commandFor(store.prefs.keys, event, false);
    if (id === 'recent' || id === 'recentBack') store.cycle(id === 'recent' ? 1 : -1);
    else if (event.key === 'ArrowDown') store.cycle(1);
    else if (event.key === 'ArrowUp') store.cycle(-1);
    else if (event.key === 'Enter') {
      // Held down, it is still the one that opened this.
      if (!event.repeat) void commit(false);
    } else if (event.key === 'Escape') store.endCycle(false);
    event.preventDefault();
    event.stopPropagation();
  }
  function onkeyup(event: KeyboardEvent) {
    if (held.has(event.key)) void commit(false);
  }
</script>

<svelte:window onkeydowncapture={onkeydown} onkeyupcapture={onkeyup} onblur={() => store.endCycle(false)} />

{#if cycle}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="around" onmousedown={(e) => onBeside(e, () => store.endCycle(false))}>
    <div class="ui-pop cycle" role="dialog" aria-modal="true" aria-label="Recent sessions" data-testid="cycle">
      <div class="heading" aria-hidden="true">Recent sessions</div>
      <div
        class="list"
        role="listbox"
        tabindex="-1"
        aria-label="Recent sessions"
        aria-activedescendant="cycle-{cycle.at}"
        bind:this={list}
      >
        {#each cycle.keys as key, n (key)}
          {#if store.viewOf(key)}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div
              id="cycle-{n}"
              class="ui-row"
              role="option"
              tabindex="-1"
              aria-selected={n === cycle.at}
              data-testid="cycle-item"
              data-tab-key={key}
              onclick={(e) => {
                moveTo(n);
                void commit(byPointer(e));
              }}
            >
              <SwitcherPlace {store} tab={key} />
            </div>
          {/if}
        {/each}
      </div>
    </div>
  </div>
{/if}

<style>
  .around {
    position: fixed;
    inset: 0;
    z-index: var(--z-dialog);
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 12vh var(--sp-3) var(--sp-5);
  }
  .cycle {
    display: flex;
    flex-direction: column;
    width: min(620px, 100%);
    max-height: 100%;
    overflow: hidden;
  }
  .heading {
    flex: none;
    padding: var(--sp-2) var(--sp-3) var(--sp-1);
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-subtle);
  }
  .list {
    min-height: 0;
    padding-bottom: var(--sp-1);
    overflow: auto;
  }
  .list:focus-visible {
    outline: none; /* the chosen row shows where the keyboard is */
  }
  .ui-row {
    font-size: var(--fs-sm);
  }
</style>
