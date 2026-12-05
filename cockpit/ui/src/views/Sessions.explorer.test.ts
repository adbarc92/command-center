import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { liveSession, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import { density } from '../lib/shell/density.svelte';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, MIN, mountView, row, rowButton, setupSessionsTests, tabs, typingTerminals, world } from './testing/sessions-world';

// The explorer, in the view: what is listed, what its rows say, the filter, folders, keys, menus.
setupSessionsTests();

const START = T0 - 60 * MIN;
const cache = (leftMs: number, ttlSeconds = 3600) => ({ lastTouchMs: T0 - ttlSeconds * 1000 + leftMs, ttlSeconds, cachedTokens: 80_000 });

interface Spec {
  status?: 'waiting' | 'idle' | 'busy';
  leftMs?: number;
  ttl?: number;
  folder?: string;
  profileId?: string;
}
/** Sessions running here, as their process reports them. */
function hosted(specs: Record<string, Spec>) {
  const ids = Object.keys(specs);
  return {
    sessions: ids.map((id, i) =>
      summary({
        id,
        title: `Session ${id}`,
        projectDir: specs[id].folder ?? 'C:/work/alpha',
        lastActivityMs: T0 - 5 * MIN - i * 1000,
        cache: specs[id].leftMs === undefined ? null : cache(specs[id].leftMs!, specs[id].ttl),
      }),
    ),
    ptys: ids.map((id) => ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: START, ...(specs[id].profileId ? { profileId: specs[id].profileId } : {}) })),
    live: ids.map((id) => liveSession({ sessionId: id, ptyId: `p-${id}`, status: specs[id].status ?? 'idle' })),
  };
}

const section = (id: string) => document.querySelector<HTMLElement>(`[data-section="${id}"]`);
const rowsIn = (el: Element | null) => Array.from(el?.querySelectorAll<HTMLElement>('[data-session-id]') ?? []).map((r) => r.dataset.sessionId);
const navs = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="explorer"] [data-nav]'));
const nav = (key: string) => navs().find((el) => el.dataset.nav === key)!;
const focusedNav = () => (document.activeElement as HTMLElement).dataset.nav;
const key = async (name: string, mods = {}) => {
  const sent = await fireEvent.keyDown(document.activeElement!, { key: name, ...mods });
  await settle(1);
  return sent;
};
const filterBox = () => screen.getByLabelText('Filter sessions and folders') as HTMLInputElement;
const filter = (value: string) => fireEvent.input(filterBox(), { target: { value } });
const menuLabels = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent!.trim());
const choose = (name: string, init = {}) => fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }), init);

