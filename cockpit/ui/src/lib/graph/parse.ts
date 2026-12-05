// Parser for a repository's work graph file, docs/work-graph.json (decision 0001: the graph file format
// is the work-graph schema that the work-graph skill's workgraph.mjs writes and checks).
// Pure: text in, Graph out, or a GraphParseError that names what is wrong and where.
//
// It checks what a reader needs: shape, ids, kinds, statuses, that every dep names a node, and no
// hard-dep cycle. Authoring rules (done_when, verify, source, undo) are workgraph.mjs's job, not a viewer's.

export const NODE_KINDS = ['task', 'decision', 'gate', 'external'] as const;
export const NODE_STATUSES = ['todo', 'doing', 'done', 'dropped'] as const;

export type NodeKind = (typeof NODE_KINDS)[number];
export type NodeStatus = (typeof NODE_STATUSES)[number];
/** hard: the dependent cannot start before it (the schema's default). soft: preferred order only. */
export type EdgeKind = 'hard' | 'soft';

export interface GraphNode {
  id: string;
  title: string;
  kind: NodeKind;
  /** The status stored in the file. The display state comes from state.ts. */
  status: NodeStatus;
  source: string;
  doneWhen: string;
  verify: string;
  /** Open questions on the node. */
  open: string[];
  writes: string[];
  size?: string;
  undo?: string;
  issue?: number;
  branch?: string;
  /** Longest chain of deps (hard or soft) above the node: 0 for a node with no deps. For layered layout. */
  layer: number;
}

/** A dependency, pointing the way work flows: from the node depended on to the node that needs it. */
export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  why: string;
}

