import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalSources, READ_MS } from '../external/store.svelte';
import { fakeExternalApi } from '../external/testkit';
import { HIDDEN_POLL_MS, POLL_MS, SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, liveSession, memoryConfig, settle, summary, T0 } from './testkit';

const stores: (SessionsStore | ExternalSources)[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const store of stores.splice(0)) store.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function start() {
  const clock = new FakeClock();
  const api = fakeApi({ now: () => clock.now() });
  api.live = [liveSession()];
  const store = new SessionsStore({ api, clock, config: memoryConfig().store });
  stores.push(store);
  await store.start();
  await settle();
  const advance = async (ms: number) => {
    clock.advance(ms);
    await settle();
  };
  const expectPolls = (count: number) => {
    expect(api.callsTo('sessionsScan')).toHaveLength(count);
    expect(api.callsTo('sessionsLive')).toHaveLength(count);
  };
  return { api, store, advance, expectPolls };
}

describe('session polling', () => {
  it('polls on startup and every three seconds while shown', async () => {
    const { advance, expectPolls } = await start();
    expect(POLL_MS).toBe(3000);
    await advance(POLL_MS - 1);
    expectPolls(1);
    await advance(1);
    expectPolls(2);
    await advance(POLL_MS);
    expectPolls(3);
  });

  it('backs off while hidden in the tray and catches up once on return', async () => {
    const { api, advance, expectPolls } = await start();
    api.showWindow(false);
    await advance(POLL_MS * 2);
    expectPolls(1);
    expect(HIDDEN_POLL_MS).toBe(7_500);
    await advance(HIDDEN_POLL_MS - POLL_MS * 2);
    expectPolls(2);
    api.showWindow(true);
    expectPolls(3);
    await settle();
    await advance(POLL_MS);
    expectPolls(4);
  });

  it('waits for both visibility signals and keeps the deadline on duplicate events', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { api, store, advance, expectPolls } = await start();
    await advance(POLL_MS);
    expectPolls(1);
    api.showWindow(false);
    api.showWindow(true);
    expectPolls(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expectPolls(2);
    await advance(1000);
    document.dispatchEvent(new Event('visibilitychange'));
    expectPolls(2);
    await advance(POLL_MS - 1000);
    expectPolls(3);
    store.stop();
    await advance(HIDDEN_POLL_MS);
    expectPolls(3);
  });

  it('keeps the live map for equivalent rows in any order', async () => {
    const { api, store, advance } = await start();
    api.live.push(liveSession({ sessionId: 'other' }));
    await advance(POLL_MS);
    const live = store.live;
    api.live.reverse();
    await advance(POLL_MS);
    expect(store.live).toBe(live);
  });

  it.each([
    ['sessionId', 'other'],
    ['status', 'busy'],
    ['statusSinceMs', T0],
    ['cwd', '/other'],
    ['entrypoint', 'editor'],
    ['ptyId', 'pty-2'],
    ['hostKind', 'chat'],
    ['channelId', 'channel-2'],
    ['source', 'other'],
  ] as const)('replaces the live map only when %s changes', async (field, value) => {
    const { api, store, advance } = await start();
    const live = store.live;
    await advance(POLL_MS);
    expect(store.live).toBe(live);
    api.live = [{ ...liveSession(), [field]: value }];
    await advance(POLL_MS);
    expect(store.live).not.toBe(live);
  });

  it('compares the values inside a freshly scanned cache estimate', async () => {
    const { api, store, advance } = await start();
    const cache = { lastTouchMs: T0, ttlSeconds: 300, cachedTokens: 10 };
    api.sessions = [summary({ fileMtimeMs: T0, cache })];
    await advance(POLL_MS);
    const sessions = store.sessions;
    await advance(POLL_MS);
    expect(store.sessions).toBe(sessions);
    cache.cachedTokens++;
    await advance(POLL_MS);
    expect(store.sessions[0].cache?.cachedTokens).toBe(11);
  });
});

it('skips hidden feed reads, catches up on visibility and stops listening on stop', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const store = new ExternalSources(fakeExternalApi().api);
  stores.push(store);
  const refresh = vi.spyOn(store, 'refresh');
  store.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(READ_MS * 2);
  expect(refresh).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(refresh).toHaveBeenCalledTimes(2);
  store.stop();
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(READ_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
});
