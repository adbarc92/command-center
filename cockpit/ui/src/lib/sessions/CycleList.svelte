<script lang="ts">
  // Most-recent switching: hold Ctrl, press Tab to move, let go to switch. Mounted while a round is
  // under way (`store.cycling`). The keys that move it are the app's (recent, recentBack).
  import { displayText } from './format';
  import { commandFor } from './keys';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  const cycle = $derived(store.cycling);

  function onkeydown(event: KeyboardEvent) {
    const id = commandFor(store.prefs.keys, event, false);
    if (id === 'recent' || id === 'recentBack') store.cycle(id === 'recent' ? 1 : -1);
    else if (event.key === 'ArrowDown') store.cycle(1);
    else if (event.key === 'ArrowUp') store.cycle(-1);
    else if (event.key === 'Enter') store.endCycle(true);
    else if (event.key === 'Escape') store.endCycle(false);
    else if (event.key === 'Control' || event.key === 'Shift') return;
    event.preventDefault();
    event.stopPropagation();
  }
  function onkeyup(event: KeyboardEvent) {
    if (event.key === 'Control') store.endCycle(true);
  }
</script>

<svelte:window onkeydowncapture={onkeydown} onkeyupcapture={onkeyup} onblur={() => store.endCycle(false)} />

{#if cycle}
  <div class="ui-pop cycle" role="dialog" aria-label="Recent sessions" data-testid="cycle">
    <ul role="listbox" aria-label="Recent sessions">
      {#each cycle.keys as key, n (key)}
        {@const view = store.viewOf(key)}
        {#if view}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <li class="ui-row" role="option" aria-selected={n === cycle.at} data-testid="cycle-item" data-tab-key={key}>
            {displayText(view.title)}
          </li>
        {/if}
      {/each}
    </ul>
  </div>
{/if}

<style>
  .cycle {
    position: fixed;
    top: 15vh;
    left: 50%;
    z-index: var(--z-dialog);
    width: min(460px, calc(100vw - 2 * var(--sp-5)));
    transform: translateX(-50%);
  }
  ul {
    margin: 0;
    padding: var(--sp-1) 0;
    list-style: none;
  }
</style>