describe('the explorer: what is listed', () => {
  it('lists what runs in its section and the rest under its folder, with what there is to say', async () => {
    await mountView();
    const projects = screen.getAllByTestId('project');
    expect(projects.map((p) => p.querySelector('.name')!.textContent)).toEqual(['beta', 'alpha']);

    // Running here, agent finished its turn: waiting on you, 42 of 60 minutes left.
    expect(rowsIn(section('waiting'))).toEqual(['live']);
    expect(row('live').dataset.status).toBe('waiting');
    expect(within(row('live')).getByTestId('state-glyph').dataset.state).toBe('turn');
    expect(rowButton('live').textContent).toMatch(/^\s*Add rate limiting.*Your turn.*alpha.*42m left/s);
    expect(within(row('live')).getByTestId('cache-readout').dataset.phase).toBe('warm');
    expect(within(row('live')).getByTestId('live-mark')).toBeTruthy();
    expect(Number(within(row('live')).getByTestId('row-fuse').style.getPropertyValue('--fuse'))).toBeCloseTo(0.7);

    // Written a few seconds ago by something else: working, with a 5 minute cache that does not burn.
    expect(rowsIn(section('running'))).toEqual(['other']);
    expect(row('other').dataset.status).toBe('working');
    expect(within(row('other')).getByTestId('cache-readout').textContent!.trim()).toBe('4m left');
    expect(rowButton('other').textContent).toContain('in another window');
    expect(within(row('other')).queryByTestId('live-mark')).toBeNull();
    expect(within(row('other')).queryByTestId('row-fuse')).toBeNull();

    // Long cold: a past session, with when it was last used.
    expect(rowsIn(screen.getByTestId('folders'))).toEqual(['past']);
    expect(row('past').dataset.status).toBe('idle');
    expect(within(row('past')).queryByTestId('cache-readout')).toBeNull();
    expect(within(row('past')).queryByTestId('row-fuse')).toBeNull();
    expect(rowButton('past').textContent).toContain('5 h ago');
    expect(rowButton('past').title).toContain('Idle');
    expect(rowButton('past').title).toContain('Folder: C:/work/alpha');
    expect(rowButton('past').title).toContain('Branch: main');

    // And what is running in a folder.
    expect(projects.map((p) => p.querySelector('.meta')!.textContent!.trim())).toEqual(['1 working', '1 waiting']);
  });

  it('counts the readout down as the clock ticks', async () => {
    const { clock } = await mountView(hosted({ a: { leftMs: 4 * MIN, ttl: 300 } }));
    const readout = () => within(row('a')).getByTestId('cache-readout').textContent!.trim();
    expect(readout()).toBe('4:00 left');
    clock.advance(30_000);
    await waitFor(() => expect(readout()).toBe('3:30 left'));
  });

  it('ranks those that wait, and marks approvals, the last stretch and the one solid fill', async () => {
    await mountView(hosted({ turn: { leftMs: 30 * MIN }, ask: { status: 'waiting', leftMs: 50 * MIN }, last: { leftMs: MIN }, soon: { leftMs: 2 * MIN } }));
    expect(rowsIn(section('waiting'))).toEqual(['last', 'soon', 'ask', 'turn']);
    expect(rowButton('ask').textContent).toContain('Needs your answer');
    expect(within(row('ask')).getByTestId('state-glyph').dataset.state).toBe('approval');
    expect(document.querySelectorAll('.ui-solid')).toHaveLength(1);
    expect(row('last').querySelector('.ui-solid')!.textContent).toContain('1:00 left');
    expect(within(row('last')).getByTestId('state-glyph').dataset.urgent).toBe('');

    await fireEvent.click(rowButton('last')); // its strip has it now
    expect(document.querySelectorAll('[data-testid="explorer"] .ui-solid')).toHaveLength(0);
    expect(document.querySelectorAll('.ui-solid')).toHaveLength(1);
  });

  it('a session in another window is marked so in words and shape, and can be followed', async () => {
    await mountView({ ...world(), live: [liveSession({ sessionId: 'past', status: 'idle' })] });
    expect(rowsIn(section('waiting'))).toEqual(['live', 'past']);
    expect(rowButton('past').textContent).toContain('In another window.');
    await fireEvent.contextMenu(rowButton('past'));
    expect(menuLabels()[0]).toBe('Follow (read only)');
  });

  it('badges a session of another profile, and says its name', async () => {
    const view = await mountView(hosted({ a: { profileId: 'codex' } }));
    view.config.store.update((draft) => {
      draft.profiles = [...draft.profiles, { ...draft.profiles[0], id: 'codex', label: 'Codex CLI', badge: { text: 'CX', shape: 'filled' } }];
    });
    await settle();
    const badge = within(row('a')).getByTestId('profile-badge');
    expect(badge.title).toBe('Codex CLI');
    expect(badge.textContent).toContain('CX');
  });

  it('says when nothing is waiting, and when there is nothing at all', async () => {
    const view = await mountView({ sessions: [summary({ id: 'past', lastActivityMs: T0 - 300 * MIN })] });
    expect(screen.getByText('Nothing is waiting on you.')).toBeTruthy();
    view.view.unmount();
    workbench.reset();
    await mountView({ sessions: [] });
    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
    expect(screen.getByText(/No sessions yet/)).toBeTruthy();
  });

  it('folds sections, and several cold turns together, and remembers', async () => {
    const { config } = await mountView(hosted({ a: { leftMs: -MIN }, b: { leftMs: -2 * MIN }, c: { leftMs: -3 * MIN }, warm: { leftMs: 30 * MIN } }));
    expect(rowsIn(section('waiting'))).toEqual(['warm']);
    const fold = nav('cold');
    expect(fold.textContent!.replace(/\s+/g, ' ').trim()).toBe('Your turn, gone cold 3');
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(fold);
    expect(rowsIn(section('waiting'))).toEqual(['warm', 'a', 'b', 'c']);
    expect(within(row('a')).getByTestId('cache-readout').textContent).toContain('cold 1 min ago');
    await fireEvent.click(nav('cold'));

    await fireEvent.click(nav('sec:waiting'));
    expect(rowsIn(section('waiting'))).toEqual([]);
    expect(nav('sec:waiting').textContent).toContain('4');
    await settle();
    expect((config.saved().ui.sessions as { collapsedSections: string[] }).collapsedSections).toEqual(['waiting']);
  });

  it('a cold turn that is in front stays listed beside the closed fold', async () => {
    await mountView(hosted({ a: { leftMs: -MIN }, b: { leftMs: -2 * MIN }, c: { leftMs: -3 * MIN } }));
    workbench.store!.openSession('b', { pointer: true });
    await settle();
    expect(rowsIn(section('waiting'))).toEqual(['b']);
  });

  it('shows a quiet error when a scan fails, and keeps the rows', async () => {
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

  it('a row starts with the title, for those who hear it', async () => {
    await mountView();
    const rows = within(screen.getByTestId('explorer'));
    expect(rows.getByRole('button', { name: /^Add rate limiting.*Your turn/ })).toBe(rowButton('live'));
    expect(rows.getByRole('button', { name: /^Port the importer.*Working/ })).toBe(rowButton('other'));
  });
});

describe('the explorer: folders', () => {
  it('shows 5 sessions per folder and all of them in History, and tucks old folders away', async () => {
    const sessions = [
      ...Array.from({ length: 8 }, (_, i) => summary({ id: `a${i}`, title: `Task ${i}`, lastActivityMs: T0 - (i + 1) * MIN })),
      summary({ id: 'ancient', projectDir: 'C:/work/attic', lastActivityMs: T0 - 90 * 86_400_000 }),
    ];
    await mountView({ sessions });
    expect(screen.getAllByTestId('session-row')).toHaveLength(5);
    expect(screen.getAllByTestId('project')).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: 'Show all 8' }));
    expect(workbench.store!.history).toMatchObject({ folder: 'c:/work/alpha', query: '' });
    expect(screen.getByTestId('history-count').textContent).toBe('8 sessions');

    const older = screen.getByRole('button', { name: /^1 older folder/ });
    expect(older.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(older);
    expect(older.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTestId('project')).toHaveLength(2);
    await fireEvent.click(older);
    expect(screen.getAllByTestId('project')).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: 'All history, 9 sessions' }));
    expect(workbench.store!.history).toMatchObject({ folder: '', query: '' });
  });

  it('collapses a folder from the keyboard-reachable toggle and remembers it', async () => {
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

  it('adds a folder as a pinned project', async () => {
    const { api } = await mountView();
    api.pickImpl = async () => 'C:/work/gamma';
    await fireEvent.click(screen.getAllByRole('button', { name: 'Add folder' })[0]);
    await waitFor(() => expect(screen.getAllByTestId('project')[0].dataset.projectKey).toBe('c:/work/gamma'));
    expect(within(screen.getAllByTestId('project')[0]).getByText('No sessions here yet.')).toBeTruthy();
    expect(within(screen.getAllByTestId('project')[0]).getByText('Pinned.')).toBeTruthy();
  });

  it('starts in a folder, and pins and hides it, from its menu', async () => {
    await mountView();
    await fireEvent.click(screen.getByRole('button', { name: 'New session in alpha' }));
    expect(workbench.newSession).toEqual({ folder: 'C:/work/alpha' });
    workbench.newSession = null;
    await fireEvent.contextMenu(nav('f:c:/work/alpha'), { clientX: 20, clientY: 20 });
    expect(menuLabels()).toEqual(['New session here', 'Show all in History', 'Pin folder to the top', 'Hide folder']);
    await choose('Pin folder to the top');
    expect(screen.getAllByTestId('project')[0].dataset.projectKey).toBe('c:/work/alpha');
    await fireEvent.contextMenu(nav('f:c:/work/alpha'), { clientX: 20, clientY: 20 });
    expect(menuLabels()).toContain('Unpin folder');
    await choose('Hide folder');
    // What runs there is still listed.
    expect(screen.getAllByTestId('project').map((p) => p.dataset.projectKey)).toEqual(['c:/work/beta']);
    expect(row('live')).not.toBeNull();
  });
});

