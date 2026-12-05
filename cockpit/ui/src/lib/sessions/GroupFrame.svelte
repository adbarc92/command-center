<script lang="ts">
  // What is around one group's terminal: its tabs, the strip, the seam, and the divider before it.
  // The terminal itself is not in here. Every terminal stays mounted in one place in the page
  // (views/Sessions.svelte) and is put where its group is, below a head that is always as high.
  import ContextStrip from './ContextStrip.svelte';
  import Details from './Details.svelte';
  import Divider from './Divider.svelte';
  import { tabDrag } from './group-drag.svelte';
  import { MIN_SHARE } from './groups';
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

  let frame: HTMLElement;
  let menuOpen = $state(false);

  const tab = $derived(group.selected);
  const standing = $derived(tab?.kind === 'session' ? store.standing(tab.sessionId) : null);
  const details = $derived(tab !== null && store.detailsFor === tab.key);
  const many = $derived(store.layout.groups.length > 1);
  const row = $derived(store.direction === 'row');

  // ── the divider before it ──────────────────────────────────────────────────
  // In percent of what this group and the one before it have together.
  const STEP = 3;
  const before = $derived(store.tabGroups[group.index - 1]?.rect ?? null);
  const start = $derived(before ? (row ? before.left : before.top) : 0);
  const span = $derived(before ? (row ? before.width + group.rect.width : before.height + group.rect.height) : 100);
  const share = $derived(before ? ((row ? before.width : before.height) / span) * 100 : 100);

  function stage(): { from: number; length: number } {
    const box = frame.parentElement!.getBoundingClientRect();
    return row ? { from: box.left, length: box.width || 1 } : { from: box.top, length: box.height || 1 };
  }
  function valueAt(px: number): number {
    const { from, length } = stage();
    return ((((px - from) / length) * 100 - start) / span) * 100;
  }
  function placeOf(value: number): number {
    const { from, length } = stage();
    return from + ((start + (span * value) / 100) / 100) * length;
  }

  const drop = $derived(tabDrag.place?.group === group.index ? tabDrag.place : null);
</script>

<section
  class="frame"
  class:row
  class:first={group.index === 0}
  inert={store.history !== null}
  aria-label={many ? `Group ${group.index + 1}` : 'Open session'}
  data-testid="group"
  data-group={group.index}
  data-focused={group.focused}
  style:left={`${group.rect.left}%`}
  style:top={`${group.rect.top}%`}
  style:width={`${group.rect.width}%`}
  style:height={`${group.rect.height}%`}
  bind:this={frame}
>
  <div class="head" class:lifted={details || menuOpen}>
    <TabStrip {store} {group} {onend} {onresume} bind:menuOpen />
    {#if tab}
      <ContextStrip {store} {tab} titled={group.tabs.length === 1} {onend} {onresume} />
      <Seam {standing} />
      {#if details}
        <Details {store} {tab} onclose={() => store.toggleDetails(tab.key)} {onend} {onresume} />
      {/if}
    {/if}
  </div>

  {#if before}
    <div class="divider">
      <Divider
        label={`Resize groups ${group.index} and ${group.index + 1}`}
        upright={row}
        value={share}
        min={MIN_SHARE * 100}
        max={100 - MIN_SHARE * 100}
        step={STEP}
        text={`Group ${group.index} has ${Math.round(share)} percent`}
        {valueAt}
        {placeOf}
        onset={(value) => store.resizeGroups(group.index, value / 100)}
        onreset={() => store.resizeGroups(group.index, 0.5)}
      />
    </div>
  {/if}

  {#if drop && drop.kind !== 'tab'}
    <div class="drop" data-kind={drop.kind} data-direction={drop.kind === 'side' ? drop.direction : undefined} data-testid="drop-zone" aria-hidden="true">
      <span class="ui-pop">{drop.kind === 'side' ? 'Open to the side' : 'Move here'}</span>
    </div>
  {/if}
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
    background: var(--surface-0);
    pointer-events: auto;
  }
  /* Something opened from it is drawn over the other groups. */
  .head.lifted {
    z-index: var(--z-pop);
  }
  /* A little to either side of the line, to be easy to take hold of. */
  .divider {
    position: absolute;
    z-index: calc(var(--z-head) + 1);
    left: 0;
    right: 0;
    top: calc(var(--sp-1) / -2 - 1px);
    height: calc(var(--sp-1) + 1px);
    pointer-events: auto;
  }
  .row .divider {
    left: calc(var(--sp-1) / -2 - 1px);
    right: auto;
    top: 0;
    bottom: 0;
    width: calc(var(--sp-1) + 1px);
    height: auto;
  }
  .drop {
    position: absolute;
    inset: var(--head-h) 0 0 0;
    z-index: var(--z-head);
    display: grid;
    place-items: center;
    border: 2px solid var(--accent);
    border-radius: var(--radius);
    background: var(--accent-wash);
  }
  .drop[data-direction='row'] {
    left: 50%;
  }
  .drop[data-direction='column'] {
    top: 50%;
  }
  .drop span {
    padding: var(--sp-1) var(--sp-3);
    font-size: var(--fs-sm);
  }
</style>
