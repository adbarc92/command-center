import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { liveSession, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import type { FileDiff, GitChanges } from '../lib/sessions/types';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, mountView, openKept, setupSessionsTests, strip, world } from './testing/sessions-world';

// What has changed in a session's folder since the last commit, opened over the groups.
setupSessionsTests();

const lines = (...all: string[]) => all.map((l) => `${l}\n`).join('');

const ALPHA: GitChanges = {
  repo: true,
  root: 'C:/work/alpha',
  branch: 'feat/limits',
  unborn: false,
  files: [
    { path: 'docs/notes.md', status: 'untracked', staged: false, unstaged: true, added: 2, removed: 0, binary: false },
    { path: 'logo.png', status: 'modified', staged: false, unstaged: true, added: null, removed: null, binary: true },
    { path: 'src/server.ts', status: 'modified', staged: false, unstaged: true, added: 1, removed: 1, binary: false },
  ],
  more: false,
};

const DIFFS: Record<string, FileDiff> = {
  'docs/notes.md': { path: 'docs/notes.md', text: lines('--- /dev/null', '+++ b/docs/notes.md', '@@ -0,0 +1,2 @@', '+# Notes', '+hello'), binary: false, truncated: false },
  'logo.png': { path: 'logo.png', text: '', binary: true, truncated: false },
  'src/server.ts': {
    path: 'src/server.ts',
    text: lines('--- a/src/server.ts', '+++ b/src/server.ts', '@@ -3,3 +3,3 @@ serve()', ' a', "-res.end('ok')", "+res.end('fine')", ' b'),
    binary: false,
    truncated: true,
  },
};

async function mountWithChanges(changes: Record<string, GitChanges> = { 'C:/work/alpha': ALPHA }, init = world()) {
  const w = await mountView(init);
  Object.assign(w.api.changes, changes);
  Object.assign(w.api.diffs, DIFFS);
  await openKept('live');
  return w;
}

const dialog = () => within(screen.getByRole('dialog'));
const fileButton = (path: string) => document.querySelector<HTMLButtonElement>(`[data-testid="changes-files"] button[data-path="${path}"]`)!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="changes-diff"] [data-kind]')];

