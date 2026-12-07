import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NewSessionDialog from './NewSessionDialog.svelte';
import { defaultConfig } from '../config.svelte';
import { resetModelCatalogCache } from '../model-catalog';
import { SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { PtyInfo } from './types';

afterEach(cleanup);

function open(folder = 'C:/work/alpha') {
  const api = fakeApi();
  const gate = deferred<PtyInfo>();
  api.spawnImpl = () => gate.promise;
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  const onclose = vi.fn();
  const onlatefailure = vi.fn();
  const view = render(NewSessionDialog, { props: { store, folder, onclose, onlatefailure } });
  const start = async () => {
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start' }));
    await settle();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  };
  return { ...view, api, gate, onclose, onlatefailure, start };
}

describe('New session: dismissed while it is starting', () => {
  it('does not close whatever is open when the start succeeds later', async () => {
    const { gate, onclose, onlatefailure, start, unmount } = open();
    await start();
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onclose).toHaveBeenCalledTimes(1);
    unmount();
    gate.resolve(ptyInfo());
    await settle();
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(onlatefailure).not.toHaveBeenCalled();
  });

  it('reports a failure that comes later, once, and does not close anything', async () => {
    const { gate, onclose, onlatefailure, start, unmount } = open();
    await start();
    unmount();
    gate.reject('cannot start claude: not found');
    await settle();
    expect(onlatefailure.mock.calls).toEqual([['Could not start a session in C:/work/alpha: cannot start claude: not found']]);
    expect(onclose).not.toHaveBeenCalled();
  });

  it('shows a failure in the dialog, and only there, while it is open', async () => {
    const { gate, onlatefailure, start } = open();
    await start();
    gate.reject('cannot start claude: not found');
    expect((await screen.findByRole('alert')).textContent).toContain('cannot start claude: not found');
    expect(onlatefailure).not.toHaveBeenCalled();
  });

  it('closes itself when it is still open and the start succeeds', async () => {
    const { gate, onclose, start } = open();
    await start();
    gate.resolve(ptyInfo());
    await settle();
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});

describe('New session: what it shows', () => {
  it('writes out hidden characters of the folder the session would run in, and uses the folder as it is', async () => {
    const folder = 'C:/work/\u202efdp.exe\u200d';
    const { api, start } = open(folder);
    const shown = screen.getByRole('dialog');
    expect(shown.textContent).not.toContain('\u202e');
    expect(Array.from(shown.querySelectorAll('[title]')).map((el) => el.getAttribute('title')).join()).not.toContain('\u202e');
    expect(shown.querySelector('.path')?.textContent).toContain('\\u{202e}fdp.exe\\u{200d}');
    await start();
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: folder });
  });
});