export interface Graph {
  repo: string;
  roadmap: string;
  builtFrom: string;
  updated: string;
  /** In file order. */
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export class GraphParseError extends Error {
  readonly nodeId?: string;
  constructor(message: string, nodeId?: string) {
    super(message);
    this.name = 'GraphParseError';
    this.nodeId = nodeId;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function optString(o: Obj, key: string, where: string, nodeId?: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new GraphParseError(`${where}: "${key}" must be a string`, nodeId);
  return v;
}

function optStrings(o: Obj, key: string, where: string, nodeId: string): string[] {
  const v = o[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
    throw new GraphParseError(`${where}: "${key}" must be an array of strings`, nodeId);
  }
  return [...v];
}

export function parseGraph(text: string): Graph {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new GraphParseError(`work graph is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(data)) throw new GraphParseError('work graph must be a JSON object with a "nodes" array');
  if (!Array.isArray(data.nodes)) throw new GraphParseError('work graph: "nodes" must be an array');

  const nodes: GraphNode[] = [];
  const rawDeps: { id: string; deps: Obj[] }[] = [];
  const ids = new Set<string>();

  data.nodes.forEach((raw, i) => {
    const at = `node ${i + 1}`;
    if (!isObj(raw)) throw new GraphParseError(`${at} in "nodes" must be an object`);
    const id = raw.id;
    if (typeof id !== 'string' || id.trim() === '') throw new GraphParseError(`${at} has no "id" (a non-empty string)`);
    if (ids.has(id)) throw new GraphParseError(`duplicate node id "${id}"`, id);
    ids.add(id);
    const where = `node "${id}"`;

    if (!NODE_KINDS.includes(raw.kind as NodeKind)) {
      throw new GraphParseError(`${where}: kind "${String(raw.kind)}" is not one of ${NODE_KINDS.join('|')}`, id);
    }
    if (!NODE_STATUSES.includes(raw.status as NodeStatus)) {
      throw new GraphParseError(`${where}: status "${String(raw.status)}" is not one of ${NODE_STATUSES.join('|')}`, id);
    }
    const deps = raw.deps ?? [];
    if (!Array.isArray(deps)) throw new GraphParseError(`${where}: "deps" must be an array`, id);
    deps.forEach((d, j) => {
      if (!isObj(d) || typeof d.on !== 'string') {
        throw new GraphParseError(`${where}: dep ${j + 1} must be an object with "on" naming a node`, id);
      }
    });
    rawDeps.push({ id, deps: deps as Obj[] });

    const issue = raw.issue;
    if (issue !== undefined && issue !== null && typeof issue !== 'number') {
      throw new GraphParseError(`${where}: "issue" must be a number`, id);
    }
    nodes.push({
      id,
      title: optString(raw, 'title', where, id) ?? '',
      kind: raw.kind as NodeKind,
      status: raw.status as NodeStatus,
      source: optString(raw, 'source', where, id) ?? '',
      doneWhen: optString(raw, 'done_when', where, id) ?? '',
      verify: optString(raw, 'verify', where, id) ?? '',
      open: optStrings(raw, 'open', where, id),
      writes: optStrings(raw, 'writes', where, id),
      size: optString(raw, 'size', where, id),
      undo: optString(raw, 'undo', where, id),
      issue: typeof issue === 'number' ? issue : undefined,
      branch: optString(raw, 'branch', where, id),
      layer: 0,
    });
  });

  const edges: GraphEdge[] = [];
  for (const { id, deps } of rawDeps) {
    for (const d of deps) {
      const on = d.on as string;
      if (!ids.has(on)) throw new GraphParseError(`node "${id}" depends on unknown node "${on}"`, id);
      const why = optString(d, 'why', `node "${id}": dep on "${on}"`, id) ?? '';
      // The schema's rule: a dep is hard unless it says "hard": false.
      edges.push({ from: on, to: id, kind: d.hard === false ? 'soft' : 'hard', why });
    }
  }

  rejectHardCycles(nodes, edges);
  assignLayers(nodes, edges);

  return {
    repo: optString(data, 'repo', 'work graph') ?? '',
    roadmap: optString(data, 'roadmap', 'work graph') ?? '',
    builtFrom: optString(data, 'built_from', 'work graph') ?? '',
    updated: optString(data, 'updated', 'work graph') ?? '',
    nodes,
    edges,
  };
}

function upstream(edges: GraphEdge[], only?: EdgeKind): Map<string, string[]> {
  const ups = new Map<string, string[]>();
  for (const e of edges) {
    if (only && e.kind !== only) continue;
    const list = ups.get(e.to);
    if (list) list.push(e.from);
    else ups.set(e.to, [e.from]);
  }
  return ups;
}

// A hard-dep cycle means nothing in it can ever start: the file is broken, so refuse it.
// Soft cycles are only conflicting preferences; workgraph.mjs allows them, and so does this.
function rejectHardCycles(nodes: GraphNode[], edges: GraphEdge[]): void {
  const ups = upstream(edges, 'hard');
  const state = new Map<string, 1 | 2>(); // 1 = on the stack, 2 = finished
  const stack: string[] = [];
  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    for (const u of ups.get(id) ?? []) {
      if (state.get(u) === 1) {
        const cycle = stack.slice(stack.indexOf(u));
        throw new GraphParseError(`hard-dep cycle: ${[...cycle, cycle[0]].join(' -> ')}`, cycle[0]);
      }
      if (!state.has(u)) visit(u);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const n of nodes) if (!state.has(n.id)) visit(n.id);
}

function assignLayers(nodes: GraphNode[], edges: GraphEdge[]): void {
  const ups = upstream(edges);
  const layer = new Map<string, number>();
  const onPath = new Set<string>();
  const layerOf = (id: string): number => {
    const known = layer.get(id);
    if (known !== undefined) return known;
    if (onPath.has(id)) return -1; // a soft cycle: ignore the edge that closes it
    onPath.add(id);
    let l = 0;
    for (const u of ups.get(id) ?? []) l = Math.max(l, layerOf(u) + 1);
    onPath.delete(id);
    layer.set(id, l);
    return l;
  };
  for (const n of nodes) n.layer = layerOf(n.id);
}
