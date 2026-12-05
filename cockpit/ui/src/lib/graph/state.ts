// Node display states for the graph view (docs/design/graph-view-brief.md, "Node states shown").
// Pure: decided from the parsed file plus, optionally, failures observed outside it.
//
// How the file's statuses map onto what the view shows:
//   dropped                       -> dropped  (not one of the brief's six: work given up; a renderer may hide
//                                              it. Like workgraph.mjs, it no longer blocks its dependents.)
//   named in options.failed       -> failed   (the schema has no failed status. Failure is something seen
//                                              outside the file, e.g. CI or an agent run, so the caller
//                                              passes it in. It overrides the stored status.)
//   done                          -> passed
//   doing                         -> running  (whatever its deps: the file says the work is under way)
//   todo, a hard dep not passed   -> blocked  (a failed dep has not passed; a dropped one no longer counts)
//   todo task, hard deps passed   -> ready    (soft deps never block. workgraph.mjs's own "ready" also waits
//                                              for soft deps, so docs/work-graph.md may list such a node
//                                              as blocked.)
//   todo gate or decision,        -> waiting  (waits on a person: the owner's word or choice)
//     hard deps passed
//   todo external,                -> waiting  (waits on an outside event, not on a person: no agent can move
//     hard deps passed                         it either. A renderer tells the two apart by node kind.)
import type { Graph, GraphNode } from './parse';

export const DISPLAY_STATES = ['passed', 'running', 'ready', 'blocked', 'failed', 'waiting', 'dropped'] as const;
export type DisplayState = (typeof DISPLAY_STATES)[number];

export interface StateOptions {
  /** Ids of nodes seen to fail outside the file (CI, an agent run). Ids not in the graph are ignored. */
  failed?: Iterable<string>;
}

/** A dep counts as satisfied once it has passed or been dropped. */
const satisfies = (s: DisplayState) => s === 'passed' || s === 'dropped';

/** The state a node has on its own, before its deps are looked at; undefined for a todo node. */
function settled(n: GraphNode, failed: Set<string>): DisplayState | undefined {
  if (n.status === 'dropped') return 'dropped';
  if (failed.has(n.id)) return 'failed';
  if (n.status === 'done') return 'passed';
  if (n.status === 'doing') return 'running';
  return undefined;
}

export function allStates(graph: Graph, options: StateOptions = {}): Map<string, DisplayState> {
  const failed = new Set(options.failed ?? []);
  const own = new Map(graph.nodes.map((n) => [n.id, settled(n, failed)]));
  const hardUps = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (e.kind !== 'hard') continue;
    const list = hardUps.get(e.to);
    if (list) list.push(e.from);
    else hardUps.set(e.to, [e.from]);
  }

  const states = new Map<string, DisplayState>();
  for (const n of graph.nodes) {
    const s = own.get(n.id);
    if (s) {
      states.set(n.id, s);
      continue;
    }
    // A todo dep has no settled state, so it never satisfies.
    const open = (hardUps.get(n.id) ?? []).some((u) => {
      const us = own.get(u);
      return !us || !satisfies(us);
    });
    states.set(n.id, open ? 'blocked' : n.kind === 'task' ? 'ready' : 'waiting');
  }
  return states;
}

export function nodeState(graph: Graph, id: string, options: StateOptions = {}): DisplayState {
  const s = allStates(graph, options).get(id);
  if (!s) throw new Error(`unknown node "${id}"`);
  return s;
}