describe('New session: choosing a folder and a profile', () => {
  async function dialog({ folder, folders = 3 }: { folder?: string; folders?: number } = {}) {
    const api = fakeApi({
      sessions: Array.from({ length: folders }, (_, n) => summary({ id: `s${n}`, projectDir: `C:/work/folder-${n}`, lastActivityMs: T0 - n * 1000 })),
    });
    const [claude, shell] = defaultConfig().profiles;
    const { store: config } = memoryConfig({ profiles: [{ ...claude, badge: { text: 'CC', shape: 'filled' } }, shell] });
    const store = new SessionsStore({ api, clock: new FakeClock(), config });
    await store.start();
    const onclose = vi.fn();
    render(NewSessionDialog, { props: { store, folder, onclose } });
    return { api, store, onclose };
  }
  const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Folder' });
  const options = () => screen.queryAllByTestId('folder-option');
  const chosen = () => options().find((o) => o.getAttribute('aria-selected') === 'true')?.dataset.path;
  const type = (value: string) => fireEvent.input(field(), { target: { value } });
  const submit = async () => {
    await fireEvent.submit(screen.getByTestId('new-session-form'));
    await settle();
  };

  it('starts with the keyboard in the field and the folder’s name selected, so that typing searches', async () => {
    await dialog({ folder: 'C:/work/folder-1' });
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe('folder-1');
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 8]);
    expect(options()[0].dataset.path).toBe('C:/work/folder-1');
    expect(field().getAttribute('aria-activedescendant')).toBe(options()[0].id);
  });

  it('searches as is typed and starts in the one that is shown as chosen', async () => {
    const { api } = await dialog({ folders: 30 });
    await type('folder-2');
    expect(options().map((o) => o.dataset.path)).toEqual(['C:/work/folder-2', ...Array.from({ length: 10 }, (_, n) => `C:/work/folder-2${n}`)]);
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(chosen()).toBe('C:/work/folder-20');
    expect(document.getElementById(field().getAttribute('aria-describedby')!)!.textContent).toContain('C:/work/folder-20');
    await submit();
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'C:/work/folder-20' });
  });

  it('the arrow keys go through the list, which stays in its order, and stop at its ends', async () => {
    await dialog({ folder: 'C:/work/folder-2' });
    const order = options().map((o) => o.dataset.path);
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(chosen()).toBe('C:/work/folder-0');
    expect(field().value).toBe('folder-0');
    expect(options().map((o) => o.dataset.path)).toEqual(order);
    await fireEvent.keyDown(field(), { key: 'PageDown' });
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(chosen()).toBe('C:/work/folder-1');
    await fireEvent.keyDown(field(), { key: 'PageUp' });
    expect(chosen()).toBe('C:/work/folder-2');
  });

  it('draws a part of many folders and says how many more there are', async () => {
    await dialog({ folders: 250 });
    expect(options()).toHaveLength(60);
    expect(screen.getByTestId('new-session-form').textContent).toContain('190 more');
  });

  it('starts nothing for an Enter that is still held down from opening it', async () => {
    await dialog();
    expect(await fireEvent.keyDown(field(), { key: 'Enter', repeat: true })).toBe(false);
    expect(await fireEvent.keyDown(field(), { key: 'Enter' })).toBe(true); // the form's own
  });

  it('cannot start when nothing matches', async () => {
    const { api } = await dialog();
    await type('no such folder');
    expect(screen.getByTestId('new-session-form').textContent).toContain('No folder matches');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start' }).disabled).toBe(true);
    await submit();
    expect(api.callsTo('ptySpawn')).toEqual([]);
  });

  it('starts in a path that is pasted, and asks first when that is on another computer', async () => {
    const { api, store } = await dialog();
    await type('"E:\\fresh\\start"');
    expect(chosen()).toBe('E:/fresh/start');
    expect(options()[0].textContent).toContain('not used yet');
    await type('\\\\server\\share\\x');
    await submit();
    expect(store.networkPrompt?.host).toBe('server');
    expect(api.callsTo('ptySpawn')).toEqual([]);
    store.networkPrompt!.answer(false);
    expect((await screen.findByRole('alert')).textContent).toContain('was not allowed');
    await type('E:/fresh/start');
    await submit();
    expect(api.callsTo('ptySpawn').map(([req]) => (req as { cwd: string }).cwd)).toEqual(['E:/fresh/start']);
  });

  it('a browsed folder is asked about no more, as the operator chose it in the system’s own dialog', async () => {
    const { api } = await dialog();
    api.pickImpl = async () => '\\\\server\\share\\x';
    await fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
    await settle();
    expect(chosen()).toBe('//server/share/x');
    await submit();
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: '//server/share/x' });
  });

  it('shows the operator’s marks on the profiles, which are named by their labels', async () => {
    const { api } = await dialog();
    const claude = screen.getByRole<HTMLInputElement>('radio', { name: 'Claude Code' });
    expect(claude.checked).toBe(true);
    expect(within(claude.closest('label')!).getByTestId('profile-badge').textContent).toContain('CC');
    await fireEvent.click(screen.getByRole('radio', { name: 'Terminal' }));
    expect(screen.getByTestId('new-session-form').textContent).toContain('A plain terminal');
    await submit();
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ profileId: 'shell', sessionId: null });
  });
});

describe('New session: the default folder from Settings', () => {
  async function dialog({ folder, defaultFolder }: { folder?: string; defaultFolder?: string } = {}) {
    const api = fakeApi({ sessions: [summary({ id: 's0', projectDir: 'C:/work/recent' })] });
    const { store: config } = memoryConfig(defaultFolder === undefined ? {} : { ui: { workbench: { defaultFolder } } });
    const store = new SessionsStore({ api, clock: new FakeClock(), config });
    await store.start();
    render(NewSessionDialog, { props: { store, folder, onclose: vi.fn() } });
    return { api };
  }
  const where = () => screen.getByRole('dialog').querySelector('.path')?.textContent?.trim();

  it('starts there when no folder is passed in and nothing is selected', async () => {
    await dialog({ defaultFolder: 'E:/Projects' });
    expect(where()).toBe('E:/Projects');
  });

  it('a folder passed in wins over it', async () => {
    await dialog({ folder: 'C:/work/recent', defaultFolder: 'E:/Projects' });
    expect(where()).toBe('C:/work/recent');
  });

  it('without one, the most recent folder is chosen as before', async () => {
    await dialog();
    expect(where()).toBe('C:/work/recent');
  });

  it('Browse opens in it', async () => {
    const { api } = await dialog({ folder: 'C:/work/recent', defaultFolder: 'E:/Projects' });
    await fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
    await settle();
    expect(api.callsTo('pickFolder')).toEqual([['E:/Projects']]);
  });

  it('Browse opens where the system chooses when there is none', async () => {
    const { api } = await dialog();
    await fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
    await settle();
    expect(api.callsTo('pickFolder')).toEqual([[undefined]]);
  });
});

