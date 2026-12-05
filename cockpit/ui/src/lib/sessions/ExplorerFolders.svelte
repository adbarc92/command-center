<script lang="ts">
  // The folder tree. Every row is as high as any other, so each folder has a place that can be
  // worked out, and only those in view are drawn (and the ones that must stay: the row in the tab
  // order, and what is in front). Its cost follows what is on screen, not what is known.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import Pin from '@lucide/svelte/icons/pin';
  import Plus from '@lucide/svelte/icons/plus';
  import { onMount, untrack, type Snippet } from 'svelte';
  import { allKey, ARCHIVED_OPEN, blocksInView, countOf, folderMeta, FOLDERS_KEY, OLDER_META, totalRows, type Block } from './explorer';
  import type { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerActions, { type RowAction } from './ExplorerActions.svelte';
  import { density } from '../shell/density.svelte';
  import { displayText } from './format';
  import SessionRow from './SessionRow.svelte';
  import type { SessionsStore } from './store.svelte';
  import type { ProjectNode } from './tree';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    blocks: Block[];
    /** How many folders there are. */
    count: string;
    /** Not minimized. */
    open: boolean;
    onopen: () => void;
    onnew: (folder?: string) => void;
    onresume: (sessionId: string) => void;
    /** Open a row's menu under one of its buttons. */
    onmenu: (key: string, under: HTMLElement) => void;
    /** Fold or unfold a folder. */
    ontoggle: (node: ProjectNode, open: boolean) => void;
    /** What is said above the list, or in its place. */
    children?: Snippet;
    heading: Snippet;
  }
  let { store, nav, blocks, count, open: unfolded, onopen, onnew, onresume, onmenu, ontoggle, children, heading }: Props = $props();

  /** Drawn beyond what is in view, so that scrolling shows no gap. */
  const AROUND = 8;
  /** Until the space is measured. */
  const ROWS_AT_FIRST = 60;

  let scroller: HTMLElement;
  let list = $state<HTMLElement | null>(null);
  let rowPx = 24;
  let first = $state(0);
  let shown = $state(ROWS_AT_FIRST);

  const drawn = $derived(blocksInView(blocks, first - AROUND, first + shown + AROUND, [nav.stop, store.inFront]));
  const positions = $derived(new Map(blocks.map((b, i) => [b.key, i + 1])));
  const query = $derived(store.filter.trim());

  function measure() {
    rowPx = parseFloat(getComputedStyle(scroller).getPropertyValue('--row-tree-h')) || rowPx;
    const height = scroller.clientHeight;
    if (height > 0) shown = Math.ceil(height / rowPx) + 1; // out of sight it has none
  }
  function onscroll() {
    first = Math.max(0, Math.floor((scroller.scrollTop - (list?.offsetTop ?? 0)) / rowPx));
  }
  onMount(() => {
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  });

  // Rows of another height, or the list is there again.
  $effect(() => {
    void density.choice;
    void unfolded;
    untrack(() => {
      measure();
      onscroll();
    });
  });

  // Another filter is another list.
  $effect(() => {
    void query;
    scroller.scrollTop = 0;
  });

  function folderActions(node: ProjectNode, key: string): RowAction[] {
    const actions: RowAction[] = [];
    if (node.path) {
      actions.push({ label: `New session in ${node.name}`, title: 'New session here', icon: Plus, onclick: () => onnew(node.path) });
    }
    actions.push({
      label: `More actions for ${node.name}`,
      title: 'More actions (Shift+F10)',
      icon: Ellipsis,
      onclick: (e) => onmenu(key, e.currentTarget as HTMLElement),
      menu: true,
    });
    return actions;
  }

  function folderTooltip(node: ProjectNode): string {
    const path = displayText(node.path) || 'Sessions whose transcript does not record a folder';
    const hidden = node.hidden ? '\nA hidden folder, listed while something is running in it' : '';
    return `${path}\n${countOf(node.total, 'session')}${hidden}`;
  }
