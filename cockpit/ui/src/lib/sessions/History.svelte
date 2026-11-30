<script lang="ts">
  // Every past session, newest first, with a search and filters by folder and tool. It covers the
  // groups while it is open; the filter is `store.history`. Only the rows in sight are in the page.
  import { tick } from 'svelte';
  import { density } from '../shell/density.svelte';
  import { glyphOf, stateWords } from './attention';
  import { absoluteTime, displayText, relativeTime, sessionTitle } from './format';
  import { byPointer, isModifier } from './guard';
  import { folderChoices, historyRows, rowFolder, slice, sourceChoices, sourceLabel } from './history';
  import ProfileBadge from './ProfileBadge.svelte';
  import { anyHistory, type HistoryFilter } from './search';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore } from './store.svelte';
  import { goTo } from './switcher-go';
  import type { SessionSummary } from './types';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  /** A row's height, for a page that has no styles. */
  const ROW_PX = 28;
  /** What is drawn before the list has been measured. */
  const UNMEASURED_PX = 700;

  const filter = $derived(store.history);
  const isOpen = $derived(filter !== null);
  const found = $derived(filter ? store.search.filterSessions(filter) : []);
  // Dates change once a day, and the list is worked out again only then.
  const today = $derived(new Date(store.now).setHours(0, 0, 0, 0));
  const rows = $derived(historyRows(found, today));
  const folders = $derived(isOpen ? folderChoices(store.groups) : []);
  const sources = $derived(isOpen ? sourceChoices(store.sessions, store.profiles) : []);
  const filtered = $derived(!!filter && (filter.query.trim() !== '' || filter.folder !== '' || filter.source !== ''));

  let input = $state<HTMLInputElement | null>(null);
  let list = $state<HTMLElement | null>(null);
  let scrollPx = $state(0);
  let heightPx = $state(0);
  let rowPx = $state(ROW_PX);

  /** The session chosen with the keyboard; the first one until another is. */
  let chosenId = $state<string | null>(null);
  const at = $derived(Math.max(0, found.findIndex((s) => s.id === chosenId)));
  const chosen = $derived<SessionSummary | undefined>(found[at]);
  const chosenRow = $derived(rows.findIndex((r) => r.kind === 'session' && r.index === at));

  const range = $derived(slice(rows.length, scrollPx, heightPx || UNMEASURED_PX, rowPx));
  /** The rows to draw. The chosen one is always among them: the keyboard is on it. */
  const drawn = $derived.by(() => {
    const at: number[] = [];
    for (let n = range.from; n < range.to; n++) at.push(n);
    if (chosenRow >= 0 && (chosenRow < range.from || chosenRow >= range.to)) at.push(chosenRow);
    return at.map((n) => ({ n, row: rows[n] }));
  });

  /** The filter as it was last set from here. Any other one was asked for somewhere else. */
  let own: HistoryFilter | null = null;
  $effect(() => {
    if (filter === own) return;
    own = filter;
    if (!filter) return;
    toTop();
    input?.focus();
    input?.select();
  });

  $effect(() => {
    const el = list;
    if (!el) return;
    void density.choice; // rows of another height
    rowPx = parseFloat(getComputedStyle(el).getPropertyValue('--row-h')) || ROW_PX;
    const measure = () => (heightPx = el.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  });

  function toTop() {
    chosenId = null;
    scrollPx = 0;
    if (list) list.scrollTop = 0;
  }

  function change(part: Partial<HistoryFilter>) {
    store.openHistory({ ...filter, ...part });
    own = store.history;
    toTop();
  }

  function clear() {
    change(anyHistory);
    input?.focus();
  }

  const close = (pointer: boolean) => void goTo(store, { pointer }, () => store.closeHistory({ pointer }));

  function open(id: string, { pointer, side }: { pointer: boolean; side: boolean }) {
    void goTo(store, { pointer }, () => {
      if (side) store.openToSide(`s:${id}`, { pointer });
      else store.openSession(id, { preview: true, pointer });
    });
  }

  async function move(to: number) {
    const target = found[Math.max(0, Math.min(to, found.length - 1))];
    if (!target || !list) return;
    chosenId = target.id;
    await tick();
    // A date above it comes into sight with it.
    const top = (chosenRow - (rows[chosenRow - 1]?.kind === 'date' ? 1 : 0)) * rowPx;
    const bottom = (chosenRow + 1) * rowPx;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.ctrlKey || event.metaKey) return;
    if (!event.repeat && !isModifier(event.key)) store.noteBrowsing();
    const page = Math.max(1, Math.floor((heightPx || UNMEASURED_PX) / rowPx) - 1);
    const inList = event.currentTarget === list;
    if (event.key === 'ArrowDown') void move(at + 1);
    else if (event.key === 'ArrowUp') void move(at - 1);
    else if (event.key === 'PageDown') void move(at + page);
    else if (event.key === 'PageUp') void move(at - page);
    else if (event.key === 'Home' && inList) void move(0);
    else if (event.key === 'End' && inList) void move(found.length - 1);
    else if (event.key === 'Enter') {
      if (chosen && !event.repeat) open(chosen.id, { pointer: false, side: event.altKey });
    } else return;
    event.preventDefault();
  }

  /** Escape clears the search, then leaves. */
  function onescape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.target === input && filter?.query) change({ query: '' });
    else close(false);
  }