describe('New session: discovering unseen local folders (N1)', () => {
  it('queries folders_discover in Tauri, shows unseen folders as not used yet, and searches them', async () => {
    const calls: { cmd: string; args: unknown }[] = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: unknown) => {
        calls.push({ cmd, args });
        if (cmd === 'folders_discover') {
          return ['C:/work/alpha', 'C:/work/unseen-service', 'E:/Projects/fresh-cli'];
        }
        return [];
      },
    };
    try {
      const api = fakeApi({
        sessions: [summary({ id: 's0', projectDir: 'C:/work/alpha', lastActivityMs: T0 })],
      });
      const { store: config } = memoryConfig({ ui: { workbench: { defaultFolder: 'E:/Projects' } } });
      const store = new SessionsStore({ api, clock: new FakeClock(), config });
      await store.start();
      render(NewSessionDialog, { props: { store, onclose: vi.fn() } });
      await settle();

      const discover = calls.find((c) => c.cmd === 'folders_discover');
      expect(discover).toEqual({
        cmd: 'folders_discover',
        args: { roots: ['E:/Projects', 'C:/work'] },
      });

      const all = screen.queryAllByTestId('folder-option');
      expect(all.map((o) => o.dataset.path)).toEqual([
        'E:/Projects',
        'C:/work/alpha',
        'C:/work/unseen-service',
        'E:/Projects/fresh-cli',
      ]);
      const unseen = all.find((o) => o.dataset.path === 'C:/work/unseen-service');
      expect(unseen?.textContent).toContain('not used yet');

      // Typing filters to the unseen discovered folder and launches a session in it.
      const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Folder' });
      await fireEvent.input(field, { target: { value: 'unseen-service' } });
      expect(screen.queryAllByTestId('folder-option').map((o) => o.dataset.path)).toEqual(['C:/work/unseen-service']);
      await fireEvent.submit(screen.getByTestId('new-session-form'));
      await settle();
      expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'C:/work/unseen-service' });
    } finally {
      resetModelCatalogCache();
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });
});

describe('New session: opt-in sibling git worktree and profileSource preselection', () => {
  it('defaults the worktree checkbox to unchecked and never calls createWorktree unless opted in', async () => {
    const api = fakeApi();
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    const onclose = vi.fn();
    render(NewSessionDialog, { props: { store, folder: 'C:/work/alpha', onclose } });

    const box = screen.getByTestId<HTMLInputElement>('new-session-worktree');
    expect(box.checked).toBe(false);
    expect(screen.queryByTestId('new-session-worktree-name')).toBeNull();

    await fireEvent.submit(screen.getByTestId('new-session-form'));
    await settle();
    expect(api.callsTo('createWorktree')).toEqual([]);
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'C:/work/alpha' });
  });

  it('creates a sibling git worktree when opted in and starts the session in that worktree path', async () => {
    const api = fakeApi();
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    const onclose = vi.fn();
    render(NewSessionDialog, { props: { store, folder: 'C:/work/alpha', onclose } });

    const box = screen.getByTestId<HTMLInputElement>('new-session-worktree');
    await fireEvent.click(box);
    const name = screen.getByTestId<HTMLInputElement>('new-session-worktree-name');
    await fireEvent.input(name, { target: { value: 'neon-audit' } });

    await fireEvent.submit(screen.getByTestId('new-session-form'));
    await settle();
    expect(api.callsTo('createWorktree')).toEqual([['C:/work/alpha', 'neon-audit']]);
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'C:/work/alpha-wt/neon-audit' });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it('ensures and preselects Antigravity when profileSource is antigravity', async () => {
    const api = fakeApi();
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    render(NewSessionDialog, { props: { store, folder: 'C:/work/alpha', profileSource: 'antigravity', onclose: vi.fn() } });
    await settle();

    const radio = screen.getByRole<HTMLInputElement>('radio', { name: 'Antigravity (Neon)' });
    expect(radio.checked).toBe(true);
  });
});
