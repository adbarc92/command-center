import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryConfig, settle } from '../sessions/testkit';
import type { WorkGraphFile } from '../sessions/types';
import GraphPane from './GraphPane.svelte';
import { GRAPH_DEFAULT, GRAPH_MAX, GraphPaneLayout, WorkGraphView } from './pane.svelte';

afterEach(cleanup);

const fixture = readFileSync(resolve(process.cwd(), 'src/lib/graph/fixture.work-graph.json'), 'utf8');
const PATH = 'C:/work/alpha/docs/work-graph.json';

const graph = (nodes: object[]) => JSON.stringify({ repo: 'alpha', nodes });
const A_TODO = graph([
  { id: 'A', title: 'Build the parser', kind: 'task', status: 'done' },
  { id: 'B', title: 'Show the pane', kind: 'task', status: 'todo', deps: [{ on: 'A' }] },
  { id: 'G', title: 'Owner signs off', kind: 'gate', status: 'todo', deps: [{ on: 'B' }] },
]);
const B_DOING = A_TODO.replace('"status":"todo","deps":[{"on":"A"}]', '"status":"doing","deps":[{"on":"A"}]');

/** A disk with one file on it, which the test edits; it records every read and never writes. */
function disk(text: string | null) {
  const d = {
    text,
    reads: [] as string[],
    read: async (folder: string): Promise<WorkGraphFile | null> => {
      d.reads.push(folder);
      if (folder !== 'C:/work/alpha') return null;
      if (d.text === null) throw new Error('access denied');
      return { path: PATH, text: d.text };
    },
  };
  return d;
}

function mount(view: WorkGraphView, open = true, canOpen?: (id: string) => boolean) {
  const toggles: boolean[] = [];
  const opened: [string, boolean][] = [];
  render(GraphPane, {
    props: { view, open, ontoggle: (o: boolean) => void toggles.push(o), onopen: (id: string, pointer: boolean) => void opened.push([id, pointer]), canOpen },
  });
  return { toggles, opened };
}

const states = () =>
  Object.fromEntries(screen.getAllByTestId('graph-node').map((li) => [li.dataset.nodeId, li.querySelector<HTMLElement>('[data-mark]')!.dataset.mark]));

describe('WorkGraphView', () => {
  it('reads a changed file and sees the change', async () => {
    const d = disk(A_TODO);
    const view = new WorkGraphView(d.read);
    await view.load('C:/work/alpha');
    expect(view.states.get('B')).toBe('ready');
    d.text = B_DOING;
    await view.reload();
    expect(view.states.get('B')).toBe('running');
    expect(view.file?.path).toBe(PATH);
    expect(d.reads).toEqual(['C:/work/alpha', 'C:/work/alpha']);
  });

  it('reads the sample graph, decision 0001', async () => {
    const view = new WorkGraphView(async () => ({ path: PATH, text: fixture }));
    await view.load('C:/work/alpha');
    expect(view.error).toBeNull();
    expect(view.graph?.repo).toBe('vantage');
    expect(view.states.size).toBe(view.graph?.nodes.length);
  });

  it('says why a file cannot be read or understood, and has nothing for a folder without one', async () => {
    const d = disk(null);
    const view = new WorkGraphView(d.read);
    await view.load('C:/work/alpha');
    expect(view.error).toBe('Could not read the work graph: access denied');
    d.text = '{"nodes": [{"id": "A"}]}';
    await view.reload();
    expect(view.error).toMatch(/^The work graph could not be read: node "A": kind/);
    expect(view.graph).toBeNull();
    await view.load('C:/work/beta');
    expect([view.error, view.graph, view.file]).toEqual([null, null, null]);
  });

  it('drops a read that a later one overtakes', async () => {
    let release: (f: WorkGraphFile) => void = () => {};
    const view = new WorkGraphView((folder) =>
      folder === 'slow' ? new Promise((r) => (release = r)) : Promise.resolve({ path: PATH, text: A_TODO }),
    );
    const slow = view.load('slow');
    await view.load('fast');
    release({ path: 'slow', text: B_DOING });
    await slow;
    expect([view.folder, view.file?.path, view.states.get('B')]).toEqual(['fast', PATH, 'ready']);
  });

  it("shows no other folder's graph while one is read, but keeps the graph it reloads", async () => {
    let release: (f: WorkGraphFile | null) => void = () => {};
    const view = new WorkGraphView((folder) =>
      folder === 'C:/work/beta' ? new Promise((r) => (release = r)) : Promise.resolve({ path: PATH, text: A_TODO }),
    );
    await view.load('C:/work/alpha');
    mount(view);
    const reload = view.reload();
    expect(view.graph?.repo).toBe('alpha');
    await reload;

    const beta = view.load('C:/work/beta');
    expect([view.graph, view.file, view.states.size, view.loading]).toEqual([null, null, 0, true]);
    await settle();
    expect(screen.queryAllByTestId('graph-node')).toEqual([]);
    expect(screen.getByTestId('graph-empty').textContent).toBe('Reading the work graph…');
    release(null);
    await beta;
  });
});

