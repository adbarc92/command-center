import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseGraph } from './parse';
import { DISPLAY_STATES, allStates, nodeState } from './state';

const fixtureText = readFileSync(resolve(process.cwd(), 'src/lib/graph/fixture.work-graph.json'), 'utf8');
const liveText = readFileSync(resolve(process.cwd(), '../../docs/work-graph.json'), 'utf8');

const sample = parseGraph(fixtureText);
const graphOf = (nodes: unknown[]) => parseGraph(JSON.stringify({ nodes }));
const n = (id: string, kind: string, status: string, deps: unknown[] = []) => ({ id, kind, status, deps });

describe('node display states on the sample graph', () => {
  const states = allStates(sample);
  const pick = (...ids: string[]) => ids.map((id) => states.get(id));

  it('done is passed, whatever the kind', () => {
    expect(pick('O1', 'PR104')).toEqual(['passed', 'passed']);
  });

  it('doing is running, even while a hard dep is still open', () => {
    // O7 is in flight on a branch although its merge gate G-O7 is still open.
    expect(pick('O7', 'C8')).toEqual(['running', 'running']);
  });

  it('a task is ready when every hard dep has passed', () => {
    expect(states.get('O11a')).toBe('ready');
  });

  it('soft deps do not block: a task whose open deps are all soft is ready', () => {
    // O4a has only soft deps (O2b, C8), both open. workgraph.mjs would list it as blocked.
    expect(states.get('O4a')).toBe('ready');
  });

  it('a task with an open hard dep is blocked', () => {
    expect(pick('O2a', 'O11b', 'O11c', 'S3')).toEqual(['blocked', 'blocked', 'blocked', 'blocked']);
  });

  it('a gate or decision whose hard deps have passed waits on a person', () => {
    expect(pick('G-O7', 'O2-build', 'G-S3', 'O8-q')).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);
  });

  it('a gate or decision with an open hard dep is blocked, not yet waiting', () => {
    expect(pick('O2b', 'O11-trial')).toEqual(['blocked', 'blocked']);
  });

  it('an external node with nothing open above it is waiting (on an outside event)', () => {
    expect(states.get('S3-conn')).toBe('waiting');
  });

  it('covers every node', () => {
    expect(states.size).toBe(sample.nodes.length);
  });
});

describe('failed', () => {
  it('comes from outside the file and overrides the stored status', () => {
    const states = allStates(sample, { failed: ['C8', 'O1'] });
    expect(states.get('C8')).toBe('failed');
    expect(states.get('O1')).toBe('failed');
    expect(states.get('O7')).toBe('running');
  });

  it('a failed dep has not passed, so it blocks', () => {
    const g = graphOf([n('a', 'task', 'done'), n('b', 'task', 'todo', [{ on: 'a', why: 'x' }])]);
    expect(nodeState(g, 'b')).toBe('ready');
    expect(nodeState(g, 'b', { failed: new Set(['a']) })).toBe('blocked');
  });

  it('ignores ids that are not in the graph', () => {
    expect(() => allStates(sample, { failed: ['nope'] })).not.toThrow();
  });
});

describe('dropped', () => {
  const g = graphOf([n('a', 'task', 'dropped'), n('b', 'task', 'todo', [{ on: 'a', why: 'x' }])]);

  it('is its own state, which a renderer may hide', () => {
    expect(nodeState(g, 'a')).toBe('dropped');
    expect(nodeState(g, 'a', { failed: ['a'] })).toBe('dropped');
  });

  it('no longer blocks its dependents, as in workgraph.mjs', () => {
    expect(nodeState(g, 'b')).toBe('ready');
  });
});

describe('nodeState', () => {
  it('agrees with allStates', () => {
    const states = allStates(sample);
    for (const node of sample.nodes) expect(nodeState(sample, node.id)).toBe(states.get(node.id));
  });

  it('throws on an unknown id', () => {
    expect(() => nodeState(sample, 'nope')).toThrow(/unknown node "nope"/);
  });
});

it('gives every node of the live docs/work-graph.json a known state', () => {
  const live = parseGraph(liveText);
  const states = allStates(live);
  expect(states.size).toBe(live.nodes.length);
  for (const s of states.values()) expect(DISPLAY_STATES).toContain(s);
});
