import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerMarkdownRenderer, markdownRenderer, setMarkdownRenderer, type WorkerLike } from './markdown-renderer';
import { parseMarkdown } from './markdown';
import { MAX_SOURCE } from './markdown-renderer';

/** A worker the test drives by hand. */
class FakeWorker implements WorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  posted: { id: number; text: string }[] = [];
  terminated = false;
  postMessage(message: unknown): void {
    this.posted.push(message as { id: number; text: string });
  }
  terminate(): void {
    this.terminated = true;
  }
  ready(): void {
    this.onmessage?.({ data: { ready: true } });
  }
  answer(html: unknown, index = this.posted.length - 1): void {
    this.onmessage?.({ data: { id: this.posted[index].id, html } });
  }
}

let workers: FakeWorker[];
let renderer: WorkerMarkdownRenderer;
const make = () => {
  const w = new FakeWorker();
  workers.push(w);
  return w;
};

beforeEach(() => {
  vi.useFakeTimers();
  workers = [];
  renderer = new WorkerMarkdownRenderer(make, { timeoutMs: 1000, startMs: 5000 });
});
afterEach(() => {
  vi.useRealTimers();
  setMarkdownRenderer(null);
});

describe('WorkerMarkdownRenderer', () => {
  it('parses in the worker and remembers the result', async () => {
    expect(renderer.cached('**a**')).toBeUndefined();
    const result = renderer.render('**a**');
    workers[0].ready();
    expect(workers[0].posted[0].text).toBe('**a**');
    workers[0].answer(parseMarkdown('**a**'));
    expect(await result).toContain('<strong>a</strong>');
    expect(renderer.cached('**a**')).toContain('<strong>a</strong>');
    await renderer.render('**a**');
    expect(workers[0].posted).toHaveLength(1);
  });

  it('sanitises what the worker sends back', async () => {
    const result = renderer.render('x');
    workers[0].ready();
    workers[0].answer('<p onclick="a()">ok<img src=x onerror="a()"><a href="javascript:a()">l</a></p><script>a()</script>');
    const html = await result;
    expect(html).toContain('ok');
    expect(html).not.toMatch(/<img|<script|onclick|javascript:/);
  });

  it('terminates a worker that takes too long, shows that text plain, and carries on with a new one', async () => {
    const slow = renderer.render('slow');
    workers[0].ready();
    const next = renderer.render('next');
    vi.advanceTimersByTime(999);
    expect(workers[0].terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(workers[0].terminated).toBe(true);
    expect(await slow).toBeNull();
    expect(renderer.cached('slow')).toBeNull();

    workers[1].ready();
    expect(workers[1].posted.map((m) => m.text)).toEqual(['next']);
    workers[1].answer('<p>next</p>');
    expect(await next).toBe('<p>next</p>');

    // A slow text is not tried again, and a late answer from the old worker changes nothing.
    workers[0].answer('<p>late</p>');
    expect(await renderer.render('slow')).toBeNull();
  });

  it('does not count the time the worker takes to load against the text', async () => {
    const result = renderer.render('a');
    vi.advanceTimersByTime(4000);
    workers[0].ready();
    workers[0].answer('<p>a</p>');
    expect(await result).toBe('<p>a</p>');
  });

  it('never sends a text over the size cap', async () => {
    expect(await renderer.render('x'.repeat(MAX_SOURCE + 1))).toBeNull();
    expect(workers).toHaveLength(0);
    expect(renderer.cached('x'.repeat(MAX_SOURCE + 1))).toBeNull();
  });

  it('shows plain text when the answer is not usable', async () => {
    for (const bad of [null, undefined, 5, '<b>'.repeat(50_000), '<blockquote>'.repeat(600)]) {
      const r = new WorkerMarkdownRenderer(make);
      const result = r.render('x');
      const w = workers[workers.length - 1];
      w.ready();
      w.answer(bad);
      expect(await result).toBeNull();
    }
  });

  it('shows plain text when the worker fails on it, and recovers', async () => {
    const first = renderer.render('a');
    workers[0].ready();
    workers[0].onerror?.({});
    expect(await first).toBeNull();
    const second = renderer.render('b');
    workers[1].ready();
    workers[1].answer('<p>b</p>');
    expect(await second).toBe('<p>b</p>');
  });

  it('gives up for good when the worker cannot be started', async () => {
    const results = [renderer.render('a'), renderer.render('b')];
    for (let i = 0; i < 3; i++) workers[i].onerror?.({});
    expect(await Promise.all(results)).toEqual([null, null]);
    expect(await renderer.render('c')).toBeNull();
    expect(workers).toHaveLength(3);

    const refused = new WorkerMarkdownRenderer(() => {
      throw new Error('refused');
    });
    expect(await refused.render('a')).toBeNull();
  });

  it('gives up on a worker that never loads', async () => {
    const result = renderer.render('a');
    vi.advanceTimersByTime(15_000);
    expect(await result).toBeNull();
    expect(workers).toHaveLength(3);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('renders what was asked for last first, and each text once', async () => {
    void renderer.render('a');
    void renderer.render('b');
    const c = renderer.render('c');
    expect(renderer.render('c')).toBe(c);
    workers[0].ready();
    workers[0].answer('<p>c</p>');
    workers[0].answer('<p>b</p>');
    workers[0].answer('<p>a</p>');
    await c;
    expect(workers[0].posted.map((m) => m.text)).toEqual(['c', 'b', 'a']);
  });

  it('keeps the cache within bounds', async () => {
    const size = MAX_SOURCE - 10;
    for (let i = 0; i < 100; i++) {
      const result = renderer.render(String(i).padEnd(size));
      workers[0].ready();
      workers[0].answer('<p>x</p>');
      await result;
    }
    expect(renderer.cached('0'.padEnd(size))).toBeUndefined();
    expect(renderer.cached('99'.padEnd(size))).toBe('<p>x</p>');
  });
});

describe('markdownRenderer', () => {
  it('never parses on the page when there are no workers', async () => {
    expect(typeof Worker).toBe('undefined');
    expect(markdownRenderer().cached('**a**')).toBeNull();
    expect(await markdownRenderer().render('**a**')).toBeNull();
  });

  it('starts the worker file, and the two understand each other', async () => {
    vi.useRealTimers();
    const started: { url: string; options: unknown }[] = [];
    // Runs the real worker file, in place of a thread of its own.
    vi.stubGlobal('Worker', class implements WorkerLike {
      onmessage: WorkerLike['onmessage'] = null;
      onerror: WorkerLike['onerror'] = null;
      #scope = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: (data: unknown) => this.onmessage?.({ data }),
      };
      constructor(url: URL, options: unknown) {
        started.push({ url: String(url), options });
        vi.stubGlobal('self', this.#scope);
        vi.resetModules();
        void import('./markdown.worker');
      }
      postMessage = (data: unknown) => this.#scope.onmessage?.({ data });
      terminate = () => {};
    });
    try {
      setMarkdownRenderer(null);
      expect(await markdownRenderer().render('**a** <b>\n\n- [x] done')).toMatch(
        /^<p><strong>a<\/strong> &lt;b&gt;<\/p>\s*<ul>\s*<li>\[x\]\s+done<\/li>\s*<\/ul>\s*$/,
      );
      expect(await markdownRenderer().render('*b*')).toBe('<p><em>b</em></p>\n');
      expect(started).toHaveLength(1);
      expect(started[0].url).toMatch(/\/markdown\.worker\.ts(\?|$)/);
      expect(started[0].options).toEqual({ type: 'module' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
