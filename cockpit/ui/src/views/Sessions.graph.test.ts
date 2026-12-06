import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { settle } from '../lib/sessions/testkit';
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
});
