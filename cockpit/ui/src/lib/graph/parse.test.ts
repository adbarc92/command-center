import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphParseError, parseGraph, type Graph } from './parse';

// A trimmed copy of this repository's own docs/work-graph.json (17 nodes, deps pruned to that set).
const fixtureText = readFileSync(resolve(process.cwd(), 'src/lib/graph/fixture.work-graph.json'), 'utf8');
// The live graph file itself: the graph format is the work-graph.json schema (decision 0001).
const liveText = readFileSync(resolve(process.cwd(), '../../docs/work-graph.json'), 'utf8');

const node = (g: Graph, id: string) => g.nodes.find((n) => n.id === id)!;
const edgesInto = (g: Graph, id: string) =>
  g.edges.filter((e) => e.to === id).map((e) => `${e.from}:${e.kind}`).sort();

function parseError(text: string): GraphParseError {
  try {
    parseGraph(text);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphParseError);
    return e as GraphParseError;
  }
  throw new Error('expected parseGraph to throw');
}

const graphOf = (nodes: unknown[]) => JSON.stringify({ repo: 'r', nodes });
const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, kind: 'task', status: 'todo', ...extra });

describe('parseGraph', () => {
  it('reads the sample graph derived from this repository', () => {
    const g = parseGraph(fixtureText);
    expect(g.repo).toBe('vantage');
    expect(g.roadmap).toBe('docs/ROADMAP.md');
    expect(g.updated).toBe('2026-12-05');
    expect(g.nodes).toHaveLength(17);
    expect(node(g, 'O11a')).toMatchObject({
      title: 'Graph view: parser and node-state rules for docs/work-graph.json',
      kind: 'task',
      status: 'todo',
      source: 'ROADMAP.md#O11',
      size: 'M',
      undo: 'cheap',
      writes: ['cockpit/ui/src/lib/graph/parse*', 'cockpit/ui/src/lib/graph/state*'],
    });
    expect(node(g, 'O11a').doneWhen).toContain('docs/work-graph.json');
    expect(node(g, 'O11a').open).toHaveLength(1);
    expect(node(g, 'G-O7').kind).toBe('gate');
    expect(node(g, 'S3-conn').kind).toBe('external');
    expect(node(g, 'O7').branch).toBe('feat/conversation-view');
  });

  it('turns deps into edges from the dependency to the dependent, hard or soft', () => {
    const g = parseGraph(fixtureText);
    expect(edgesInto(g, 'O11b')).toEqual(['C8:soft', 'O11a:hard', 'O7:soft']);
    expect(edgesInto(g, 'O1')).toEqual([]);
    const why = g.edges.find((e) => e.from === 'PR104' && e.to === 'O11a')!.why;
    expect(why).toContain('decision 0001');
  });

  it('treats a dep without "hard" as hard, as the schema does', () => {
    const g = parseGraph(graphOf([task('a'), task('b', { deps: [{ on: 'a', why: 'x' }] })]));
    expect(g.edges).toEqual([{ from: 'a', to: 'b', kind: 'hard', why: 'x' }]);
  });

  it('gives each node a layer: the longest chain of deps, hard or soft, above it', () => {
    const g = parseGraph(fixtureText);
    const layer = (id: string) => node(g, id).layer;
    expect([layer('O1'), layer('PR104'), layer('G-O7')]).toEqual([0, 0, 0]);
    expect(layer('O11a')).toBe(1);
    expect(layer('O7')).toBe(1);
    expect(layer('C8')).toBe(2); // soft dep on O7
    expect(layer('O11b')).toBe(3); // soft dep on C8
    expect(layer('O11c')).toBe(4);
    expect(layer('O11-trial')).toBe(5);
  });

  it('reads the live docs/work-graph.json of this repository', () => {
    const g = parseGraph(liveText);
    expect(g.nodes.length).toBeGreaterThan(0);
    const ids = new Set(g.nodes.map((n) => n.id));
    expect(ids.size).toBe(g.nodes.length);
    for (const e of g.edges) expect(ids.has(e.from) && ids.has(e.to)).toBe(true);
  });

  it('defaults absent optional fields', () => {
    const g = parseGraph(graphOf([{ id: 'a', kind: 'gate', status: 'todo' }]));
    expect(g.repo).toBe('r');
    expect(g.roadmap).toBe('');
    expect(node(g, 'a')).toMatchObject({ title: '', open: [], writes: [], doneWhen: '', layer: 0 });
    expect(node(g, 'a').issue).toBeUndefined();
    expect(node(g, 'a').session).toBeUndefined();
  });

  it('reads the session a node names, and a blank one as none', () => {
    const g = parseGraph(graphOf([task('a', { session: ' 0f3c-77 ' }), task('b', { session: '  ' }), task('c', { session: null })]));
    expect(g.nodes.map((n) => n.session)).toEqual(['0f3c-77', undefined, undefined]);
  });

  it('tolerates a cycle made only of soft deps', () => {
    const g = parseGraph(
      graphOf([task('a', { deps: [{ on: 'b', hard: false }] }), task('b', { deps: [{ on: 'a', hard: false }] })]),
    );
    expect(g.nodes).toHaveLength(2);
  });

  it('in a cycle of hard and soft deps, drops the soft one, in whatever order the file lists them', () => {
    const b = task('b', { deps: [{ on: 'a', hard: false }] });
    const a = task('a', { deps: [{ on: 'b', why: 'x' }] });
    for (const order of [[b, a], [a, b]]) {
      const g = parseGraph(graphOf(order));
      expect([node(g, 'b').layer, node(g, 'a').layer]).toEqual([0, 1]);
    }
  });

  describe('rejects malformed input with a clear error', () => {
    it.each([
      ['not JSON', '{nodes:', /not valid JSON/],
      ['not an object', '[]', /must be a JSON object/],
      ['no nodes', '{"repo":"r"}', /"nodes" must be an array/],
      ['a node that is not an object', graphOf(['x']), /node 1 .*must be an object/],
      ['a node without an id', graphOf([{ kind: 'task', status: 'todo' }]), /node 1 .*"id"/],
      ['a duplicate id', graphOf([task('a'), task('a')]), /duplicate node id "a"/],
      ['an unknown kind', graphOf([task('a', { kind: 'chore' })]), /node "a".*kind "chore".*task\|decision\|gate\|external/],
      ['an unknown status', graphOf([task('a', { status: 'failed' })]), /node "a".*status "failed".*todo\|doing\|done\|dropped/],
      ['deps that are not a list', graphOf([task('a', { deps: 'b' })]), /node "a".*"deps" must be an array/],
      ['a dep without "on"', graphOf([task('a', { deps: [{ why: 'x' }] })]), /node "a".*dep 1.*"on"/],
      ['a dep on an unknown node', graphOf([task('a', { deps: [{ on: 'zz' }] })]), /node "a" depends on unknown node "zz"/],
      ['a non-string title', graphOf([task('a', { title: 3 })]), /node "a".*"title" must be a string/],
      ['a non-list "open"', graphOf([task('a', { open: 'x' })]), /node "a".*"open" must be an array of strings/],
      ['a non-string session', graphOf([task('a', { session: 7 })]), /node "a".*"session" must be a string/],
    ])('%s', (_label, text, message) => {
      expect(parseError(text).message).toMatch(message);
    });

    it('names the hard-dep cycle', () => {
      const text = graphOf([
        task('a', { deps: [{ on: 'c' }] }),
        task('b', { deps: [{ on: 'a' }] }),
        task('c', { deps: [{ on: 'b' }] }),
      ]);
      const err = parseError(text);
      expect(err.message).toMatch(/hard-dep cycle: a -> c -> b -> a/);
      expect(err.nodeId).toBe('a');
    });

    it('carries the offending node id', () => {
      expect(parseError(graphOf([task('a', { kind: 'chore' })])).nodeId).toBe('a');
    });
  });
});
