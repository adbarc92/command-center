<script lang="ts">
  import { Button, SegmentedControl } from '../ui';
  // The explorer: what is running, under Waiting on you, Running and Idle, then briefs ready to resume,
  // above the folders with their past sessions. Each half scrolls by itself, so that what waits stays on screen.
  // The briefs come after what is running: however many there are, they do not push it down.
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Plus from '@lucide/svelte/icons/plus';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { untrack } from 'svelte';
  import { approvalQueue } from '../approvals/feed';
  import type { SealedApprovalReceipt } from '../approvals/store.svelte';
  import {
    createTauriApprovalSealTransport,
    listPendingApprovals,
    type PendingApprovalSnapshotCard,
  } from '../approvals/transport';
  import ExternalDetails from '../external/ExternalDetails.svelte';
  import ExternalItemRow from '../external/ExternalItemRow.svelte';
  import ExternalSections from '../external/ExternalSections.svelte';
  import {
    isWorkspace,
    linkWaiting,
    sectionKeys,
    sourceSections,
    waitingRows,
    type ItemRow,
  } from '../external/logic';
  import { externalSources, type ExternalSources } from '../external/store.svelte';
  import { providerMeta } from '../model-catalog';
  import { openExternal } from './api';
  import ContextMenu, { type MenuItem } from './ContextMenu.svelte';
  import {
    ARCHIVED_OPEN,
    countOf,
    folderBlocks,
    folderKeys,
    FOLDERS_KEY,
    FOLDERS_SECTION,
    liveKeys,
    liveSections,
    resumeKeys,
    resumeSection,
  } from './explorer';
  import { folderMenu, handoffMenu, sessionMenu, terminalMenu, type RowMenu } from './explorer-menu';
  import { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerFolders from './ExplorerFolders.svelte';
  import { displayText } from './format';
  import { isModifier } from './guard';
  import LiveSections from './LiveSections.svelte';
  import ResumeSection from './ResumeSection.svelte';
  import { matchesWords, queryWords } from './search';
  import type { SessionsStore, TabView } from './store.svelte';
  import { buildTree, groupProjects, type ProjectNode } from './tree';
  import type { Handoff } from './types';

  interface Props {
    store: SessionsStore;
    /** Open the new-session dialog, optionally with a folder already chosen. */
    onnew: (folder?: string) => void;
    onaddfolder: () => void;
    /** Ask to end a running terminal; the view confirms first. */
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
    /** Show a handoff brief. */
    onhandoff: (h: Handoff) => void;
    /** Start a session that carries on from a brief. */
    onpickup: (h: Handoff) => void;
    /** Report a failed background row action (e.g. context menu priority/dismiss). */
    onactionerror?: (message: string) => void;
    /** The external sources (O5); the app's own by default. */
    external?: ExternalSources;
  }
  let { store, onnew, onaddfolder, onend, onresume, onhandoff, onpickup, onactionerror, external = externalSources }: Props = $props();

  let body = $state<HTMLElement | null>(null);
  let filterInput: HTMLInputElement;
  let menu = $state.raw<{ x: number; y: number; label: string; items: MenuItem[] } | null>(null);
  /** Folders folded while filtering. */
  let folded = $state.raw<ReadonlySet<string>>(new Set());
  /** All of them, while filtering: what is found in them is shown also where they are minimized. */
  let hiddenMatches = $state(false);
  let statusFilter = $state<'all' | 'waiting' | 'running'>('all');
  let providerFilter = $state<string>('all');

  const providers = $derived.by(() => {
    const seen = new Set<string>();
    for (const s of store.sessions) if (s.source) seen.add(s.source);
    return [...seen]
      .sort((a, b) => {
        const rank = (id: string) => (id === 'claude-code' ? 0 : id === 'antigravity' ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      })
      .map((source) => ({ source, label: providerMeta(source)?.label ?? source }));
  });
  $effect(() => {
    if (providerFilter !== 'all' && !providers.some((p) => p.source === providerFilter)) {
      providerFilter = 'all';
    }
  });
  const matchesProvider = (id: string) => {
    if (providerFilter === 'all') return true;
    const s = store.byId.get(id) ?? store.provisional.find((p) => p.id === id);
    return s?.source === providerFilter;
  };
  const statusOnly = $derived(statusFilter !== 'all');

  const tree = $derived.by(() => {
    if (providerFilter === 'all') return store.folders;
    const allSessions = store.provisional.length ? [...store.sessions, ...store.provisional] : store.sessions;
    const matchingSessions = allSessions.filter((s) => s.source === providerFilter);
    const matchingGroups = groupProjects(matchingSessions, [], store.workspaces).filter((g) => g.sessions.length > 0);
    return buildTree(matchingGroups, {
      nowMs: store.dataNow,
      filter: store.filter,
      showOlder: store.showOlder,
      collapsed: store.collapsed,
      opened: store.opened,
      hostedIds: store.hostedIds,
      runningIds: store.runningIds,
      listedIds: store.listedIds,
      archivedIds: store.archivedIds,
    });
  });
  const words = $derived(queryWords(store.filter));
  const nav: ExplorerNav = new ExplorerNav({ keys: () => keys, front: () => store.inFront, root: () => body });

  // ── external sources (O5): their own sections, and their waiting items under Waiting on you ──
  const extOn = $derived(store.prefs.externalSources);
  const extNow = $derived(store.now || Date.now());
  const extFeeds = $derived(extOn ? external.feeds : []);
  // Keep local decisions across identical polls and closing the details. A changed approval
  // invalidates the snapshot, including any batch that references a changed child.
  const queues = new Map<string, { snapshot: string; queue: ReturnType<typeof approvalQueue> }>();
  let extQueues = $state.raw(new Map<string, ReturnType<typeof approvalQueue>>());
  const baseApprovalTransport = createTauriApprovalSealTransport();
  let sealedReceipts = $state.raw<SealedApprovalReceipt[]>([]);
  let pendingCardMeta = $state.raw<PendingApprovalSnapshotCard[]>([]);
  function mergeReceipts(incoming: SealedApprovalReceipt[]) {
    if (!incoming.length) return;
    const byId = new Map(sealedReceipts.map((r) => [r.receiptId, r]));
    for (const r of incoming) byId.set(r.receiptId, r);
    sealedReceipts = [...byId.values()];
    for (const entry of queues.values()) entry.queue.hydrateReceipts(sealedReceipts);
  }
  const approvalTransport = {
    async decide(input: Parameters<typeof baseApprovalTransport.decide>[0]) {
      const receipt = await baseApprovalTransport.decide(input);
      mergeReceipts([receipt]);
      return receipt;
    },
    async decideBatch(inputs: Parameters<typeof baseApprovalTransport.decideBatch>[0]) {
      const receipts = await baseApprovalTransport.decideBatch(inputs);
      mergeReceipts(receipts);
      return receipts;
    },
  };
  $effect(() => {
    if (!extOn) return;
    // Re-sync authoritative content hashes (including child hashes) and content-matched sealed
    // receipts on every feed poll so modified cards never reuse prior receipts and parent
    // decisions bind to reviewed child contents.
    const _pollKey = extFeeds.map((f) => `${f.key}:${f.feed?.sourceId ?? ''}:${f.feed?.updatedMs ?? 0}:${f.feed?.items.length ?? 0}`).join('|');
    void _pollKey;
    let cancelled = false;
    void listPendingApprovals()
      .then((snap) => {
        if (cancelled) return;
        pendingCardMeta = snap.cards;
        const matched = snap.cards
          .map((c) => c.sealedReceipt)
          .filter((r): r is SealedApprovalReceipt => Boolean(r));
        sealedReceipts = matched;
        for (const entry of queues.values()) {
          entry.queue.hydrateCardMeta(snap.cards);
        }
      })
      .catch(() => {
        // Non-Tauri test environments or unavailable keystore fall back cleanly.
      });
    return () => {
      cancelled = true;
    };
  });
  $effect(() => {
    const current = new Map<string, ReturnType<typeof approvalQueue>>();
    for (const source of extFeeds) {
      if (!source.feed || source.problem) continue;
      const items = source.feed.items.filter(item => item.approval);
      if (!items.length) continue;
      const sourceId = source.feed.sourceId || source.key;
      const snapshot = JSON.stringify({ sourceId, items });
      const previous = queues.get(source.key);
      const queue =
        previous?.snapshot === snapshot
          ? previous.queue
          : approvalQueue(items, {
              sourceId,
              transport: approvalTransport,
              initialReceipts: sealedReceipts,
            });
      queue.hydrateCardMeta(pendingCardMeta);
      queues.set(source.key, { snapshot, queue });
      current.set(source.key, queue);
    }
    for (const key of queues.keys()) if (!current.has(key)) queues.delete(key);
    extQueues = current;
  });
  const extSections = $derived(sourceSections(extFeeds, { nowMs: extNow, collapsed: store.collapsedSections, words }));
  const extWaiting = $derived(
    words.length ? [] : waitingRows(extFeeds, linkWaiting(store.byId, store.sections.waiting), extNow),
  );
  let extDetails = $state.raw<ItemRow | null>(null);
  /** The item the details show, as its feed says now; null once its source is off or it is gone. */
  const extShown = $derived.by((): ItemRow | null => {
    const at = extDetails;
    if (!at) return null;
    const feed = extFeeds.find((f) => f.key === at.sourceKey);
    const item = feed?.feed?.items.find((i) => i.id === at.item.id);
    return feed && item ? { ...at, item, label: feed.label } : null;
  });
  $effect(() => {
    if (extDetails && !extShown) extDetails = null;
  });
  /** A linked session's status, when the app's own scan lists it; null when it does not. */
  function extSessionStatus(row: ItemRow): string | null {
    const link = row.item.session;
    if (!link || store.byId.get(link.id)?.source !== link.source) return null;
    for (const id of ['waiting', 'running'] as const) if (store.sections[id].some((s) => s.id === link.id)) return id;
    return 'idle';
  }
  /** The scan's id, never the feed's, is what is opened. */
  function extOpenSession(row: ItemRow) {
    const link = row.item.session;
    const found = link && store.byId.get(link.id);
    if (found && found.source === link.source) store.openSession(found.id);
  }
  /** Closes the details, then acts on the item they showed. */
  function extFromDetails(act: (row: ItemRow) => void) {
    const row = extShown;
    extDetails = null;
    if (row) act(row);
  }
  function extOpenLink(row: ItemRow) {
    if (row.item.link) void openExternal(row.item.link);
  }

  const filteredExtWaiting = $derived(
    providerFilter === 'all' ? extWaiting : extWaiting.filter((r) => r.item.session?.source === providerFilter),
  );
  const waitingCount = $derived(
    store.sections.waiting.filter((s) => matchesProvider(s.id)).length + filteredExtWaiting.length,
  );
  const runningCount = $derived(
    store.sections.running.filter((s) => matchesProvider(s.id)).length,
  );

  const live = $derived.by(() => {
    const sections = providerFilter === 'all' ? store.sections : { ...store.sections, terminals: [] };
    const list = liveSections(sections, {
      matches: (id) => store.matches(id, words) && matchesProvider(id),
      filtering: words.length > 0,
      collapsed: store.collapsedSections,
      keep: new Set([store.inFront, nav.at]),
    });
    const n = filteredExtWaiting.length;
    let combined = list;
    if (n > 0) {
      if (list[0]?.id === 'waiting') combined = [{ ...list[0], count: list[0].count + n }, ...list.slice(1)];
      else {
        const open = !store.collapsedSections.has('waiting');
        combined = [{ id: 'waiting' as const, label: 'Waiting on you', open, count: n, sessions: [], cold: null, terminals: [] }, ...list];
      }
    }
    return statusFilter === 'all' ? combined : combined.filter((s) => s.id === statusFilter);
  });
  /** The keys of the live sections, with the external waiting rows after the waiting sessions'. */
  const liveRowKeys = $derived.by(() => {
    if (live[0]?.id !== 'waiting' || !live[0].open || filteredExtWaiting.length === 0) return liveKeys(live);
    const first = liveKeys([{ ...live[0], cold: null }]);
    const cold = liveKeys([live[0]]).slice(first.length);
    return [...first, ...filteredExtWaiting.map((r) => r.key), ...cold, ...liveKeys(live.slice(1))];
  });
  const resume = $derived(
    statusOnly
      ? null
      : resumeSection(store.resumable, {
          matches: (h) =>
            words.length === 0 ||
            matchesWords([h.goal, h.priority, h.file, h.branch, h.folder, store.nameOfFolder(h.folder)].join('\n').toLowerCase(), words),
          collapsed: store.collapsedSections,
          project: (folder) => store.nameOfFolder(folder),
          claimant: (id) => store.claimantOf(id),
          nowMs: store.now,
          sort: store.handoffSort,
        }),
  );
  const shownExtSections = $derived(statusOnly ? [] : extSections);
  /** Archived sessions, under the folders; while filtering, those that match, in sight. */
  const archived = $derived({
    sessions: store.archived.filter(
      (s) => (words.length === 0 || store.matches(s.id, words)) && (providerFilter === 'all' || s.source === providerFilter),
    ),
    open: words.length > 0 || store.collapsedSections.has(ARCHIVED_OPEN),
  });
  const blocks = $derived(
    folderBlocks(tree, {
      showOlder: store.showOlder,
      folded,
      inUse: (key) => store.folderLive.has(key),
      history: store.sessions.length > 0,
      archived,
    }),
  );
  const foldersOpen = $derived(tree.filtering ? !hiddenMatches : !store.collapsedSections.has(FOLDERS_SECTION));
  const keys: string[] = $derived(
    statusOnly
      ? liveRowKeys
      : [...liveRowKeys, ...resumeKeys(resume), ...sectionKeys(shownExtSections), FOLDERS_KEY, ...(foldersOpen ? folderKeys(blocks) : [])],
  );
  const folders = $derived(tree.projects.length + tree.olderCount);
  const found = $derived(
    statusOnly
      ? live.reduce((n, s) => n + s.count, 0)
      : (resume?.count ?? 0) + live.reduce((n, s) => n + s.count, 0) + shownExtSections.reduce((n, s) => n + s.count, 0) + tree.projects.reduce((n, p) => n + p.count, 0) + (words.length ? archived.sessions.length : 0),
  );
  const nothing = $derived(live.length === 0 && shownExtSections.length === 0 && tree.projects.length === 0 && archived.sessions.length === 0);

  $effect(() => {
    void store.filter;
    folded = new Set();
    hiddenMatches = false;
  });

  // A row that moves to another place in the page, or leaves it, would take the keyboard with it.
  let had: { key: string; index: number } | null = null;
  let before: readonly string[] = [];
  $effect.pre(() => {
    const now = keys;
    const key = untrack(() => nav.focused());
    const leaving = untrack(() => nav.at) !== key; // for the row that the arrow keys go to
    had = key === null || leaving ? null : { key, index: Math.max(0, before.indexOf(key)) };
    before = now;
  });
  $effect(() => {
    void keys;
    if (had) untrack(() => nav.restore(had!));
  });

  $effect(() => {
    const key = store.inFront;
    if (key !== null) untrack(() => void nav.reveal(key));
  });

  function toggleFolder(node: ProjectNode, open: boolean) {
    if (!tree.filtering) return store.toggleCollapsed(node.key, node.collapsed);
    const next = new Set(folded);
    if (open) next.add(node.key);
    else next.delete(node.key);
    folded = next;
  }

  function toggleFolders() {
    if (tree.filtering) hiddenMatches = !hiddenMatches;
    else store.toggleSection(FOLDERS_SECTION);
  }

  // ── menus ──────────────────────────────────────────────────────────────────

  function menuOf(key: string): RowMenu | null {
    const handlers = { onend, onresume, onnew };
    const id = key.slice(2);
    if (key.startsWith('s:')) return sessionMenu(store, id, handlers);
    if (key.startsWith('t:')) return terminalMenu(store, id, handlers);
    if (key.startsWith('h:')) return handoffMenu(store, id, { onhandoff, onpickup, onerror: onactionerror });
    const node = key.startsWith('f:') ? tree.projects.find((p) => p.key === id) : undefined;
    return node ? folderMenu(store, node, handlers) : null;
  }
  function openMenu(key: string, x: number, y: number): boolean {
    const made = menuOf(key);
    if (made) menu = { x, y, label: `Actions for ${made.title}`, items: made.items };
    return made !== null;
  }
  function menuUnder(key: string, el: HTMLElement): boolean {
    const box = el.getBoundingClientRect();
    return openMenu(key, box.left, box.bottom);
  }
  const rowOf = (event: Event) => (event.target as Element).closest<HTMLElement>('[data-row]');

  function oncontextmenu(event: MouseEvent) {
    const row = rowOf(event);
    if (!row) return;
    // One asked for by key has no place of its own: it hangs under the row.
    const opened =
      event.clientX === 0 && event.clientY === 0
        ? menuUnder(row.dataset.row!, row)
        : openMenu(row.dataset.row!, event.clientX, event.clientY);
    if (opened) event.preventDefault();
  }

  // ── keys ───────────────────────────────────────────────────────────────────

  function onkeydown(event: KeyboardEvent) {
    if (!event.repeat && !isModifier(event.key)) store.noteBrowsing();
    const row = rowOf(event);
    const key = row?.dataset.row;
    if (row && key && ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu')) {
      if (menuUnder(key, row)) event.preventDefault();
    } else if (key && event.key === 'Enter' && event.altKey && /^[st]:/.test(key) && (event.target as HTMLElement).dataset.nav) {
      event.preventDefault();
      store.openToSide(key);
    } else {
      nav.key(event);
    }
  }
  function onfocusin(event: FocusEvent) {
    const key = rowOf(event)?.dataset.row;
    if (key) nav.at = key;
  }
  function onfilterkey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      void nav.focus(keys.find((k) => k.startsWith('s:')) ?? keys[0]);
    } else if (event.key === 'Escape' && store.filter) {
      event.preventDefault();
      store.filter = '';
    }
  }
  function clearFilter() {
    store.filter = '';
    filterInput.focus();
  }
