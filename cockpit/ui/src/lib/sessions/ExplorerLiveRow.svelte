<script lang="ts">
  // A session that is running: its title; then what it wants, where it is, and the time its cache
  // has left. It burns only once it has stopped with its cache warm.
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
      <span class="line">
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
        {#if s.phase !== 'none'}
          <span class="ui-count count" class:quiet={!s.burning && !cold} class:ui-solid={solid} data-phase={s.phase} data-testid="cache-readout">
            {#if cold}<Snowflake size={12} aria-hidden="true" />{/if}{cacheWords(s, store.now)}
          </span>
        {/if}
      </span>
    </span>
  </button>
  {#if s.burning}
    <span class="fuse" data-testid="row-fuse" aria-hidden="true" style:--fuse={s.fraction.toFixed(4)}></span>
  {/if}
  <ExplorerActions {actions} {stop} />
</li>

<style>
  .live {
    position: relative;
    list-style: none;
  }
  .main {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-live-h);
    padding: 2px var(--sp-2) 0 var(--sp-2);
    border: 0;
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .waiting .main {
    height: var(--row-wait-h);
    padding-top: var(--sp-1);
  }
  .approval .main {
    background: var(--st-waiting-wash);
  }
  .live:hover .main {
    background: var(--surface-3);
  }
  .selected .main,
  .selected:hover .main {
    background: var(--surface-4);
  }
  .waiting.urgent .main {
    background: var(--urgent-wash);
  }
  .selected .main::before {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: 3px;
    background: var(--fg);
  }
  .mark {
    flex: none;
    display: inline-flex;
    align-items: center;
    height: 18px;
  }
  .lines {
    flex: 1;
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    height: 18px;
  }
  .title {
    flex: 1;
    color: var(--fg);
  }
  .waiting .title {
    font-weight: 600;
  }
  .second {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  /* With too little room, the folder gives way first, and what comes after it before that. The
     shares are far apart, for a fraction of a pixel less already cuts the words. */
  .why {
    flex: 0 1 auto;
    color: var(--fg);
  }
  .approval .why {
    font-weight: 600;
  }
  .place {
    flex: 0 100000 auto;
  }
  .extra {
    flex: 0 10000000 auto;
  }
  .selected .second,
  .urgent .second {
    color: var(--fg);
  }
  .count {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: auto;
  }
  .waiting .count {
    font-size: var(--fs-md);
  }
  .waiting.cold .count {
    font-size: var(--fs-sm);
    font-weight: 400;
  }
  .count.quiet {
    font-weight: 400;
    color: inherit;
  }
  .fuse {
    position: absolute;
    left: calc(var(--sp-2) * 2 + var(--glyph));
    right: var(--sp-2);
    bottom: 2px;
    height: 2px;
    background: var(--fuse-track);
    pointer-events: none;
  }
  .selected .fuse {
    background: var(--border-strong);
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
    background: var(--wait-mark);
    transform: scaleX(var(--fuse));
    transform-origin: left;
    transition: transform 1s linear;
  }
  .urgent .fuse::after {
    background: var(--urgent);
  }
</style>
