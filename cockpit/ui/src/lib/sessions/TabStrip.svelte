<script lang="ts">
  import { Badge } from '../ui';
  // The tabs of one group. Closing a tab never ends a running session. A tab can be dragged along
  // its group, into another, or to the side; its menu does the same without a pointer. One alone looks
  // like a title, for it is that: the row is always there, and always as high.
  import { tick, untrack } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Square from '@lucide/svelte/icons/square';
  import SquareSplitHorizontal from '@lucide/svelte/icons/square-split-horizontal';
  import SquareSplitVertical from '@lucide/svelte/icons/square-split-vertical';
  import X from '@lucide/svelte/icons/x';
  import ContextMenu, { type MenuItem } from './ContextMenu.svelte';
  import { displayText } from './format';
  import { tabDrag } from './group-drag.svelte';
  import { DRAG_FROM_PX, dropAt, type GroupBox } from './group-drop';
  import { fitsRow } from './groups';
  import GroupTabList from './GroupTabList.svelte';
  import { byPointer } from './guard';
  import ProfileBadge from './ProfileBadge.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import { STATUS_WORDS } from './status';
  import type { SessionsStore, TabGroupView, TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    group: TabGroupView;
    /** Ask to end a running terminal; the view confirms first. */
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
    /** A menu is open, which must be drawn over the other groups. */
    menuOpen?: boolean;
  }
  let { store, group, onend, onresume, menuOpen = $bindable(false) }: Props = $props();

  const many = $derived(store.layout.groups.length > 1);
  const single = $derived(group.tabs.length === 1);
  const waits = (tab: TabView) => tab.kind === 'session' && store.standing(tab.sessionId).section === 'waiting';
  const hint = $derived(
    `${store.prefs.chord('leave')}: from a terminal to its tab\n` +
      `${store.prefs.chord('nextTab')}, ${store.prefs.chord('previousTab')}: next and previous tab`,
  );
  const ariaKeys = $derived(
    (['leave', 'nextTab', 'previousTab'] as const).map((id) => store.prefs.binding(id).aria).filter(Boolean).join(' ') || undefined,
  );

  let strip: HTMLDivElement;
  let list: HTMLDivElement;
  let menu = $state.raw<{ x: number; y: number; tab: TabView } | null>(null);
  let listed = $state(false);
  $effect(() => {
    menuOpen = menu !== null || listed;
  });

  function tooltip(tab: TabView): string {
    const lines = [tab.title];
    if (tab.kind === 'terminal') lines.push(displayText(tab.pty.cwd));
    else {
      const status = store.statusOf(tab.sessionId);
      const words = STATUS_WORDS[status.status];
      lines.push(status.reason ? `${words}: ${status.reason}` : words);
    }
    if (store.previewTab === tab.key) lines.push('Preview: the next past session takes its place. Double-click to keep it open.');
    return `${lines.join('\n')}\n\n${hint}`;
  }

  // ── what does not fit ──────────────────────────────────────────────────────
  let overflowing = $state(false);

  function measure() {
    overflowing = list.scrollWidth > list.clientWidth + 1;
  }
  $effect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  });
  const titles = $derived(group.tabs.map((t) => `${t.key} ${t.title}`).join('\n'));
  $effect(() => {
    void titles;
    void tick().then(() => list && measure());
  });

  /** Scrolls the row of tabs alone, so that nothing else on the page moves. */
  const front = $derived(group.selected?.key);
  $effect(() => {
    void front;
    void titles;
    void overflowing;
    untrack(() => {
      const tab = list.querySelector<HTMLElement>('.ui-tab.active');
      if (!tab) return;
      const [own, all] = [tab.getBoundingClientRect(), list.getBoundingClientRect()];
      if (own.left < all.left) list.scrollLeft -= all.left - own.left;
      else if (own.right > all.right) list.scrollLeft += own.right - all.right;
    });
  });

  function onwheel(event: WheelEvent) {
    if (event.deltaX === 0 && !event.ctrlKey) list.scrollLeft += event.deltaY;
  }

  // ── closing, and the menu ──────────────────────────────────────────────────

  /** Closes a tab. When that takes the keyboard's place away, it goes to the tab that is in front now. */
  async function close(tab: TabView, pointer: boolean) {
    store.closeTab(tab.key, { pointer });
    await tick();
    if (document.activeElement && document.activeElement !== document.body) return;
    document
      .querySelector<HTMLElement>('[data-testid="group"][data-focused="true"] [role="tab"][aria-selected="true"]')
      ?.focus();
  }

  const canSplit = (tab: TabView) =>
    group.tabs.some((t) => t.key === tab.key) && group.tabs.length > 1 && store.layout.groups.length < store.maxGroups;

  function toSide(tab: TabView, pointer: boolean) {
    store.focusGroup(group.index, { pointer });
    store.openToSide(tab.key, { pointer });
  }

  function menuItems(tab: TabView): MenuItem[] {
    const at = group.tabs.findIndex((t) => t.key === tab.key);
    const items: MenuItem[] = [{ label: 'Close tab', onselect: (e) => void close(tab, byPointer(e)) }];
    if (store.previewTab === tab.key) items.push({ label: 'Keep open', onselect: () => store.keepTab(tab.key) });
    items.push({ label: 'Open to the side', disabled: !canSplit(tab), onselect: (e) => toSide(tab, byPointer(e)) });
    for (const other of store.tabGroups) {
      if (other.index === group.index) continue;
      items.push({
        label: `Move to group ${other.index + 1}`,
        onselect: (e) => store.moveTab(tab.key, other.index, undefined, { pointer: byPointer(e) }),
      });
    }
    if (group.tabs.length > 1) {
      items.push(
        { label: 'Move left', disabled: at <= 0, onselect: (e) => store.moveTab(tab.key, group.index, at - 1, { pointer: byPointer(e) }) },
        {
          label: 'Move right',
          disabled: at === group.tabs.length - 1,
          onselect: (e) => store.moveTab(tab.key, group.index, at + 1, { pointer: byPointer(e) }),
        },
      );
    }
    if (tab.kind === 'session' && !tab.pty?.alive && tab.summary && store.resumeProfile(tab.summary)) {
      items.push({ label: 'Resume', onselect: () => onresume(tab.sessionId) });
    }
    items.push({
      label: tab.kind === 'session' ? 'End session…' : 'End terminal…',
      danger: true,
      disabled: !tab.pty?.alive,
      onselect: () => onend(tab),
    });
    return items;
  }

  function oncontextmenu(event: MouseEvent, tab: TabView) {
    event.preventDefault();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // A keyboard-opened menu has no pointer position; hang it under the tab.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    listed = false;
    menu = { x: fromKeyboard ? box.left : event.clientX, y: fromKeyboard ? box.bottom : event.clientY, tab };
  }

  async function onkeydown(event: KeyboardEvent) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const { tabs, selected } = group;
    const at = tabs.findIndex((t) => t.key === selected?.key);
    if (event.key === 'Delete' && selected && (event.target as Element).getAttribute('role') === 'tab') {
      event.preventDefault();
      return close(selected, false);
    }
    let next: TabView | undefined;
    if (event.key === 'ArrowRight') next = tabs[(at + 1) % tabs.length];
    else if (event.key === 'ArrowLeft') next = tabs[(at - 1 + tabs.length) % tabs.length];
    else if (event.key === 'Home') next = tabs[0];
    else if (event.key === 'End') next = tabs[tabs.length - 1];
    else return;
    if (!next) return;
    event.preventDefault();
    store.selectTab(next.key);
    // A terminal that comes to the front takes the keyboard; here it stays on the tabs.
    await tick();
    list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }

  // ── dragging ───────────────────────────────────────────────────────────────
  let press: { key: string; title: string; x: number; y: number; id: number; el: HTMLElement } | null = null;
  let label = $state.raw<{ title: string; x: number; y: number } | null>(null);
  let dropped = false;

  function onpointerdown(event: PointerEvent, tab: TabView) {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    if ((event.target as Element).closest('.close')) return;
    const el = event.currentTarget as HTMLElement;
    press = { key: tab.key, title: tab.title, x: event.clientX, y: event.clientY, id: event.pointerId, el };
  }

  function boxes(): GroupBox[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="group"]')).map((el) => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      const row = el.querySelector('[role="tablist"]')?.getBoundingClientRect();
      const tabs = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="tab"]'), (t) => {
        const box = t.getBoundingClientRect();
        return { key: t.dataset.tabKey!, left: box.left, right: box.right };
      });
      return { left, top, right, bottom, tabsBottom: row?.bottom ?? top, tabs };
    });
  }

  function onwindowmove(event: PointerEvent) {
    if (!press || event.pointerId !== press.id) return;
    if (tabDrag.key === null) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_FROM_PX) return;
      press.el.setPointerCapture?.(press.id);
      tabDrag.key = press.key;
    }
    label = { title: press.title, x: event.clientX, y: event.clientY };
    tabDrag.place = dropAt(event.clientX, event.clientY, press.key, boxes(), {
      max: store.maxGroups,
      direction: store.direction,
    });
  }

  function onwindowup(event: PointerEvent) {
    if (!press || event.pointerId !== press.id) return;
    const { key } = press;
    const { place } = tabDrag;
    const dragging = tabDrag.key !== null;
    endDrag();
    if (!dragging) return;
    // The click that ends a drag is none.
    dropped = true;
    setTimeout(() => (dropped = false));
    if (!place || !store.tabs.includes(key)) return;
    store.moveTab(key, place.group, place.kind === 'tab' ? place.at : undefined, { pointer: true });
    if (place.kind === 'side') store.openToSide(key, { pointer: true });
  }

  function endDrag() {
    if (press) tabDrag.end();
    press = null;
    label = null;
  }
  $effect(() => endDrag);

  function onwindowkey(event: KeyboardEvent) {
    if (tabDrag.key === null || !press || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    endDrag();
  }

  function onclickcapture(event: MouseEvent) {
    if (!dropped) return;
    event.preventDefault();
    event.stopPropagation();
  }

  /** Where a tab that is being dragged would go, from the left edge of this row. */
  const mark = $derived.by(() => {
    const { place } = tabDrag;
    if (place?.kind !== 'tab' || place.group !== group.index || !strip) return null;
    const box = strip.getBoundingClientRect();
    return Math.max(0, Math.min(box.width, place.markPx - box.left));
  });
</script>

<svelte:window
  onpointermovecapture={onwindowmove}
  onpointerupcapture={onwindowup}
  onpointercancelcapture={endDrag}
  onblur={endDrag}
  onkeydowncapture={onwindowkey}
/>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div
  class="strip"
  class:focused={group.focused}
  class:single
  data-testid="tab-strip"
  data-single={single}
  bind:this={strip}
  {onclickcapture}
>
  <div
    class="ui-tabs"
    role="tablist"
    aria-label={many ? `Open sessions, group ${group.index + 1}` : 'Open sessions'}
    tabindex="-1"
    bind:this={list}
    {onkeydown}
    {onwheel}
  >
    {#each group.tabs as tab (tab.key)}
      {@const selected = tab.key === group.selected?.key}
      {@const waiting = !selected && waits(tab)}
      <div
        class="ui-tab"
        class:active={selected}
        class:focused={group.focused}
        class:preview={store.previewTab === tab.key}
        class:dragged={tabDrag.key === tab.key}
        role="presentation"
        data-preview={store.previewTab === tab.key}
        data-testid="tab"
        data-tab-key={tab.key}
        onpointerdown={(e) => onpointerdown(e, tab)}
        onmousedown={(e) => e.button === 1 && e.preventDefault()}
        onauxclick={(e) => e.button === 1 && void close(tab, true)}
        ondblclick={() => store.keepTab(tab.key)}
        oncontextmenu={(e) => oncontextmenu(e, tab)}
      >
        <button
          type="button"
          role="tab"
          class="tab-main"
          aria-selected={selected}
          tabindex={selected ? 0 : -1}
          title={tooltip(tab)}
          aria-keyshortcuts={ariaKeys}
          onclick={(e) => store.selectTab(tab.key, { pointer: byPointer(e) })}
        >
          {#if tab.kind === 'terminal'}<StateGlyph glyph="terminal" size={12} />{/if}
          {#if tab.kind === 'session'}
            {@const badge = store.badgeOf(tab.sessionId)}
            {#if badge}<span class="tab-badge" aria-hidden="true"><ProfileBadge {badge} name={store.profileOf(tab.sessionId)?.label ?? ''} /></span>{/if}
          {/if}
          <span class="ui-truncate" dir="auto">{tab.title}</span>
          {#if waiting}<span class="ui-sr">, waiting on you</span>{/if}
          {#if store.previewTab === tab.key}<span class="ui-sr">, preview</span>{/if}
          {#if tab.pty && !tab.pty.alive}
            <Badge class="ui-num" data-tone={tab.pty.exitCode ? 'error' : undefined} data-testid="tab-exit">
              {tab.pty.exitCode === null ? 'ended' : `exit ${tab.pty.exitCode}`}
            </Badge>
          {/if}
        </button>
        <span class="end">
          {#if waiting}<span class="ui-wait-dot" title="Waiting on you" data-testid="tab-waiting"></span>{/if}
          <button
            type="button"
            class="ui-icon-btn close"
            aria-label={`Close ${tab.title}`}
            title={tab.pty?.alive ? 'Close tab (the session keeps running)' : 'Close tab'}
            tabindex={selected ? 0 : -1}
            onclick={(e) => void close(tab, byPointer(e))}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </span>
      </div>
    {/each}
  </div>
  <div class="strip-actions">
    {#if overflowing || listed}
      <button
        type="button"
        class="ui-icon-btn all"
        aria-label={`All ${group.tabs.length} tabs of this group`}
        title="All tabs of this group"
        aria-haspopup="menu"
        aria-expanded={listed}
        data-testid="tab-list-button"
        onclick={() => (listed = !listed)}
      >
        <span class="ui-num">{group.tabs.length}</span><ChevronDown size={13} aria-hidden="true" />
      </button>
    {/if}
    {#if group.index === 0 && store.layout.groups.length === 2 && fitsRow(store.stage)}
      {@const stack = store.direction === 'row'}
      <button
        type="button"
        class="ui-icon-btn"
        aria-label={stack ? 'Put the groups one above the other' : 'Put the groups side by side'}
        title={stack ? 'Put the groups one above the other' : 'Put the groups side by side'}
        onclick={() => store.setSplitChoice(stack ? 'column' : 'row')}
      >
        {#if stack}<SquareSplitVertical size={15} aria-hidden="true" />{:else}<SquareSplitHorizontal size={15} aria-hidden="true" />{/if}
      </button>
    {/if}
    {#if many}
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Join this group into its neighbour"
        title="Join this group into its neighbour"
        onclick={() => store.join(group.index)}
      >
        <Square size={15} aria-hidden="true" />
      </button>
    {/if}
    {#if store.layout.groups.length < store.maxGroups}
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Split, show another terminal"
        title={`Split, show another terminal (${store.prefs.chord('split')})`}
        disabled={!group.selected || store.splitCandidate === null}
        onclick={(e) => {
          store.focusGroup(group.index, { pointer: byPointer(e) });
          store.split();
        }}
      >
        <Columns2 size={15} aria-hidden="true" />
      </button>
    {/if}
  </div>
  {#if mark !== null}<span class="mark" style:left={`${mark}px`} data-testid="drop-mark"></span>{/if}
</div>

{#if listed}
  <GroupTabList {store} {group} onclose={() => (listed = false)} />
{/if}

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    label={`Actions for ${menu.tab.title}`}
    items={menuItems(menu.tab)}
    onclose={() => (menu = null)}
  />
{/if}

{#if label}
  <span class="carried ui-pop ui-truncate" style:left={`${label.x}px`} style:top={`${label.y}px`} aria-hidden="true">
    {label.title}
  </span>
{/if}

<style>
  .strip {
    position: relative;
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    height: var(--tab-h);
    /* The first tab's words are over what is under them. */
    padding: 0 var(--sp-2) 0 calc(var(--gutter) - var(--tab-pad));
  }
  .ui-tabs {
    flex: 1;
    min-width: 0;
    scrollbar-width: none;
  }
  .ui-tabs::-webkit-scrollbar {
    display: none;
  }
  .ui-tab {
    position: relative;
    flex: 0 1 auto;
    min-width: 112px;
    padding: 0;
  }
  /* A title, nearer to what is under it than to what is over it. */
  .strip.single {
    padding-top: calc(var(--tab-h) - var(--tab-pill-h) - 6px);
  }
  .single .ui-tab {
    max-width: none;
    border-color: transparent;
    background: transparent;
    box-shadow: none;
    font-size: var(--fs-title);
    font-weight: 500;
  }
  .single .ui-tab .tab-main {
    padding-right: calc(var(--control-sm-h) + var(--sp-2));
  }
  .single .ui-tab:not(:hover, :focus-within) .close {
    opacity: 0;
  }
  .ui-tab.dragged {
    opacity: 0.5;
  }
  .strip:not(.focused) .ui-tab.active {
    color: var(--fg-muted);
  }
  .tab-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    align-self: stretch;
    padding: 0 calc(var(--control-sm-h) + 2px) 0 var(--tab-pad);
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    font-size: inherit;
    font-weight: inherit;
    color: inherit;
    cursor: pointer;
  }
  /* The dot and the close button share one place. */
  .end {
    position: absolute;
    right: 2px;
    top: 0;
    bottom: 0;
    width: var(--control-sm-h);
    display: grid;
    place-items: center;
    pointer-events: none;
  }
  .end > * {
    grid-area: 1 / 1;
  }
  .close {
    opacity: 0;
    pointer-events: auto;
  }
  .ui-tab:hover .close,
  .ui-tab.active .close,
  .close:focus-visible {
    opacity: 1;
  }
  .ui-tab:hover .ui-wait-dot,
  .ui-tab:focus-within .ui-wait-dot {
    opacity: 0;
  }
  .ui-tab :global(.ui-badge) {
    height: var(--sp-4);
  }
  .tab-badge {
    flex: none;
    display: inline-flex;
    align-items: center;
  }
  .strip-actions {
    flex: none;
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .all {
    width: auto;
    gap: 2px;
    padding: 0 var(--sp-1);
    font-size: var(--fs-sm);
  }
  .mark {
    position: absolute;
    top: 6px;
    bottom: 6px;
    width: 3px;
    margin-left: -1px;
    border-radius: 3px;
    background: var(--accent);
    pointer-events: none;
  }
  .carried {
    position: fixed;
    z-index: var(--z-menu);
    max-width: 240px;
    margin: var(--sp-3) 0 0 var(--sp-3);
    padding: var(--sp-1) var(--sp-3);
    font-size: var(--fs-sm);
    pointer-events: none;
  }
</style>
