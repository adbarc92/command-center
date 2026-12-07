import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyLayout } from './groups';
import { memoryConfig } from './testkit';
import { UI_PERSIST_DELAY_MS, UiPersistence, type SessionsUiState } from './ui-persistence';

const makeUi = (over: Partial<SessionsUiState> = {}): SessionsUiState => ({
  sidebarWidth: 300,
  explorerOpen: true,
  collapsed: [],
  collapsedSections: [],
  archived: {},
  views: {},
  layout: emptyLayout,
  openTabs: [],
  selectedTab: null,
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UiPersistence', () => {
  it('coalesces rapid UI updates into a single config.update after the debounce delay', async () => {
    vi.useFakeTimers();
    const { store } = memoryConfig({ ui: { other: { keep: true } } });
    await store.load();
    const updates = vi.spyOn(store, 'update');
    const persistence = new UiPersistence(store, UI_PERSIST_DELAY_MS);

    for (let width = 280; width <= 360; width += 10) {
      persistence.save(makeUi({ sidebarWidth: width, openTabs: ['s:a'], selectedTab: 's:a' }));
    }
    expect(persistence.hasPending).toBe(true);
    expect(updates).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(UI_PERSIST_DELAY_MS - 1);
    expect(updates).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(persistence.hasPending).toBe(false);
    expect(store.value.ui).toEqual({
      other: { keep: true },
      sessions: makeUi({ sidebarWidth: 360, openTabs: ['s:a'], selectedTab: 's:a' }),
    });
    persistence.stop();
  });

  it('coalesces synchronous bursts via microtask when delayMs is 0', async () => {
    const { store } = memoryConfig();
    await store.load();
    const updates = vi.spyOn(store, 'update');
    const persistence = new UiPersistence(store, 0);

    persistence.save(makeUi({ selectedTab: 's:a' }));
    persistence.save(makeUi({ selectedTab: 's:b' }));
    persistence.save(makeUi({ selectedTab: 's:c' }));
    expect(updates).toHaveBeenCalledTimes(0);

    await Promise.resolve();
    expect(updates).toHaveBeenCalledTimes(1);
    expect((store.value.ui.sessions as SessionsUiState).selectedTab).toBe('s:c');
    persistence.stop();
  });

  it('flushes pending state on stop() and ignores later saves', async () => {
    vi.useFakeTimers();
    const { store } = memoryConfig();
    await store.load();
    const updates = vi.spyOn(store, 'update');
    const persistence = new UiPersistence(store, 500);

    persistence.save(makeUi({ explorerOpen: false }));
    expect(updates).toHaveBeenCalledTimes(0);
    persistence.stop();
    expect(updates).toHaveBeenCalledTimes(1);
    expect((store.value.ui.sessions as SessionsUiState).explorerOpen).toBe(false);

    persistence.save(makeUi({ explorerOpen: true }));
    vi.advanceTimersByTime(1000);
    expect(updates).toHaveBeenCalledTimes(1);
  });

  it('cancel() drops queued snapshots without writing', async () => {
    vi.useFakeTimers();
    const { store } = memoryConfig();
    await store.load();
    const updates = vi.spyOn(store, 'update');
    const persistence = new UiPersistence(store, 500);

    persistence.save(makeUi({ sidebarWidth: 420 }));
    persistence.cancel();
    expect(persistence.hasPending).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(updates).toHaveBeenCalledTimes(0);
    persistence.stop();
  });

  it('flushes and settles config on window pagehide', async () => {
    vi.useFakeTimers();
    const { store, saved } = memoryConfig();
    await store.load();
    const persistence = new UiPersistence(store, 500);

    persistence.save(makeUi({ collapsed: ['c:/work/alpha'] }));
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    await Promise.resolve();
    expect((saved().ui.sessions as SessionsUiState).collapsed).toEqual(['c:/work/alpha']);
    persistence.stop();
  });
});