describe('the Changes view', () => {
  it('pins the list and file to one scope, then reverts and refreshes the worktree', async () => {
    const { api } = await mountWithChanges();
    api.gitCheckpoints = async () => [0, 1, 2];
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    const select = await screen.findByLabelText('Diff scope');
    await screen.findByLabelText('Revert to');
    for (const kind of ['turn', 'session', 'base']) {
      await fireEvent.change(select, { target: { value: kind } });
      const scope = kind === 'base' ? { kind } : { kind, sessionId: 'live', turn: 2 };
      await waitFor(() => expect(api.callsTo('gitDiff').at(-1)).toEqual(['C:/work/alpha', 'docs/notes.md', scope]));
      expect(api.callsTo('gitChanges').at(-1)).toEqual(['C:/work/alpha', scope]);
    }
    await fireEvent.change(screen.getByLabelText('Revert to'), { target: { value: '0' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    expect(api.callsTo('gitRevertCheckpoint')).toEqual([['C:/work/alpha', 'live', 0, 2]]);
    await waitFor(() => expect(api.callsTo('gitChanges').at(-1)).toEqual(['C:/work/alpha']));
  });

  it('leaves out the turns undone before the last one, which can still be shown and undone', async () => {
    const { api } = await mountWithChanges();
    // Turns 1 and 2 were undone, and then a third one ran: no checkpoint 2 to compare it with.
    api.gitCheckpoints = async () => [0, 3];
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    const select = await screen.findByLabelText<HTMLSelectElement>('Diff scope');
    const revertTo = await screen.findByLabelText<HTMLSelectElement>('Revert to');
    expect([...revertTo.options].map((o) => o.text)).toEqual(['Session start']);
    expect([...select.options].filter((o) => o.disabled)).toEqual([]);
    await fireEvent.change(select, { target: { value: 'turn' } });
    const scope = { kind: 'turn', sessionId: 'live', turn: 3 };
    await waitFor(() => expect(api.callsTo('gitDiff').at(-1)).toEqual(['C:/work/alpha', 'docs/notes.md', scope]));
    expect(select.value).toBe('turn');
    await fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    expect(api.callsTo('gitRevertCheckpoint')).toEqual([['C:/work/alpha', 'live', 0, 3]]);
  });

  it('keeps changes visible when a checkpoint conflicts', async () => {
    const { api } = await mountWithChanges();
    api.gitCheckpoints = async () => [0, 1];
    api.gitRevertCheckpoint = async () => { throw new Error('Newer edits'); };
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Newer edits');
    expect(fileButton('docs/notes.md')).toBeTruthy();
  });

  it('opens from the strip, lists the files with their counts, and shows the first one’s diff', async () => {
    const { api } = await mountWithChanges();
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(dialog().getByRole('heading', { name: 'Changes in alpha' })).toBeTruthy();
    await waitFor(() => expect(fileButton('docs/notes.md')).toBeTruthy());
    expect(api.callsTo('gitChanges')).toEqual([['C:/work/alpha']]);
    expect(screen.getByTestId('changes-summary').textContent).toMatch(/3\s+files\s+\+3\s+−1/);
    expect(dialog().getByText('feat/limits')).toBeTruthy();

    const files = within(screen.getByTestId('changes-files'));
    expect(files.getAllByRole('button').map((b) => b.dataset.path)).toEqual(['docs/notes.md', 'logo.png', 'src/server.ts']);
    expect(fileButton('docs/notes.md').getAttribute('aria-current')).toBe('true');
    expect(fileButton('docs/notes.md').textContent).toContain('New, not yet added to git');
    expect(fileButton('logo.png').textContent).toContain('binary');

    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    expect(api.callsTo('gitDiff')).toEqual([['C:/work/alpha', 'docs/notes.md', true]]);
    expect(rows().map((r) => r.dataset.kind)).toEqual(['hunk', 'added', 'added']);
  });

  it('shows added and removed lines with their numbers, and says when a diff was cut', async () => {
    await mountWithChanges();
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(fileButton('src/server.ts')).toBeTruthy());
    await fireEvent.click(fileButton('src/server.ts'));
    await waitFor(() => expect(rows().length).toBe(5));
    const cells = (r: HTMLElement) => [...r.querySelectorAll('[role="cell"]')].map((c) => c.textContent!.trim());
    expect(rows().map((r) => r.dataset.kind)).toEqual(['hunk', 'context', 'removed', 'added', 'context']);
    expect(cells(rows()[0])).toEqual(['@@ -3,3 +3,3 @@ serve()']);
    expect(cells(rows()[2])).toEqual(['4', '', '− removed', "res.end('ok')"]);
    expect(cells(rows()[3])).toEqual(['', '4', '+ added', "res.end('fine')"]);
    expect(screen.getByTestId('changes-note').textContent).toContain('only the first part');
  });

  it('notes a binary file instead of showing it', async () => {
    await mountWithChanges();
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(fileButton('logo.png')).toBeTruthy());
    await fireEvent.click(fileButton('logo.png'));
    await waitFor(() => expect(screen.getByTestId('changes-note').textContent).toContain('binary file'));
    expect(rows()).toEqual([]);
  });

  it('moves through the files with the arrow keys', async () => {
    await mountWithChanges();
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(fileButton('docs/notes.md')).toBeTruthy());
    await fireEvent.keyDown(fileButton('docs/notes.md'), { key: 'ArrowDown' });
    await settle();
    expect(fileButton('logo.png').getAttribute('aria-current')).toBe('true');
    expect(document.activeElement).toBe(fileButton('logo.png'));
    await fireEvent.keyDown(fileButton('logo.png'), { key: 'End' });
    await settle();
    expect(fileButton('src/server.ts').getAttribute('aria-current')).toBe('true');
  });

  it('reads only the file the arrow keys stop at, not each one passed on the way', async () => {
    const { api } = await mountWithChanges();
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    await fireEvent.keyDown(fileButton('docs/notes.md'), { key: 'ArrowDown' });
    await fireEvent.keyDown(fileButton('logo.png'), { key: 'ArrowDown' });
    await waitFor(() => expect(rows().length).toBe(5));
    expect(api.callsTo('gitDiff').map((c) => c[1])).toEqual(['docs/notes.md', 'src/server.ts']);
    // A click is read at once.
    await fireEvent.click(fileButton('logo.png'));
    expect(api.callsTo('gitDiff').map((c) => c[1])).toEqual(['docs/notes.md', 'src/server.ts', 'logo.png']);
  });

  it('says why a file has nothing to show', async () => {
    const { api } = await mountWithChanges();
    const empty = { path: 'empty.txt', status: 'untracked', staged: false, unstaged: true, added: 0, removed: 0, binary: false } as const;
    api.changes['C:/work/alpha'] = { ...ALPHA, files: [empty] };
    api.diffs['empty.txt'] = { path: 'empty.txt', text: '', binary: false, truncated: false };
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByTestId('changes-note').textContent).toBe('This new file is empty.'));
  });

  it('names the repository when the session’s folder is inside it, since its whole repository is listed', async () => {
    await mountWithChanges({ 'C:/work/alpha': { ...ALPHA, root: 'C:/work' } });
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(dialog().getByRole('heading', { name: 'Changes in work' })).toBeTruthy());
    expect(screen.getByTestId('changes-bar').textContent).toContain('C:/work');
  });

  it('says so kindly when nothing has changed, and reads again on Refresh', async () => {
    const { api } = await mountWithChanges({ 'C:/work/alpha': { ...ALPHA, files: [] } });
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByTestId('changes-empty').textContent).toContain('No changes since the last commit'));
    api.changes['C:/work/alpha'] = ALPHA;
    await fireEvent.click(dialog().getByRole('button', { name: /Refresh/ }));
    await waitFor(() => expect(fileButton('src/server.ts')).toBeTruthy());
    expect(api.callsTo('gitChanges')).toHaveLength(2);
  });

  it('says when the folder is not a git repository', async () => {
    await mountWithChanges({});
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByTestId('changes-empty').textContent).toContain('Not a git repository'));
  });

  it('shows what went wrong, and can try again', async () => {
    const { api } = await mountWithChanges();
    api.changesImpl = async () => {
      throw new Error('Git took too long to answer, so it was stopped.');
    };
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(dialog().getByRole('alert').textContent).toContain('took too long'));
    api.changesImpl = async () => structuredClone(ALPHA);
    await fireEvent.click(dialog().getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fileButton('src/server.ts')).toBeTruthy());
  });

  it('opens with its key and from the list of commands, and closes with Escape', async () => {
    await mountWithChanges();
    await chord('A', 'KeyA');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(workbench.store!.changes).toBeNull();

    expect(workbench.can('changes')).toBe(true);
    workbench.run('changes');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
  });

  it('asks before looking in a folder on another computer, and does not look if told no', async () => {
    const remote = '//server/share/proj';
    const init = {
      sessions: [summary({ id: 'live', title: 'Remote work', projectDir: remote, lastEntry: 'assistant_text' })],
      ptys: [ptyInfo({ ptyId: 'p-live', sessionId: 'live', cwd: remote, title: 'Remote work' })],
    };
    const { api } = await mountWithChanges({ [remote]: ALPHA }, init);
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Connect to another computer?' })).toBeTruthy());
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.callsTo('gitChanges')).toEqual([]);

    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Connect to another computer?' })).toBeTruthy());
    await fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(fileButton('src/server.ts')).toBeTruthy());
    expect(api.callsTo('gitChanges')).toEqual([[remote]]);
  });

  it('opens the chosen file in the editor, found from the top of its repository', async () => {
    const { api } = await mountWithChanges({ 'C:/work/alpha': { ...ALPHA, root: 'C:/work' } });
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(fileButton('src/server.ts')).toBeTruthy());
    await fireEvent.click(fileButton('src/server.ts'));
    const diff = within(screen.getByTestId('changes-diff'));
    await fireEvent.click(diff.getByRole('button', { name: 'Open src/server.ts in your editor' }));
    await settle();
    expect(api.callsTo('openInEditor')).toEqual([['src/server.ts', undefined, undefined, 'C:/work']]);
    expect(screen.queryByTestId('changes-open-note')).toBeNull();
  });

  it('says so when the file could not be opened as chosen', async () => {
    const { api } = await mountWithChanges();
    api.openImpl = async () => ({ with: 'folder', note: 'VS Code was not found, so the file is shown in its folder.' });
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(fileButton('docs/notes.md')).toBeTruthy());
    await fireEvent.click(within(screen.getByTestId('changes-diff')).getByRole('button', { name: /^Open / }));
    await waitFor(() => expect(screen.getByTestId('changes-open-note').textContent).toContain('VS Code was not found'));
    // Another file clears it.
    await fireEvent.click(fileButton('logo.png'));
    expect(screen.queryByTestId('changes-open-note')).toBeNull();
  });

  it('offers no Open for a file that was deleted', async () => {
    const gone = { path: 'old.ts', status: 'deleted', staged: false, unstaged: true, added: 0, removed: 3, binary: false } as const;
    const { api } = await mountWithChanges({ 'C:/work/alpha': { ...ALPHA, files: [gone] } });
    api.diffs['old.ts'] = { path: 'old.ts', text: lines('--- a/old.ts', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x'), binary: false, truncated: false };
    await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    expect(within(screen.getByTestId('changes-diff')).queryByRole('button', { name: /^Open / })).toBeNull();
  });
});

