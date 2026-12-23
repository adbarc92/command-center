<script lang="ts">
  import { Button } from '../ui';
  // 2D interactive constellation view of a repository's work graph: layered nodes, smooth cubic
  // Bézier dependency arcs, hover/selection chain highlighting, zoom controls, and a compact
  // inspector strip. Read-only; selecting an openable node also opens its session.
  import ItemMark, { statusWords } from '../external/ItemMark.svelte';
  import type { NodeMarks } from '../external/logic';
  import { displayText } from '../sessions/format';
  import { byPointer } from '../sessions/guard';
  import { layoutGraph } from './layout';
  import NodeMark, { MARK_WORDS, markOf, type Mark } from './NodeMark.svelte';
  import type { Graph, GraphNode } from './parse';
  import type { DisplayState } from './state';

  interface Props {
    graph: Graph;
    states: ReadonlyMap<string, DisplayState>;
    needs: ReadonlyMap<string, string[]>;
    tip: (n: GraphNode) => string;
    opens: (n: GraphNode) => boolean;
    sessionOf: (n: GraphNode) => string | undefined;
    external: (nodeId: string) => NodeMarks | undefined;
    onopen?: (sessionId: string, pointer: boolean) => void;
  }
  let { graph, states, needs, tip, opens, sessionOf, external, onopen }: Props = $props();

  const ZOOM_MIN = 0.6;
  const ZOOM_MAX = 1.8;
  const ZOOM_STEP = 0.2;

  let selectedId = $state<string | null>(null);
  let hoveredId = $state<string | null>(null);
  let zoom = $state(1);
  let scroller = $state<HTMLDivElement | null>(null);

  const layout = $derived(layoutGraph(graph));
  const selected = $derived(selectedId ? (layout.byId.get(selectedId)?.node ?? null) : null);
  const activeId = $derived(hoveredId ?? selectedId);

  $effect(() => {
    if (selectedId && !layout.byId.has(selectedId)) selectedId = null;
  });

  const connected = $derived.by(() => {
    if (!activeId) return null;
    const nodes = new Set<string>([activeId]);
    const edges = new Set<string>();
    for (const e of layout.edges) {
      if (e.from === activeId || e.to === activeId) {
        nodes.add(e.from);
        nodes.add(e.to);
        edges.add(`${e.from}->${e.to}`);
      }
    }
    return { nodes, edges };
  });

  const stateOf = (n: GraphNode): DisplayState => states.get(n.id) ?? 'blocked';
  const mark = (n: GraphNode): Mark => markOf(stateOf(n), n.kind);
  const shortTitle = (title: string): string => (title.length > 20 ? `${title.slice(0, 19)}…` : title);
  const clampZoom = (v: number): number => Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v)) * 100) / 100;

  function zoomOut() {
    zoom = clampZoom(zoom - ZOOM_STEP);
  }
  function zoomIn() {
    zoom = clampZoom(zoom + ZOOM_STEP);
  }
  function zoomFit() {
    if (scroller && scroller.clientWidth > 0 && layout.width > 0) {
      zoom = clampZoom(Math.min(1, (scroller.clientWidth - 16) / layout.width));
    } else {
      zoom = 1;
    }
  }

  function activate(node: GraphNode, pointer: boolean) {
    selectedId = node.id;
    if (opens(node)) {
      const sid = sessionOf(node);
      if (sid) onopen?.(sid, pointer);
    }
  }

  function onNodeKeydown(event: KeyboardEvent, node: GraphNode) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate(node, false);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      selectedId = null;
    }
  }

  const svgWidth = $derived(Math.max(1, Math.round(layout.width * zoom)));
  const svgHeight = $derived(Math.max(1, Math.round(layout.height * zoom)));
</script>