describe('the explorer: the filter', () => {
  it('filters by session title and by folder name', async () => {
    await mountView();
    await filter('login');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['past']);
    await filter('beta');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['other']);
    await filter('no such thing');
    expect(screen.queryAllByTestId('session-row')).toEqual([]);
    expect(screen.getByText(/Nothing matches/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(screen.getAllByTestId('session-row')).toHaveLength(3);
    expect(document.activeElement).toBe(filterBox());
  });

  it('does not say that nothing matches when only a session that runs does', async () => {
    await mountView();
    await filter('rate limiting');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['live']);
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    expect(screen.getByText('No past session matches.')).toBeTruthy();
    expect(screen.getByText('1 match')).toBeTruthy();
  });

  it('every word counts, also in the branch, for what runs and what does not', async () => {
    await mountView();
    await filter('main LOGIN');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['past']);
    await filter('rate main');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['live']);
  });

  it('finds what runs in a folder by the name the operator gave that', async () => {
    const { config } = await mountView();
    config.store.update((draft) => {
      draft.workspaces = [{ path: 'C:/work/alpha', name: 'Client portal', pinned: false, hidden: false }];
    });
    await filter('portal');
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['live', 'past']);
    expect(rowButton('live').textContent).toContain('Client portal');
  });

  it('shows a folder’s matches in History, and searches all of it', async () => {
    const sessions = Array.from({ length: 9 }, (_, i) => summary({ id: `a${i}`, title: i < 7 ? `Task ${i}` : `Other ${i}`, lastActivityMs: T0 - (i + 1) * MIN }));
    await mountView({ sessions });
    await filter('alpha task');
    await fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(workbench.store!.history).toMatchObject({ folder: 'c:/work/alpha', query: 'task' });
    expect(screen.getByTestId('history-count').textContent).toBe('7 sessions');
    await fireEvent.click(screen.getByRole('button', { name: 'Search all history for “alpha task”' }));
    expect(workbench.store!.history).toMatchObject({ folder: '', query: 'alpha task' });
  });

  it('can fold a folder meanwhile without changing what is kept', async () => {
    const { config } = await mountView();
    await filter('login');
    await fireEvent.click(nav('f:c:/work/alpha'));
    expect(row('past')).toBeNull();
    await settle();
    expect((config.saved().ui.sessions as { collapsed?: string[] } | undefined)?.collapsed ?? []).toEqual([]);
    await filter('');
    expect(row('past')).not.toBeNull();
  });

  it('Down goes to the first session, and Escape clears', async () => {
    await mountView();
    filterBox().focus();
    await filter('login');
    await key('ArrowDown');
    expect(focusedNav()).toBe('s:past');
    filterBox().focus();
    await key('Escape');
    expect(filterBox().value).toBe('');
  });
});

