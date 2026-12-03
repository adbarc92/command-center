import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AppConfigStore, defaultConfig, inTauri, normalizeConfig, type ConfigBackend } from './config.svelte';
import type { AppConfig, Workspace } from './sessions/types';

// The store is driven through its injected backend, so no Tauri and no localStorage. Time
// is faked: the save is debounced, and these tests are about exactly when it happens.

/** A promise with its resolvers exposed, to hold a backend call open. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function workspace(path: string): Workspace {
  return { path, name: null, pinned: false, hidden: false };
}

const paths = (config: AppConfig) => config.workspaces.map((w) => w.path);

function saved(): AppConfig {
  return { ...defaultConfig(), workspaces: [workspace('D:/code')], defaultProfileId: 'shell' };
}

function fakeBackend(initial: AppConfig = saved()) {
  const backend = {
    stored: initial,
    get: vi.fn(async () => structuredClone(backend.stored)),
    set: vi.fn(async (config: AppConfig) => {
      backend.stored = structuredClone(config);
    }),
  };
  return backend satisfies ConfigBackend & { stored: AppConfig };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('defaultConfig', () => {
  it('ships a Claude Code profile as the default and a plain terminal', () => {
    const config = defaultConfig();
    expect(config.version).toBe(1);
    expect(config.profiles.map((p) => p.id)).toEqual(['claude', 'shell']);
    expect(config.defaultProfileId).toBe('claude');
    expect(config.profiles.some((p) => p.id === config.defaultProfileId)).toBe(true);
    expect(config.workspaces).toEqual([]);
  });

  it('returns a fresh object each time, so one caller cannot edit another’s defaults', () => {
    const a = defaultConfig();
    a.workspaces.push(workspace('x'));
    a.profiles[0].newArgs.push('y');
    expect(defaultConfig().workspaces).toEqual([]);
    expect(defaultConfig().profiles[0].newArgs).toEqual(['--session-id', '{sessionId}']);
  });
});

describe('inTauri', () => {
  it('is false in a plain browser and true when the shell’s internals are present', () => {
    expect(inTauri()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(inTauri()).toBe(true);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });
});

describe('AppConfigStore.load', () => {
  it('starts on the defaults, unloaded, and makes the saved config current', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend);
    expect(store.value).toEqual(defaultConfig());
    expect(store.loaded).toBe(false);

    await store.load();
    expect(store.value).toEqual(saved());
    expect(store.loaded).toBe(true);
    expect(store.error).toBeNull();
  });

  it('reads the backend once however often it is called', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend);
    const first = store.load();
    const second = store.load();
    expect(second).toBe(first); // the same promise, not a second read
    await Promise.all([first, second, store.load()]);
    expect(backend.get).toHaveBeenCalledTimes(1);
  });

  it('keeps the defaults, says why, and still counts as loaded when the backend fails', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValue(new Error('config.json is not valid JSON'));
    const store = new AppConfigStore(backend);

    await expect(store.load()).resolves.toBeUndefined(); // it never rejects
    expect(store.value).toEqual(defaultConfig());
    expect(store.loaded).toBe(true);
    expect(store.error).toBe(
      'Could not read the saved settings, so changes will not be saved: config.json is not valid JSON',
    );
  });

  it('writes nothing after a failed read, so the defaults cannot replace the real saved config', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValueOnce(new Error('locked'));
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(1_000);
    await store.flush();
    expect(backend.set).not.toHaveBeenCalled();
    expect(backend.stored).toEqual(saved()); // untouched
    expect(store.error).toContain('changes will not be saved'); // and it still says so
  });

  it('tries the read again after a failure, and saves normally once it succeeds', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValueOnce(new Error('locked'));
    const store = new AppConfigStore(backend, 250);
    await store.load();
    expect(store.error).not.toBeNull();

    await store.load();
    expect(backend.get).toHaveBeenCalledTimes(2);
    expect(store.value).toEqual(saved());
    expect(store.error).toBeNull();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(250);
    expect(paths(backend.stored)).toEqual(['D:/code', 'a']);
  });

  it('fills in fields a saved config lacks or holds with the wrong type', async () => {
    const partial = { version: 1, workspaces: [workspace('D:/code')], profiles: [], ui: null } as unknown as AppConfig;
    const backend = fakeBackend(partial);
    const store = new AppConfigStore(backend);
    await store.load();

    expect(paths(store.value)).toEqual(['D:/code']); // what was saved is kept
    expect(store.value.profiles).toEqual(defaultConfig().profiles); // no profiles would leave nothing to launch
    expect(store.value.defaultProfileId).toBe('claude');
    expect(store.value.ui).toEqual({});
    expect(normalizeConfig({ version: 1 }).workspaces).toEqual([]);
    expect(normalizeConfig({ workspaces: 'nope' }).workspaces).toEqual([]);
  });

  it('keeps the editor that was chosen, and forgets one that is not a choice', () => {
    expect(normalizeConfig({ editor: { preset: 'cursor' } }).editor).toEqual({ preset: 'cursor' });
    for (const editor of ['vscode', null, 3, {}, { preset: 1 }]) {
      expect('editor' in normalizeConfig({ editor }), JSON.stringify(editor)).toBe(false);
    }
  });

  it('loads a config that carries fields this build no longer has, and saves them back untouched', async () => {
    const retired = { scanRoots: ['D:/work'], fleetAutostart: true };
    const backend = fakeBackend({ ...saved(), ...retired });
    const store = new AppConfigStore(backend, 250);
    await store.load();
    expect(store.error).toBeNull();
    expect(paths(store.value)).toEqual(['D:/code']);

    store.update((d) => void d.workspaces.push(workspace('a')));
    await store.flush();
    expect(backend.stored).toMatchObject(retired);
    expect(paths(backend.stored)).toEqual(['D:/code', 'a']);
  });

  it('does not write anything by itself', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend);
    await store.load();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(backend.set).not.toHaveBeenCalled();
  });
});

describe('AppConfigStore.update', () => {
  it('replaces the value at once, without mutating the one readers already hold', async () => {
    const store = new AppConfigStore(fakeBackend());
    await store.load();
    const before = store.value;

    store.update((d) => {
      d.workspaces.push(workspace('D:/more'));
    });
    expect(store.value).not.toBe(before);
    expect(paths(store.value)).toEqual(['D:/code', 'D:/more']);
    expect(paths(before)).toEqual(['D:/code']);
  });

  it('saves after the debounce delay, not before', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => {
      d.defaultProfileId = 'claude';
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(backend.set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.set).toHaveBeenCalledTimes(1);
    expect(backend.stored.defaultProfileId).toBe('claude');
  });

  it('collapses a burst of changes into one save holding all of them', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(200);
    store.update((d) => void d.workspaces.push(workspace('b'))); // restarts the delay
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);

    expect(backend.set).toHaveBeenCalledTimes(1);
    expect(paths(backend.stored)).toEqual(['D:/code', 'a', 'b']);
  });

  it('honours the delay it was constructed with', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 1_000);
    await store.load();
    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(999);
    expect(backend.set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.set).toHaveBeenCalledTimes(1);
  });
});

describe('AppConfigStore.flush', () => {
  it('saves now and cancels the pending debounced save', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await store.flush();
    expect(backend.set).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(backend.set).toHaveBeenCalledTimes(1); // the timer did not fire a second save
  });

  it('serialises writes: a save waits for the one before it, and the last update wins', async () => {
    const backend = fakeBackend();
    const gate = deferred();
    const order: string[] = [];
    backend.set.mockImplementation(async (config: AppConfig) => {
      const tag = paths(config).at(-1) ?? '';
      order.push(`start ${tag}`);
      if (tag === 'first') await gate.promise; // hold the first write open
      backend.stored = structuredClone(config);
      order.push(`end ${tag}`);
    });
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('first')));
    const one = store.flush();
    store.update((d) => void d.workspaces.push(workspace('second')));
    const two = store.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['start first']); // the second write has not begun

    gate.resolve();
    await Promise.all([one, two]);
    expect(order).toEqual(['start first', 'end first', 'start second', 'end second']);
    expect(paths(backend.stored)).toEqual(['D:/code', 'first', 'second']);
  });

  it('writes the value as it was when the save was asked for', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    const flushed = store.flush();
    store.update((d) => void d.workspaces.push(workspace('b'))); // after the snapshot; saved by its own timer
    await flushed;
    expect(paths(backend.set.mock.calls[0][0])).toEqual(['D:/code', 'a']);

    await vi.advanceTimersByTimeAsync(250);
    expect(paths(backend.stored)).toEqual(['D:/code', 'a', 'b']);
  });
});

describe('AppConfigStore errors', () => {
  it('says why a save failed, keeps the change in memory, and never rejects', async () => {
    const backend = fakeBackend();
    backend.set.mockRejectedValue(new Error('disk full'));
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await expect(store.flush()).resolves.toBeUndefined();
    expect(store.error).toBe('Could not save settings: disk full');
    expect(paths(store.value)).toEqual(['D:/code', 'a']);
  });

  it('keeps saving after a failed write, and a successful save clears the error', async () => {
    const backend = fakeBackend();
    backend.set.mockRejectedValueOnce(new Error('disk full'));
    const store = new AppConfigStore(backend, 250);
    await store.load();

    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(250);
    expect(store.error).toContain('disk full');

    store.update((d) => void d.workspaces.push(workspace('b')));
    await vi.advanceTimersByTimeAsync(250);
    expect(store.error).toBeNull();
    expect(paths(backend.stored)).toEqual(['D:/code', 'a', 'b']);
  });

  it('leaves the value alone when the change itself throws', async () => {
    const backend = fakeBackend();
    const store = new AppConfigStore(backend, 250);
    await store.load();
    const before = store.value;

    expect(() =>
      store.update(() => {
        throw new Error('bad edit');
      }),
    ).toThrow('bad edit');
    expect(store.value).toBe(before);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(backend.set).not.toHaveBeenCalled();
  });
});

describe('AppConfigStore after a failed read', () => {
  it('tries again by itself a few times, saving nothing meanwhile', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValue(new Error('locked'));
    const store = new AppConfigStore(backend, 250, [2_000, 5_000]);
    await store.load();
    expect(store.readFailed).toBe(true);
    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.get).toHaveBeenCalledTimes(2);
    expect(store.error).toContain('locked');

    const recovered = vi.fn();
    store.onRecovered(recovered);
    backend.get.mockImplementation(async () => structuredClone(backend.stored));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(backend.get).toHaveBeenCalledTimes(3);
    expect(store.value).toEqual(saved());
    expect(store.readFailed).toBe(false);
    expect(store.error).toBeNull();
    expect(recovered).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(backend.get).toHaveBeenCalledTimes(3);
    expect(backend.set).not.toHaveBeenCalled();
  });

  it('gives up after those, and reads again when asked to', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValue(new Error('line 3: expected a comma'));
    const store = new AppConfigStore(backend, 250, [1_000, 1_000]);
    await store.load();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(backend.get).toHaveBeenCalledTimes(3);
    expect(store.readFailed).toBe(true);

    backend.get.mockImplementation(async () => structuredClone(backend.stored));
    await store.retry();
    expect(store.value).toEqual(saved());
    expect(store.error).toBeNull();
  });

  it('tries by default', async () => {
    const backend = fakeBackend();
    backend.get.mockRejectedValueOnce(new Error('locked'));
    const store = new AppConfigStore(backend);
    await store.load();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.readFailed).toBe(false);
    expect(store.value).toEqual(saved());
  });

  it('retries a failed save when asked to', async () => {
    const backend = fakeBackend();
    backend.set.mockRejectedValueOnce(new Error('disk full'));
    const store = new AppConfigStore(backend, 250);
    await store.load();
    store.update((d) => void d.workspaces.push(workspace('a')));
    await store.flush();
    expect(store.error).toContain('disk full');
    await store.retry();
    expect(store.error).toBeNull();
    expect(paths(backend.stored)).toEqual(['D:/code', 'a']);
  });

  it('saves nothing before the first read has finished either', async () => {
    const backend = fakeBackend();
    const gate = deferred<AppConfig>();
    backend.get.mockImplementation(() => gate.promise);
    const store = new AppConfigStore(backend, 250);
    void store.load();
    store.update((d) => void d.workspaces.push(workspace('a')));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(backend.set).not.toHaveBeenCalled();
    gate.resolve(saved());
    await store.load();
    expect(store.value).toEqual(saved());
  });
});
