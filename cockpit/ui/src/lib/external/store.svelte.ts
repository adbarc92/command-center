// The external sources the operator added, and what their feeds show, read on a clock of their
// own. A read that fails keeps the last good items for a while, to cover a source rewriting its
// feed; turning a source off drops its items at once.

import { errorText } from '../sessions/format';
import { defaultExternalApi, type ExternalApi, type SourceChange } from './api';
import type { ShownFeed } from './logic';
import type { Feed, FeedRead, SourceEntry } from './types';

/** How often the feeds are read. */
export const READ_MS = 5_000;
/** How long the last good items stay after a read that failed. */
export const KEEP_MS = 30_000;

export interface ExternalOptions {
  now?: () => number;
  readMs?: number;
}

export class ExternalSources {
  #api: ExternalApi | null;
  #makeApi: () => ExternalApi;
  #now: () => number;
  #readMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #good = new Map<string, { feed: Feed; atMs: number }>();
  /** Bumped by every change, so a read that a change overtakes is dropped. */
  #generation = 0;

  entries = $state.raw<SourceEntry[]>([]);
  feeds = $state.raw<ShownFeed[]>([]);
  /** The last read's time. */
  readAtMs = $state(0);
  /** Why the last command failed; null when it did not. */
  error = $state<string | null>(null);
  /** Why the last read of the feeds failed; null when it did not. */
  readError = $state<string | null>(null);
  running = $state(false);

  constructor(api?: ExternalApi | (() => ExternalApi), options: ExternalOptions = {}) {
    this.#api = typeof api === 'object' ? api : null;
    this.#makeApi = typeof api === 'function' ? api : defaultExternalApi;
    this.#now = options.now ?? (() => Date.now());
    this.#readMs = options.readMs ?? READ_MS;
  }

  get api(): ExternalApi {
    return (this.#api ??= this.#makeApi());
  }

  #refreshIfVisible = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void this.refresh();
  };

  /** Starts reading; again does nothing. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loadEntries().then(() => this.refresh());
    this.#timer = setInterval(this.#refreshIfVisible, this.#readMs);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.#refreshIfVisible);
  }

  /** Stops reading and forgets every item: the feature is off. */
  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.#refreshIfVisible);
    this.running = false;
    this.#generation++;
    this.#good.clear();
    this.feeds = [];
  }

  async loadEntries(): Promise<void> {
    try {
      this.entries = await this.api.list();
      this.error = null;
    } catch (e) {
      this.error = errorText(e);
    }
  }

  async refresh(): Promise<void> {
    if (!this.running) return;
    const generation = this.#generation;
    let reads: FeedRead[];
    try {
      reads = await this.api.read();
      this.readError = null;
    } catch (e) {
      this.readError = errorText(e);
      return;
    }
    if (generation !== this.#generation || !this.running) return;
    this.#apply(reads);
  }

  #apply(reads: readonly FeedRead[]): void {
    const now = this.#now();
    const keys = new Set(reads.map((r) => r.key));
    for (const key of [...this.#good.keys()]) if (!keys.has(key)) this.#good.delete(key);
    this.feeds = reads.map((r) => {
      if (r.feed) this.#good.set(r.key, { feed: r.feed, atMs: now });
      // A rewrite in progress looks like these; a newer version or a feed that leads away shows nothing.
      if (r.problem === 'newerVersion' || r.problem === 'away') this.#good.delete(r.key);
      const good = this.#good.get(r.key);
      const feed = r.feed ?? (good && now - good.atMs <= KEEP_MS ? good.feed : null);
      return { key: r.key, label: r.label, path: r.path, attention: r.attention, feed, problem: r.problem };
    });
    this.readAtMs = now;
  }

  /** Opens the file picker; the new source is read at once. */
  async add(): Promise<SourceEntry | null> {
    try {
      const added = await this.api.add();
      this.error = null;
      if (added) await this.#changed();
      return added;
    } catch (e) {
      this.error = errorText(e);
      return null;
    }
  }

  async set(key: string, change: SourceChange): Promise<void> {
    // Off hides its items everywhere before anything is saved.
    if (change.enabled === false) this.#drop(key);
    else if (change.label !== undefined || change.attention !== undefined)
      this.feeds = this.feeds.map((f) => (f.key === key ? { ...f, label: change.label ?? f.label, attention: change.attention ?? f.attention } : f));
    let failed: string | null = null;
    try {
      await this.api.set(key, change);
    } catch (e) {
      failed = errorText(e);
    }
    await this.#changed();
    this.error = failed;
  }

  async remove(key: string): Promise<void> {
    this.#drop(key);
    let failed: string | null = null;
    try {
      await this.api.remove(key);
    } catch (e) {
      failed = errorText(e);
    }
    await this.#changed();
    this.error = failed;
  }

  #drop(key: string): void {
    this.#generation++;
    this.#good.delete(key);
    this.feeds = this.feeds.filter((f) => f.key !== key);
  }

  async #changed(): Promise<void> {
    this.#generation++;
    await this.loadEntries();
    await this.refresh();
  }
}

/** The app's one instance. */
export const externalSources = new ExternalSources();