describe('the explorer: keys', () => {
  it('has one row in the tab order, and its buttons after it', async () => {
    await mountView();
    const stops = () => navs().filter((el) => el.tabIndex === 0);
    expect(stops().map((el) => el.dataset.nav)).toEqual(['s:live']);
    await fireEvent.click(rowButton('past'));
    expect(stops().map((el) => el.dataset.nav)).toEqual(['s:past']);
    expect(within(row('past')).getByRole('button', { name: 'Resume Fix the login bug' }).tabIndex).toBe(0);
    expect(within(row('live')).getByRole('button', { name: 'Archive Add rate limiting' }).tabIndex).toBe(-1);
  });

  it('walks everything, from what runs into the folders, and opens and closes', async () => {
    await mountView();
    nav('sec:waiting').focus();
    const order = ['s:live', 'sec:running', 's:other', 'sec:folders', 'f:c:/work/beta', 'f:c:/work/alpha', 's:past', 'history'];
    for (const next of order) {
      await key('ArrowDown');
      expect(focusedNav()).toBe(next);
    }
    await key('ArrowDown');
    expect(focusedNav()).toBe('history');
    await key('ArrowUp');
    await key('ArrowLeft');
    expect(focusedNav()).toBe('f:c:/work/alpha');
    await key('ArrowLeft');
    expect(nav('f:c:/work/alpha').getAttribute('aria-expanded')).toBe('false');
    await key('ArrowRight');
    expect(nav('f:c:/work/alpha').getAttribute('aria-expanded')).toBe('true');
    await key('ArrowRight');
    expect(focusedNav()).toBe('s:past');
    await key('Home');
    expect(focusedNav()).toBe('sec:waiting');
    await key('End');
    expect(focusedNav()).toBe('history');
    // Not the app's: with a modifier it is left alone.
    expect(await key('ArrowUp', { altKey: true })).toBe(true);
    expect(focusedNav()).toBe('history');
  });

  it('the command goes to what is in front', async () => {
    await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('E', 'KeyE');
    await waitFor(() => expect(focusedNav()).toBe('s:live'));
  });

  it('the keyboard stays with a row that goes to another section', async () => {
    const { api, clock } = await mountView(hosted({ a: {}, b: {} }));
    rowButton('b').focus();
    api.live = api.live.map((l) => (l.sessionId === 'b' ? { ...l, status: 'busy', statusSinceMs: clock.now() } : l));
    api.sessions = api.sessions.map((s) => (s.id === 'b' ? { ...s, lastEntry: 'user', fileMtimeMs: clock.now(), lastActivityMs: clock.now() } : s));
    clock.advance(3000);
    await waitFor(() => expect(rowsIn(section('running'))).toEqual(['b']));
    await waitFor(() => expect(focusedNav()).toBe('s:b'));
  });

  it('it goes to the neighbour of one that is gone, and nowhere when it was somewhere else', async () => {
    await mountView();
    rowButton('past').focus();
    await filter('importer');
    await waitFor(() => expect(focusedNav()).toBeTruthy());
    await filter('');
    filterBox().focus();
    await filter('login');
    await settle();
    expect(document.activeElement).toBe(filterBox());
  });

  it('an archived session is listed under Archived only, folded at first, and Unarchive brings it back', async () => {
    await mountView(hosted({ a: {}, b: {} }));
    await fireEvent.click(within(row('a')).getByRole('button', { name: 'Archive Session a' }));
    expect(rowsIn(section('waiting'))).toEqual(['b']);
    expect(rowsIn(screen.getByTestId('explorer'))).toEqual(['b']);
    expect(nav('archived').textContent).toContain('Archived, 1 session');
    await fireEvent.click(nav('archived'));
    expect(rowsIn(screen.getByTestId('archived'))).toEqual(['a']);
    await fireEvent.click(within(row('a')).getByRole('button', { name: 'Unarchive Session a' }));
    expect(rowsIn(section('waiting'))).toEqual(['a', 'b']);
    expect(screen.queryByTestId('archived')).toBeNull();
  });

  it('a past session can be archived from its row, and a filter finds it under Archived', async () => {
    await mountView();
    await fireEvent.click(within(row('past')).getByRole('button', { name: 'Archive Fix the login bug' }));
    expect(screen.queryByTestId('archived')).toBeNull();
    await filter('login');
    await waitFor(() => expect(rowsIn(screen.getByTestId('archived'))).toEqual(['past']));
  });

  it('Alt+Enter and Alt+click open to the side; only the key is a keyboard jump', async () => {
    await mountView(hosted({ ask: { status: 'waiting' }, b: {} }));
    const s = workbench.store!;
    await fireEvent.click(rowButton('b'), { detail: 1 });
    await fireEvent.click(rowButton('ask'), { detail: 1, altKey: true });
    expect(s.layout.groups).toHaveLength(2);
    expect(s.guardOf('p-ask')).toBeNull();
    s.closeTab('s:ask');
    await settle();
    expect(s.layout.groups).toHaveLength(1);
    rowButton('ask').focus();
    await key('Enter', { altKey: true });
    expect(s.layout.groups).toHaveLength(2);
    expect(s.guardOf('p-ask')).not.toBeNull();
  });

  it('Shift+F10 opens the row’s menu under it, and closing it gives the keyboard back', async () => {
    await mountView();
    rowButton('past').focus();
    expect(await key('F10', { shiftKey: true })).toBe(false);
    expect(screen.getByRole('menu').getAttribute('aria-label')).toBe('Actions for Fix the login bug');
    expect(menuLabels()).toEqual(['Open', 'Open to the side', 'Archive', 'Resume', 'New session in this folder']);
    await key('End');
    expect(document.activeElement!.textContent).toContain('New session in this folder');
    await key('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(focusedNav()).toBe('s:past');
  });
});

describe('the explorer: menus and buttons', () => {
  it('a running session can be archived and ended, after a question', async () => {
    await mountView();
    await fireEvent.click(screen.getByRole('button', { name: 'More actions for Add rate limiting' }));
    expect(menuLabels()).toEqual(['Open', 'Open to the side', 'Archive', 'New session in this folder', 'End session…']);
    await choose('End session…');
    expect(screen.getByRole('dialog', { name: 'End this session?' }).textContent).toContain('Add rate limiting');
  });

  it('does not ask to end one that has ended while the menu was open', async () => {
    const { api } = await mountView();
    await fireEvent.contextMenu(rowButton('live'), { clientX: 5, clientY: 5 });
    api.emitExit('p-live', 0);
    await settle();
    await choose('End session…');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a menu item chosen by mouse is no keyboard jump, and one chosen by key is', async () => {
    await mountView(hosted({ ask: { status: 'waiting' }, b: {} }));
    const s = workbench.store!;
    await fireEvent.click(rowButton('b'), { detail: 1 });
    await fireEvent.contextMenu(rowButton('ask'), { clientX: 5, clientY: 5 });
    await choose('Open', { detail: 1 });
    expect([s.inFront, s.guardOf('p-ask')]).toEqual(['s:ask', null]);
    await fireEvent.click(rowButton('b'), { detail: 1 });
    await fireEvent.contextMenu(rowButton('ask'), { clientX: 5, clientY: 5 });
    await choose('Open');
    expect(s.guardOf('p-ask')).not.toBeNull();
  });

  it('resumes a past session once, however often its button is pressed', async () => {
    const { api } = await mountView();
    const resume = screen.getByRole('button', { name: 'Resume Fix the login bug' });
    await fireEvent.click(resume);
    await fireEvent.click(resume);
    await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('a past session opens as a preview, which a double click keeps', async () => {
    await mountView();
    await fireEvent.click(rowButton('past'));
    expect(tabs()[0].dataset.preview).toBe('true');
    await fireEvent.dblClick(rowButton('past'));
    expect(tabs()[0].dataset.preview).toBe('false');
  });

  it('an ended terminal can be taken off the list', async () => {
    const { api } = await mountView({ ...world(), ptys: [ptyInfo({ ptyId: 't', sessionId: null, title: 'sh', alive: false })] });
    expect(screen.getByTestId('terminal-row').textContent).toContain('ended');
    await fireEvent.contextMenu(screen.getByTestId('terminal-row').querySelector('button')!, { clientX: 5, clientY: 5 });
    expect(menuLabels()).toEqual(['Open', 'Open to the side', 'New session in this folder', 'Remove from the list']);
    await choose('Remove from the list');
    expect(screen.queryByTestId('terminal-row')).toBeNull();
    expect(api.callsTo('ptyForget')).toEqual([['t']]);
  });
});

describe('the explorer: folders minimized', () => {
  const heading = () => within(screen.getByTestId('folders')).getByRole('button', { name: /^Folders/ });

  it('by their heading, which keeps the count and Add folder, and is remembered', async () => {
    const { config } = await mountView();
    expect(heading().getAttribute('aria-expanded')).toBe('true');
    expect(heading().textContent!.replace(/\s+/g, ' ').trim()).toBe('Folders 2');
    await fireEvent.click(heading());
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    expect(heading().textContent!.replace(/\s+/g, ' ').trim()).toBe('Folders 2');
    expect(screen.queryAllByTestId('project')).toEqual([]);
    expect(screen.queryByText(/All history/)).toBeNull();
    expect(within(screen.getByTestId('folders')).getByRole('button', { name: 'Add folder' })).toBeTruthy();
    expect(rowsIn(section('waiting'))).toEqual(['live']); // what runs is as it was
    await config.store.flush();
    expect(JSON.stringify(config.saved())).toContain('"folders"');
    await fireEvent.click(heading());
    expect(screen.getAllByTestId('project')).toHaveLength(2);
  });

  it('with the arrow keys as well, which then pass them by', async () => {
    await mountView();
    heading().focus();
    await key('ArrowLeft');
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(heading());
    await key('ArrowDown');
    expect(document.activeElement).toBe(heading()); // there is nothing after it
    await key('End');
    expect(document.activeElement).toBe(heading());
    await key('ArrowRight');
    expect(heading().getAttribute('aria-expanded')).toBe('true');
    await key('ArrowRight');
    expect(focusedNav()).toBe('f:c:/work/beta');
    await key('ArrowLeft');
    await key('ArrowLeft');
    expect(document.activeElement).toBe(heading());
  });

  it('shows what a filter finds in them all the same, until that is folded', async () => {
    await mountView();
    await fireEvent.click(heading());
    await filter('login');
    expect(heading().getAttribute('aria-expanded')).toBe('true');
    expect(rowsIn(screen.getByTestId('folders'))).toEqual(['past']);
    await fireEvent.click(heading());
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    await filter('logi');
    expect(rowsIn(screen.getByTestId('folders'))).toEqual(['past']);
    await filter('');
    expect(heading().getAttribute('aria-expanded')).toBe('false'); // as it was left
  });

  it('opens minimized where it was left so', async () => {
    await mountView({ ...world(), config: { ui: { sessions: { collapsedSections: ['folders'] } } } });
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByTestId('project')).toEqual([]);
  });
});

describe('the explorer: with a lot in it', () => {
  const FOLDERS = 250;
  const many = () =>
    Array.from({ length: 5000 }, (_, i) =>
      summary({ id: `s${i}`, title: `Task ${i}`, projectDir: `C:/work/folder-${i % FOLDERS}`, lastActivityMs: T0 - (i + 1) * 1000 }),
    );
  const drawn = () => screen.getAllByTestId('project').map((p) => p.dataset.projectKey);

  it('draws what is in view, and follows the scrolling', async () => {
    await mountView({ sessions: many() });
    expect(workbench.store!.folders.projects).toHaveLength(FOLDERS);
    expect(drawn().length).toBeLessThan(15);
    expect(screen.getAllByTestId('project')[0].getAttribute('aria-setsize')).toBe(String(FOLDERS + 1));
    const folders = screen.getByTestId('folders');
    folders.scrollTop = 24 * 7 * 100; // each folder has 7 rows
    await fireEvent.scroll(folders);
    expect(drawn()).toContain('c:/work/folder-100');
    expect(drawn()).not.toContain('c:/work/folder-3');
    expect(drawn().length).toBeLessThan(15);
    const at = screen.getAllByTestId('project').find((p) => p.dataset.projectKey === 'c:/work/folder-100')!;
    expect([at.style.getPropertyValue('--at'), at.getAttribute('aria-posinset')]).toEqual(['700', '101']);
  });

  it('draws what is in view also once the rows are of another height', async () => {
    await mountView({ sessions: many() });
    const folders = screen.getByTestId('folders');
    folders.style.setProperty('--row-tree-h', '48px');
    density.apply('compact');
    await settle();
    folders.scrollTop = 48 * 7 * 100;
    await fireEvent.scroll(folders);
    expect(drawn()).toContain('c:/work/folder-100');
    density.apply('comfortable');
  });

  it('keeps what is in front and the row in the tab order, and End reaches what was not drawn', async () => {
    await mountView({ sessions: many() });
    await fireEvent.click(rowButton('s250'));
    const folders = screen.getByTestId('folders');
    folders.scrollTop = 24 * 7 * 100;
    await fireEvent.scroll(folders);
    expect(drawn()).toContain('c:/work/folder-0');
    expect(drawn()).not.toContain('c:/work/folder-1');
    rowButton('s250').focus();
    await key('End');
    expect(focusedNav()).toBe('history');
    await key('ArrowUp');
    expect(focusedNav()).toBe('all:c:/work/folder-249');
  });

  it('a filter starts at the top', async () => {
    await mountView({ sessions: many() });
    const folders = screen.getByTestId('folders');
    folders.scrollTop = 5000;
    await fireEvent.scroll(folders);
    await filter('task');
    expect(folders.scrollTop).toBe(0);
    expect(workbench.store!.folders.truncatedCount).toBe(0);
  });

  it('brings what comes to the front into view', async () => {
    await mountView({ sessions: many() });
    const into = vi.fn();
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      into(this.dataset.nav);
    };
    try {
      workbench.store!.openSession('s200');
      await waitFor(() => expect(into).toHaveBeenCalledWith('s:s200'));
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});
