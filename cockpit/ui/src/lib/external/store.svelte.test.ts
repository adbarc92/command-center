import { describe, expect, it } from 'vitest';
import { ExternalSources, KEEP_MS } from './store.svelte';
import { entry, fakeExternalApi, feed, feedItem, NOW } from './testkit';

const make = (entries = [entry()], feeds: Record<string, ReturnType<typeof feed> | null> = { k1: feed([feedItem()]) }) => {
  let now = NOW;
  const fake = fakeExternalApi(entries, feeds);
  const store = new ExternalSources(fake.api, { now: () => now, readMs: 60_000 });
  return { store, fake, at: (ms: number) => (now = ms) };
};

describe('ExternalSources', () => {
  it('reads the enabled sources once started, and forgets everything when stopped', async () => {
    const { store } = make([entry(), entry({ key: 'k2', enabled: false })]);
    store.running = true;
    await store.loadEntries();
    await store.refresh();
    expect(store.entries).toHaveLength(2);
    expect(store.feeds.map((f) => f.key)).toEqual(['k1']);
    store.stop();
    expect(store.feeds).toEqual([]);
    await store.refresh();
    expect(store.feeds).toEqual([]);
  });

  it('keeps the last good items for a while after a read that failed', async () => {
    const { store, fake, at } = make();
    store.running = true;
    await store.refresh();
    fake.state.feeds.k1 = null;
    at(NOW + KEEP_MS);
    await store.refresh();
    expect(store.feeds[0]).toMatchObject({ problem: 'missing' });
    expect(store.feeds[0].feed?.items).toHaveLength(1);
    at(NOW + KEEP_MS + 1);
    await store.refresh();
    expect(store.feeds[0].feed).toBeNull();
  });

  it('hides a source turned off at once, before it is saved, and drops its last good items', async () => {
    const { store, fake } = make();
    store.running = true;
    await store.refresh();
    const pending = store.set('k1', { enabled: false });
    expect(store.feeds).toEqual([]);
    await pending;
    expect(fake.calls.find((c) => c.name === 'set')!.args).toEqual(['k1', { enabled: false }]);
    expect(store.feeds).toEqual([]);
    // On again: read anew, nothing kept from before.
    await store.set('k1', { enabled: true });
    expect(store.feeds[0].feed?.items).toHaveLength(1);
  });

  it('adds through the picker and reads the new source at once', async () => {
    const { store, fake } = make([], {});
    store.running = true;
    fake.state.next = entry({ key: 'k9' });
    fake.state.feeds.k9 = feed([feedItem()]);
    await store.add();
    expect(store.entries.map((e) => e.key)).toEqual(['k9']);
    expect(store.feeds[0].key).toBe('k9');
  });

  it('removes a source and its items', async () => {
    const { store } = make();
    store.running = true;
    await store.loadEntries();
    await store.refresh();
    await store.remove('k1');
    expect(store.entries).toEqual([]);
    expect(store.feeds).toEqual([]);
  });

  it('keeps a failed command’s error, and keeps the last good items only through a rewrite', async () => {
    const { store, fake } = make();
    store.running = true;
    await store.loadEntries();
    fake.api.set = async () => Promise.reject(new Error('disk full'));
    await store.set('k1', { label: 'New' });
    expect(store.error).toMatch('disk full');
    await store.refresh();
    expect(store.feeds[0].feed).not.toBeNull();
    const read = fake.api.read;
    fake.api.read = async () => (await read()).map((r) => ({ ...r, feed: null, problem: 'newerVersion' as const }));
    await store.refresh();
    expect(store.feeds[0].feed).toBeNull();
  });

  it('drops a read that a change overtook', async () => {
    const { store, fake } = make();
    store.running = true;
    const reading = store.refresh();
    const off = store.set('k1', { enabled: false });
    await Promise.all([reading, off]);
    expect(store.feeds).toEqual([]);
    expect(fake.state.entries[0].enabled).toBe(false);
  });
});