<div class="constellation" data-testid="graph-constellation" data-zoom={zoom}>
  <div class="toolbar" role="toolbar" aria-label="Constellation zoom">
    <button
      type="button"
      class="zoom-btn"
      data-testid="graph-zoom-out"
      aria-label="Zoom out"
      title="Zoom out"
      disabled={zoom <= ZOOM_MIN}
      onclick={zoomOut}
    >
      −
    </button>
    <button
      type="button"
      class="zoom-btn fit ui-num"
      data-testid="graph-zoom-fit"
      aria-label="Fit constellation"
      title="Reset zoom to fit"
      onclick={zoomFit}
    >
      Fit
    </button>
    <button
      type="button"
      class="zoom-btn"
      data-testid="graph-zoom-in"
      aria-label="Zoom in"
      title="Zoom in"
      disabled={zoom >= ZOOM_MAX}
      onclick={zoomIn}
    >
      +
    </button>
  </div>

  <div class="canvas" bind:this={scroller}>
    {#if layout.nodes.length > 0}
      <svg
        class="map"
        width={svgWidth}
        height={svgHeight}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={`Work graph constellation${graph.repo ? ` for ${graph.repo}` : ''}`}
      >
        <g class="guides" aria-hidden="true">
          {#if layout.layerYs.length > 1}
            <line
              class="spine"
              x1={layout.width / 2}
              y1={layout.layerYs[0]}
              x2={layout.width / 2}
              y2={layout.layerYs[layout.layerYs.length - 1]}
            />
          {/if}
          {#each layout.layerYs as y, idx (idx)}
            <path class="arc" d={`M 18 ${y} Q ${layout.width / 2} ${y - 10} ${layout.width - 18} ${y}`} />
          {/each}
        </g>

        <g class="edges" aria-hidden="true">
          {#each layout.edges as edge (`${edge.from}->${edge.to}`)}
            {@const key = `${edge.from}->${edge.to}`}
            {@const highlighted = connected !== null && connected.edges.has(key)}
            {@const dimmed = connected !== null && !highlighted}
            <path
              class="edge"
              class:soft={edge.kind === 'soft'}
              class:highlighted
              class:dimmed
              d={edge.path}
              data-testid="constellation-edge"
              data-from={edge.from}
              data-to={edge.to}
              data-kind={edge.kind}
            />
          {/each}
        </g>

        <g class="nodes">
          {#each layout.nodes as item (item.id)}
            {@const m = mark(item.node)}
            {@const openable = opens(item.node)}
            {@const isSelected = selectedId === item.id}
            {@const dimmed = connected !== null && !connected.nodes.has(item.id)}
            <g
              class="c-node"
              class:openable
              class:selected={isSelected}
              class:dimmed
              transform={`translate(${item.x}, ${item.y})`}
              role="button"
              tabindex="0"
              aria-label={`${item.id}: ${item.node.title}, ${MARK_WORDS[m]}${openable ? ', opens session' : ''}`}
              aria-pressed={isSelected}
              data-testid="constellation-node"
              data-node-id={item.id}
              data-mark={m}
              data-state={stateOf(item.node)}
              onmouseenter={() => (hoveredId = item.id)}
              onmouseleave={() => {
                if (hoveredId === item.id) hoveredId = null;
              }}
              onfocus={() => (hoveredId = item.id)}
              onblur={() => {
                if (hoveredId === item.id) hoveredId = null;
              }}
              onclick={(e) => activate(item.node, byPointer(e))}
              onkeydown={(e) => onNodeKeydown(e, item.node)}
            >
              <title>{tip(item.node)}</title>
              <circle class="hit" r="20" />
              {#if isSelected}
                <circle class="select-ring" r="18" />
              {/if}

              {#if m === 'passed'}
                <circle class="shape-passed" r="11" />
                <path class="shape-passed-check" d="M -4.2 0.2 L -1.2 3.2 L 4.6 -3.2" />
              {:else if m === 'running'}
                <circle class="pulse-ring" r="15" />
                <circle class="shape-running" r="9.5" />
              {:else if m === 'ready'}
                <circle class="shape-ready-aura" r="16" />
                <circle class="shape-ready" r="11" />
              {:else if m === 'you'}
                <polygon class="shape-person" points="0,-13 13,0 0,13 -13,0" />
                <circle class="shape-person-core" r="2.8" />
              {:else if m === 'outside'}
                <polygon class="shape-outside" points="0,-13 13,0 0,13 -13,0" />
                <circle class="shape-outside-core" r="2.5" />
              {:else if m === 'failed'}
                <circle class="shape-failed" r="11" />
                <path class="shape-failed-x" d="M -3.8 -3.8 L 3.8 3.8 M 3.8 -3.8 L -3.8 3.8" />
              {:else if m === 'dropped'}
                <circle class="shape-dropped" r="10.5" />
              {:else}
                <circle class="shape-blocked" r="10.5" />
              {/if}

              {#if openable}
                <circle class="session-dot" cx="10" cy="-10" r="3" />
              {/if}

              <text class="node-id" y="26" text-anchor="middle">{item.id}</text>
              {#if item.node.title}
                <text class="node-title" y="39" text-anchor="middle">{shortTitle(item.node.title)}</text>
              {/if}
            </g>
          {/each}
        </g>
      </svg>
    {/if}
  </div>

  {#if selected}
    {@const selectedNeeds = needs.get(selected.id)}
    {@const selectedOutside = external(selected.id)}
    <div class="inspector" data-testid="constellation-inspector">
      <div class="ins-head">
        <NodeMark mark={mark(selected)} size={13} />
        <span class="ins-id">{selected.id}</span>
        <span class="ins-status">{MARK_WORDS[mark(selected)]}</span>
        {#if opens(selected)}
          <Button
            small class="ins-open"
            onclick={(e) => {
              const sid = sessionOf(selected);
              if (sid) onopen?.(sid, byPointer(e));
            }}
          >
            Open session
          </Button>
        {/if}
      </div>
      {#if selected.title}
        <p class="ins-title">{selected.title}</p>
      {/if}
      {#if selectedNeeds?.length}
        <p class="ins-meta"><strong>Needs:</strong> {selectedNeeds.join(', ')}</p>
      {/if}
      {#if selected.doneWhen}
        <p class="ins-meta"><strong>Done when:</strong> {selected.doneWhen}</p>
      {/if}
      {#if selectedOutside?.marks.length}
        <div class="ins-outside">
          {#each selectedOutside.marks as extMark (extMark.sourceKey)}
            <span class="ins-ext" data-testid="graph-external-mark" data-status={extMark.status}>
              <ItemMark status={extMark.status} size={12} />
              <span>{displayText(extMark.label)}: {displayText(statusWords(extMark.status))}</span>
            </span>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .constellation {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .toolbar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 2px;
    padding: var(--sp-1) var(--sp-2);
    border-bottom: 1px solid var(--border);
  }
  .zoom-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    height: 22px;
    padding: 0 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .zoom-btn:hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--fg);
  }
  .zoom-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .canvas {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: grid;
    place-items: start center;
    padding: var(--sp-2);
  }
  .map {
    display: block;
    overflow: visible;
  }
  .guides .arc,
  .guides .spine {
    fill: none;
    stroke: var(--border);
    stroke-width: 1;
    opacity: 0.35;
    pointer-events: none;
  }
  .edge {
    fill: none;
    stroke: var(--border-strong);
    stroke-width: 1.4;
    opacity: 0.65;
    transition: opacity 0.14s, stroke 0.14s, stroke-width 0.14s;
  }
  .edge.soft {
    stroke-dasharray: 4 4;
  }
  .edge.highlighted {
    stroke: var(--accent);
    stroke-width: 2;
    opacity: 1;
  }
  .edge.dimmed {
    opacity: 0.18;
  }
  .c-node {
    cursor: pointer;
    transition: opacity 0.14s;
  }
  .c-node:focus-visible {
    outline: none;
  }
  .c-node:focus-visible .hit {
    stroke: var(--accent);
    stroke-width: 1.5;
  }
  .c-node.dimmed {
    opacity: 0.35;
  }
  .hit {
    fill: transparent;
  }
  .select-ring {
    fill: none;
    stroke: var(--accent);
    stroke-width: 1.5;
    stroke-dasharray: 3 2;
  }
  .shape-passed {
    fill: var(--st-ok);
  }
  .shape-passed-check {
    fill: none;
    stroke: var(--accent-contrast);
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .shape-running {
    fill: var(--st-working);
  }
  .pulse-ring {
    fill: none;
    stroke: var(--st-working);
    stroke-width: 1.6;
    opacity: 0.55;
    transform-box: fill-box;
    transform-origin: center;
    animation: constellation-pulse 2.2s ease-in-out infinite;
  }
  @keyframes constellation-pulse {
    0%,
    100% {
      opacity: 0.25;
      transform: scale(0.92);
    }
    50% {
      opacity: 0.7;
      transform: scale(1.1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse-ring {
      animation: none;
      opacity: 0.5;
    }
  }
  .shape-ready-aura {
    fill: var(--accent-wash);
  }
  .shape-ready {
    fill: var(--surface-0);
    stroke: var(--accent);
    stroke-width: 2.2;
  }
  .shape-person {
    fill: var(--surface-3);
    stroke: var(--fg);
    stroke-width: 1.8;
  }
  .shape-person-core {
    fill: var(--fg);
  }
  .shape-outside {
    fill: var(--surface-2);
    stroke: var(--fg-muted);
    stroke-width: 1.6;
    stroke-dasharray: 3 2;
  }
  .shape-outside-core {
    fill: var(--fg-muted);
  }
  .shape-blocked {
    fill: var(--surface-1);
    stroke: var(--fg-subtle);
    stroke-width: 1.6;
  }
  .shape-dropped {
    fill: none;
    stroke: var(--fg-subtle);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
  }
  .shape-failed {
    fill: var(--st-error-wash);
    stroke: var(--st-error);
    stroke-width: 2;
  }
  .shape-failed-x {
    fill: none;
    stroke: var(--st-error);
    stroke-width: 1.8;
    stroke-linecap: round;
  }
  .session-dot {
    fill: var(--accent);
    stroke: var(--surface-1);
    stroke-width: 1.5;
  }
  .node-id {
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 500;
    fill: var(--fg);
    user-select: none;
  }
  .node-title {
    font-size: 10px;
    fill: var(--fg-muted);
    user-select: none;
  }
  .c-node[data-state='dropped'] .node-title {
    text-decoration: line-through;
  }
  .inspector {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 40%;
    overflow: auto;
    padding: var(--sp-2) var(--gutter);
    border-top: 1px solid var(--border);
    background: var(--card-bg);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .ins-head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .ins-id {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--fg);
  }
  .ins-status {
    color: var(--fg-subtle);
  }
  :global(.ui-btn.ins-open) {
    margin-left: auto;
  }
  .ins-title {
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .ins-meta {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .ins-meta strong {
    font-weight: 600;
    color: var(--fg);
  }
  .ins-outside {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: 2px;
  }
  .ins-ext {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--fg-subtle);
  }
</style>
