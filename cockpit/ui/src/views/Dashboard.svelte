<script lang="ts">
  // The Projects board (spec §1, §5, §8): a read-only projector that shows, at a glance,
  // what stage every project is in. Each source adapter produces `ProjectCard`s through one
  // model; this view renders them as one dense table, a row per project. Read-only: every
  // "act here" affordance deep-links OUT to the owning tool (§8 #2); the board never writes
  // a source.
  import { onMount, untrack } from 'svelte';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import type { BoardState } from '../lib/dashboard/store';
  import {
    newBoard,
    pollHalyard,
    pollAnnounce,
    pollFeedback,
    pollLocal,
    seedFleet,
    applyFleetPhase,
    applyPluginState,
    cardList,
    sortedCards,
    blockedCount,
    isStale,
  } from '../lib/dashboard/store';
  import type { ProjectCard, Stage } from '../lib/dashboard/model';
  import type { HalyardReader } from '../lib/dashboard/adapters/halyard';
  import type { AnnounceReader } from '../lib/dashboard/adapters/announce';
  import type { FeedbackReader } from '../lib/dashboard/adapters/feedback';
  import type { LocalReader } from '../lib/dashboard/adapters/local';
  import type { Snapshot, Phase } from '../lib/types';
  import type { PluginUnit } from '../lib/dashboard/adapters/appPlugin';
  import type { StatusTone } from '../lib/shell/statusbar.svelte';

  // Injectable seams so the board renders/tests in isolation (no Tauri required).
  // App.svelte wires the real Tauri-backed readers + event subscriptions.
  interface Props {
    halyardReader?: HalyardReader;
    announceReader?: AnnounceReader;
    feedbackReader?: FeedbackReader;
    localReader?: LocalReader;
    fleetSnapshots?: Snapshot[];
    /** Subscribe to fleet `phase_changed`; returns an unsubscribe. */
    onFleetPhase?: (cb: (unitId: string, to: Phase, task: string, tier: string) => void) => () => void;
    /** Subscribe to `plugin://state`; returns an unsubscribe. */
    onPluginState?: (cb: (unit: PluginUnit) => void) => () => void;
    pollIntervalMs?: number;
    /** Inject board state directly (tests/standalone); skips live wiring. */
    initialBoard?: BoardState;
    /** False when no folder is configured for the local source, so the board can say so. */
    scanRootsConfigured?: boolean;
    /** Brings the Settings view to the front (where scan folders are added). */
    onopensettings?: () => void;
  }

  let {
    halyardReader,
    announceReader,
    feedbackReader,
    localReader,
    fleetSnapshots = [],
    onFleetPhase,
    onPluginState,
    pollIntervalMs = 15000,
    initialBoard,
    scanRootsConfigured = true,
    onopensettings,
  }: Props = $props();

  // Snapshot the (one-shot) initial board prop into local state; `board` is then
  // owned by this component and mutated by polls/events. `untrack` makes the one-time
  // read explicit so it isn't flagged as a missed reactive dependency.
  let board = $state<BoardState>(untrack(() => initialBoard) ?? newBoard());
  let nowMs = $state(Date.now());
  let pulling = $state(false);

  const cards = $derived(sortedCards(board));
  const needsMe = $derived(blockedCount(board));
  const total = $derived(cardList(board).length);
  const liveCount = $derived(cardList(board).filter((c) => c.stage === 'Live').length);
  const downSources = $derived(
    [...new Set(cardList(board).filter((c) => c.health === 'unknown').map((c) => c.source))],
  );

  async function refresh() {
    pulling = true;
    try {
      if (halyardReader) board = await pollHalyard(board, halyardReader, {}, () => new Date());
      if (announceReader) board = await pollAnnounce(board, announceReader, {}, () => new Date());
      if (feedbackReader) board = await pollFeedback(board, feedbackReader, {}, () => new Date());
      if (localReader) board = await pollLocal(board, localReader);
    } finally {
      pulling = false;
      nowMs = Date.now();
    }
  }

  onMount(() => {
    if (initialBoard) return; // standalone/test: render what was injected

    // Seed fleet from snapshots (push source; events advance it live afterwards).
    if (fleetSnapshots.length) board = seedFleet(board, fleetSnapshots);

    void refresh();
    const poll = setInterval(refresh, pollIntervalMs);
    const tick = setInterval(() => (nowMs = Date.now()), 5000); // re-evaluate staleness

    const unsubs: Array<() => void> = [];
    if (onFleetPhase) {
      unsubs.push(
        onFleetPhase((unitId, to, task, tier) => {
          board = applyFleetPhase(board, unitId, to, { task, tier });
        }),
      );
    }
    if (onPluginState) {
      unsubs.push(onPluginState((unit) => (board = applyPluginState(board, unit))));
    }

    return () => {
      clearInterval(poll);
      clearInterval(tick);
      unsubs.forEach((u) => u());
    };
  });

  // Colour means state: only the stages that say something about a project's condition are
  // toned. A pipeline stage is a position, so it stays neutral.
  const STAGE_TONE: Partial<Record<Stage, StatusTone>> = {
    Live: 'ok',
    Blocked: 'waiting',
    Failed: 'error',
  };

  const SOURCE_LABEL: Record<string, string> = {
    halyard: 'Halyard',
    announce: 'Announce',
    fleet: 'Fleet',
    'app-plugin': 'App plugin',
    manual: 'Manual',
    local: 'Local',
    feedback: 'Feedback',
  };

  const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s;

  /** "A", "A and B", "A, B and C". */
  function listOf(names: string[]): string {
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  }

  function healthOf(c: ProjectCard, stale: boolean): { label: string; tone: StatusTone; title: string } {
    if (c.health === 'unknown') {
      return { label: 'Unreachable', tone: 'idle', title: 'This source did not answer, so its stage is not known.' };
    }
    if (stale) return { label: 'Stale', tone: 'idle', title: 'No update arrived within this source’s refresh window.' };
    if (c.health === 'degraded') return { label: 'Degraded', tone: 'error', title: 'The source answered, but reported a problem.' };
    return { label: 'Up to date', tone: 'ok', title: 'Refreshed within its window.' };
  }

  // §8 #2: actions deep-link OUT. Tauri's opener handles custom + http schemes; in a
  // plain browser standalone we no-op gracefully.
  async function openLink(href: string) {
    try {
      const mod = await import('@tauri-apps/api/core');
      await mod.invoke('plugin:opener|open_url', { url: href }).catch(() => window.open(href, '_blank'));
    } catch {
      window.open(href, '_blank');
    }
  }
