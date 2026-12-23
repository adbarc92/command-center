<script lang="ts">
  import { Badge } from '../ui';
  // The graph pane, right of the conversation (decision 0001): the work graph of the repository the
  // session in front runs in, read-only, from docs/work-graph.json as it was last read. Open, it lists
  // the nodes by layer (a node sits below everything it needs) with their states; folded, it is a thin
  // strip of their marks. Each node in the open pane is a button, so the keyboard reaches it too;
  // selecting one that names a session (its `session` field) hands that id to `onopen`, and one that
  // names none does nothing.
  //
  // Given a `workers` store (O15a), the open pane also shows the subscription's quota pacing, and each
  // task node a button that opens a fenced worker for it, beside the node and apart from it: the node
  // itself still only opens its session. The quota is read when the operator asks, never on its own.
  import Bot from '@lucide/svelte/icons/bot';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import List from '@lucide/svelte/icons/list';
  import PanelRightClose from '@lucide/svelte/icons/panel-right-close';
  import PanelRightOpen from '@lucide/svelte/icons/panel-right-open';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { tick } from 'svelte';
  import ItemMark, { statusWords } from '../external/ItemMark.svelte';
  import type { NodeMarks } from '../external/logic';
  import { displayText } from '../sessions/format';
  import { shownError } from '../sessions/talk';
  import { byPointer } from '../sessions/guard';
  import GraphConstellation from './GraphConstellation.svelte';
  import NodeMark, { MARK_WORDS, markOf, type Mark } from './NodeMark.svelte';
  import type { WorkerLaneStore } from '../workers/store.svelte';
  import type { QuotaPacing } from '../workers/types';
  import type { GraphNode } from './parse';
  import type { WorkGraphView } from './pane.svelte';
  import WorkerDispatchPanel, { LANE_BADGE } from './WorkerDispatchPanel.svelte';

  interface Props {
    view: WorkGraphView;
    open: boolean;
    ontoggle: (open: boolean) => void;
    /** A node naming a session was selected; `pointer` when by mouse. */
    onopen?: (sessionId: string, pointer: boolean) => void;
    /** Whether a session can be opened now: one the app knows, once its sessions are read. */
    canOpen?: (sessionId: string) => boolean;
    /** The external sources' marks on a node (O5), shown beside its own state. */
    external?: (nodeId: string) => NodeMarks | undefined;
    /** Fenced worker lanes (O15a); without it the pane offers no workers. */
    workers?: WorkerLaneStore;
  }
  let { view, open, ontoggle, onopen, canOpen = () => true, external = () => undefined, workers }: Props = $props();

  /** The node whose worker panel is open, if any; closes when switching repositories. */
  let workerNodeId = $state<string | null>(null);
  let lastFolder: string | undefined;
  $effect(() => {
    const folder = view.folder;
    if (lastFolder !== undefined && folder !== lastFolder) {
      workerNodeId = null;
    }
    lastFolder = folder;
  });
  const PACING: Record<QuotaPacing, { text: string; tone: 'ok' | 'waiting' | 'error' | 'info' }> = {
    burn: { text: 'Burn', tone: 'ok' },
    pace: { text: 'Pace', tone: 'waiting' },
    stop: { text: 'Stop', tone: 'error' },
    unknown: { text: 'Unknown', tone: 'info' },
  };
  const percent = (u: number | null | undefined) => (typeof u === 'number' && Number.isFinite(u) ? `${Math.round(u * 100)}%` : '—');
  const quota = $derived(workers?.quota ?? null);
  const pacing = $derived(PACING[quota?.pacing ?? 'unknown'] ?? PACING.unknown);
  const quotaTip = $derived.by(() => {
    if (!workers) return '';
    if (workers.quotaError) return `The quota could not be read: ${shownError(workers.quotaError)}`;
    if (!quota) return 'Not read yet: refresh to probe the quota';
    return [
      `5-hour window: ${percent(quota.fiveHour?.utilization)}`,
      `7-day window: ${percent(quota.sevenDay?.utilization)}`,
      `Pace from ${percent(workers.paceAt)}, stop from ${percent(workers.stopAt)}`,
    ].join('\n');
  });
  /** The node's own `session` wins; else the newest session an external item links it to. */
  const sessionOf = (n: GraphNode): string | undefined => n.session || external(n.id)?.session?.id;
  const opens = (n: GraphNode) => {
    const id = sessionOf(n);
    return !!id && canOpen(id);
  };

  const graph = $derived(view.graph);
  const layers = $derived.by(() => {
    const out: GraphNode[][] = [];
    for (const n of graph?.nodes ?? []) (out[n.layer] ??= []).push(n);
    return out.filter(Boolean);
  });
  const needs = $derived.by(() => {
    const map = new Map<string, string[]>();
    for (const e of graph?.edges ?? []) {
      const list = map.get(e.to) ?? [];
      list.push(e.kind === 'soft' ? `${e.from} (preferred)` : e.from);
      map.set(e.to, list);
    }
    return map;
  });
  const mark = (n: GraphNode): Mark => markOf(view.states.get(n.id) ?? 'blocked', n.kind);
  const tip = (n: GraphNode) => {
    const lines = [`${n.id}: ${n.title}`, MARK_WORDS[mark(n)]];
    const on = needs.get(n.id);
    if (on?.length) lines.push(`Needs ${on.join(', ')}`);
    if (n.doneWhen) lines.push(`Done when: ${n.doneWhen}`);
    const outside = external(n.id);
    if (outside) lines.push(outside.tip); // each of its lines is already safe (graphMarks)
    if (opens(n)) lines.push(`Opens session ${displayText(sessionOf(n)!)}`);
    return lines.join('\n');
  };
  /** The marks in the legend: those the graph has. */
  const shown = $derived.by(() => {
    const seen = new Set(graph?.nodes.map(mark) ?? []);
    return (Object.keys(MARK_WORDS) as Mark[]).filter((m) => seen.has(m));
  });
  // Folding or opening the pane swaps its toggle for the other one: the keyboard moves with it.
  let toggle = $state<HTMLButtonElement>();
  let mode = $state<'list' | 'map'>('list');
  async function flip(next: boolean) {
    const before = toggle;
    ontoggle(next);
    await tick();
    if (toggle && toggle !== before) toggle.focus();
  }
  const empty = $derived(
    !view.folder
      ? 'Open a session to see the work graph of its repository.'
      : view.loading && !view.file
        ? 'Reading the work graph…'
        : 'This repository has no docs/work-graph.json.',
  );
