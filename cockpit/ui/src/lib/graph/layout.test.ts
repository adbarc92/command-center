import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { layoutGraph } from './layout';
import { parseGraph } from './parse';

const make = (nodes: object[]) => parseGraph(JSON.stringify({ repo: 'demo', nodes }));

describe('layoutGraph', () => {
  it('handles an empty graph', () => {
    const layout = layoutGraph(make([]));
    expect(layout.width).toBe(0);
    expect(layout.height).toBe(0);
    expect(layout.nodes).toEqual([]);
    expect(layout.edges).toEqual([]);
    expect(layout.byId.size).toBe(0);
  });

  it('centers a single node with no edges', () => {
    const layout = layoutGraph(make([{ id: 'A', title: 'Only node', kind: 'task', status: 'todo' }]));
    expect(layout.nodes).toHaveLength(1);
    expect(layout.edges).toEqual([]);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);
    const a = layout.byId.get('A')!;
    expect(a.x).toBe(layout.width / 2);
    expect(a.layer).toBe(0);
  });

  it('lays out a diamond DAG symmetrically with cubic Bezier edges', () => {
    const g = make([
      { id: 'A', title: 'Root', kind: 'task', status: 'done' },
      { id: 'B', title: 'Left branch', kind: 'task', status: 'doing', deps: [{ on: 'A' }] },
      { id: 'C', title: 'Right branch', kind: 'task', status: 'todo', deps: [{ on: 'A' }] },
      { id: 'D', title: 'Join', kind: 'gate', status: 'todo', deps: [{ on: 'B' }, { on: 'C' }] },
    ]);
    const layout = layoutGraph(g);
    const a = layout.byId.get('A')!;
    const b = layout.byId.get('B')!;
    const c = layout.byId.get('C')!;
    const d = layout.byId.get('D')!;

    expect(a.y).toBeLessThan(b.y);
    expect(b.y).toBe(c.y);
    expect(c.y).toBeLessThan(d.y);
    expect(a.x).toBe(d.x);
    expect(b.x).toBeLessThan(a.x);
    expect(c.x).toBeGreaterThan(a.x);
    expect(a.x - b.x).toBeCloseTo(c.x - a.x, 5);
    expect(layout.edges).toHaveLength(4);
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M [\d.-]+ [\d.-]+ C [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+$/);
    }
  });

  it('uses barycenter ordering across parents to untangle edge crossings', () => {
    const g = make([
      { id: 'L0', title: 'Left root', kind: 'task', status: 'done' },
      { id: 'R0', title: 'Right root', kind: 'task', status: 'done' },
      // File order is deliberately reversed relative to parents.
      { id: 'R1', title: 'Child of right', kind: 'task', status: 'todo', deps: [{ on: 'R0' }] },
      { id: 'L1', title: 'Child of left', kind: 'task', status: 'todo', deps: [{ on: 'L0' }] },
    ]);
    const layout = layoutGraph(g);
    const l0 = layout.byId.get('L0')!;
    const r0 = layout.byId.get('R0')!;
    const l1 = layout.byId.get('L1')!;
    const r1 = layout.byId.get('R1')!;

    expect(l0.x).toBeLessThan(r0.x);
    expect(l1.x).toBeLessThan(r1.x);
    expect(l1.index).toBe(0);
    expect(r1.index).toBe(1);
  });

  it('distinguishes hard and soft edges including same-layer soft preferences', () => {
    const g = make([
      { id: 'A', title: 'First', kind: 'task', status: 'done', deps: [{ on: 'B', hard: false }] },
      { id: 'B', title: 'Second', kind: 'task', status: 'doing', deps: [{ on: 'A', hard: false }] },
      { id: 'C', title: 'Third', kind: 'task', status: 'todo', deps: [{ on: 'A', hard: true }, { on: 'B', hard: false }] },
    ]);
    const layout = layoutGraph(g);
    const hard = layout.edges.filter((e) => e.kind === 'hard');
    const soft = layout.edges.filter((e) => e.kind === 'soft');
    expect(hard).toHaveLength(1);
    expect(soft).toHaveLength(3);
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M .+ C .+/);
    }
  });

  it('lays out the real fixture.work-graph.json deterministically without overlapping nodes', () => {
    const text = readFileSync(resolve(process.cwd(), 'src/lib/graph/fixture.work-graph.json'), 'utf8');
    const g = parseGraph(text);
    const first = layoutGraph(g);
    const second = layoutGraph(g);

    expect(first.nodes).toHaveLength(g.nodes.length);
    expect(first.edges).toHaveLength(g.edges.length);
    expect(first.nodes.map((n) => [n.id, n.x, n.y])).toEqual(second.nodes.map((n) => [n.id, n.x, n.y]));

    const coords = new Set(first.nodes.map((n) => `${n.x},${n.y}`));
    expect(coords.size).toBe(first.nodes.length);
    for (const n of first.nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(n.x).toBeGreaterThan(0);
      expect(n.x).toBeLessThan(first.width);
      expect(n.y).toBeGreaterThan(0);
      expect(n.y).toBeLessThan(first.height);
    }
    for (const edge of first.edges) {
      expect(edge.path).toMatch(/^M .+ C .+/);
    }
  });
});