</script>

<section class="board" data-testid="dashboard" aria-label="Projects">
  <header class="ui-pane-header bar">
    <h1 class="title">Projects</h1>
    <span class="stats ui-num">
      <span class:waiting={needsMe > 0} data-testid="needs-me"><b>{needsMe}</b> {needsMe === 1 ? 'needs' : 'need'} you</span>
      <span><b>{liveCount}</b> live</span>
      <span><b>{total}</b> {total === 1 ? 'project' : 'projects'}</span>
    </span>
    <span class="ui-spacer"></span>
    <button type="button" class="ui-btn ghost" onclick={refresh} disabled={pulling} data-testid="refresh">
      <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
      {pulling ? 'Refreshing…' : 'Refresh'}
    </button>
  </header>

  {#if downSources.length}
    <div class="strip" data-testid="degraded">
      {listOf(downSources.map(sourceLabel))}
      {downSources.length === 1 ? 'is' : 'are'} not reachable, so {downSources.length === 1 ? 'its row is' : 'their rows are'} dimmed.
      The other sources are unaffected.
    </div>
  {/if}
  {#if !scanRootsConfigured && cards.length > 0}
    <div class="strip" data-testid="no-scan-roots">
      <span>No folder is scanned for local projects.</span>
      {#if onopensettings}
        <button type="button" class="link" onclick={onopensettings}>Add a folder to scan for projects</button>
      {/if}
    </div>
  {/if}

  {#if cards.length === 0}
    <div class="ui-empty" data-testid="empty">
      {#if !scanRootsConfigured}
        <h2>No projects yet</h2>
        <p>
          Add a folder to scan for projects. The board lists every project under it that keeps a
          <span class="mono">docs/STATUS.md</span>.
        </p>
        {#if onopensettings}
          <button type="button" class="ui-btn primary" data-testid="open-settings" onclick={onopensettings}>
            Add a folder in Settings
          </button>
        {/if}
      {:else}
        <h2>No projects found</h2>
        <p>None of the sources reported a project. A scanned folder shows up here once it has a <span class="mono">docs/STATUS.md</span> with a stage.</p>
        <button type="button" class="ui-btn" onclick={refresh} disabled={pulling}>Refresh</button>
      {/if}
    </div>
  {:else}
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col" class="c-name">Project</th>
            <th scope="col" class="c-stage">Stage</th>
            <th scope="col" class="c-detail">Detail</th>
            <th scope="col" class="c-action">Next step</th>
            <th scope="col" class="c-health">Health</th>
            <th scope="col" class="c-source">Source</th>
          </tr>
        </thead>
        <tbody>
          {#each cards as c (c.projectId)}
            {@const stale = isStale(c, nowMs)}
            {@const health = healthOf(c, stale)}
            <tr
              class:stale
              class:unknown={c.health === 'unknown'}
              data-testid="card"
              data-project-id={c.projectId}
              data-stage={c.stage}
              data-health={c.health}
              data-stale={stale}
            >
              <th scope="row" class="c-name">
                <span class="cell">
                  <span class="name ui-truncate" title={c.name}>{c.name}</span>
                  {#if c.stageSource === 'declared'}
                    <span class="ui-badge" title={c.override?.reason ?? 'The stage is declared by the project, not inferred.'}>Declared</span>
                  {/if}
                  {#if c.conflict}
                    <span class="ui-badge" title="Declared {c.conflict.declared}, but the source implies {c.conflict.inferred}.">Drift</span>
                  {/if}
                </span>
              </th>
              <td class="c-stage">
                <span class="ui-badge" data-tone={STAGE_TONE[c.stage]} data-testid="stage">{c.stage}</span>
              </td>
              <td class="c-detail"><span class="ui-truncate block" title={c.detail}>{c.detail}</span></td>
              <td class="c-action">
                {#if c.blocked}
                  <button type="button" class="ui-btn act" onclick={() => openLink(c.blocked!.deepLink)} data-testid="act" title="{c.blocked.action} (opens {c.blocked.deepLink})">
                    <ExternalLink size={16} strokeWidth={1.5} aria-hidden="true" />
                    <span class="ui-truncate">{c.blocked.action}</span>
                  </button>
                {:else if c.url}
                  <button type="button" class="link mono ui-truncate" onclick={() => openLink(c.url!)} title="Open {c.url}">{c.url}</button>
                {/if}
              </td>
              <td class="c-health">
                <span class="cell" title={health.title}>
                  <span class="ui-dot" data-tone={health.tone}></span>
                  {health.label}
                </span>
              </td>
              <td class="c-source">{sourceLabel(c.source)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<style>
  .board {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
  }

  .bar {
    background: var(--surface-1);
  }
  .title {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .stats {
    display: flex;
    gap: var(--sp-3);
    font-weight: 400;
    color: var(--fg-subtle);
    white-space: nowrap;
  }
  .stats b {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .stats .waiting,
  .stats .waiting b {
    color: var(--st-waiting);
  }

  /* A quiet line under the header: something is unavailable, said once and calmly. */
  .strip {
    flex: none;
    display: flex;
    gap: var(--sp-2);
    padding: 6px var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .link {
    min-width: 0;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--accent);
    font-size: var(--fs-sm);
    text-align: left;
    cursor: pointer;
  }
  .link:hover {
    text-decoration: underline;
  }

  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  table {
    width: 100%;
    min-width: 760px;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: var(--fs-md);
  }
  th,
  td {
    height: var(--row-h);
    padding: 0 var(--sp-3);
    border-bottom: 1px solid var(--border);
    text-align: left;
    font-weight: 400;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--surface-0);
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-subtle);
  }
  tbody tr:hover {
    background: var(--surface-2);
  }
  .c-name {
    width: 26%;
  }
  tbody .c-name {
    color: var(--fg);
  }
  .c-stage {
    width: 96px;
  }
  tbody .c-detail {
    color: var(--fg-muted);
  }
  .c-action {
    width: 24%;
  }
  .c-health {
    width: 124px;
  }
  tbody .c-health {
    color: var(--fg-muted);
  }
  .c-source {
    width: 96px;
  }
  tbody .c-source {
    color: var(--fg-subtle);
  }
  .cell {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .name {
    font-weight: 500;
  }
  .block {
    display: block;
  }
  .act {
    max-width: 100%;
    height: 22px;
    padding: 0 var(--sp-2);
  }
  /* A stale or unreachable row is dimmed (§8): never hidden, never asserting a stage. */
  tr.stale > *,
  tr.unknown > * {
    opacity: 0.55;
  }
</style>