</script>

<aside class="graph ui-pane" class:open aria-label="Work graph" data-testid="graph-pane" data-open={open}>
  {#if open}
    <header class="ui-pane-header">
      <span class="ui-truncate" title={view.file?.path}>Graph{#if graph?.repo}{' '}<span class="repo">{graph.repo}</span>{/if}</span>
      <span class="ui-spacer"></span>
      <button
        type="button"
        class="ui-icon-btn"
        aria-label={mode === 'list' ? 'Constellation view' : 'List view'}
        aria-pressed={mode === 'map'}
        title={mode === 'list' ? 'Switch to constellation view' : 'Switch to list view'}
        data-testid="graph-view-toggle"
        disabled={!graph}
        onclick={() => (mode = mode === 'list' ? 'map' : 'list')}
      >
        {#if mode === 'list'}
          <GitFork size={14} aria-hidden="true" />
        {:else}
          <List size={14} aria-hidden="true" />
        {/if}
      </button>
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Reload the work graph"
        title="Read docs/work-graph.json again"
        data-testid="graph-reload"
        disabled={!view.folder}
        onclick={() => void view.reload()}
      >
        <RefreshCw size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Fold the work graph"
        aria-expanded="true"
        title="Fold to a strip"
        data-testid="graph-toggle"
        bind:this={toggle}
        onclick={() => flip(false)}
      >
        <PanelRightClose size={15} aria-hidden="true" />
      </button>
    </header>
    {#if workers}
      <div class="quota" data-testid="worker-quota-strip" data-pacing={quota?.pacing ?? 'unknown'} title={quotaTip}>
        <span class="ui-subtle">Quota</span>
        <span class="pct">{percent(quota?.maxUtilization)}</span>
        <Badge data-tone={pacing.tone}>{pacing.text}</Badge>
        {#if workers.quotaError}
          <span class="quota-error" role="alert">Could not read</span>
        {/if}
        <span class="ui-spacer"></span>
        <button
          type="button"
          class="ui-icon-btn"
          aria-label="Refresh the worker quota"
          title="Probe the subscription quota again"
          data-testid="worker-quota-refresh"
          disabled={workers.quotaLoading}
          onclick={() => void workers?.refreshQuota().catch(() => undefined)}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>
    {/if}
    <div class="body" class:map-body={mode === 'map' && graph !== null}>
      {#if view.error}
        <p class="note error" role="alert" data-testid="graph-error">{view.error}</p>
      {/if}
      {#if graph}
        {#if mode === 'map'}
          <GraphConstellation {graph} states={view.states} {needs} {tip} {opens} {sessionOf} {external} {onopen} />
        {:else}
          {#each layers as layer, i (i)}
            <ol class="layer" aria-label={`Layer ${i + 1}`}>
              {#each layer as n (n.id)}
                <li data-node-id={n.id} data-state={view.states.get(n.id)} data-testid="graph-node" class:lane-row={!!workers}>
                  <button
                    type="button"
                    class="node"
                    title={tip(n)}
                    aria-disabled={opens(n) ? undefined : 'true'}
                    onclick={(e) => {
                      if (opens(n)) onopen?.(sessionOf(n)!, byPointer(e));
                    }}
                  >
                    <NodeMark mark={mark(n)} />
                    <span class="id">{n.id}</span>
                    <span class="title ui-truncate">{n.title}</span>
                    {#each external(n.id)?.marks ?? [] as m (m.sourceKey)}
                      <span class="outside" data-testid="graph-external-mark" data-status={m.status}>
                        <ItemMark status={m.status} size={12} />
                        <span class="ui-truncate">{displayText(statusWords(m.status))}</span>
                      </span>
                    {/each}
                  </button>
                  {#if workers && n.kind === 'task'}
                    {@const lane = workers.laneOf(n.id)}
                    {#if lane && lane.status !== 'idle'}
                      <Badge class="lane" data-tone={LANE_BADGE[lane.status].tone} data-testid={`worker-lane-${n.id}`} title={`Worker: ${LANE_BADGE[lane.status].text}`}>
                        {LANE_BADGE[lane.status].text}
                      </Badge>
                    {/if}
                    <button
                      type="button"
                      class="ui-icon-btn worker-open"
                      aria-label={`Dispatch fenced worker for ${n.id}`}
                      aria-expanded={workerNodeId === n.id}
                      title="Dispatch fenced worker"
                      data-testid={`worker-open-${n.id}`}
                      onclick={() => (workerNodeId = workerNodeId === n.id ? null : n.id)}
                    >
                      <Bot size={13} aria-hidden="true" />
                    </button>
                    {#if workerNodeId === n.id}
                      <div class="lane-panel">
                        {#key `${view.folder}:${n.id}`}
                          <WorkerDispatchPanel node={n} cwd={view.folder} {workers} onclose={() => (workerNodeId = null)} />
                        {/key}
                      </div>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ol>
          {/each}
        {/if}
      {:else if !view.error}
        <p class="note ui-subtle" data-testid="graph-empty">{empty}</p>
      {/if}
    </div>
    {#if shown.length}
      <ul class="legend" aria-label="What the marks mean">
        {#each shown as m (m)}
          <li><span class="legend-mark" aria-hidden="true"><NodeMark mark={m} size={12} /></span>{MARK_WORDS[m]}</li>
        {/each}
      </ul>
    {/if}
  {:else}
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Open the work graph"
      aria-expanded="false"
      title="Open the work graph"
      data-testid="graph-toggle"
      bind:this={toggle}
      onclick={() => flip(true)}
    >
      <PanelRightOpen size={15} aria-hidden="true" />
    </button>
    {#if graph}
      <ol class="strip" aria-label="Node states">
        {#each graph.nodes as n (n.id)}
          <li data-node-id={n.id} data-testid="graph-node"><NodeMark mark={mark(n)} size={12} label={tip(n)} /></li>
        {/each}
      </ol>
    {/if}
  {/if}
</aside>

<style>
  .graph {
    height: 100%;
    font-size: var(--fs-sm);
  }
  .graph:not(.open) {
    align-items: center;
    gap: var(--sp-1);
    padding-top: var(--sp-1);
  }
  .outside {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 40%;
    font-size: var(--fs-row-sm);
    color: var(--fg-subtle);
  }
  .repo {
    font-weight: 400;
    color: var(--fg-subtle);
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--sp-2) 0;
  }
  .body.map-body {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    padding: 0;
  }
  .note {
    margin: var(--sp-2) var(--gutter);
    overflow-wrap: anywhere;
  }
  .note.error {
    color: var(--st-error);
  }
  ol,
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .layer {
    padding: var(--sp-1) 0;
  }
  .layer + .layer {
    border-top: 1px solid var(--border);
  }
  .node {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    min-height: var(--lh-row);
    padding: 2px var(--sp-2) 2px var(--gutter);
    border: 0;
    border-radius: var(--radius-row);
    background: transparent;
    font: inherit;
    text-align: left;
    color: var(--fg-muted);
    cursor: default;
  }
  .node:not([aria-disabled='true']) {
    cursor: pointer;
  }
  .node:not([aria-disabled='true']):hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  [data-state='dropped'] .title {
    text-decoration: line-through;
  }
  .id {
    flex: none;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .title {
    flex: 1;
  }
  .legend {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-3);
    padding: var(--sp-2) var(--gutter);
    border-top: 1px solid var(--border);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .legend li {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
  }
  .legend-mark {
    display: inline-flex;
  }
  /* ── fenced worker lanes (O15a) ── */
  .quota {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 2px var(--sp-2) 2px var(--gutter);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-xs);
  }
  .pct {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--fg);
  }
  .quota-error {
    color: var(--st-error);
  }
  .lane-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
  }
  .lane-row > .node {
    flex: 1;
    width: auto;
    min-width: 0;
  }
  :global(.ui-badge.lane) {
    flex: none;
    height: 16px;
    font-size: var(--fs-xs);
  }
  .worker-open {
    flex: none;
    margin-right: var(--sp-1);
    opacity: 0.45;
  }
  .lane-row:hover .worker-open,
  .worker-open:focus-visible,
  .worker-open[aria-expanded='true'] {
    opacity: 1;
  }
  .lane-panel {
    flex: 0 0 100%;
    min-width: 0;
  }
  .strip {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
  }
</style>
