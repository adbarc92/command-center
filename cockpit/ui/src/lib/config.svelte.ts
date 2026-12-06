// The one owner of the persisted app config (`AppConfig`, see ./sessions/types).
//
// Every view reads `appConfig.value` and changes it through `appConfig.update(...)`. Nothing
// else calls `config_get` / `config_set`: the backend stores the whole document, so two
// writers doing their own read-modify-write would overwrite each other.

import { invoke } from '@tauri-apps/api/core';
import { mockFlags } from './sessions/mock-flags';
import type { AppConfig } from './sessions/types';

/** True inside the Tauri shell; false in a plain browser (`npm run dev`) and in tests. */
export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    workspaces: [],
    profiles: [
      {
        id: 'claude',
        label: 'Claude Code',
        program: 'claude',
        newArgs: ['--session-id', '{sessionId}'],
        resumeArgs: ['--resume', '{sessionId}'],
        source: 'claude-code',
      },
      { id: 'shell', label: 'Terminal', program: '', newArgs: [], resumeArgs: null, source: null },
    ],
    defaultProfileId: 'claude',
    ui: {},
  };
}

export interface ConfigBackend {
  get(): Promise<AppConfig>;
  set(config: AppConfig): Promise<void>;
}

const tauriBackend: ConfigBackend = {
  get: () => invoke<AppConfig>('config_get'),
  set: (config) => invoke<void>('config_set', { config }),
};

const STORAGE_KEY = 'command-center.config';
/** With `?mock` in the address, settings of their own that start with the mock's profiles. */
const mocked = mockFlags().profiles;
const storageKey = mocked ? `${STORAGE_KEY}.mock` : STORAGE_KEY;

/** Plain-browser stand-in, so the UI can be developed without the shell. */
const browserBackend: ConfigBackend = {
  async get() {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (raw) return JSON.parse(raw) as AppConfig;
    return mocked ? (await import('./sessions/mock-config')).mockConfig() : defaultConfig();
  },
  async set(config) {
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(config));
  },
};

/** The failure in words, without the "Error: " that `String(new Error(...))` adds. */
function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Fills in whatever a saved config lacks, so readers can rely on every field. An older or
 * hand-edited file may be missing fields or hold the wrong type in one.
 */
export function normalizeConfig(saved: unknown): AppConfig {
  const defaults = defaultConfig();
  if (typeof saved !== 'object' || saved === null) return defaults;
  const config = { ...defaults, ...(saved as Partial<AppConfig>) };
  if (!Array.isArray(config.workspaces)) config.workspaces = defaults.workspaces;
  if (!Array.isArray(config.profiles) || config.profiles.length === 0) config.profiles = defaults.profiles;
  if (typeof config.defaultProfileId !== 'string') config.defaultProfileId = defaults.defaultProfileId;
  if (typeof config.ui !== 'object' || config.ui === null) config.ui = defaults.ui;
  const editor: unknown = config.editor;
  if (editor !== undefined && (typeof editor !== 'object' || editor === null || typeof (editor as { preset?: unknown }).preset !== 'string')) {
    delete config.editor; // as if none were chosen
  }
  return config;
}

export class AppConfigStore {
  /** The current config. Replaced, never mutated: treat it as read-only. */
  value = $state.raw<AppConfig>(defaultConfig());
  /** True once `load()` has finished, whether or not it found a saved config. */
  loaded = $state(false);
  /** The last load or save failure, in words; null when the last one succeeded. */
  error = $state<string | null>(null);
  /** True while the saved config could not be read. Nothing is written in that state: the
   *  value in memory is the defaults, and saving it would replace the operator's real config. */
  readFailed = $state(false);

  #backend: ConfigBackend;
  #saveDelayMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #writes: Promise<void> = Promise.resolve();
  #loading: Promise<void> | null = null;
  /** A read has succeeded, so what is in memory is based on what is saved. */
  #readOnce = false;
  #retryDelaysMs: readonly number[];
  #retries = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #recovered = new Set<() => void>();

  /** A failed read is tried again by itself after each of `retryDelaysMs` in turn. */
  constructor(backend?: ConfigBackend, saveDelayMs = 250, retryDelaysMs: readonly number[] = [2_000, 5_000, 15_000]) {
    this.#backend = backend ?? (inTauri() ? tauriBackend : browserBackend);
    this.#saveDelayMs = saveDelayMs;
    this.#retryDelaysMs = retryDelaysMs;
  }

  /**
   * Reads the saved config. After a successful read, later calls return the same promise and
   * do not read again. After a failed read, the next call tries again, and so does a timer a
   * few times; once that succeeds, the saved config replaces whatever was changed in memory in
   * the meantime.
   */
  load(): Promise<void> {
    this.#loading ??= (async () => {
      if (this.#retryTimer) clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
      try {
        this.value = normalizeConfig(await this.#backend.get());
        const recovered = this.readFailed;
        this.#readOnce = true;
        this.readFailed = false;
        this.error = null;
        if (recovered) for (const call of this.#recovered) call();
      } catch (err) {
        this.readFailed = true;
        this.#loading = null;
        this.error = `Could not read the saved settings, so changes will not be saved: ${reason(err)}`;
        const delay = this.#retryDelaysMs[this.#retries++];
        if (delay !== undefined) this.#retryTimer = setTimeout(() => void this.load(), delay);
      } finally {
        this.loaded = true;
      }
    })();
    return this.#loading;
  }

  /** Does what last failed again: the read, else the save. */
  retry(): Promise<void> {
    return this.readFailed ? this.load() : this.flush();
  }

  /** Calls `fn` when the config is read after all, following a failure. Returns the way to stop. */
  onRecovered(fn: () => void): () => void {
    this.#recovered.add(fn);
    return () => this.#recovered.delete(fn);
  }

  /**
   * Applies `change` to a copy of the config, makes that copy current, and saves it shortly
   * after. Changes made before `load()` finishes would be overwritten by it, so wait for
   * `loaded` before calling this from startup code.
   */
  update(change: (draft: AppConfig) => void): void {
    const draft = structuredClone(this.value);
    change(draft);
    this.value = draft;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush(), this.#saveDelayMs);
  }

  /** Saves now. Writes are serialised, so the last update always wins. */
  flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    // Failed, or still under way for the first time.
    if (this.readFailed || (this.#loading && !this.#readOnce)) return this.#writes;
    const snapshot = this.value;
    this.#writes = this.#writes.then(async () => {
      try {
        await this.#backend.set(snapshot);
        this.error = null;
      } catch (err) {
        this.error = `Could not save settings: ${reason(err)}`;
      }
    });
    return this.#writes;
  }

  /** True when a change is waiting for its debounced save. */
  get hasPendingSave(): boolean {
    return this.#timer !== null;
  }

  /** Resolves once every change made so far is saved (or its save has failed). */
  settled(): Promise<void> {
    return this.hasPendingSave ? this.flush() : this.#writes;
  }

  /** Takes the config the backend saved as current: what a keyed-profile command returns. */
  adopt(saved: AppConfig): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.value = normalizeConfig(saved);
  }
}

export const appConfig = new AppConfigStore();

// A change made just before the window closes would otherwise wait out the debounce and be
// lost. This is best effort: the write is asynchronous and the page may be gone before it ends.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (appConfig.hasPendingSave) void appConfig.flush();
  });
}
