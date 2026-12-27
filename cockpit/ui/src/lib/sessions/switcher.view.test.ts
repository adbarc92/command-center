import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { workbench } from '../shell/workbench.svelte';
import { chord, CYCLING, focusedPane, mountView, rowButton, setupSessionsTests, tabs, typingTerminals } from '../../views/testing/sessions-world';
import { buildSwitcher } from './switcher';
import { liveSession, ptyInfo, settle, summary, T0 } from './testkit';
import type { AppConfig } from './types';

// The switcher and most-recent switching, in the view.
setupSessionsTests();

const MIN = 60_000;
const START = T0 - 60 * MIN;

const three = () => ({
  sessions: [
    summary({ id: 'ask', title: 'Needs an answer', lastActivityMs: T0 - 2 * MIN, projectDir: 'C:/work/alpha' }),
    summary({ id: 'turn', title: 'Has finished', lastActivityMs: T0 - 5 * MIN, projectDir: 'C:/work/beta' }),
    summary({ id: 'busy', title: 'Is busy', lastActivityMs: T0 - 1000, lastEntry: 'user', projectDir: 'C:/work/beta' }),
    summary({ id: 'past', title: 'Long ago', lastActivityMs: T0 - 300 * MIN, projectDir: 'C:/work/gamma' }),
    ...Array.from({ length: 12 }, (_, n) =>
      summary({ id: `old-${n}`, title: `Older work ${n}`, lastActivityMs: T0 - (400 + n) * MIN, projectDir: 'C:/work/delta' }),
    ),
  ],
  ptys: [
    ptyInfo({ ptyId: 'p-ask', sessionId: 'ask', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-turn', sessionId: 'turn', cwd: 'C:/work/beta', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-busy', sessionId: 'busy', cwd: 'C:/work/beta', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-shell', sessionId: null, profileId: 'shell', title: 'Terminal', cwd: 'C:/work/tools', startedAtMs: START }),
  ],
  live: [
    liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting' }),
    liveSession({ sessionId: 'turn', ptyId: 'p-turn', status: 'idle' }),
    liveSession({ sessionId: 'busy', ptyId: 'p-busy', status: 'busy' }),
  ],
});
const mount = (config?: Partial<AppConfig>) => mountView({ ...three(), terminals: typingTerminals(), config });
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const press = (key: string, more: Record<string, unknown> = {}) => fireEvent.keyDown(document.activeElement!, { key, ...more });
const type = (value: string) => fireEvent.input(screen.getByRole('combobox', { name: /^Go to/ }), { target: { value } });
const dialog = () => screen.getByTestId('switcher');
const groups = () =>
  within(dialog())
    .getAllByRole('group')
    .map((g) => [g.firstElementChild!.textContent, ...within(g).getAllByRole('option').map((o) => o.querySelector('span:not(.mark)')!.textContent)]);
const selected = () => dialog().querySelector<HTMLElement>('[aria-selected="true"]')!;

async function openSwitcher() {
  await click(rowButton('turn'));
  await waitFor(() => expect(focusedPane()).toBe('p-turn'));
  await chord('k', 'KeyK', { ctrlKey: true });
  await screen.findByTestId('switcher');
}

describe('the switcher: what it offers', () => {
  it('lists each place once, the most urgent first, then recent, running and past ones and folders to start in', async () => {
    await mount();
    await click(rowButton('past'));
    await openSwitcher();
    expect(groups()).toEqual([
      ['Waiting on you', 'Needs an answer'],
      ['Recent', 'Long ago'],
      ['Also running', 'Is busy', 'Terminal'],
      ['Past', 'Older work 0', 'Older work 1', 'Older work 2', 'Older work 3'],
      ['Start a session', 'New session in beta', 'New session in alpha', 'New session in tools', 'New session in another folder'],
    ]);
    expect(selected().textContent).toContain('Needs an answer');
    expect(selected().textContent).toContain('Needs your answer'); // in words, not only by its mark
    expect(selected().textContent).toContain('alpha');
  });

  it('searches everything for what is typed, and offers the rest of the history', async () => {
    await mount();
    await openSwitcher();
    await type('beta');
    // The one in front is in beta as well.
    expect(groups()).toEqual([['Running', 'Is busy'], ['Start a session', 'New session in beta']]);
    await type('work 1');
    expect(groups()).toEqual([
      ['Past', ...[1, 10, 11].map((n) => `Older work ${n}`)],
    ]);
    await type('delta');
    // The folder that was named comes before its sessions.
    expect(groups().map((g) => [g[0], g.length - 1])).toEqual([['Start a session', 1], ['Past', 9]]);
    await click(screen.getByTestId('switcher-history'));
    expect(workbench.store!.history).toMatchObject({ query: 'delta', folder: '' });
    expect(screen.queryByTestId('switcher')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Search past sessions' })));
    expect(screen.getByTestId('history-count').textContent).toContain('12 sessions');
  });

  it('finds commands among the rest, with their keys, and says when nothing matches', async () => {
    await mount();
    await openSwitcher();
    await type('unarchive');
    expect(groups()).toEqual([['Commands', 'Archive, or unarchive']]);
    expect(selected().querySelector('kbd')!.textContent).toBe('Ctrl+Shift+S');
    await type('no such thing');
    expect(dialog().textContent).toContain('Nothing matches');
    expect(within(dialog()).getByRole('status').textContent).toBe('0 results');
  });

  it('does not move under the operator while it is open', async () => {
    const { api, clock } = await mount();
    await openSwitcher();
    const before = groups();
    api.live = api.live.map((l) => (l.sessionId === 'busy' ? { ...l, status: 'waiting', statusSinceMs: T0 + 1 } : l));
    clock.advance(4000);
    await settle();
    expect(workbench.store!.sections.waiting.map((s) => s.id)).toContain('busy');
    expect(groups()).toEqual(before);
    // What it says of a session keeps up.
    expect(dialog().querySelector('[data-tab-key="s:busy"]')!.textContent).toContain('Needs your answer');
  });

  it('writes out hidden characters in a folder', async () => {
    const w = three();
    w.sessions[3].projectDir = 'C:/work/\u202egamma';
    await mountView({ ...w, terminals: typingTerminals() });
    await chord('k', 'KeyK', { ctrlKey: true });
    await type('202e');
    expect(dialog().textContent).toContain('\\u{202e}gamma');
    expect(dialog().textContent).not.toContain('\u202e');
  });
});

describe('the switcher: with the keyboard', () => {
  it('is a combobox whose list the arrow keys go through, round and round, keeping the keyboard in the field', async () => {
    await mount();
    await openSwitcher();
    const field = document.activeElement!;
    const active = () => document.getElementById(field.getAttribute('aria-activedescendant')!)!;
    const all = within(dialog()).getAllByRole('option');
    expect(field.getAttribute('aria-controls')).toBe(within(dialog()).getByRole('listbox').id);
    await press('ArrowUp');
    expect(active()).toBe(all.at(-1));
    await press('ArrowDown');
    expect(active()).toBe(all[0]);
    await press('ArrowDown');
    expect(active().getAttribute('aria-selected')).toBe('true');
    await press('Tab');
    expect(document.activeElement).toBe(field);
    await type('old');
    expect(selected()).toBe(within(dialog()).getAllByRole('option')[0]);
    await press('Escape');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
  });

  it('puts the keyboard on the conversation of a past session, not in the terminal it came from', async () => {
    await mount();
    await openSwitcher();
    await type('long ago');
    await press('Enter');
    await waitFor(() => expect(workbench.store!.inFront).toBe('s:past'));
    await waitFor(() => expect(document.activeElement?.matches('[data-shown="true"] [data-conversation-scroll]')).toBe(true));
    expect(document.activeElement!.closest('[data-conversation]')!.getAttribute('aria-label')).toContain('Long ago');
    expect(workbench.store!.previewTab).toBe('s:past');
  });

  it('opens to the side with Alt+Enter, and says so where there is room', async () => {
    await mount();
    workbench.store!.setStage(1600, 900);
    await openSwitcher();
    expect(dialog().textContent).toContain('Alt+Enter to open to the side');
    await press('Enter', { altKey: true });
    await waitFor(() => expect(screen.getAllByTestId('group')).toHaveLength(2));
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('opens New session in a folder that is chosen', async () => {
    await mount();
    await openSwitcher();
    await type('gamma');
    const folder = screen.getByTestId('switcher-folder');
    expect(folder.textContent).toContain('C:/work/gamma');
    await click(folder);
    const form = await screen.findByTestId('new-session-form');
    expect(form.querySelector('[aria-selected="true"]')!.getAttribute('data-path')).toBe('C:/work/gamma');
  });

  it('runs a command where the keyboard was', async () => {
    await mount();
    await openSwitcher();
    await type('>from a terminal');
    await press('Enter');
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('tab'));
    await settle();
    expect(document.activeElement?.getAttribute('role')).toBe('tab');
  });

  it('lists commands when their key is pressed in it', async () => {
    await mount();
    await openSwitcher();
    await press('P', { code: 'KeyP', ctrlKey: true, shiftKey: true });
    expect(groups().map((g) => g[0])).toEqual(['Commands']);
  });

  it('offers > neon and > graph commands and runs them cleanly', async () => {
    await mount();
    await openSwitcher();
    await type('> neon');
    expect(groups()).toEqual([['Commands', 'New Antigravity (Neon) session']]);
    await press('Enter');
    const form = await screen.findByTestId('new-session-form');
    const neonRadio = within(form).getByRole<HTMLInputElement>('radio', { name: 'Antigravity (Neon)' });
    expect(neonRadio.checked).toBe(true);
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await settle();

    // Toggle work graph closed via `> graph`, then open again.
    const wasOpen = document.querySelector('.graph-col')?.classList.contains('open');
    expect(wasOpen).toBe(true);
    await openSwitcher();
    await type('> graph');
    expect(groups()).toEqual([['Commands', 'Show or hide the work graph']]);
    await press('Enter');
    await waitFor(() => expect(document.querySelector('.graph-col')?.classList.contains('open')).toBe(false));

    await chord('k', 'KeyK', { ctrlKey: true });
    await screen.findByTestId('switcher');
    await type('> graph');
    await press('Enter');
    await waitFor(() => expect(document.querySelector('.graph-col')?.classList.contains('open')).toBe(true));
  });

  it('finds the Daily Brief by the name it had in its design as well', async () => {
    await mount();
    // App.svelte registers it, which is not mounted here: so the list itself, with every command there.
    const found = (query: string) =>
      buildSwitcher(query, workbench.store!, { current: null, inSessions: true, can: () => true }).flatMap((g) => g.items.map((i) => i.id));
    for (const query of ['> daily brief', '> Work-Day Start Summary', '> start summary']) {
      expect(found(query)).toEqual(['c:dailyBrief']);
    }
  });

  it('sends nothing for a key held down, nor for one that no terminal could be sent', async () => {
    const { api } = await mount();
    await openSwitcher();
    await press('k', { code: 'KeyK', ctrlKey: true, repeat: true });
    expect(screen.getByTestId('switcher')).toBeTruthy();
    await press('Escape');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    workbench.store!.prefs.setKey('switcher', { chord: 'Ctrl+Shift+Q' });
    await chord('Q', 'KeyQ');
    expect(dialog().textContent).not.toContain('sends it');
    await press('Q', { code: 'KeyQ', ctrlKey: true, shiftKey: true });
    expect(screen.queryByTestId('switcher')).toBeNull();
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });
});

describe('the switcher: with the mouse, and over Settings', () => {
  it('is no keyboard jump when an item is clicked, and closes on a click beside it', async () => {
    await mount();
    await openSwitcher();
    await click(dialog().querySelector<HTMLElement>('[data-tab-key="s:ask"]')!);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await chord('k', 'KeyK', { ctrlKey: true });
    await fireEvent.mouseDown(dialog().parentElement!);
    expect(screen.queryByTestId('switcher')).toBeNull();
  });

  it('is on screen over another view, offers what is behind it, and goes there', async () => {
    const { view } = await mount();
    await click(rowButton('turn'));
    workbench.show('settings');
    await view.rerender({ active: false });
    await chord('k', 'KeyK', { ctrlKey: true });
    // Not inside the view, which the shell has hidden.
    expect(screen.getByTestId('sessions-view').contains(dialog())).toBe(false);
    expect(dialog().querySelector('[data-tab-key="s:turn"]')).not.toBeNull();
    await type('>');
    const labels = within(dialog()).getAllByRole('option').map((o) => o.querySelector('span')!.textContent);
    expect(labels).toContain('New session');
    expect(labels).not.toContain('Close tab');
    await type('finished');
    await press('Enter');
    expect(workbench.view).toBe('sessions');
    expect(workbench.store!.inFront).toBe('s:turn');
  });
});

describe('most-recent switching', () => {
  const ctrlTab = () => press('Tab', { code: 'Tab', ctrlKey: true });

  it('takes the keyboard, shows what each session wants, and gives the keyboard back on Escape', async () => {
    const { api } = await mount(CYCLING);
    await click(rowButton('ask'));
    await openSwitcher();
    await press('Escape');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await ctrlTab();
    const list = within(screen.getByTestId('cycle')).getByRole('listbox');
    expect(document.activeElement).toBe(list);
    expect(document.getElementById(list.getAttribute('aria-activedescendant')!)!.textContent).toContain('Needs your answer');
    expect(await press('x')).toBe(false);
    await press('Escape');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('puts the keyboard on the conversation of a past session when Ctrl is let go', async () => {
    await mount(CYCLING);
    await click(rowButton('past'));
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await ctrlTab();
    await fireEvent.keyUp(document.activeElement!, { key: 'Control' });
    await waitFor(() => expect(document.activeElement?.matches('[data-shown="true"] [data-conversation-scroll]')).toBe(true));
    expect(workbench.store!.inFront).toBe('s:past');
  });

  it('goes to one that is clicked, which is no keyboard jump, and nowhere on a click beside it', async () => {
    await mount(CYCLING);
    await click(rowButton('ask'));
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await ctrlTab();
    expect(await fireEvent.mouseDown(screen.getByTestId('cycle').parentElement!)).toBe(false); // keeps the focus where it is put
    expect(screen.queryByTestId('cycle')).toBeNull();
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await ctrlTab();
    await click(screen.getAllByTestId('cycle-item').find((i) => i.dataset.tabKey === 's:ask')!);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
    expect(tabs()).toHaveLength(2);
  });

  it('needs no key: a command opens it, the arrows move, and Enter goes there', async () => {
    const { api } = await mount();
    await click(rowButton('ask'));
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await openSwitcher();
    await type('>recent');
    await press('Enter');
    const items = await screen.findAllByTestId('cycle-item');
    expect(items.map((i) => [i.dataset.tabKey, i.getAttribute('aria-selected')])).toEqual([['s:turn', 'false'], ['s:ask', 'true']]);
    // No key is held, so letting go of one ends nothing.
    for (const key of ['Enter', 'Control']) await fireEvent.keyUp(document.activeElement!, { key });
    expect(screen.getByTestId('cycle')).not.toBeNull();
    await press('Enter', { repeat: true }); // still the one that opened it
    expect(screen.getByTestId('cycle')).not.toBeNull();
    await press('ArrowDown');
    await press('ArrowUp');
    await press('Enter');
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('letting go ends it as well when only the way back has a key', async () => {
    await mount({ ui: { workbench: { keys: { recentBack: { chord: 'Ctrl+Shift+Q' } } } } });
    await click(rowButton('ask'));
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await chord('Q', 'KeyQ');
    await screen.findByTestId('cycle');
    await fireEvent.keyUp(document.activeElement!, { key: 'Control' });
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
  });
});