</script>

{#if filter}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section class="history" aria-label="History" data-testid="history" onkeydown={onescape}>
    <div class="bar">
      <h2>History</h2>
      <input
        class="ui-input"
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls="history-list"
        aria-activedescendant={chosen ? `history-${at}` : undefined}
        placeholder="Search past sessions"
        aria-label="Search past sessions"
        spellcheck="false"
        autocomplete="off"
        value={filter.query}
        oninput={(e) => change({ query: e.currentTarget.value })}
        {onkeydown}
        bind:this={input}
      />
      <select class="ui-select" aria-label="Folder" value={filter.folder} onchange={(e) => change({ folder: e.currentTarget.value })}>
        <option value="">All folders</option>
        {#each folders as f (f.key)}<option value={f.key}>{f.label}</option>{/each}
      </select>
      {#if sources.length > 1 || filter.source}
        <select class="ui-select" aria-label="Tool" value={filter.source} onchange={(e) => change({ source: e.currentTarget.value })}>
          <option value="">All tools</option>
          {#each sources as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
        </select>
      {/if}
      <span class="ui-num ui-muted count" role="status" data-testid="history-count">
        {found.length.toLocaleString()} {found.length === 1 ? 'session' : 'sessions'}
      </span>
      <span class="ui-spacer"></span>
      <button type="button" class="ui-btn small" title="Close History (Esc)" onclick={(e) => close(byPointer(e))}>Close</button>
    </div>
    {#if found.length}
      <div
        id="history-list"
        class="list"
        role="listbox"
        tabindex="0"
        aria-label="Past sessions, newest first"
        aria-activedescendant={chosen ? `history-${at}` : undefined}
        bind:this={list}
        onscroll={(e) => (scrollPx = e.currentTarget.scrollTop)}
        {onkeydown}
      >
        <div class="all" role="presentation" style:height="calc(var(--row-h) * {rows.length})">
          {#each drawn as { n, row } (row.kind === 'date' ? `d:${row.label}` : row.session.id)}
            {#if row.kind === 'date'}
              <div class="date" role="presentation" style:top="calc(var(--row-h) * {n})">{row.label}</div>
            {:else}
              {@const s = row.session}
              {@const standing = store.standing(s.id)}
              {@const badge = store.badgeOf(s.id)}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <div
                id="history-{row.index}"
                class="ui-row"
                role="option"
                tabindex="-1"
                aria-selected={row.index === at}
                aria-setsize={found.length}
                aria-posinset={row.index + 1}
                style:top="calc(var(--row-h) * {n})"
                data-testid="history-row"
                data-session-id={s.id}
                title={[sessionTitle(s), s.projectDir && `Folder: ${displayText(s.projectDir)}`, s.gitBranch && `Branch: ${displayText(s.gitBranch)}`].filter(Boolean).join('\n')}
                onclick={(e) => open(s.id, { pointer: byPointer(e), side: e.altKey })}
              >
                <StateGlyph glyph={glyphOf(standing)} urgent={standing.phase === 'last'} />
                <span class="ui-truncate name" dir="auto">{sessionTitle(s)}</span>
                {#if standing.section}<span class="words">{stateWords(standing)}</span>{/if}
                <span class="ui-truncate folder" dir="auto">{rowFolder(store, s)}</span>
                <span class="tool">
                  {#if badge}<ProfileBadge {badge} name={store.profileOf(s.id)?.label ?? ''} />{/if}
                  <span class="ui-truncate" aria-hidden={badge ? 'true' : undefined}>{sourceLabel(s.source, store.profiles)}</span>
                </span>
                <span class="ui-num time" title={absoluteTime(s.lastActivityMs)}>{relativeTime(s.lastActivityMs, store.now)}</span>
              </div>
            {/if}
          {/each}
        </div>
      </div>
    {:else}
      <div class="ui-empty none" data-testid="history-empty">
        {#if !store.ready}
          <p>Reading sessions…</p>
        {:else if filtered}
          <p>No past session matches. Try fewer words, or all folders.</p>
          <button type="button" class="ui-btn" onclick={clear}>Show all sessions</button>
        {:else}
          <p>There are no sessions yet.</p>
        {/if}
      </div>
    {/if}
  </section>
{/if}

<style>
  .history {
    position: absolute;
    inset: 0;
    z-index: var(--z-pop);
    container: history / inline-size;
    display: flex;
    flex-direction: column;
    background: var(--surface-0);
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-3) var(--sp-3) var(--gutter);
  }
  h2 {
    margin: 0 var(--sp-2) 0 0;
    font-size: var(--fs-lg);
    font-weight: 600;
  }
  .ui-input {
    flex: 1 1 180px;
    max-width: 400px;
  }
  .ui-select {
    flex: 0 1 auto;
    max-width: 190px;
  }
  .count {
    white-space: nowrap;
    font-size: var(--fs-sm);
  }
  .list {
    flex: 1;
    min-height: 0;
    border-top: 1px solid var(--border);
    overflow: auto;
  }
  .all {
    position: relative;
    margin: 0 calc(var(--gutter) - var(--sp-3));
  }
  .date,
  .ui-row {
    position: absolute;
    left: 0;
    right: 0;
    width: auto;
    height: var(--row-h);
  }
  .date {
    display: flex;
    align-items: flex-end;
    padding: 0 var(--sp-3) var(--sp-1);
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-subtle);
  }
  .ui-row {
    min-height: 0;
    gap: var(--sp-3);
    font-size: var(--fs-sm);
  }
  .name {
    flex: 1 1 auto;
    font-size: var(--fs-row);
    color: var(--fg);
  }
  .words {
    flex: none;
  }
  /* A column, as wide as the window leaves room for. */
  .folder {
    flex: 0 0 clamp(160px, 22cqi, 340px);
  }
  .tool {
    flex: 0 0 120px;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .time {
    flex: 0 0 80px;
    text-align: right;
  }
  .none {
    padding: var(--sp-4) var(--sp-3);
  }
  @container history (max-width: 760px) {
    .tool {
      flex-basis: 32px;
    }
    .tool > :global(.ui-truncate) {
      display: none;
    }
    .folder {
      flex-basis: 130px;
    }
  }
  @container history (max-width: 560px) {
    .folder,
    .words {
      display: none;
    }
  }
</style>
