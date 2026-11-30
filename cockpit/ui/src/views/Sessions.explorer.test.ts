import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { settle, summary, T0 } from '../lib/sessions/testkit';
import { MIN, mountView, row, rowButton, setupSessionsTests } from './testing/sessions-world';

// The explorer, in the view: what is listed, the filter, folders.
setupSessionsTests();

describe('Sessions view: the sidebar', () => {
  it('lists sessions under their project with a status dot and the cache readout', async () => {
    await mountView();
    const projects = screen.getAllByTestId('project');
    expect(projects.map((p) => within(p).getAllByRole('button')[0].textContent?.trim())).toEqual(['beta', 'alpha']);

    // Running here, agent finished its turn: waiting on you, 42 of 60 minutes left.
    expect(row('live').dataset.status).toBe('waiting');
    expect(row('live').querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('waiting');
    expect(within(row('live')).getByTestId('cache-readout').textContent).toBe('42m');
    expect(within(row('live')).getByTestId('cache-readout').getAttribute('data-heat-text')).toBe('hot');
    expect(within(row('live')).getByTestId('live-mark')).toBeTruthy();
    const fuse = row('live').querySelector<HTMLElement>('.ui-fuse')!;
    expect(fuse.dataset.heat).toBe('hot');
    expect(Number(fuse.style.getPropertyValue('--fuse'))).toBeCloseTo(0.7);

    // Written a few seconds ago by something else: working, with a 5 minute cache.
    expect(row('other').dataset.status).toBe('working');
    expect(within(row('other')).getByTestId('cache-readout').textContent).toBe('4:00');
    expect(within(row('other')).queryByTestId('live-mark')).toBeNull();

    // Long cold: plain idle, no readout, an empty fuse track.
    expect(row('past').dataset.status).toBe('idle');
    expect(within(row('past')).queryByTestId('cache-readout')).toBeNull();
    expect(row('past').querySelector<HTMLElement>('.ui-fuse')!.style.getPropertyValue('--fuse')).toBe('0');
    expect(rowButton('past').title).toContain('Idle');
    expect(rowButton('past').title).toContain('Folder: C:/work/alpha');
    expect(rowButton('past').title).toContain('Branch: main');
  });

  it('counts the readout down as the clock ticks', async () => {
    const { clock } = await mountView();
    clock.advance(30_000);
    await waitFor(() => expect(within(row('other')).getByTestId('cache-readout').textContent).toBe('3:30'));
  });

  it('filters by session title and by folder name', async () => {
    await mountView();
    const filter = screen.getByLabelText('Filter sessions and folders');
    await fireEvent.input(filter, { target: { value: 'login' } });
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['past']);
    await fireEvent.input(filter, { target: { value: 'beta' } });
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['other']);
    await fireEvent.input(filter, { target: { value: 'no such thing' } });
    expect(screen.queryAllByTestId('session-row')).toEqual([]);
    expect(screen.getByText(/Nothing matches/)).toBeTruthy();
  });

  it('shows 5 sessions per project with a row that reveals more, and tucks old projects away', async () => {
    const sessions = [
      ...Array.from({ length: 8 }, (_, i) => summary({ id: `a${i}`, title: `Task ${i}`, lastActivityMs: T0 - (i + 1) * MIN })),
      summary({ id: 'ancient', projectDir: 'C:/work/attic', lastActivityMs: T0 - 90 * 86_400_000 }),
    ];
    await mountView({ sessions });
    expect(screen.getAllByTestId('session-row')).toHaveLength(5);
    expect(screen.getAllByTestId('project')).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }));
    expect(screen.getAllByTestId('session-row')).toHaveLength(8);

    await fireEvent.click(screen.getByRole('button', { name: /Older projects/ }));
    expect(screen.getAllByTestId('project')).toHaveLength(2);
  });

  it('collapses a project from the keyboard-reachable toggle and remembers it', async () => {
    const { config } = await mountView();
    const toggle = screen.getByRole('button', { name: /^alpha/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(row('past')).toBeNull();
    expect(row('live')).not.toBeNull(); // running, so it is in a section of its own
    await settle();
    expect((config.saved().ui.sessions as { collapsed: string[] }).collapsed).toEqual(['c:/work/alpha']);
  });

  it('shows a quiet error in the header when a scan fails, and keeps the rows', async () => {
    const { api, clock } = await mountView();
    api.scanImpl = async () => {
      throw 'disk unplugged';
    };
    clock.advance(3000);
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain("Can't read sessions");
    expect(status.title).toContain('disk unplugged');
    expect(screen.getAllByTestId('session-row')).toHaveLength(3);
  });

  it('labels every icon-only button', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    for (const button of Array.from(document.querySelectorAll('button.ui-icon-btn'))) {
      expect(button.getAttribute('aria-label'), button.outerHTML).toBeTruthy();
      expect(button.getAttribute('title'), button.outerHTML).toBeTruthy();
    }
  });

  it('adds a folder as a pinned project', async () => {
    const { api } = await mountView();
    api.pickImpl = async () => 'C:/work/gamma';
    await fireEvent.click(screen.getAllByRole('button', { name: 'Add folder' })[0]);
    await waitFor(() => expect(screen.getAllByTestId('project')[0].dataset.projectKey).toBe('c:/work/gamma'));
    expect(within(screen.getAllByTestId('project')[0]).getByText('No sessions here yet.')).toBeTruthy();
  });
});
