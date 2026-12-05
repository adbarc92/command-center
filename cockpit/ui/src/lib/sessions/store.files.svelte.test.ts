import { afterEach, describe, expect, it } from 'vitest';
import { SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, memoryConfig } from './testkit';

// Opening a file named in a terminal or a conversation.

const stores: SessionsStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

async function start() {
  const api = fakeApi();
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  stores.push(store);
  await store.start();
  return { api, store };
}

describe('opening a file', () => {
  it('asks the backend, with the place in it and the folder to find it in', async () => {
    const { api, store } = await start();
    expect(await store.openFile({ path: 'src/a.ts', line: 12, col: 5 }, 'C:/work/alpha')).toBeNull();
    expect(await store.openFile({ path: 'C:/x/b.ts' }, '')).toBeNull();
    expect(api.callsTo('openInEditor')).toEqual([
      ['src/a.ts', 12, 5, 'C:/work/alpha'],
      ['C:/x/b.ts', undefined, undefined, undefined],
    ]);
  });

  it('passes on what the operator is to be told: a fallback, or why it could not', async () => {
    const { api, store } = await start();
    api.openImpl = async () => ({ with: 'folder', note: "Cursor wasn't found on this computer, so the file is shown in its folder instead." });
    expect(await store.openFile({ path: 'a/b.ts' }, 'C:/w')).toContain("Cursor wasn't found");
    api.openImpl = async () => {
      throw 'Could not find src/gone.ts.';
    };
    expect(await store.openFile({ path: 'src/gone.ts' }, 'C:/w')).toBe('Could not find src/gone.ts.');
  });
});
