import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { workbench } from '../shell/workbench.svelte';
import { chord, focusedPane, mountView, rowButton, setupSessionsTests, typingTerminals } from '../../views/testing/sessions-world';
import { defaultConfig } from '../config.svelte';
import { dateGroups, folderChoices, historyRows, slice, sourceChoices } from './history';
import { liveSession, ptyInfo, settle, summary, T0 } from './testkit';
import { groupProjects } from './tree';

const DAY = 86_400_000;

describe('history: dates', () => {
  const now = new Date(2026, 10, 30, 0, 30).getTime(); // half past midnight

  it('go by the operator’s own days, not by 24 hours', () => {
    const group = dateGroups(now);
    expect(group(now - 10 * 60_000)).toBe('Today');
    expect(group(now - 60 * 60_000)).toBe('Yesterday');
    expect(group(new Date(2026, 10, 28, 23, 0).getTime())).toBe('Past 7 days');
    expect(group(new Date(2026, 10, 23, 23, 0).getTime())).toBe('Past 30 days');
    expect(group(new Date(2026, 9, 15).getTime())).toMatch(/2026/);
    expect(group(now + DAY)).toBe('Today'); // a clock that is ahead
  });

  it('head the sessions they belong to, each once', () => {
    const at = (id: string, ms: number) => summary({ id, lastActivityMs: ms });
    const rows = historyRows([at('a', now - 1000), at('b', now - 2000), at('c', now - DAY)], now);
    expect(rows.map((r) => (r.kind === 'date' ? r.label : `${r.session.id}${r.index}`))).toEqual(['Today', 'a0', 'b1', 'Yesterday', 'c2']);
  });
});

describe('history: what is drawn and what there is to choose', () => {
  it('draws what is in sight and a little more, wherever it is scrolled to', () => {
    expect(slice(5000, 0, 700, 28)).toEqual({ from: 0, to: 35 });
    expect(slice(5000, 28_000, 700, 28)).toEqual({ from: 990, to: 1035 });
    expect(slice(3, 99_999, 700, 28)).toEqual({ from: 0, to: 3 }); // the list has become shorter
    expect(slice(0, 0, 700, 28)).toEqual({ from: 0, to: 0 });
  });

  it('tells folders of one name apart, and shows nothing hidden in them', () => {
    const groups = groupProjects(
      [
        summary({ id: '1', projectDir: 'C:/a/api', lastActivityMs: 3 }),
        summary({ id: '2', projectDir: 'C:/b/api', lastActivityMs: 2 }),
        summary({ id: '3', projectDir: 'C:/b/\u202eweb', lastActivityMs: 1 }),
        summary({ id: '4', projectDir: '', lastActivityMs: 0 }),
      ],
      [],
      [],
    );
    expect(folderChoices(groups).map((f) => f.label)).toEqual(['api (C:/a/api)', 'api (C:/b/api)', '\\u{202e}web']);
  });

  it('names tools by the profile that resumes their sessions', () => {
    const sessions = [summary({ source: 'claude-code' }), summary({ source: 'other\u200btool' })];
    expect(sourceChoices(sessions, defaultConfig().profiles)).toEqual([
      { id: 'claude-code', label: 'Claude Code' },
      { id: 'other\u200btool', label: 'other\\u{200b}tool' },
    ]);
  });
});

