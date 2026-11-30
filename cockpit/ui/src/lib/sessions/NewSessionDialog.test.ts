import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NewSessionDialog from './NewSessionDialog.svelte';
import { SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, ptyInfo, settle } from './testkit';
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
    const { api, container, start } = open(folder);
    expect(container.textContent).not.toContain('\u202e');
    expect(Array.from(container.querySelectorAll('[title]')).map((el) => el.getAttribute('title')).join()).not.toContain('\u202e');
    expect(container.querySelector('.path')?.textContent).toContain('\\u{202e}fdp.exe\\u{200d}');
    await start();
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: folder });
  });
});
