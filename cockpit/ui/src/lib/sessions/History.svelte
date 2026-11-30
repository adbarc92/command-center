<script lang="ts">
  // Every past session, newest first, with a search and filters by folder and tool. It covers the
  // groups while it is open; the filter is `store.history`. A stub: it shows the first few only.
  import { displayText, relativeTime, sessionTitle } from './format';
  import { byPointer } from './guard';
  import { sessionTab, type SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  const SHOWN = 100;
  const filter = $derived(store.history);
  const found = $derived(filter ? store.search.filterSessions(filter) : []);
</script>

{#if filter}
  <section class="history" aria-label="History" data-testid="history">
    <div class="bar">
      <input
        class="ui-input"
        type="search"
        placeholder="Search past sessions"
        aria-label="Search past sessions"
        value={filter.query}
        oninput={(e) => store.openHistory({ ...filter, query: e.currentTarget.value })}
      />
      <select
        class="ui-select"
        aria-label="Folder"
        value={filter.folder}
        onchange={(e) => store.openHistory({ ...filter, folder: e.currentTarget.value })}
      >
        <option value="">All folders</option>
        {#each store.groups as g (g.key)}<option value={g.key}>{g.name}</option>{/each}
      </select>
      <span class="ui-num ui-muted" role="status" data-testid="history-count">{found.length} {found.length === 1 ? 'session' : 'sessions'}</span>
      <span class="ui-spacer"></span>
      <button type="button" class="ui-btn small" onclick={(e) => store.closeHistory({ pointer: byPointer(e) })}>Close</button>
    </div>
    <ul>
      {#each found.slice(0, SHOWN) as s (s.id)}
        <li>
          <button
            type="button"
            class="ui-row"
            data-testid="history-row"
            data-session-id={s.id}
            title={displayText(s.projectDir)}
            onclick={(e) => store.openSession(s.id, { preview: true, pointer: byPointer(e) })}
            ondblclick={() => store.keepTab(sessionTab(s.id))}
          >
            <span class="ui-truncate">{sessionTitle(s)}</span>
            <span class="ui-spacer"></span>
            <span class="ui-muted">{relativeTime(s.lastActivityMs, store.now)}</span>
          </button>
        </li>
      {:else}
        <li class="ui-muted none">No past session matches. Try fewer words, or all folders.</li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .history {
    position: absolute;
    inset: 0;
    z-index: var(--z-pop);
    display: flex;
    flex-direction: column;
    background: var(--surface-0);
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  ul {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 0;
    overflow: auto;
    list-style: none;
  }
  .none {
    padding: var(--sp-3);
  }
</style>
