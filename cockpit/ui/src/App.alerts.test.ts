import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The shell tells the operator, outside the window, when a session starts waiting for them. Its
// own tests stand a stub in for the Sessions view, and a fake for the desktop's side of the alerts;
// the sessions store is the real one, over a fake backend.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));
const port = vi.hoisted(() => ({ calls: [] as string[], tray: null as (() => void) | null }));
vi.mock('./lib/shell/alert-port', () => ({
  defaultAlertPort: () => ({
    notify: async (title: string, body: string) => void port.calls.push(`notify ${title} / ${body}`),
    flash: () => port.calls.push('flash'),
    stopFlash: () => port.calls.push('stop flash'),
    setTrayWaiting: (n: number) => port.calls.push(`tray ${n}`),
    onTrayWaiting: (handler: () => void) => {
      port.tray = handler;
      return () => (port.tray = null);
    },
  }),
}));
const ext = vi.hoisted(() => ({ reads: [] as FeedRead[] }));
vi.mock('./lib/external/api', () => ({
  defaultExternalApi: () => ({
    list: async () => [],
    add: async () => null,
    set: async () => Promise.reject(new Error('unused')),
    remove: async () => {},
    read: async () => structuredClone(ext.reads),
  }),
}));

import { cleanup, render } from '@testing-library/svelte';
import App from './App.svelte';
import { appConfig, defaultConfig } from './lib/config.svelte';
import { externalSources } from './lib/external/store.svelte';
import { feed, feedItem } from './lib/external/testkit';
import type { FeedRead } from './lib/external/types';
import { COALESCE_MS } from './lib/sessions/alerts';
import { POLL_MS, SessionsStore } from './lib/sessions/store.svelte';
import { FakeClock, fakeApi, memoryConfig, ptyInfo, summary, T0 } from './lib/sessions/testkit';
import { workbench } from './lib/shell/workbench.svelte';

const MIN = 60_000;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  sessionStorage.clear();
  localStorage.clear();
  port.calls.length = 0;
  ext.reads = [];
  appConfig.value = defaultConfig();
  appConfig.loaded = true;
  appConfig.error = null;
});

afterEach(async () => {
  cleanup();
  externalSources.stop();
  workbench.store?.stop();
  workbench.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await appConfig.flush();
});

async function setup() {
  const clock = new FakeClock();
  const api = fakeApi({
    sessions: [
      // Waiting already when the app starts.
      summary({ id: 'old', projectDir: 'C:/work/alpha', lastEntry: 'assistant_text', lastActivityMs: T0 - 10 * MIN, fileMtimeMs: T0 - 10 * MIN }),
      // At work on a prompt.
      summary({ id: 'busy', projectDir: 'C:/work/beta', lastEntry: 'user', lastActivityMs: T0 - 1000, fileMtimeMs: T0 - 1000 }),
    ],
    ptys: [
      ptyInfo({ ptyId: 'p-old', sessionId: 'old', cwd: 'C:/work/alpha', startedAtMs: T0 - 60 * MIN }),
      ptyInfo({ ptyId: 'p-busy', sessionId: 'busy', cwd: 'C:/work/beta', startedAtMs: T0 - 30 * MIN }),
    ],
    now: () => clock.now(),
  });
  const store = new SessionsStore({ api, clock, config: memoryConfig().store });
  render(App);
  workbench.store = store;
  await store.start();
  await settle();
  return { store, api, clock };
}

/** The session at work finishes its turn, and a poll finds out. */
async function busyFinishes(api: ReturnType<typeof fakeApi>, clock: FakeClock) {
  api.sessions = [
    ...api.sessions.filter((s) => s.id !== 'busy'),
    summary({ id: 'busy', projectDir: 'C:/work/beta', lastEntry: 'assistant_text', lastActivityMs: T0 + 2000, fileMtimeMs: T0 + 2000 }),
  ];
  vi.setSystemTime(T0 + POLL_MS);
  clock.advance(POLL_MS);
  await settle();
}