describe('while the Changes view is open', () => {
  /** The session in front works on; another in the same folder waits for the operator. */
  const asking = () => {
    const w = world();
    return {
      sessions: [...w.sessions, summary({ id: 'ask', title: 'Needs an answer', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 120_000 })],
      ptys: [...w.ptys, ptyInfo({ ptyId: 'p-ask', sessionId: 'ask', cwd: 'C:/work/alpha', title: 'Needs an answer' })],
      live: [
        liveSession({ sessionId: 'live', ptyId: 'p-live', status: 'busy' }),
        liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting' }),
      ],
    };
  };
  const openChanges = async () => {
    await chord('A', 'KeyA');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
  };

  it('keeps the keys of the view behind it, and its own key closes it', async () => {
    await mountWithChanges();
    await openChanges();
    const details = workbench.store!.detailsFor;
    await chord('D', 'KeyD');
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(workbench.store!.detailsFor).toBe(details);
    await chord('A', 'KeyA');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(workbench.store!.changes).toBeNull();
  });

  it('lets Next through: it closes and goes to the session that waits', async () => {
    await mountWithChanges(undefined, asking());
    await openChanges();
    await chord('J', 'KeyJ');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(workbench.store!.inFront).toBe('s:ask');
  });

  it('lets the switcher through, which it closes for', async () => {
    await mountWithChanges();
    await openChanges();
    await chord('K', 'KeyK', { ctrlKey: true });
    await settle();
    expect(workbench.store!.changes).toBeNull();
    expect(workbench.switcher).not.toBeNull();
  });

  it('says who waits, and goes there on a click', async () => {
    await mountWithChanges(undefined, asking());
    await openChanges();
    const note = await screen.findByTestId('changes-waiting');
    expect(note.textContent).toMatch('Needs an answer is waiting for you');
    await fireEvent.click(note);
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(workbench.store!.inFront).toBe('s:ask');
  });

  it('counts the sessions under it as not on screen, for alerts', async () => {
    await mountWithChanges();
    expect(workbench.store!.isShown('live')).toBe(true);
    await openChanges();
    expect(workbench.store!.isShown('live')).toBe(false);
  });

  it('can dock beside chat without blocking the composer, expand back, and quote a diff into the composer draft', async () => {
    const prevUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    });
    try {
      const w = await mountWithChanges();
      await openKept('past');
      await settle();
      const composer = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /message/i });
      expect(composer.value).toBe('');

      await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      await waitFor(() => expect(rows().length).toBeGreaterThan(0));
      expect(workbench.cover?.command).toBe('changes');

      // Dock beside chat: modal closes, side-pane renders, and workbench.cover is cleared.
      await fireEvent.click(screen.getByTestId('changes-dock'));
      await waitFor(() => expect(screen.getByTestId('changes-dock-pane')).toBeTruthy());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(workbench.cover).toBeNull();

      // Quote the selected diff while docked: inserts markdown diff into composer and stays docked.
      await fireEvent.click(screen.getByTestId('changes-quote'));
      await waitFor(() => expect(composer.value).toContain('`docs/notes.md`'));
      expect(composer.value).toContain('```diff');
      expect(composer.value).toContain('+# Notes');
      expect(screen.getByTestId('changes-dock-pane')).toBeTruthy();

      // Expand returns to the modal dialog; quoting from modal closes modal and appends to existing draft.
      await fireEvent.click(screen.getByTestId('changes-dock'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
      await fireEvent.click(fileButton('src/server.ts'));
      await waitFor(() => expect(rows().length).toBe(5));
      await fireEvent.click(screen.getByTestId('changes-quote'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(composer.value).toContain('`docs/notes.md`');
      expect(composer.value).toContain('`src/server.ts`');
      expect(composer.value).toContain("+res.end('fine')");
      expect(w.api.callsTo('gitChanges')).toHaveLength(1);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUa });
    }
  });

  it('docked beside a chat, offers only the new session’s checkpoints after /clear', async () => {
    const prevUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    try {
      const { api } = await mountWithChanges();
      const saved: Record<string, number[]> = { past: [0, 1, 2], fresh: [] };
      api.gitCheckpoints = async (_folder, sessionId) => saved[sessionId];
      await openKept('past');
      const store = workbench.store!;
      await store.sendFromChat('past', '/clear');
      await fireEvent.click(strip().getByRole('button', { name: /Changes/ }));
      await fireEvent.click(await screen.findByTestId('changes-dock'));
      await screen.findByLabelText('Revert to');

      api.emitChat(store.chatFor('past')!.channelId, 1, { type: 'sessionChanged', sessionId: 'fresh' });
      await waitFor(() => expect(screen.queryByLabelText('Revert to')).toBeNull());
      const select = await screen.findByLabelText<HTMLSelectElement>('Diff scope');
      expect(screen.getByTestId('changes-dock-pane')).toBeTruthy();
      expect([...select.options].filter((o) => o.disabled).map((o) => o.value)).toEqual(['turn', 'session']);

      saved.fresh = [0, 1];
      await fireEvent.click(within(screen.getByTestId('changes-dock-pane')).getByRole('button', { name: /Refresh/ }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      expect(api.callsTo('gitRevertCheckpoint')).toEqual([['C:/work/alpha', 'fresh', 0, 1]]);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prevUa });
    }
  });
});
