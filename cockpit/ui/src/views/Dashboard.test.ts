import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import Dashboard from './Dashboard.svelte';
import { newBoard, replaceSource, applyCard } from '../lib/dashboard/store';
import { fleetCard } from '../lib/dashboard/adapters/fleet';
import { appPluginCard } from '../lib/dashboard/adapters/appPlugin';
import { halyardCards } from '../lib/dashboard/adapters/halyard';
import { announceCards } from '../lib/dashboard/adapters/announce';

afterEach(cleanup);

const NOW = () => new Date('2026-06-09T12:00:00Z');

async function fixtureBoard() {
  let board = newBoard();
  // Halyard: a release blocked on the flip
  board = replaceSource(
    board,
    'halyard',
    await halyardCards(
      {
        status: async () => [{ release_id: 'r1', app: 'aurora', surface: 'web', version: '4.2', state: 'shipped_dark', flag: 'f', waiting_on: '' }],
        queue: async () => [],
      },
      { now: NOW },
    ),
  );
  // Announce: backend DOWN (degraded lane)
  board = replaceSource(
    board,
    'announce',
    await announceCards({ health: async () => false, posts: async () => [] }, { now: NOW }),
  );
  // Fleet: a healthy build
  board = applyCard(board, fleetCard({ id: 'u1', phase: 'building', task: 'build the thing', tier: 'T1' }, { now: NOW }));
  // App-plugin: healthy hosted app
  board = applyCard(board, appPluginCard({ id: 'announce', name: 'Announce', state: 'healthy', url: 'http://localhost:3000' }, { now: NOW }));
  return board;
}

describe('Dashboard.svelte', () => {
  it('renders a card per project across all four sources', async () => {
    const board = await fixtureBoard();
    const { getAllByTestId } = render(Dashboard, { props: { initialBoard: board } });
    const cards = getAllByTestId('card');
    // halyard(1) + announce-down(1) + fleet(1) + app-plugin(1)
    expect(cards.length).toBe(4);
  });

  it('shows the "needs you" count (the Halyard flip block)', async () => {
    const board = await fixtureBoard();
    const { getByTestId } = render(Dashboard, { props: { initialBoard: board } });
    expect(getByTestId('needs-me').textContent).toContain('1');
  });

  // The banner names the source in sentence case now ("Announce", was "ANNOUNCE") and
  // reads as a calm note rather than a warning; the row is still dimmed, never hidden.
  it('dims the down source and says, calmly, that it is not reachable', async () => {
    const board = await fixtureBoard();
    const { getByTestId, getAllByTestId } = render(Dashboard, { props: { initialBoard: board } });
    const banner = getByTestId('degraded');
    expect(banner.textContent).toContain('Announce');
    expect(banner.textContent).toContain('not reachable');
    expect(banner.textContent).toContain('other sources are unaffected');
    expect(banner.getAttribute('role')).toBeNull(); // a note, not an alert
    const announceCardEl = getAllByTestId('card').find(
      (el) => el.getAttribute('data-project-id')?.startsWith('announce:'),
    )!;
    expect(announceCardEl.getAttribute('data-health')).toBe('unknown');
    expect(announceCardEl.className).toContain('unknown');
    expect(announceCardEl.textContent).toContain('Unreachable');
  });

  it('shows each project\u2019s source, health and stage in plain words', async () => {
    const board = await fixtureBoard();
    const { getAllByTestId } = render(Dashboard, { props: { initialBoard: board } });
    const row = (prefix: string) =>
      getAllByTestId('card').find((el) => el.getAttribute('data-project-id')?.startsWith(prefix))!;
    expect(row('fleet:').textContent).toContain('Fleet');
    expect(row('halyard:').textContent).toContain('Halyard');
    // The fixture's cards were stamped in the past, so they are past their refresh window.
    expect(row('fleet:').textContent).toContain('Stale');
    expect(row('fleet:').getAttribute('data-stale')).toBe('true');
    // Stage names are shown as the model spells them, not upper-cased.
    expect(getAllByTestId('stage').map((el) => el.textContent)).toEqual(
      getAllByTestId('card').map((el) => el.getAttribute('data-stage')),
    );
    // Colour means state: only the stages that say something about condition are toned.
    const tones = getAllByTestId('stage').map((el) => [el.textContent, el.getAttribute('data-tone')]);
    expect(tones).toContainEqual(['Blocked', 'waiting']);
    expect(tones).toContainEqual(['Live', 'ok']);
    expect(tones).toContainEqual(['Build', null]);
  });

  it('renders the blocked "act here" deep-link affordance', async () => {
    const board = await fixtureBoard();
    const { getAllByTestId } = render(Dashboard, { props: { initialBoard: board } });
    const acts = getAllByTestId('act');
    expect(acts.length).toBe(1);
    expect(acts[0].textContent).toContain('Flip');
  });

  it('renders the canonical stage on each card', async () => {
    const board = await fixtureBoard();
    const { getAllByTestId } = render(Dashboard, { props: { initialBoard: board } });
    const stages = getAllByTestId('card').map((el) => el.getAttribute('data-stage'));
    expect(stages).toContain('Blocked'); // halyard flip
    expect(stages).toContain('Build'); // fleet
    expect(stages).toContain('Live'); // app-plugin
    expect(stages).toContain('Idle'); // announce down
  });

  it('reads a freshly updated, healthy project as up to date', () => {
    const board = applyCard(newBoard(), fleetCard({ id: 'u2', phase: 'building', task: 'fresh', tier: 'T1' }));
    const { getByTestId } = render(Dashboard, { props: { initialBoard: board } });
    expect(getByTestId('card').textContent).toContain('Up to date');
    expect(getByTestId('card').getAttribute('data-stale')).toBe('false');
    expect(getByTestId('card').className).not.toContain('stale');
  });

  it('with no projects and no scan folder, points to Settings', async () => {
    const onopensettings = vi.fn();
    const { getByTestId, queryByTestId } = render(Dashboard, {
      props: { initialBoard: newBoard(), scanRootsConfigured: false, onopensettings },
    });
    expect(getByTestId('empty').textContent).toContain('Add a folder to scan for projects');
    expect(queryByTestId('degraded')).toBeNull();
    await fireEvent.click(getByTestId('open-settings'));
    expect(onopensettings).toHaveBeenCalledOnce();
  });

  it('with no projects but folders configured, says none were found and offers a refresh', () => {
    const { getByTestId, queryByTestId } = render(Dashboard, { props: { initialBoard: newBoard() } });
    expect(getByTestId('empty').textContent).toContain('No projects found');
    expect(queryByTestId('open-settings')).toBeNull();
  });

  it('with projects from other sources but no scan folder, notes it without hiding the rows', async () => {
    const board = await fixtureBoard();
    const onopensettings = vi.fn();
    const { getByTestId, getAllByTestId } = render(Dashboard, {
      props: { initialBoard: board, scanRootsConfigured: false, onopensettings },
    });
    expect(getAllByTestId('card')).toHaveLength(4);
    const note = getByTestId('no-scan-roots');
    expect(note.textContent).toContain('No folder is scanned for local projects');
    await fireEvent.click(note.querySelector('button')!);
    expect(onopensettings).toHaveBeenCalledOnce();
  });

  it('polls the readers it is given; a local reader with nothing to scan adds no rows', async () => {
    const scan = vi.fn(async () => []);
    const { getByTestId } = render(Dashboard, {
      props: { localReader: { scan }, scanRootsConfigured: false, pollIntervalMs: 60_000 },
    });
    await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByTestId('empty')).not.toBeNull());
    expect(getByTestId('needs-me').textContent).toContain('0');
  });
});
