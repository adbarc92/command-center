<script lang="ts">
  // A session that is running: its title; then what it wants and where it is; then the time its cache
  // has left, beside its line where it waits. It burns only once it has stopped with its cache warm.
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Snowflake from '@lucide/svelte/icons/snowflake';
  import { cacheWords, glyphOf, type Standing } from './attention';
  import { rowWords } from './explorer';
  import { sessionTooltip } from './explorer-menu';
  import type { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerActions, { type RowAction } from './ExplorerActions.svelte';
  import { displayText } from './format';
  import { byPointer } from './guard';
  import ProfileBadge from './ProfileBadge.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import { sessionTab, type SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    standing: Standing;
    /** Open the row's menu under one of its buttons. */
    onmenu: (key: string, under: HTMLElement) => void;
  }
  let { store, nav, standing: s, onmenu }: Props = $props();

  const key = $derived(sessionTab(s.id));
  const title = $derived(store.titleOf(s.id));
  const place = $derived(store.nameOfFolder(store.folderOf(s.id)));
  const badge = $derived(store.badgeOf(s.id));
  const profile = $derived(badge && displayText(store.profileOf(s.id)?.label ?? ''));
  const words = $derived(rowWords(s, profile));
  const waiting = $derived(s.section === 'waiting');
  const urgent = $derived(s.burning && s.phase === 'last');
  const cold = $derived(waiting && s.phase === 'cold');
  const selected = $derived(store.inFront === key);
  const solid = $derived(store.solid?.id === s.id && store.solid.where === 'row');
  const stop = $derived(nav.stop === key);

  function onclick(event: MouseEvent) {
    const pointer = byPointer(event);
    if (event.altKey) store.openToSide(key, { pointer });
    else store.openSession(s.id, { preview: true, pointer });
  }

  const actions = $derived.by((): RowAction[] => {
    const list: RowAction[] = [];
    if (s.aside) {
      list.push({ label: `Bring back ${title}`, title: 'Bring back to Waiting', icon: ArchiveRestore, onclick: () => store.setAside(s.id, false) });
    } else if (waiting) {
      const hint = 'Set aside: it is under Idle until it goes on';
      list.push({ label: `Set aside ${title}`, title: hint, icon: Archive, onclick: () => store.setAside(s.id, true) });
    }
    if (!selected) {
      list.push({
        label: `Open ${title} to the side`,
        title: 'Open to the side (Alt+click)',
        icon: Columns2,
        onclick: (e) => store.openToSide(key, { pointer: byPointer(e) }),
      });
    }
    list.push({
      label: `More actions for ${title}`,
      title: 'More actions (Shift+F10)',
      icon: Ellipsis,
      onclick: (e) => onmenu(key, e.currentTarget as HTMLElement),
      menu: true,
    });
    return list;
  });
</script>

<li
  class="live"
  class:waiting
  class:urgent
  class:approval={waiting && s.need === 'approval'}
  class:cold
  class:selected
  data-row={key}
  data-testid="session-row"
  data-session-id={s.id}
  data-status={s.status}
