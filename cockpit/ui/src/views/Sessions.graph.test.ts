import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { settle } from '../lib/sessions/testkit';
import { GraphPaneLayout } from '../lib/graph/pane.svelte';
import { workbench } from '../lib/shell/workbench.svelte';
import { mountView, rowButton, setupSessionsTests } from './testing/sessions-world';

// The graph pane on the right: the work graph of the repository the session in front runs in.
setupSessionsTests();

const text = (status: string) =>
  JSON.stringify({
    repo: 'alpha',
    nodes: [
      { id: 'A', title: 'Parse the file', kind: 'task', status: 'done' },
      { id: 'B', title: 'Show the pane', kind: 'task', status, deps: [{ on: 'A' }] },
    ],
  });
const FILE = 'C:/work/alpha/docs/work-graph.json';
const pane = () => screen.getByRole('complementary', { name: 'Work graph' });
const marks = () => within(pane()).getAllByTestId('graph-node').map((li) => li.querySelector<HTMLElement>('[data-mark]')!.dataset.mark);

describe('the graph pane', () => {
  it('shows the graph of the session in front, and an edit to the file after a reload', async () => {
    const { api } = await mountView();
    api.graphs['C:/work/alpha'] = { path: FILE, text: text('todo') };
    expect(within(pane()).getByTestId('graph-empty').textContent).toMatch(/^Open a session/);

    await fireEvent.click(rowButton('past'));
    await waitFor(() => expect(marks()).toEqual(['passed', 'ready']));
    expect(api.callsTo('workGraphRead')).toEqual([['C:/work/alpha']]);

    api.graphs['C:/work/alpha'] = { path: FILE, text: text('doing') };
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Reload the work graph' }));
    await waitFor(() => expect(marks()).toEqual(['passed', 'running']));

    // Another repository, without a graph.
    await fireEvent.click(rowButton('other'));
    await waitFor(() => expect(within(pane()).getByTestId('graph-empty').textContent).toBe('This repository has no docs/work-graph.json.'));
  });

  it('is resized from its edge, folded to a strip, and kept so', async () => {
    const { api, config } = await mountView();
    api.graphs['C:/work/alpha'] = { path: FILE, text: text('todo') };
    await fireEvent.click(rowButton('past'));
    await waitFor(() => expect(marks()).toHaveLength(2));

    const bar = screen.getByRole('separator', { name: 'Resize the work graph' });
    expect(bar.getAttribute('aria-valuenow')).toBe('340');
    await fireEvent.keyDown(bar, { key: 'ArrowLeft' }); // the line moves left: the pane is wider
    expect(bar.getAttribute('aria-valuenow')).toBe('350');
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Fold the work graph' }));
    expect(pane().dataset.open).toBe('false');
    expect(screen.queryByRole('separator', { name: 'Resize the work graph' })).toBeNull();
    expect(marks()).toEqual(['passed', 'ready']);
    await settle();
    expect(config.saved().ui.graph).toEqual({ open: false, width: 350 });

    await fireEvent.click(within(pane()).getByRole('button', { name: 'Open the work graph' }));
    expect(screen.getByRole('separator', { name: 'Resize the work graph' }).getAttribute('aria-valuenow')).toBe('350');
  });

  it('hands the keyboard to the button that undoes a fold or an open', async () => {
    await mountView();
    const fold = within(pane()).getByRole('button', { name: 'Fold the work graph' });
    fold.focus();
    await fireEvent.click(fold, { detail: 0 });
    await waitFor(() => expect(document.activeElement).toBe(within(pane()).getByRole('button', { name: 'Open the work graph' })));
    await fireEvent.click(document.activeElement!, { detail: 0 });
    await waitFor(() => expect(document.activeElement).toBe(within(pane()).getByRole('button', { name: 'Fold the work graph' })));
  });

  /**
   * jsdom lays nothing out: here the side panes are laid out as flex lays them out, from the widths set
   * on them, in a row `room` wide (at least 360) with the sheet's floor at 360px.
   */
  function layOut(room: number) {
    const floor = 360;
    const fire = new Set<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        #run = () => {};
        constructor(cb: () => void) {
          this.#run = () => cb();
        }
        observe(el: Element) {
          if (el.classList.contains('main')) fire.add(this.#run);
        }
        disconnect() {
          fire.delete(this.#run);
        }
      },
    );
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const row = this.closest<HTMLElement>('[data-testid="sessions-view"]');
      const set = (sel: string) => parseFloat(row?.querySelector<HTMLElement>(sel)?.style.width ?? '') || 0;
      const sidebar = set('.sidebar-col');
      const graph = set('.graph-col');
      const over = Math.max(0, sidebar + graph + floor - room);
      const k = sidebar + graph > 0 ? over / (sidebar + graph) : 0;
      const widths: Record<string, number> = { 'sidebar-col': sidebar * (1 - k), 'graph-col': graph * (1 - k), main: room - (sidebar + graph) + over };
      const width = Object.entries(widths).find(([cls]) => this.classList.contains(cls))?.[1] ?? 0;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 0, width, height: 0, toJSON: () => ({}) } as DOMRect;
    });
    return {
      /** The observer fires, as after a resize. */
      resized: async () => {
        await settle(); // the widths set are on the panes
        document.querySelector<HTMLElement>('section.main')!.style.minWidth = `${floor}px`;
        for (const f of fire) f();
        await settle();
      },
      restore: () => {
        rect.mockRestore();
        vi.unstubAllGlobals();
      },
    };
  }
  const list = () => screen.getByRole('separator', { name: 'Resize the session list' });
  const graphBar = () => screen.getByRole('separator', { name: 'Resize the work graph' });
  const read = (bar: HTMLElement) => ['valuemin', 'valuenow', 'valuemax'].map((a) => bar.getAttribute(`aria-${a}`));

  it('reads and drags each divider from the width shown while the panes yield, and saves what is seen', async () => {
    const layout = layOut(1440);
    try {
      const { config } = await mountView();
      await layout.resized();
      const savedGraph = () => (config.saved().ui.graph as { width: number }).width;
      // The graph pane's width, saved as the app keeps it, without a divider.
      const graphLayoutWidth = (width: number) => new GraphPaneLayout(config.store).setWidth(width);
      workbench.store!.setSidebarWidth(520);
      graphLayoutWidth(640);

      // 520 + 640 + 360 is 80px more than the row: the panes give it up in proportion.
      await layout.resized();
      expect(read(list())).toEqual(['200', '484', '484']);
      expect(read(graphBar())).toEqual(['220', '596', '596']);
      // Shown squeezed is not saved squeezed.
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([520, 640]);

      // A drag from where the line is: the list takes it, and the graph keeps the width it is seen at.
      await fireEvent.keyDown(list(), { key: 'ArrowLeft' });
      await settle();
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([474, 596]);
      // Again, with no resize seen in between: it moves on from where it went.
      await fireEvent.keyDown(list(), { key: 'ArrowLeft' });
      await settle();
      expect(read(list())).toEqual(['200', '464', '484']);
      expect(workbench.store!.sidebarWidth).toBe(464);

      // The graph's divider has the 20px the list gave up, no more; the list, not squeezed, is left as it is.
      expect(read(graphBar())).toEqual(['220', '596', '616']);
      await fireEvent.keyDown(graphBar(), { key: 'End' });
      await settle();
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([464, 616]);

      // A reset is measured again too, though nothing may move for the observer to see.
      await fireEvent.dblClick(list());
      await settle();
      expect([workbench.store!.sidebarWidth, read(list())[1]]).toEqual([300, '300']);
    } finally {
      layout.restore();
    }
  });

  it('holds a divider where it is when its pane is squeezed under its least, and saves nothing', async () => {
    const layout = layOut(700);
    try {
      const { config } = await mountView();
      const savedGraph = () => (config.saved().ui.graph as { width: number }).width;
      // The graph pane's width, saved as the app keeps it, without a divider.
      const graphLayoutWidth = (width: number) => new GraphPaneLayout(config.store).setWidth(width);
      workbench.store!.setSidebarWidth(520);
      graphLayoutWidth(640);
      await layout.resized();
      // 1160px of panes in 340px of room: 152 and 188, both under their least.
      expect(read(list())).toEqual(['152', '152', '152']);
      expect(read(graphBar())).toEqual(['188', '188', '188']);
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        await fireEvent.keyDown(list(), { key });
        await fireEvent.keyDown(graphBar(), { key });
      }
      await settle();
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([520, 640]);
    } finally {
      layout.restore();
    }
  });

  it('measures again after a reset that moves nothing, and after the other pane is raised to its least', async () => {
    const layout = layOut(800);
    try {
      const { config } = await mountView();
      await layout.resized();
      const savedGraph = () => (config.saved().ui.graph as { width: number }).width;
      // The graph pane's width, saved as the app keeps it, without a divider.
      const graphLayoutWidth = (width: number) => new GraphPaneLayout(config.store).setWidth(width);

      // 300 + 220 + 360 in 800: shown 254 and 186. A reset of the list changes no width.
      workbench.store!.setSidebarWidth(300);
      graphLayoutWidth(220);
      await layout.resized();
      expect(read(list())).toEqual(['200', '254', '254']);
      await fireEvent.dblClick(list());
      await settle();
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([300, 220]);
      expect(read(list())).toEqual(['200', '254', '254']);

      // 300 + 250 in 440: shown 240 and 200, the graph under its least. Narrowing the list keeps the
      // graph's shown width, which is saved as its least, 220; 230 + 220 still overflows, and is measured so.
      graphLayoutWidth(250);
      await layout.resized();
      expect(read(list())).toEqual(['200', '240', '240']);
      await fireEvent.keyDown(list(), { key: 'ArrowLeft' });
      await settle();
      expect([workbench.store!.sidebarWidth, savedGraph()]).toEqual([230, 220]);
      expect(read(list())).toEqual(['200', '225', '225']);
      expect(read(graphBar())).toEqual(['215', '215', '215']);
    } finally {
      layout.restore();
    }
  });

  it('never squeezes the conversation to nothing: the side panes yield to its floor', () => {
    // jsdom lays nothing out, so the rules are read from the source; the hidden-desktop test measures them.
    const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');
    const view = read('src/views/Sessions.svelte');
    const rule = (selector: string) => view.match(new RegExp(`^\\s*${selector.replaceAll('.', '\\.')} \\{([^}]*)\\}`, 'm'))?.[1] ?? '';
    expect(read('src/app.css')).toMatch(/--main-min-w: \d+px;/);
    expect(rule('.main')).toMatch(/min-width: var\(--main-min-w\);/);
    expect(rule('.sidebar-col')).toMatch(/flex: 0 1 auto;/);
    expect(rule('.graph-col.open')).toMatch(/flex: 0 1 auto;/);
  });

  it('is held by nothing in its style short of the width its divider allows', () => {
    // A percentage cap stopped it below the divider's most in a narrow window with the list closed.
    const view = readFileSync(resolve(process.cwd(), 'src/views/Sessions.svelte'), 'utf8');
    for (const selector of ['.graph-col', '.graph-col.open']) {
      const rule = view.match(new RegExp(`^\\s*${selector.replaceAll('.', '\\.')} \\{([^}]*)\\}`, 'm'))?.[1];
      expect(rule).toBeDefined();
      expect(rule).not.toMatch(/max-width/);
    }
  });
});