describe('GraphPane', () => {
  it('shows the nodes by layer with their states, and what the marks mean', async () => {
    const view = new WorkGraphView(disk(A_TODO).read);
    await view.load('C:/work/alpha');
    mount(view);
    expect(screen.getByRole('complementary', { name: 'Work graph' }).textContent).toContain('Graph alpha');
    expect(screen.getAllByRole('list').filter((l) => l.getAttribute('aria-label')?.startsWith('Layer')).length).toBe(3);
    expect(states()).toEqual({ A: 'passed', B: 'ready', G: 'blocked' });
    expect(screen.getAllByTestId('graph-node')[1].querySelector('button')!.title).toBe('B: Show the pane\nReady\nNeeds A');
    const legend = screen.getByRole('list', { name: 'What the marks mean' });
    expect([...legend.querySelectorAll('li')].map((li) => [li.querySelector<HTMLElement>('[data-mark]')!.dataset.mark, li.lastChild?.textContent])).toEqual([
      ['passed', 'Passed'],
      ['ready', 'Ready'],
      ['blocked', 'Blocked'],
    ]);
  });

  it('shows an edit to the file after a reload', async () => {
    const d = disk(A_TODO);
    const view = new WorkGraphView(d.read);
    await view.load('C:/work/alpha');
    mount(view);
    d.text = B_DOING;
    await settle();
    expect(states().B).toBe('ready'); // not until it is read again
    await fireEvent.click(screen.getByRole('button', { name: 'Reload the work graph' }));
    await waitFor(() => expect(states().B).toBe('running'));
    expect(states().G).toBe('blocked');
  });

  it('folds to a strip of node states, and opens again', async () => {
    const view = new WorkGraphView(disk(A_TODO).read);
    await view.load('C:/work/alpha');
    const open = mount(view);
    await fireEvent.click(screen.getByRole('button', { name: 'Fold the work graph' }));
    expect(open.toggles).toEqual([false]);
    cleanup();
    const folded = mount(view, false);
    expect(screen.getByRole('list', { name: 'Node states' })).toBeTruthy();
    expect(states()).toEqual({ A: 'passed', B: 'ready', G: 'blocked' });
    expect(screen.queryByRole('button', { name: 'Reload the work graph' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Open the work graph' }));
    expect(folded.toggles).toEqual([true]);
  });

  it('opens the session a node names, by mouse or keyboard, and nothing for a node without one', async () => {
    const withSession = A_TODO.replace('"title":"Show the pane"', '"title":"Show the pane","session":"sess-b"');
    const view = new WorkGraphView(disk(withSession).read);
    await view.load('C:/work/alpha');
    const { opened } = mount(view);
    const a = screen.getByRole('button', { name: /A Build the parser/ });
    const b = screen.getByRole('button', { name: /B Show the pane/ });
    expect(b.title).toBe('B: Show the pane\nReady\nNeeds A\nOpens session sess-b');
    expect([a.getAttribute('aria-disabled'), b.getAttribute('aria-disabled')]).toEqual(['true', null]);

    await fireEvent.click(a, { detail: 1 });
    expect(opened).toEqual([]);
    await fireEvent.click(b, { detail: 1 });
    // A focused button is pressed with Enter or Space: a click without a pointer.
    b.focus();
    expect(document.activeElement).toBe(b);
    await fireEvent.click(b, { detail: 0 });
    expect(opened).toEqual([
      ['sess-b', true],
      ['sess-b', false],
    ]);
  });

  it('opens nothing for a node naming a session the app cannot open, and does not offer to', async () => {
    const withSession = A_TODO.replace('"title":"Show the pane"', '"title":"Show the pane","session":"nobody"');
    const view = new WorkGraphView(disk(withSession).read);
    await view.load('C:/work/alpha');
    const { opened } = mount(view, true, () => false);
    const b = screen.getByRole('button', { name: /B Show the pane/ });
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.title).toBe('B: Show the pane\nReady\nNeeds A');
    await fireEvent.click(b, { detail: 1 });
    expect(opened).toEqual([]);
  });

  it('says what is missing', async () => {
    const view = new WorkGraphView(disk(A_TODO).read);
    mount(view);
    expect(screen.getByTestId('graph-empty').textContent).toBe('Open a session to see the work graph of its repository.');
    await view.load('C:/work/beta');
    await settle();
    expect(screen.getByTestId('graph-empty').textContent).toBe('This repository has no docs/work-graph.json.');
  });
});

describe('GraphPaneLayout', () => {
  it('is open at its default width at first, and keeps what is chosen in the config', async () => {
    const config = memoryConfig({ ui: { other: { keep: true } } });
    await config.store.load();
    const layout = new GraphPaneLayout(config.store);
    expect([layout.open, layout.width]).toEqual([true, GRAPH_DEFAULT]);
    layout.setWidth(5000);
    layout.setOpen(false);
    expect([layout.open, layout.width]).toEqual([false, GRAPH_MAX]);
    await settle();
    expect(config.saved().ui).toEqual({ other: { keep: true }, graph: { open: false, width: GRAPH_MAX } });
  });
});

describe('GraphPane: external sources (O5)', () => {
  it('shows a source’s mark beside the node’s own state, and opens its linked session when the node names none', async () => {
    const view = new WorkGraphView(disk(A_TODO).read);
    await view.load('C:/work/alpha');
    const opened: [string, boolean][] = [];
    render(GraphPane, {
      props: {
        view,
        open: true,
        ontoggle: () => {},
        onopen: (id: string, pointer: boolean) => void opened.push([id, pointer]),
        external: (id: string) =>
          id === 'B'
            ? { marks: [{ sourceKey: 'k1', label: 'Runs', status: 'waiting' }], tip: 'Runs: waiting · Show the pane', session: { source: 'claude-code', id: 's9' } }
            : undefined,
      },
    });
    await settle();
    const b = screen.getAllByTestId('graph-node').find((li) => li.dataset.nodeId === 'B')!;
    expect(b.querySelector('[data-mark]')!.getAttribute('data-mark')).toBe(states().B);
    expect(b.querySelector<HTMLElement>('[data-testid="graph-external-mark"]')!.dataset.status).toBe('waiting');
    expect(b.querySelector('button')!.title).toMatch('Runs: waiting');
    await fireEvent.click(b.querySelector('button')!);
    expect(opened.map(([id]) => id)).toEqual(['s9']);
    expect(screen.getAllByTestId('graph-external-mark')).toHaveLength(1);
  });
});

describe('GraphPane: constellation view', () => {
  it('toggles to Constellation SVG view, highlights details, opens linked sessions, and toggles back to List view', async () => {
    const withDetails = graph([
      { id: 'A', title: 'Build the parser', kind: 'task', status: 'done', done_when: 'Parser tests pass' },
      { id: 'B', title: 'Show the pane', kind: 'task', status: 'doing', deps: [{ on: 'A' }], session: 'sess-b', done_when: 'Pane renders' },
      { id: 'G', title: 'Owner signs off', kind: 'gate', status: 'todo', deps: [{ on: 'B' }], done_when: 'The owner approves' },
    ]);
    const view = new WorkGraphView(disk(withDetails).read);
    await view.load('C:/work/alpha');
    const { opened } = mount(view);

    // Defaults to list view.
    expect(screen.queryByTestId('graph-constellation')).toBeNull();
    expect(screen.getAllByTestId('graph-node')).toHaveLength(3);

    const viewToggle = screen.getByTestId('graph-view-toggle');
    expect(viewToggle.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(viewToggle);

    // Constellation renders SVG nodes and edges for the full graph.
    expect(viewToggle.getAttribute('aria-pressed')).toBe('true');
    const map = screen.getByTestId('graph-constellation');
    const nodes = screen.getAllByTestId('constellation-node');
    const edges = screen.getAllByTestId('constellation-edge');
    expect(nodes.map((n) => n.dataset.nodeId)).toEqual(['A', 'B', 'G']);
    expect(edges).toHaveLength(2);
    expect(screen.queryAllByTestId('graph-node')).toEqual([]);

    // Clicking a non-openable node selects it and shows its inspector details without opening a session.
    const nodeG = nodes.find((n) => n.dataset.nodeId === 'G')!;
    await fireEvent.click(nodeG, { detail: 1 });
    expect(opened).toEqual([]);
    const inspector = screen.getByTestId('constellation-inspector');
    expect(inspector.textContent).toContain('G');
    expect(inspector.textContent).toContain('Owner signs off');
    expect(inspector.textContent).toContain('Needs: B');
    expect(inspector.textContent).toContain('Done when: The owner approves');
    // Unrelated node A is dimmed while G and its direct dependency B stay highlighted.
    expect(nodes.find((n) => n.dataset.nodeId === 'A')!.classList.contains('dimmed')).toBe(true);
    expect(nodes.find((n) => n.dataset.nodeId === 'B')!.classList.contains('dimmed')).toBe(false);

    // Clicking an openable node selects it AND invokes onopen.
    const nodeB = nodes.find((n) => n.dataset.nodeId === 'B')!;
    await fireEvent.click(nodeB, { detail: 1 });
    expect(opened).toEqual([['sess-b', true]]);
    expect(screen.getByTestId('constellation-inspector').textContent).toContain('Open session');

    // Zoom controls scale smoothly and Fit resets.
    await fireEvent.click(screen.getByTestId('graph-zoom-in'));
    expect(map.dataset.zoom).toBe('1.2');
    await fireEvent.click(screen.getByTestId('graph-zoom-out'));
    expect(map.dataset.zoom).toBe('1');
    await fireEvent.click(screen.getByTestId('graph-zoom-out'));
    expect(map.dataset.zoom).toBe('0.8');
    await fireEvent.click(screen.getByTestId('graph-zoom-fit'));
    expect(map.dataset.zoom).toBe('1');

    // Toggling back restores the list view.
    await fireEvent.click(viewToggle);
    expect(viewToggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('graph-constellation')).toBeNull();
    expect(screen.getAllByTestId('graph-node')).toHaveLength(3);
  });
});
