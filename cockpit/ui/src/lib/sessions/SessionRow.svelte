<script lang="ts">
  // A past session under its folder, or under Archived: one line, with when something last happened in it.
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Play from '@lucide/svelte/icons/play';
  import Snowflake from '@lucide/svelte/icons/snowflake';
  import { cacheWords } from './attention';
  import { canResume, sessionTooltip } from './explorer-menu';
  import type { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerActions, { type RowAction } from './ExplorerActions.svelte';
  import { displayText, relativeTime, sessionTitle } from './format';
  import { byPointer } from './guard';
  import ProfileBadge from './ProfileBadge.svelte';
  import { sessionTab, type SessionsStore } from './store.svelte';
  import type { SessionSummary } from './types';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    summary: SessionSummary;
    onresume: (sessionId: string) => void;
    /** Open the row's menu under one of its buttons. */
    onmenu: (key: string, under: HTMLElement) => void;
  }
  let { store, nav, summary, onresume, onmenu }: Props = $props();

  const key = $derived(sessionTab(summary.id));
  const title = $derived(sessionTitle(summary));
  const standing = $derived(store.standing(summary.id));
  const cold = $derived(standing.phase === 'cold');
  const badge = $derived(store.badgeOf(summary.id));
  const selected = $derived(store.inFront === key);
  const stop = $derived(nav.stop === key);

  function onclick(event: MouseEvent) {
    const pointer = byPointer(event);
    if (event.altKey) store.openToSide(key, { pointer });
    else store.openSession(summary.id, { preview: true, pointer });
  }

  const actions = $derived.by((): RowAction[] => {
    const list: RowAction[] = [];
    if (canResume(store, summary.id)) {
      list.push({ label: `Resume ${title}`, title: 'Resume', icon: Play, onclick: () => onresume(summary.id) });
    }
    if (standing.archived) {
      list.push({ label: `Unarchive ${title}`, title: 'Unarchive', icon: ArchiveRestore, onclick: () => store.setArchived(summary.id, false) });
    } else if (standing.status !== 'working') {
      list.push({ label: `Archive ${title}`, title: 'Archive', icon: Archive, onclick: () => store.setArchived(summary.id, true) });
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
  class="past"
  class:selected
  data-row={key}
  data-testid="session-row"
  data-session-id={summary.id}
  data-status={standing.status}
>
  <button
    type="button"
    class="main"
    data-nav={key}
    tabindex={stop ? 0 : -1}
    aria-current={selected ? 'true' : undefined}
    title={sessionTooltip(store, summary.id)}
    {onclick}
    ondblclick={() => store.keepTab(key)}
  >
    <span class="ui-truncate title" dir="auto">{title}</span>
    {#if badge}<ProfileBadge {badge} name={displayText(store.profileOf(summary.id)?.label ?? '')} />{/if}
    {#if cold}
      <span class="meta ice" data-testid="cache-readout"><Snowflake size={12} aria-hidden="true" />{cacheWords(standing, store.now)}</span>
    {:else if standing.phase !== 'none'}
      <span class="meta" data-testid="cache-readout">{cacheWords(standing, store.now)}</span>
    {:else}
      <span class="meta">{relativeTime(summary.lastActivityMs, store.now)}</span>
    {/if}
  </button>
  <ExplorerActions {actions} {stop} />
</li>

<style>
  .past {
    position: relative;
    list-style: none;
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-tree-h);
    padding: 0 var(--row-pad) 0 calc(var(--row-pad) + var(--glyph) + var(--sp-2));
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    text-align: left;
    font-size: var(--fs-row);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .past:hover .main {
    background: var(--row-hover);
    color: var(--fg);
  }
  .selected .main,
  .selected:hover .main {
    background: var(--row-selected);
    color: var(--fg);
  }
  .title {
    flex: 1;
  }
  .meta {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    font-size: var(--fs-row-sm);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    color: var(--fg-subtle);
  }
  /* Its buttons come in that place. */
  .past:hover .meta,
  .past:has(:focus-visible) .meta {
    opacity: 0;
  }
</style>
