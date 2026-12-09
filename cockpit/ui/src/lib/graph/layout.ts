// Pure, deterministic 2D layered constellation layout for a repository's work graph.
//
// Ranks nodes by `node.layer` (computed by `parseGraph`), reduces edge crossings with a
// top-down / bottom-up barycenter sweep across parents and children, centers every layer
// horizontally, and emits smooth cubic Bézier path strings for every hard and soft edge.

import type { EdgeKind, Graph, GraphNode } from './parse';

export type WorkGraph = Graph;

export interface LayoutNode {
  node: GraphNode;
  id: string;
  layer: number;
  /** 0-based horizontal slot within its layer after crossing-minimization ordering. */
  index: number;
  x: number;
  y: number;
}

export interface LayoutEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  why: string;
  /** Cubic Bézier SVG path (`M ... C ...`). */
  path: string;
}

export interface GraphLayout {
  width: number;
  height: number;
  nodes: LayoutNode[];
  byId: ReadonlyMap<string, LayoutNode>;
  edges: LayoutEdge[];
  /** Y coordinates of each rendered layer, top to bottom. */
  layerYs: number[];
}

const PAD_X = 80;
const PAD_Y = 54;
const COL_GAP = 138;
const ROW_GAP = 104;
const MIN_WIDTH = 240;
const MIN_HEIGHT = 160;

const round = (n: number): number => Math.round(n * 10) / 10;

function barycenter(neighbors: readonly string[] | undefined, pos: ReadonlyMap<string, number>, fallback: number): number {
  if (!neighbors || neighbors.length === 0) return fallback;
  let sum = 0;
  let count = 0;
  for (const id of neighbors) {
    const p = pos.get(id);
    if (p !== undefined) {
      sum += p;
      count++;
    }
  }
  return count > 0 ? sum / count : fallback;
}

function recordLayerPositions(layer: readonly GraphNode[], pos: Map<string, number>): void {
  const half = (layer.length - 1) / 2;
  for (let i = 0; i < layer.length; i++) pos.set(layer[i].id, i - half);
}

function edgePath(a: LayoutNode, b: LayoutNode): string {
  const ax = round(a.x);
  const ay = round(a.y);
  const bx = round(b.x);
  const by = round(b.y);
  if (by > ay) {
    const dy = by - ay;
    // Gently bow long vertical edges that skip an intermediate layer directly above/below.
    if (b.layer - a.layer > 1 && Math.abs(ax - bx) < 1) {
      const bow = 36;
      const c1y = round(ay + dy * 0.35);
      const c2y = round(by - dy * 0.35);
      return `M ${ax} ${ay} C ${round(ax + bow)} ${c1y}, ${round(bx + bow)} ${c2y}, ${bx} ${by}`;
    }
    const c = round(Math.max(28, dy * 0.45));
    return `M ${ax} ${ay} C ${ax} ${round(ay + c)}, ${bx} ${round(by - c)}, ${bx} ${by}`;
  }
  if (by === ay) {
    const midX = round((ax + bx) / 2);
    const archY = round(ay - 34);
    return `M ${ax} ${ay} C ${midX} ${archY}, ${midX} ${archY}, ${bx} ${by}`;
  }
  const bow = 48;
  return `M ${ax} ${ay} C ${round(ax + bow)} ${ay}, ${round(bx + bow)} ${by}, ${bx} ${by}`;
}

/** Computes a deterministic layered 2D layout for `graph`. */
export function layoutGraph(graph: WorkGraph): GraphLayout {
  if (graph.nodes.length === 0) {
    return { width: 0, height: 0, nodes: [], byId: new Map(), edges: [], layerYs: [] };
  }

  const fileOrder = new Map<string, number>();
  const byLayer = new Map<number, GraphNode[]>();
  graph.nodes.forEach((node, idx) => {
    fileOrder.set(node.id, idx);
    const bucket = byLayer.get(node.layer);
    if (bucket) bucket.push(node);
    else byLayer.set(node.layer, [node]);
  });

  const layerRanks = [...byLayer.keys()].sort((a, b) => a - b);
  const layers: GraphNode[][] = layerRanks.map((rank) => [...byLayer.get(rank)!]);

  const nodeLayer = new Map<string, number>(graph.nodes.map((n) => [n.id, n.layer]));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const e of graph.edges) {
    const fromL = nodeLayer.get(e.from);
    const toL = nodeLayer.get(e.to);
    if (fromL === undefined || toL === undefined) continue;
    if (fromL < toL) {
      const p = parents.get(e.to);
      if (p) p.push(e.from);
      else parents.set(e.to, [e.from]);
      const c = children.get(e.from);
      if (c) c.push(e.to);
      else children.set(e.from, [e.to]);
    }
  }

  // Initial centered slots per layer.
  const pos = new Map<string, number>();
  for (const layer of layers) recordLayerPositions(layer, pos);

  const sortLayer = (layer: GraphNode[], neighbors: ReadonlyMap<string, string[]>) => {
    const scored = layer.map((node) => ({
      node,
      score: barycenter(neighbors.get(node.id), pos, pos.get(node.id) ?? 0),
      order: fileOrder.get(node.id) ?? 0,
    }));
    scored.sort((a, b) => a.score - b.score || a.order - b.order);
    for (let i = 0; i < scored.length; i++) layer[i] = scored[i].node;
    recordLayerPositions(layer, pos);
  };

  // Top-down pass across parents, bottom-up pass across children, final top-down pass.
  for (let i = 1; i < layers.length; i++) sortLayer(layers[i], parents);
  for (let i = layers.length - 2; i >= 0; i--) sortLayer(layers[i], children);
  for (let i = 1; i < layers.length; i++) sortLayer(layers[i], parents);

  const maxCols = Math.max(...layers.map((l) => l.length), 1);
  const width = Math.max(MIN_WIDTH, PAD_X * 2 + (maxCols - 1) * COL_GAP);
  const height = Math.max(MIN_HEIGHT, PAD_Y * 2 + (layers.length - 1) * ROW_GAP);

  const nodes: LayoutNode[] = [];
  const byId = new Map<string, LayoutNode>();
  const layerYs: number[] = [];

  layers.forEach((layer, row) => {
    const y = PAD_Y + row * ROW_GAP;
    layerYs.push(y);
    const startX = width / 2 - ((layer.length - 1) * COL_GAP) / 2;
    layer.forEach((node, index) => {
      const placed: LayoutNode = {
        node,
        id: node.id,
        layer: node.layer,
        index,
        x: round(startX + index * COL_GAP),
        y,
      };
      nodes.push(placed);
      byId.set(node.id, placed);
    });
  });

  const edges: LayoutEdge[] = [];
  for (const e of graph.edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) continue;
    edges.push({
      from: e.from,
      to: e.to,
      kind: e.kind,
      why: e.why,
      path: edgePath(a, b),
    });
  }

  return { width, height, nodes, byId, edges, layerYs };
}
