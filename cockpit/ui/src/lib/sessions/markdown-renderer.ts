// Renders transcript Markdown without holding up the page.
//
// The parser takes minutes on some short texts ("*a " repeated), so it runs in a worker, one
// text at a time, and the worker is terminated when a text takes too long. What comes back is
// sanitised here. Whatever goes wrong, the answer is null and the view shows the text as text.

import { sanitize } from './sanitize';

export interface MarkdownRenderer {
  /** Safe HTML already at hand, null to show the text as text, undefined when not rendered yet. */
  cached(text: string): string | null | undefined;
  /** The same, rendering if need be. Never rejects. */
  render(text: string): Promise<string | null>;
}

/** The part of `Worker` used here. */
export interface WorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

/** Longer texts are shown as text. */
export const MAX_SOURCE = 64_000;
const MAX_CACHED_CHARS = 4_000_000;
const MAX_FAILED_STARTS = 3;

interface Job {
  id: number;
  text: string;
  resolve: (html: string | null) => void;
}

export class WorkerMarkdownRenderer implements MarkdownRenderer {
  readonly #makeWorker: () => WorkerLike;
  readonly #timeoutMs: number;
  readonly #startMs: number;
  #worker: WorkerLike | null = null;
  #ready = false;
  #failedStarts = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #nextId = 1;
  #queue: Job[] = [];
  #current: Job | null = null;
  #pending = new Map<string, Promise<string | null>>();
  #cache = new Map<string, string | null>();
  #cachedChars = 0;

  constructor(makeWorker: () => WorkerLike, options: { timeoutMs?: number; startMs?: number } = {}) {
    this.#makeWorker = makeWorker;
    this.#timeoutMs = options.timeoutMs ?? 1000;
    this.#startMs = options.startMs ?? 10_000;
  }

  cached(text: string): string | null | undefined {
    return text.length > MAX_SOURCE ? null : this.#cache.get(text);
  }

  render(text: string): Promise<string | null> {
    const known = this.cached(text);
    if (known !== undefined) return Promise.resolve(known);
    let result = this.#pending.get(text);
    if (!result) {
      result = new Promise((resolve) => this.#queue.push({ id: this.#nextId++, text, resolve }));
      this.#pending.set(text, result);
      this.#pump();
    }
    return result;
  }

  #pump(): void {
    if (this.#current || this.#queue.length === 0) return;
    if (this.#failedStarts >= MAX_FAILED_STARTS) {
      for (const job of this.#queue.splice(0)) this.#settle(job, null);
    } else if (!this.#worker) {
      this.#start();
    } else if (this.#ready) {
      // The newest first: it is the likeliest to be on screen.
      const job = this.#queue.pop()!;
      this.#current = job;
      this.#timer = setTimeout(() => this.#fail(), this.#timeoutMs);
      this.#worker.postMessage({ id: job.id, text: job.text });
    }
  }

  #start(): void {
    let worker: WorkerLike;
    try {
      worker = this.#makeWorker();
    } catch {
      this.#failedStarts++;
      this.#pump();
      return;
    }
    this.#worker = worker;
    this.#timer = setTimeout(() => this.#fail(), this.#startMs);
    worker.onmessage = (event) => {
      if (worker === this.#worker) this.#onMessage(event.data as { ready?: unknown; id?: unknown; html?: unknown } | null);
    };
    worker.onerror = () => {
      if (worker === this.#worker) this.#fail();
    };
  }

  #onMessage(data: { ready?: unknown; id?: unknown; html?: unknown } | null): void {
    if (!this.#ready) {
      if (!data?.ready) return;
      clearTimeout(this.#timer);
      this.#ready = true;
      this.#failedStarts = 0;
      this.#pump();
      return;
    }
    const job = this.#current;
    if (!job || data?.id !== job.id) return;
    clearTimeout(this.#timer);
    this.#current = null;
    let html: string | null = null;
    try {
      if (typeof data.html === 'string') html = sanitize(data.html);
    } catch {
      // Shown as text.
    }
    this.#settle(job, html);
    this.#pump();
  }

  /** The worker failed to start, failed on a text, or took too long: replace it. */
  #fail(): void {
    clearTimeout(this.#timer);
    const job = this.#current;
    this.#worker?.terminate();
    this.#worker = null;
    this.#current = null;
    if (!this.#ready) this.#failedStarts++;
    this.#ready = false;
    if (job) this.#settle(job, null);
    this.#pump();
  }

  #settle(job: Job, html: string | null): void {
    this.#pending.delete(job.text);
    this.#cache.set(job.text, html);
    this.#cachedChars += job.text.length + (html?.length ?? 0);
    for (const [text, old] of this.#cache) {
      if (this.#cachedChars <= MAX_CACHED_CHARS) break;
      this.#cache.delete(text);
      this.#cachedChars -= text.length + (old?.length ?? 0);
    }
    job.resolve(html);
  }
}

const textOnly: MarkdownRenderer = { cached: () => null, render: async () => null };

let shared: MarkdownRenderer | null = null;

/** The renderer the app uses. Without workers everything stays text; nothing is parsed on the page. */
export function markdownRenderer(): MarkdownRenderer {
  shared ??=
    typeof Worker === 'undefined'
      ? textOnly
      : new WorkerMarkdownRenderer(
          () => new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' }) as WorkerLike,
        );
  return shared;
}

/** Replaces it, for tests. Null goes back to the default. */
export function setMarkdownRenderer(renderer: MarkdownRenderer | null): void {
  shared = renderer;
}