</script>

<aside class="ui-pane sidebar" aria-label="Sessions" data-testid="explorer">
  <div class="top">
    <Button
      class="new"
      aria-label="New session"
      title={`New session (${store.prefs.chord('newSession')})`}
      onclick={() => onnew()}
    >
      <Plus size={16} aria-hidden="true" />New session
    </Button>
    <span class="filter">
      <ListFilter size={14} aria-hidden="true" />
      <input
        class="ui-input"
        type="search"
        placeholder="Filter"
        aria-label="Filter sessions and folders"
        title={`Filter by title, folder, branch or model (${store.prefs.chord('filter')})`}
        autocomplete="off"
        spellcheck="false"
        bind:this={filterInput}
        bind:value={store.filter}
        onkeydown={onfilterkey}
      />
    </span>
  </div>

  <div class="quick-filters">
    <SegmentedControl label="Filter by status" testid="sidebar-status-filter"
      value={statusFilter} onchoose={(id) => (statusFilter = id)}
      options={[{ id: "all", label: "All" }, { id: "waiting", label: "Waiting", count: waitingCount }, { id: "running", label: "Running", count: runningCount }]} />
    {#if providers.length > 1}
      <SegmentedControl label="Filter by provider" testid="sidebar-provider-filter"
        value={providerFilter} onchoose={(id) => (providerFilter = id)}
        options={[{ id: "all", label: "All" }, ...providers.map(p => ({ id: p.source, label: p.label }))]} />
    {/if}
  </div>

  {#if store.scanError}
    <p class="scan-error" role="status" title={`${store.scanError}\nShowing the last result. Trying again every few seconds.`}>
      <TriangleAlert size={12} aria-hidden="true" />
      <span class="ui-truncate">Can't read sessions, retrying</span>
    </p>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="body" bind:this={body} {onkeydown} {onfocusin} {oncontextmenu}>
    <div class="live" class:alone={!foldersOpen || statusOnly} data-testid="live">
      {#if statusFilter === 'waiting' && store.ready && live.length === 0}
        <p class="note" data-testid="filter-empty">Nothing is waiting on you.</p>
      {:else if statusFilter === 'running' && store.ready && live.length === 0}
        <p class="note" data-testid="filter-empty">Nothing is running.</p>
      {:else if !statusOnly && store.ready && !tree.filtering && !nothing && waitingCount === 0}
        <p class="note">Nothing is waiting on you.</p>
      {/if}
      <LiveSections {store} {nav} sections={live} onmenu={menuUnder}>
        {#snippet waitingExtra()}
          {#each filteredExtWaiting as row (row.key)}
            <ExternalItemRow
              {row}
              {nav}
              nowMs={extNow}
              marked
              sessionStatus={extSessionStatus(row)}
              onopen={(r) => (extDetails = r)}
              onsession={extOpenSession}
              onlink={extOpenLink}
            />
          {/each}
        {/snippet}
      </LiveSections>
      {#if resume}
        <ResumeSection {store} {nav} section={resume} onopen={onhandoff} {onpickup} />
      {/if}
      <ExternalSections
        sections={shownExtSections}
        {nav}
        nowMs={extNow}
        toggle={(id) => store.toggleSection(id)}
        nameOf={(folder) => store.nameOfFolder(folder)}
        sessionStatus={extSessionStatus}
        onopen={(r) => (extDetails = r)}
        onsession={extOpenSession}
        onlink={extOpenLink}
      />
    </div>

    {#if !statusOnly}
      <ExplorerFolders {store} {nav} {blocks} open={foldersOpen} onopen={toggleFolders} count={`${folders.toLocaleString()}${tree.truncatedCount > 0 ? '+' : ''}`} {onnew} {onresume} onmenu={menuUnder} ontoggle={toggleFolder}>
        {#snippet heading()}
          <button type="button" class="ui-icon-btn" aria-label="Add folder" title="Add folder" onclick={onaddfolder}>
            <FolderPlus size={15} aria-hidden="true" />
          </button>
        {/snippet}
        {#if !store.ready}
          <p class="note">Reading sessions…</p>
        {:else if nothing && tree.filtering}
          <p class="note">
            Nothing matches “{displayText(store.filter.trim())}”. The filter looks at titles, folders, branches and models.
            <button type="button" class="link" onclick={clearFilter}>Clear filter</button>
          </p>
        {:else if nothing && folders === 0}
          <p class="note">No sessions yet. Start one with New session, or add a folder to keep it here.</p>
        {:else if tree.filtering && tree.projects.length === 0}
          <p class="note">No past session matches.</p>
        {/if}
      </ExplorerFolders>
    {/if}
  </div>

  <span class="ui-sr" aria-live="polite">{tree.filtering && !nothing ? countOf(found, 'match', 'matches') : ''}</span>
</aside>

{#if extShown}
  {@const row = extShown}
  <ExternalDetails
    queue={extQueues.get(row.sourceKey)}
    {row}
    feed={extFeeds.find((f) => f.key === row.sourceKey)}
    nowMs={extNow}
    sessionStatus={extSessionStatus(row)}
    canStartHere={isWorkspace(row.item.project, store.workspaces)}
    onsession={() => extFromDetails(extOpenSession)}
    onnew={() => extFromDetails((r) => onnew(r.item.project))}
    onlink={() => extOpenLink(row)}
    onclose={() => (extDetails = null)}
  />
{/if}

{#if menu}
  {#key menu}
    <ContextMenu x={menu.x} y={menu.y} label={menu.label} items={menu.items} onclose={() => (menu = null)} />
  {/key}
{/if}

<style>
  .sidebar {
    position: relative;
    height: 100%;
  }
  .top {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-1) calc(var(--row-inset) + var(--sp-1)) var(--sp-2);
  }
  :global([data-density='compact']) .top {
    flex-direction: row;
    padding: var(--sp-2);
  }
  :global([data-density='compact']) .filter {
    flex: 1;
  }
  .filter {
    position: relative;
    min-width: 0;
    display: flex;
    align-items: center;
    color: var(--fg-muted);
  }
  .filter > :global(svg) {
    position: absolute;
    left: var(--sp-3);
    pointer-events: none;
  }
  .filter .ui-input {
    flex: 1;
    padding-left: calc(var(--sp-3) + var(--sp-2) + var(--glyph));
    border-color: transparent;
    background: transparent;
  }
  .filter .ui-input:hover {
    background: var(--row-hover);
  }
  .filter .ui-input:focus-visible {
    border-color: var(--accent);
    background: var(--surface-0);
  }
  :global(.ui-btn.new) {
    flex: none;
    justify-content: flex-start;
    padding: 0 var(--sp-3);
  }
  .quick-filters {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: 0 calc(var(--row-inset) + var(--sp-1)) var(--sp-2);
  }
  :global([data-density='compact']) .quick-filters {
    padding: 0 var(--sp-2) var(--sp-1);
  }
  .scan-error {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin: 0;
    padding: 0 var(--sp-4) var(--sp-1);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .live {
    flex: 0 1 auto;
    min-height: 0;
    overflow: hidden auto;
    scroll-padding-top: var(--section-h);
    padding-bottom: var(--sp-2);
  }
  /* With the folders minimized it has their room. */
  .live.alone {
    flex: 1 1 auto;
  }
  .note {
    margin: 0;
    padding: var(--sp-1) var(--sp-4);
    font-size: var(--fs-row);
    color: var(--fg-muted);
  }
  .link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fg);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
</style>