describe('App: telling of a session that waits', () => {
  it('counts those waiting in the tray, and says nothing of one that already was', async () => {
    await setup();
    expect(port.calls).toEqual(['tray 1']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(port.calls).toEqual(['tray 1']);
  });

  it('tells of one that starts waiting while the window is in the background', async () => {
    const { api, clock } = await setup();
    await busyFinishes(api, clock);
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2', 'flash', 'notify beta is waiting for you / Finished its turn']);
  });

  it('says nothing of a long tool run in a session the agent does not report on', async () => {
    const { api, clock } = await setup();
    // A build or a test run: no result yet, and no word from the agent. In time it looks as if it
    // may be waiting for approval, and is listed so, but that is only a guess.
    api.sessions = [
      ...api.sessions.filter((s) => s.id !== 'busy'),
      summary({ id: 'busy', projectDir: 'C:/work/beta', lastEntry: 'tool_use', lastActivityMs: T0 + 1000, fileMtimeMs: T0 + 1000 }),
    ];
    for (let t = POLL_MS; t <= MIN; t += POLL_MS) {
      vi.setSystemTime(T0 + t);
      clock.advance(POLL_MS);
      await settle();
    }
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
  });

  it('says nothing with notifications turned off in the settings', async () => {
    appConfig.update((c) => {
      c.ui = { ...c.ui, workbench: { notifications: false } };
    });
    const { api, clock } = await setup();
    await busyFinishes(api, clock);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
  });

  it('leaves what the operator had in front when they come back to the window soon after', async () => {
    const { store, api, clock } = await setup();
    store.openSession('old');
    await busyFinishes(api, clock);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toContain('flash');
    expect(store.inFront).toBe('s:old');
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(store.inFront).toBe('s:old');
    expect(port.calls).toContain('stop flash');
  });

  it('opens it from the tray too', async () => {
    const { store, api, clock } = await setup();
    await busyFinishes(api, clock);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    port.tray!();
    await settle();
    expect(store.inFront).toBe('s:busy');
  });

  it('goes to the next that waits from the tray, with nothing told of', async () => {
    await setup();
    // The Sessions view's command, which the stub standing in for it does not register.
    const ran: string[] = [];
    workbench.register({ next: { run: () => ran.push('next') } });
    port.tray!();
    await settle();
    expect(ran).toEqual(['next']);
  });

  it('says nothing while the window has the focus', async () => {
    vi.mocked(document.hasFocus).mockReturnValue(true);
    const { api, clock } = await setup();
    await busyFinishes(api, clock);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
  });
});

function extRead(items: ReturnType<typeof feedItem>[], over: Partial<FeedRead> = {}): FeedRead {
  return {
    key: 'k1',
    label: 'Runs',
    path: 'C:/feeds/runs.json',
    attention: true,
    feed: feed(items, { updatedMs: Date.now() }),
    problem: null,
    ...over,
  };
}

describe('App: telling of an external item that waits', () => {
  it('flashes and notifies when an external item enters waiting, keeping the 1-per-source tray cap', async () => {
    await setup();
    expect(port.calls).toEqual(['tray 1']);

    vi.setSystemTime(T0 + 5_000);
    ext.reads = [extRead([feedItem({ id: 'i1', status: 'waiting', title: 'Gate A', detail: 'Owner reviews spec', updatedMs: T0 + 2_000 })])];
    await externalSources.refresh();
    await settle();
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2', 'flash', 'notify Runs is waiting for you / Gate A — Owner reviews spec']);

    // A second waiting item from the same source (after cooldown) notifies, while the tray stays capped at +1 per source.
    vi.setSystemTime(T0 + 70_000);
    ext.reads = [
      extRead([
        feedItem({ id: 'i1', status: 'waiting', title: 'Gate A', detail: 'Owner reviews spec', updatedMs: T0 + 2_000 }),
        feedItem({ id: 'i2', status: 'waiting', title: 'Gate B', updatedMs: T0 + 69_000 }),
      ]),
    ];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls.filter((c) => c.startsWith('tray'))).toEqual(['tray 1', 'tray 2']);
    expect(port.calls.at(-1)).toBe('notify Runs is waiting for you / Gate B');
  });

  it('says nothing of a pre-existing external waiting item', async () => {
    ext.reads = [extRead([feedItem({ id: 'pre', status: 'waiting', updatedMs: T0 - 10 * MIN })])];
    await setup();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(port.calls.at(-1)).toBe('tray 2');
    expect(port.calls.some((c) => c === 'flash' || c.startsWith('notify'))).toBe(false);
  });

  it('says nothing when the source has attention turned off', async () => {
    await setup();
    vi.setSystemTime(T0 + 5_000);
    ext.reads = [extRead([feedItem({ id: 'quiet', status: 'waiting', updatedMs: T0 + 2_000 })], { attention: false })];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1']);
  });

  it('says nothing when notifications are turned off in settings', async () => {
    appConfig.update((c) => {
      c.ui = { ...c.ui, workbench: { notifications: false } };
    });
    await setup();
    vi.setSystemTime(T0 + 5_000);
    ext.reads = [extRead([feedItem({ id: 'i1', status: 'waiting', updatedMs: T0 + 2_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1', 'tray 2']);
  });

  it('says nothing when external sources are turned off in settings', async () => {
    appConfig.update((c) => {
      c.ui = { ...c.ui, workbench: { externalSources: false } };
    });
    ext.reads = [extRead([feedItem({ id: 'i1', status: 'waiting', updatedMs: T0 + 2_000 })])];
    await setup();
    vi.setSystemTime(T0 + 5_000);
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1']);
  });

  it('says nothing for an external item linked to a session that is already waiting', async () => {
    await setup();
    vi.setSystemTime(T0 + 5_000);
    ext.reads = [
      extRead([
        feedItem({
          id: 'dup',
          status: 'waiting',
          updatedMs: T0 + 2_000,
          session: { source: 'claude-code', id: 'old' },
        }),
      ]),
    ];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls).toEqual(['tray 1']);
  });

  it('opens a linked session from the tray after an external alert, or falls back to next', async () => {
    const { store } = await setup();
    const ran: string[] = [];
    workbench.register({ next: { run: () => ran.push('next') } });

    // Linked to `busy` (running, not itself waiting): clicking the tray opens `busy`.
    vi.setSystemTime(T0 + 5_000);
    ext.reads = [
      extRead([
        feedItem({
          id: 'linked',
          status: 'waiting',
          title: 'Gate on busy',
          updatedMs: T0 + 2_000,
          session: { source: 'claude-code', id: 'busy' },
        }),
      ]),
    ];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    port.tray!();
    await settle();
    expect(store.inFront).toBe('s:busy');
    expect(ran).toEqual([]);

    // Unlinked external item after cooldown: clicking the tray falls through to `next`.
    vi.setSystemTime(T0 + 70_000);
    ext.reads = [extRead([feedItem({ id: 'unlinked', status: 'waiting', title: 'Gate alone', updatedMs: T0 + 68_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    port.tray!();
    await settle();
    expect(ran).toEqual(['next']);
  });

  it('suppresses alert storms from external timestamp churn and rapid ID rotation within cooldown', async () => {
    await setup();

    // First waiting item alerts once.
    vi.setSystemTime(T0 + 5_000);
    ext.reads = [extRead([feedItem({ id: 'churn', status: 'waiting', title: 'Gate 1', updatedMs: T0 + 2_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls.filter((c) => c.startsWith('notify '))).toHaveLength(1);

    // Same item bumps updatedMs every 5s: must NOT re-alert (stable episode).
    vi.setSystemTime(T0 + 15_000);
    ext.reads = [extRead([feedItem({ id: 'churn', status: 'waiting', title: 'Gate 1', updatedMs: T0 + 14_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls.filter((c) => c.startsWith('notify '))).toHaveLength(1);

    // Fresh rotating ID from same source inside 60s cooldown: suppressed.
    vi.setSystemTime(T0 + 30_000);
    ext.reads = [extRead([feedItem({ id: 'rot-2', status: 'waiting', title: 'Gate 2', updatedMs: T0 + 29_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls.filter((c) => c.startsWith('notify '))).toHaveLength(1);

    // After the 60s cooldown expires, a new waiting item can alert again.
    vi.setSystemTime(T0 + 75_000);
    ext.reads = [extRead([feedItem({ id: 'rot-3', status: 'waiting', title: 'Gate 3', updatedMs: T0 + 74_000 })])];
    await externalSources.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(port.calls.filter((c) => c.startsWith('notify '))).toHaveLength(2);
  });
});
