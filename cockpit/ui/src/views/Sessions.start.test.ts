import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { cacheWords } from '../lib/sessions/attention';
import { deferred, settle, summary } from '../lib/sessions/testkit';
import { statusBar } from '../lib/shell/statusbar.svelte';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, mountView, row, rowButton, setupSessionsTests, tabs, typingTerminals, world } from './testing/sessions-world';

// Starting sessions, and what the status bar is told.
setupSessionsTests();

/** A session that takes its time to start; `before` is done first. */
async function startLate(api: Awaited<ReturnType<typeof mountView>>['api'], before: () => unknown) {
  await before();
  await settle();
  const gate = deferred<void>();
  const spawn = api.spawnImpl;
  api.spawnImpl = async (req) => (await gate.promise, spawn(req));
  const started = workbench.store!.startSession({ profileId: 'claude', cwd: 'C:/work/alpha' });
  await settle();
  return { gate, started };
}

describe('Sessions view: starting', () => {
  it('starts a new session in a chosen folder with the default profile and shows a provisional row', async () => {
    const { api } = await mountView();
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'New session' });
    const options = () => within(dialog).getAllByTestId('folder-option');
    expect(options().map((o) => [o.dataset.path, o.getAttribute('aria-selected')])).toEqual([['C:/work/beta', 'true'], ['C:/work/alpha', 'false']]);
    const profiles = within(within(dialog).getByRole('group', { name: 'Start with' })).getAllByRole<HTMLInputElement>('radio');
    expect(profiles.find((p) => p.checked)?.value).toBe('claude');

    await fireEvent.click(options()[1]);
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));

    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({ cwd: 'C:/work/alpha', program: 'claude', args: ['--session-id', 'new-1'], sessionId: 'new-1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Not in any scan yet: the row comes from the terminal.
    expect(row('new-1')).not.toBeNull();
    expect(row('new-1').dataset.status).toBe('waiting');
    expect(rowButton('new-1').title).toContain('Started');
    expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:new-1']);
  });

  it('can browse for a folder, and starts a plain terminal without a session id', async () => {
    const { api } = await mountView();
    api.pickImpl = async () => 'D:\\scratch\\new thing';
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Browse…' }));
    const chosen = () => within(dialog).getAllByTestId('folder-option').find((o) => o.getAttribute('aria-selected') === 'true');
    await waitFor(() => expect(chosen()?.dataset.path).toBe('D:/scratch/new thing'));
    expect(dialog.textContent).toContain('D:/scratch/new thing');
    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Terminal' }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));

    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'D:/scratch/new thing', program: '', sessionId: null });
    const terminalRow = await screen.findByTestId('terminal-row');
    expect(terminalRow.textContent).toContain('Terminal');
    expect(terminalRow.querySelector('.ui-count, [data-testid="row-fuse"]')).toBeNull();
  });

  it('starts one session however often the New session form is submitted', async () => {
    const { api } = await mountView();
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const form = screen.getByTestId('new-session-form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    // Closed while it is starting, and opened and submitted again.
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.submit(screen.getByTestId('new-session-form'));
    gate.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });
  it('leaves History in front when the operator has moved about in it meanwhile', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    const { gate, started } = await startLate(api, () => chord('Y', 'KeyY'));
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    gate.resolve();
    await started;
    await settle();
    expect(workbench.store!.history).not.toBeNull();
    expect(focusedPane()).toBeNull();
  });

  it('comes to the front when History, open at the start, has been closed', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const store = workbench.store!;
    store.openHistory();
    await settle();
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => (await gate.promise, spawn(req));
    const resumed = store.resume('past');
    await settle();
    store.closeHistory();
    await settle();
    gate.resolve();
    await resumed;
    await waitFor(() => expect(focusedPane()).not.toBeNull());
  });

  it('a modifier alone, or a key that repeats, in the explorer is no moving about', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    const { gate, started } = await startLate(api, () => rowButton('past').focus());
    await fireEvent.keyDown(rowButton('past'), { key: 'Alt', altKey: true });
    await fireEvent.keyDown(rowButton('past'), { key: 'Enter', repeat: true });
    gate.resolve();
    await started;
    await waitFor(() => expect(workbench.store!.selectedTab).toBe('s:new-1'));
  });

  it('keeps the dialog open with the reason when the session cannot start', async () => {
    const { api } = await mountView();
    api.spawnImpl = async () => {
      throw 'claude was not found on PATH';
    };
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start' }));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toContain('claude was not found on PATH');
  });
});

describe('Sessions view: the status bar', () => {
  it('is told how many sessions work and wait, and Next names the waiting one with its time left', async () => {
    await mountView();
    const items = () => statusBar.items.filter((i) => i.key.startsWith('sessions:'));
    await waitFor(() => expect(items()).toHaveLength(2));
    expect(items().map((i) => [i.id, i.text, i.glyph])).toEqual([
      ['waiting', '1 waiting on you', 'turn'],
      ['working', '1 working', 'working'],
    ]);
    const { next, sections, now } = workbench.store!;
    expect(next).toMatchObject({ key: 's:live', title: 'Add rate limiting', place: 1, total: 1 });
    expect(sections.waiting.map((s) => cacheWords(s, now))).toEqual(['42m left']);

    // Clicking "waiting on you" opens the first such session.
    items()[0].onclick?.();
    await waitFor(() => expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:live']));
    expect(workbench.store!.next).toBeNull(); // it is the one in front
  });

  it('leaves out what would be zero', async () => {
    await mountView({ sessions: [summary({ id: 'idle' })], ptys: [] });
    await settle();
    expect(statusBar.items.filter((i) => i.key.startsWith('sessions:'))).toEqual([]);
  });
});
