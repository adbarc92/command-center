<script lang="ts">
  // What is around one group's terminal: its tabs, the strip, the seam, and the divider before it.
  // The terminal itself is not in here. Every terminal stays mounted in one place in the page
  // (views/Sessions.svelte) and is put where its group is, below a head that is always as high.
  import ContextStrip from './ContextStrip.svelte';
  import Details from './Details.svelte';
  import Seam from './Seam.svelte';
  import type { SessionsStore, TabGroupView, TabView } from './store.svelte';
  import TabStrip from './TabStrip.svelte';

  interface Props {
    store: SessionsStore;
    group: TabGroupView;
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, group, onend, onresume }: Props = $props();

  const tab = $derived(group.selected);
  const standing = $derived(tab?.kind === 'session' ? store.standing(tab.sessionId) : null);
  const details = $derived(tab !== null && store.detailsFor === tab.key);
  const many = $derived(store.layout.groups.length > 1);
</script>

<section
  class="frame"
  class:row={store.direction === 'row'}
  class:first={group.index === 0}
  aria-label={many ? `Group ${group.index + 1}` : 'Open session'}
  data-testid="group"
  data-group={group.index}
  data-focused={group.focused}
  style:left={`${group.rect.left}%`}
  style:top={`${group.rect.top}%`}
  style:width={`${group.rect.width}%`}
  style:height={`${group.rect.height}%`}
>
  <div class="head" class:details>
    <TabStrip {store} {group} {onend} {onresume} />
    {#if tab}
      <ContextStrip {store} {tab} {onend} {onresume} />
      <Seam {standing} />
      {#if details}
        <Details {store} {tab} onclose={() => store.toggleDetails(tab.key)} {onend} {onresume} />
      {/if}
    {/if}
  </div>
</section>

<style>
  .frame {
    position: absolute;
    pointer-events: none;
  }
  .frame:not(.first) {
    border-top: 1px solid var(--border);
  }
  .frame.row:not(.first) {
    border-top: 0;
    border-left: 1px solid var(--border);
  }
  .head {
    position: relative;
    z-index: var(--z-head);
    display: flex;
    flex-direction: column;
    pointer-events: auto;
  }
  .head.details {
    z-index: var(--z-pop);
  }
</style>
