<script lang="ts">
  // Every tab of a group, in a menu under its row of tabs: for when they do not fit in it. Arrow keys
  // move, Enter chooses, Escape or a click elsewhere closes it. It floats over the terminal.
  import { onMount } from 'svelte';
  import { workbench } from '../shell/workbench.svelte';
  import { cacheWords, glyphOf, type Glyph } from './attention';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore, TabGroupView, TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    group: TabGroupView;
    onclose: () => void;
  }
  let { store, group, onclose }: Props = $props();

  let menu: HTMLDivElement;
  let chosen = false;

  const glyph = (tab: TabView): Glyph => (tab.kind === 'terminal' ? 'terminal' : glyphOf(store.standing(tab.sessionId)));
  const folder = (tab: TabView) =>
    store.nameOfFolder(tab.kind === 'terminal' ? tab.pty.cwd : store.folderOf(tab.sessionId));

  const buttons = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button'));

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? buttons()[0])?.focus();
    const outside = (event: Event) => {
      const at = event.target as Element;
      // Its own button closes it itself.
      if (!menu.contains(at) && !at.closest('[data-testid="tab-list-button"]')) onclose();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onclose);
    const closed = workbench.menuOpened(onclose);
    return () => {
      closed();
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onclose);
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (!chosen && (lost || menu.contains(document.activeElement))) previous?.focus?.();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    let to: number;
    if (event.key === 'Tab') {
      event.preventDefault();
      return onclose();
    } else if (event.key === 'ArrowDown') to = (at + 1) % list.length;
    else if (event.key === 'ArrowUp') to = (at - 1 + list.length) % list.length;
    else if (event.key === 'Home') to = 0;
    else if (event.key === 'End') to = list.length - 1;
    else return;
    event.preventDefault();
    list[to]?.focus();
  }

  /** Wherever the keyboard is: it must not go to a program instead. */
  function onwindowkey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }

  function choose(event: MouseEvent, tab: TabView) {
    // Before the tab comes to the front, so that its terminal may take the keyboard.
    chosen = true;
    (document.activeElement as HTMLElement | null)?.blur();
    onclose();
    store.selectTab(tab.key, { pointer: byPointer(event) });
  }
</script>

<svelte:window onkeydowncapture={onwindowkey} />

<div
  class="list ui-pop"
  role="menu"
  aria-label="All tabs of this group"
  tabindex="-1"
  data-testid="tab-list"
  bind:this={menu}
  {onkeydown}
>
  {#each group.tabs as tab (tab.key)}
    {@const standing = tab.kind === 'session' ? store.standing(tab.sessionId) : null}
    <button
      type="button"
      role="menuitemradio"
      aria-checked={tab.key === group.selected?.key}
      class="ui-row"
      class:selected={tab.key === group.selected?.key}
      tabindex="-1"
      onclick={(e) => choose(e, tab)}
    >
      <StateGlyph glyph={glyph(tab)} urgent={standing?.phase === 'last' && standing.burning} />
      <span class="ui-truncate title" dir="auto">{tab.title}</span>
      {#if standing?.section === 'waiting'}<span class="ui-sr">, waiting on you</span>{/if}
      <span class="ui-truncate ui-muted" dir="auto">{folder(tab)}</span>
      {#if standing?.burning}
        <span class="ui-count" data-phase={standing.phase}>{cacheWords(standing, store.now)}</span>
      {/if}
    </button>
  {/each}
</div>

<style>
  .list {
    position: absolute;
    top: var(--tab-h);
    right: var(--sp-1);
    z-index: var(--z-pop);
    width: min(360px, calc(100% - 2 * var(--sp-1)));
    max-height: 60vh;
    padding: var(--sp-1) 0;
    overflow: auto;
  }
  .ui-row {
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .title {
    flex: 1;
  }
</style>