>
  <button
    type="button"
    class="main"
    data-nav={key}
    tabindex={stop ? 0 : -1}
    aria-current={selected ? 'true' : undefined}
    title={sessionTooltip(store, s.id)}
    {onclick}
    ondblclick={() => store.keepTab(key)}
  >
    <span class="mark"><StateGlyph glyph={glyphOf(s)} {urgent} /></span>
    <span class="lines">
      <span class="line first">
        <span class="ui-truncate title" dir="auto">{title}</span>
        {#if waiting && s.elsewhere}<StateGlyph glyph="elsewhere" label="In another window" size={12} />{/if}
        {#if badge}<ProfileBadge {badge} name={profile ?? ''} />{/if}
      </span>
      <span class="line second">
        {#if words.said}
          <span class="ui-truncate why">{words.state}</span>
        {:else}
          <span class="ui-sr">{words.state}.</span>
        {/if}
        <span class="ui-truncate place" dir="auto">{place}</span>
        {#if words.extra}<span class="ui-truncate extra">{words.extra}</span>{/if}
        {#if s.here}<span class="ui-sr" data-testid="live-mark">Running in this window.</span>{/if}
      </span>
      {#if s.phase !== 'none'}
        <span class="time">
          {#if s.burning}
            <span class="fuse" data-testid="row-fuse" aria-hidden="true" style:--fuse={s.fraction.toFixed(4)}></span>
          {:else if cold}
            <span class="dashes" aria-hidden="true"></span>
          {/if}
          <span class="ui-count count" class:quiet={!s.burning && !cold} class:ui-solid={solid} data-phase={s.phase} data-testid="cache-readout">
            {#if cold}<Snowflake size={12} aria-hidden="true" />{/if}{cacheWords(s, store.now)}
          </span>
        </span>
      {/if}
    </span>
  </button>
  <ExplorerActions {actions} {stop} />
</li>

<style>
  .live {
    position: relative;
    margin: 0 var(--row-inset);
    list-style: none;
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-live-h);
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-row);
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .waiting .main {
    height: var(--row-wait-h);
  }
  .live:hover .main {
    background: var(--row-hover);
  }
  .selected .main,
  .selected:hover .main {
    background: var(--row-selected);
    box-shadow: inset 0 0 0 1px var(--row-edge);
  }
  .mark {
    flex: none;
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    height: var(--lh-row);
    margin-top: calc((var(--row-live-h) - var(--lh-row) - var(--lh-row-sm)) / 2);
  }
  .waiting .mark {
    margin-top: calc((var(--row-wait-h) - var(--lh-row) - 2 * var(--lh-row-sm)) / 2);
  }
  /* The title; what it wants and where; the time. The time has a line to itself where it burns down. */
  .lines {
    flex: 1;
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: var(--sp-2);
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .first {
    grid-column: 1 / -1;
    height: var(--lh-row);
    font-size: var(--fs-row);
  }
  .title {
    flex: 1;
    color: var(--fg);
  }
  .waiting .title {
    font-weight: 600;
  }
  .second,
  .time {
    height: var(--lh-row-sm);
    font-size: var(--fs-row-sm);
    color: var(--fg-muted);
  }
  /* What it wants is there whole, then the folder as far as there is room, and what else there is to
     say in what is left. Not by shares of one row: a fraction of a pixel less already cuts a name. */
  .second {
    display: grid;
    grid-auto-flow: column;
    grid-template-columns: minmax(0, max-content) minmax(0, 1fr);
    justify-content: start;
  }
  .second:has(.why) {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .why {
    color: var(--fg);
  }
  .approval .why {
    font-weight: 600;
  }
  .selected .second,
  .urgent .second {
    color: var(--fg);
  }
  .time {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .waiting .time {
    grid-column: 1 / -1;
  }
  .count {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: auto;
  }
  .count.ui-solid {
    line-height: var(--lh-row-sm);
  }
  .waiting.cold .count,
  .count.quiet {
    font-weight: 400;
  }
  .count.quiet {
    color: inherit;
  }
  .fuse {
    flex: 1;
    height: 3px;
    border-radius: 3px;
    background: var(--fuse-track);
    overflow: hidden;
  }
  .dashes {
    flex: 1;
    border-top: 2px dashed var(--cold);
    opacity: 0.5;
  }
  @media (forced-colors: active) {
    .fuse {
      forced-color-adjust: none;
    }
  }
  .fuse::after {
    content: '';
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--wait-mark);
    transform: scaleX(var(--fuse));
    transform-origin: left;
    transition: transform 1s linear;
  }
  .urgent .fuse::after {
    background: var(--urgent);
  }

  /* Two lines: the time is at the end of the second, and the fuse runs under both. */
  :global([data-density='compact']) .waiting .time {
    grid-column: auto;
  }
  :global([data-density='compact']) .waiting .mark {
    margin-top: calc((var(--row-wait-h) - var(--lh-row) - var(--lh-row-sm)) / 2);
  }
  :global([data-density='compact']) .dashes {
    display: none;
  }
  :global([data-density='compact']) .fuse {
    position: absolute;
    left: calc(var(--row-pad) + var(--glyph) + var(--sp-2));
    right: var(--row-pad);
    bottom: 2px;
    height: 2px;
  }
</style>