describe('selecting a node', () => {
  const store = () => workbench.store!;
  const linked = JSON.stringify({
    repo: 'alpha',
    nodes: [
      { id: 'A', title: 'Parse the file', kind: 'task', status: 'done' },
      { id: 'B', title: 'Show the pane', kind: 'task', status: 'doing', deps: [{ on: 'A' }], session: 'live' },
      { id: 'C', title: 'Open a node', kind: 'task', status: 'todo', deps: [{ on: 'B' }], session: 'not-here' },
    ],
  });
  const nodeButton = (name: RegExp) => within(pane()).getByRole('button', { name });

  it('opens the session a node names in the conversation area, and nothing for a node without one', async () => {
    const { api } = await mountView();
    api.graphs['C:/work/alpha'] = { path: FILE, text: linked };
    await fireEvent.click(rowButton('past'));
    await waitFor(() => expect(marks()).toHaveLength(3));
    expect(store().selectedTab).toBe('s:past');

    // No session, or one this app knows nothing of: nothing opens.
    await fireEvent.click(nodeButton(/A Parse the file/), { detail: 1 });
    await fireEvent.click(nodeButton(/C Open a node/), { detail: 1 });
    await settle();
    expect(store().selectedTab).toBe('s:past');
    expect(store().tabs).not.toContain('s:not-here');

    // By keyboard: Enter or Space on the focused node is a click without a pointer.
    const b = nodeButton(/B Show the pane/);
    b.focus();
    await fireEvent.click(b, { detail: 0 });
    await waitFor(() => expect(store().selectedTab).toBe('s:live'));
    expect(within(pane()).getAllByTestId('graph-node')).toHaveLength(3); // the same repository's graph stays
  });
});