describe('the History view', () => {
  setupSessionsTests();
  const MIN = 60_000;

  const many = (n: number) => ({
    sessions: [
      summary({ id: 'live', title: 'Asks something', lastActivityMs: T0 - MIN }),
      summary({ id: 'codex', title: 'By another tool', source: 'codex', projectDir: 'C:/work/beta', lastActivityMs: T0 - 2 * MIN }),
      ...Array.from({ length: n }, (_, i) => summary({ id: `s${i}`, title: `Session number ${i}`, lastActivityMs: T0 - (10 + i) * 60 * MIN })),
    ],
    ptys: [ptyInfo({ ptyId: 'p-live', sessionId: 'live', startedAtMs: T0 - 90 * MIN })],
    live: [liveSession({ sessionId: 'live', ptyId: 'p-live', status: 'waiting' })],
  });
  async function open(n = 40) {
    const mounted = await mountView({ ...many(n), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'), { detail: 1 });
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('Y', 'KeyY');
    await waitFor(() => expect(document.activeElement).toBe(search()));
    return mounted;
  }
  const search = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Search past sessions' });
  const rows = () => screen.queryAllByTestId('history-row');
  const ids = () => rows().map((r) => r.dataset.sessionId);
  const count = () => screen.getByTestId('history-count').textContent?.trim();
  const press = (key: string, more: Record<string, unknown> = {}) => fireEvent.keyDown(document.activeElement!, { key, ...more });
  const chosen = () => document.getElementById(document.activeElement!.getAttribute('aria-activedescendant')!)!;

  it('draws a part of thousands of sessions, and says how many there are', async () => {
    await open(5000);
    expect(count()).toBe('5,002 sessions');
    expect(rows().length).toBeLessThan(60);
    const list = screen.getByRole('listbox', { name: 'Past sessions, newest first' });
    expect(rows()[0].getAttribute('aria-setsize')).toBe('5002');
    list.scrollTop = 28 * 2000;
    await fireEvent.scroll(list);
    expect(rows().length).toBeLessThan(60);
    expect(ids()).toContain('s1990');
    expect(chosen()).not.toBeNull(); // what the keyboard is on stays in the page
  });

  it('says what a running session wants, in words', async () => {
    await open();
    expect(rows()[0].dataset.sessionId).toBe('live');
    expect(rows()[0].textContent).toContain('Needs your answer');
  });

  it('is gone through with the arrow keys from the search field, and Enter opens a preview', async () => {
    await open();
    expect(chosen().dataset.sessionId).toBe('live');
    await press('ArrowDown');
    await press('ArrowDown');
    expect(chosen().dataset.sessionId).toBe('s0');
    expect(chosen().getAttribute('aria-selected')).toBe('true');
    await press('ArrowUp');
    expect(chosen().dataset.sessionId).toBe('codex');
    await press('PageDown');
    expect(Number(chosen().getAttribute('aria-posinset'))).toBeGreaterThan(10);
    screen.getByRole('listbox', { name: /^Past sessions/ }).focus();
    await press('End');
    expect(chosen().dataset.sessionId).toBe('s39');
    await press('Home');
    await press('ArrowDown');
    await press('Enter');
    await waitFor(() => expect(screen.queryByTestId('history')).toBeNull());
    expect(workbench.store!.previewTab).toBe('s:codex');
    // Nothing to type into there: the keyboard is on its tab.
    await waitFor(() => expect(document.activeElement?.matches('[data-shown="true"] [data-conversation-scroll]')).toBe(true));
  });

  it('holds the keys of a terminal that Enter goes to, and not of one that is clicked', async () => {
    await open();
    await fireEvent.click(rows()[0], { detail: 1 });
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await chord('Y', 'KeyY');
    await press('Enter');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('searches, and filters by folder and tool', async () => {
    await open();
    await press('ArrowDown');
    await fireEvent.input(search(), { target: { value: 'NUMBER 39' } });
    expect(count()).toBe('1 session');
    expect(chosen()).toBe(rows()[0]);
    await fireEvent.input(search(), { target: { value: '' } });
    const folder = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Folder' });
    const beta = [...folder.options].find((o) => o.textContent === 'beta')!;
    await fireEvent.change(folder, { target: { value: beta.value } });
    expect(ids()).toEqual(['codex']);
    await fireEvent.change(folder, { target: { value: '' } });
    await fireEvent.change(screen.getByRole('combobox', { name: 'Tool' }), { target: { value: 'codex' } });
    expect(ids()).toEqual(['codex']);
    await fireEvent.input(search(), { target: { value: 'nothing like it' } });
    expect(screen.getByTestId('history-empty').textContent).toContain('No past session matches');
    await fireEvent.click(screen.getByRole('button', { name: 'Show all sessions' }));
    expect(count()).toBe('42 sessions');
    expect(document.activeElement).toBe(search());
  });

  it('does not offer tools when there is one', async () => {
    await mountView();
    workbench.store!.openHistory();
    await screen.findByTestId('history');
    expect(screen.queryByRole('combobox', { name: 'Tool' })).toBeNull();
  });

  it('Escape clears the search, then goes back to the terminal it covers, with its keys held', async () => {
    const { api } = await open();
    await fireEvent.input(search(), { target: { value: 'number' } });
    await press('Escape');
    expect(search().value).toBe('');
    await press('Escape');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    expect(screen.getByTestId('guard')).toBeTruthy();
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('asked for from somewhere else while it is open, takes the keyboard and starts at the top', async () => {
    await open();
    await press('ArrowDown');
    rowButton('live').focus();
    workbench.store!.openHistory({ folder: workbench.store!.groups.find((g) => g.name === 'beta')!.key });
    await settle();
    expect(document.activeElement).toBe(search());
    expect(ids()).toEqual(['codex']);
    expect(within(screen.getByTestId('history')).getByRole<HTMLSelectElement>('combobox', { name: 'Folder' }).selectedOptions[0].textContent).toBe('beta');
  });
});
