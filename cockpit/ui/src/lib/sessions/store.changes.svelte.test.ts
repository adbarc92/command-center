import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, memoryConfig, ptyInfo, settle, summary } from './testkit';
import type { GitChanges } from './types';

// Looking at what has changed in a tab's folder, and never in one on another computer unasked.

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const REMOTE = '//server/share/proj';
const CHANGES: GitChanges = { repo: true, root: 'C:/work/alpha', branch: 'main', unborn: false, files: [], more: false };

async function start() {
  const clock = new FakeClock();
  const api = fakeApi({
    sessions: [summary({ id: 'here', projectDir: 'C:/work/alpha' }), summary({ id: 'there', projectDir: REMOTE })],
    ptys: [ptyInfo({ ptyId: 'shell', sessionId: null, cwd: 'C:/work/beta' })],
    now: () => clock.now(),
  });
  api.changes = { 'C:/work/alpha': CHANGES, [REMOTE]: CHANGES };
  const store = new SessionsStore({ api, clock, config: memoryConfig().store });
  stores.push(store);
  await store.start();
  await settle();
  return { store, api };
}

describe('changes', () => {
  it('are of the folder of a session, or of a plain terminal', async () => {
    const { store } = await start();
    expect([store.folderOfTab('s:here'), store.folderOfTab('t:shell'), store.folderOfTab('s:nobody')]).toEqual(['C:/work/alpha', 'C:/work/beta', '']);
    await store.openChanges('s:here');
    expect(store.changes).toEqual({ key: 's:here', folder: 'C:/work/alpha', title: expect.any(String) });
    store.closeChanges();
    expect(store.changes).toBeNull();
    await store.openChanges('s:nobody');
    expect(store.changes).toBeNull();
  });

  it('nor is the work graph read in a folder on another computer unasked', async () => {
    const { store, api } = await start();
    await expect(store.readWorkGraph(REMOTE)).rejects.toThrow('another computer');
    expect(api.callsTo('workGraphRead')).toEqual([]);
    await store.readWorkGraph('C:/work/alpha');
    expect(api.callsTo('workGraphRead')).toEqual([['C:/work/alpha']]);
  });

  it('in a folder on another computer, are looked at only once the operator agrees', async () => {
    const { store, api } = await start();
    await expect(store.readChanges(REMOTE)).rejects.toThrow('another computer');
    await expect(store.readDiff(REMOTE, { path: 'a.txt', status: 'modified' })).rejects.toThrow('another computer');

    const refused = store.openChanges('s:there');
    await settle();
    expect(store.networkPrompt?.folder).toBe(REMOTE);
    store.networkPrompt!.answer(false);
    await refused;
    expect(store.changes).toBeNull();

    const agreed = store.openChanges('s:there');
    await settle();
    store.networkPrompt!.answer(true);
    await agreed;
    expect(store.changes?.folder).toBe(REMOTE);
    expect(await store.readChanges(REMOTE)).toEqual(CHANGES);
    expect(api.callsTo('gitChanges')).toEqual([[REMOTE]]);
  });

  it('ask for an untracked file’s diff as such', async () => {
    const { store, api } = await start();
    api.diffs = { 'n.txt': { path: 'n.txt', text: '', binary: false, truncated: false } };
    await store.readDiff('C:/work/alpha', { path: 'n.txt', status: 'untracked' });
    await store.readDiff('C:/work/alpha', { path: 'n.txt', status: 'added' });
    expect(api.callsTo('gitDiff')).toEqual([
      ['C:/work/alpha', 'n.txt', true],
      ['C:/work/alpha', 'n.txt', false],
    ]);
  });
});