</script>

{#snippet folder(block: Extract<Block, { kind: 'folder' }>)}
  {@const { node, key, open } = block}
  {@const live = store.folderLive.get(node.key)}
  <div class="row folder" class:older={node.older} data-row={key}>
    <button
      type="button"
      class="main"
      data-nav={key}
      tabindex={nav.stop === key ? 0 : -1}
      aria-expanded={open}
      title={folderTooltip(node)}
      onclick={() => ontoggle(node, open)}
    >
      <ChevronRight class="chev" size={14} aria-hidden="true" />
      <span class="ui-truncate name" dir="auto">{node.name}</span>
      {#if node.pinned}<span class="sign" title="Pinned"><Pin size={11} aria-hidden="true" /><span class="ui-sr">Pinned.</span></span>{/if}
      {#if node.hidden}<span class="sign" title="Hidden"><EyeOff size={11} aria-hidden="true" /><span class="ui-sr">Hidden.</span></span>{/if}
      <span class="ui-spacer"></span>
      <span class="meta">
        <span class="ui-truncate">{folderMeta(live, node.lastActivityMs, store.now)}</span>
      </span>
    </button>
    <ExplorerActions actions={folderActions(node, key)} stop={nav.stop === key} />
  </div>
  {#if open}
    <ul aria-label={node.name}>
      {#each node.sessions as summary (summary.id)}
        <SessionRow {store} {nav} {summary} {onresume} {onmenu} />
      {/each}
      {#if node.moreCount > 0}
        {@const all = allKey(node.key)}
        <li class="row" data-row={all}>
          <button
            type="button"
            class="main indented"
            data-nav={all}
            tabindex={nav.stop === all ? 0 : -1}
            title="Show them in History"
            onclick={() => store.openHistory({ folder: node.key, query: node.query })}
          >
            <span class="link ui-num">Show all {node.total.toLocaleString()}</span>
          </button>
        </li>
      {:else if block.note}
        <li class="none">No sessions here yet.</li>
      {/if}
    </ul>
  {/if}
{/snippet}

<section class="folders" class:unfolded aria-label="Folders" data-testid="folders" bind:this={scroller} {onscroll}>
  <div class="top" data-row={FOLDERS_KEY}>
    <h2>
      <button
        type="button"
        class="head"
        data-nav={FOLDERS_KEY}
        tabindex={nav.stop === FOLDERS_KEY ? 0 : -1}
        aria-expanded={unfolded}
        onclick={onopen}
      >
        <ChevronRight class="chev" size={14} aria-hidden="true" />
        <span>Folders</span>
        <span class="ui-num">{count}</span>
      </button>
    </h2>
    {@render heading()}
  </div>
  {#if unfolded}
    {@render children?.()}
    <ul class="list" bind:this={list} style:--rows={totalRows(blocks)}>
      {#each drawn as block (block.key)}
        <li
          class="block"
          style:--at={block.top}
          aria-setsize={blocks.length}
          aria-posinset={positions.get(block.key)}
          data-testid={block.kind === 'folder' ? 'project' : undefined}
          data-project-key={block.kind === 'folder' ? block.node.key : undefined}
        >
          {#if block.kind === 'folder'}
            {@render folder(block)}
          {:else if block.kind === 'older'}
            <div class="row older" data-row={block.key}>
              <button
                type="button"
                class="main"
                data-nav={block.key}
                tabindex={nav.stop === block.key ? 0 : -1}
                aria-expanded={block.open}
                onclick={() => (store.showOlder = !store.showOlder)}
              >
                <ChevronRight class="chev" size={14} aria-hidden="true" />
                <span class="ui-truncate name ui-num">{countOf(block.count, 'older folder')}</span>
                <span class="ui-spacer"></span>
                <span class="meta">{OLDER_META}</span>
              </button>
            </div>
          {:else if block.kind === 'archived'}
            <div class="row older" data-row={block.key}>
              <button
                type="button"
                class="main"
                data-nav={block.key}
                tabindex={nav.stop === block.key ? 0 : -1}
                aria-expanded={block.open}
                title="Archived sessions: kept, and listed only here until they go on or are unarchived"
                onclick={() => store.toggleSection(ARCHIVED_OPEN)}
              >
                <ChevronRight class="chev" size={14} aria-hidden="true" />
                <span class="ui-truncate name ui-num">Archived, {countOf(block.count, 'session')}</span>
              </button>
            </div>
            {#if block.open}
              <ul aria-label="Archived" data-testid="archived">
                {#each block.sessions as summary (summary.id)}
                  <SessionRow {store} {nav} {summary} {onresume} {onmenu} />
                {/each}
              </ul>
            {/if}
          {:else}
            <div class="row" data-row={block.key}>
              <button
                type="button"
                class="main indented"
                data-nav={block.key}
                tabindex={nav.stop === block.key ? 0 : -1}
                onclick={() => store.openHistory({ query })}
              >
                <span class="link ui-truncate ui-num">
                  {query ? `Search all history for “${displayText(query)}”` : `All history, ${countOf(store.sessions.length, 'session')}`}
                </span>
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .folders {
    position: relative; /* the list is measured from here */
    flex: none;
    border-top: 1px solid var(--border);
  }
  .folders.unfolded {
    flex: 1 1 0;
    /* Some of it is always there, however much is running. */
    min-height: calc(var(--section-h) + var(--row-tree-h) * 3.5);
    overflow: hidden auto;
    scroll-padding-top: var(--section-h);
    padding-bottom: var(--sp-2);
  }
  .top {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    height: var(--section-h);
    padding-right: var(--row-inset);
    background: var(--surface-1);
  }
  h2 {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: 400;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--section-h);
    padding: 0 calc(var(--row-inset) + var(--row-pad));
    border: 0;
    background: transparent;
    text-align: left;
    color: var(--fg-subtle);
    cursor: pointer;
  }
  .head:hover {
    color: var(--fg);
  }
  .head :global(.chev) {
    flex: none;
  }
  .head[aria-expanded='true'] :global(.chev) {
    transform: rotate(90deg);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .list {
    position: relative;
    height: calc(var(--rows) * var(--row-tree-h));
  }
  .block {
    position: absolute;
    top: calc(var(--at) * var(--row-tree-h));
    left: var(--row-inset);
    right: var(--row-inset);
  }
  .row {
    position: relative;
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-tree-h);
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    text-align: left;
    font-size: var(--fs-row);
    color: var(--fg);
    cursor: pointer;
  }
  .row:hover .main {
    background: var(--row-hover);
  }
  .indented {
    padding-left: calc(var(--row-pad) + var(--glyph) + var(--sp-2));
  }
  .main :global(.chev) {
    flex: none;
  }
  .main[aria-expanded='true'] :global(.chev) {
    transform: rotate(90deg);
  }
  .name {
    flex: 0 1 auto;
  }
  .older .main {
    color: var(--fg-muted);
  }
  .sign {
    flex: none;
    display: inline-flex;
    color: var(--fg-subtle);
  }
  /* The name gives way first: what waits is said in words. */
  .meta {
    flex: none;
    max-width: 65%;
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    padding-left: var(--sp-1);
    font-size: var(--fs-row-sm);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    color: var(--fg-subtle);
  }
  /* Its buttons come in that place. */
  .folder:hover .meta,
  .folder:has(:focus-visible) .meta {
    opacity: 0;
  }
  .link {
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .none {
    height: var(--row-tree-h);
    padding: 0 var(--row-pad) 0 calc(var(--row-pad) + var(--glyph) + var(--sp-2));
    line-height: var(--row-tree-h);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
</style>
