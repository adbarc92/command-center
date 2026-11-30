import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMarkdownRenderer } from './markdown-renderer';
import Transcript from './Transcript.svelte';
import { SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, settle, summary, T0, type Deferred } from './testkit';
import type { TranscriptEntry } from './types';

afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const entry = (over: Partial<TranscriptEntry> = {}): TranscriptEntry => ({
  uuid: 'u1',
  timestampMs: T0,
  role: 'user',
  model: null,
  blocks: [{ kind: 'text', text: 'hello' }],
  ...over,
});

function mount(entries: unknown) {
  const api = fakeApi({ sessions: [summary({ id: 'past' })] });
  api.transcripts.past = entries as TranscriptEntry[];
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  const view = render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
  return { ...view, api, store };
}

describe('Transcript: entries it did not expect', () => {
  it('shows entries that share an empty uuid', async () => {
    mount([entry({ uuid: '', blocks: [{ kind: 'text', text: 'one' }] }), entry({ uuid: '', blocks: [{ kind: 'text', text: 'two' }] })]);
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(2));
    expect(screen.queryByText(/Reading the transcript/)).toBeNull();
    expect(screen.getByText('one')).toBeTruthy();
    expect(screen.getByText('two')).toBeTruthy();
  });

  it.each([1e300, -8.64e15 - 1, Infinity, 'soon'])('shows an entry whose time is %s', async (timestampMs) => {
    const { container } = mount([entry({ timestampMs: timestampMs as number })]);
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(1));
    expect(screen.getByText('hello')).toBeTruthy();
    expect(container.querySelector('time')).toBeNull();
  });

  it('says so in place when one entry cannot be shown, and shows the others', async () => {
    const { container } = mount([entry({ blocks: null as never }), entry({ uuid: 'u2', blocks: [{ kind: 'text', text: 'fine' }] })]);
    await waitFor(() => expect(screen.getByText('fine')).toBeTruthy());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not be shown');
    expect(screen.queryByText(/Reading the transcript/)).toBeNull();
  });

  it.each([[null], [undefined], [{}], ['x']])('shows an error when the transcript is %j instead of a list', async (value) => {
    const { container, api } = mount([]);
    cleanup();
    api.sessionTranscript = async () => value as never;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not be read'));
    expect(screen.queryByText(/Reading the transcript/)).toBeNull();
    void container;
  });

  it.each([[''], [undefined], [null], [new Error('')], [{ message: '' }], [() => {}], [{ message: Object.create(null) }]])('shows an error when the read fails with %o', async (reason) => {
    const { api } = mount([]);
    cleanup();
    api.sessionTranscript = () => Promise.reject(reason);
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not be read'));
    expect(screen.queryByText(/Reading the transcript/)).toBeNull();
    for (const p of screen.getByRole('alert').querySelectorAll('p')) expect(p.textContent).not.toMatch(/^\s*(null|undefined)?\s*$/);
  });
  it('tries an entry again when the transcript is read again', async () => {
    const { container, api, rerender, store } = mount([entry({ blocks: null as never })]);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    api.transcripts.past = [entry({ blocks: [{ kind: 'text', text: 'better' }] })];
    await rerender({ store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await waitFor(() => expect(screen.getByText('better')).toBeTruthy());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('Transcript: a list that moves on', () => {
  const fold = (uuid: string, over: Partial<TranscriptEntry> = {}): TranscriptEntry =>
    entry({ uuid, blocks: [{ kind: 'thinking', text: `thought ${uuid}` }], ...over });
  let mtime = T0;
  /** Reads the transcript again and gives it the time to be shown. */
  async function reread(view: ReturnType<typeof mount>, list: unknown) {
    view.api.transcripts.past = list as TranscriptEntry[];
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: ++mtime }) });
    await settle();
  }
  const open = (container: Element) =>
    Array.from(container.querySelectorAll('details')).map((d) => `${d.querySelector('.plain')!.textContent}${d.open ? ' open' : ''}`);

  it('keeps an open fold on its entry when the first entry drops out', async () => {
    const view = mount(['a', 'b', 'c'].map((u) => fold(u)));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(3));
    view.container.querySelectorAll('details')[1].open = true;
    await reread(view, ['b', 'c', 'd'].map((u) => fold(u)));
    expect(open(view.container)).toEqual(['thought b open', 'thought c', 'thought d']);
  });

  it.each([
    ['empty', ['', '', '']],
    ['repeated', ['x', 'x', 'y', 'x']],
    ['like a key', ['x', '0:x', '1:x', 'x', '0:0:x']],
    ['missing', [undefined, 'undefined', null, 'null', undefined]],
  ])('shows every entry when ids are %s, before and after the list moves on', async (_, ids) => {
    const list = (from: number) =>
      [...ids.slice(from), ...ids].map((uuid, i) => entry({ uuid: uuid as string, blocks: [{ kind: 'text', text: `t${from}-${i}` }] }));
    const view = mount(list(0));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(ids.length * 2));
    await reread(view, list(1));
    expect(screen.getAllByTestId('entry').map((el) => el.querySelector('.md')!.textContent)).toEqual(list(1).map((e) => (e.blocks[0] as { text: string }).text));
  });

  it('says so in place when an entry is not an entry at all', async () => {
    const { container } = mount([null, entry({ uuid: 'u2' }), 5]);
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    expect(container.querySelectorAll('[data-testid="entry-error"]')).toHaveLength(2);
  });

  it('forgets an entry that could not be shown once it drops out', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = mount([fold('a', { blocks: null as never }), fold('b')]);
    await waitFor(() => expect(view.container.querySelectorAll('[data-testid="entry-error"]')).toHaveLength(1));
    errors.mockClear();
    await reread(view, [fold('b'), fold('c')]);
    expect(open(view.container)).toEqual(['thought b', 'thought c']);
    expect(view.container.querySelector('[data-testid="entry-error"]')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  // jsdom has no layout, so it is given: each entry is as tall as asked, in the order they are in.
  function fakeLayout(container: Element, scrollTop: number, height: (el: Element) => number = () => 100) {
    const scroller = container.querySelector<HTMLElement>('.entries')!;
    const rows = () => Array.from(scroller.querySelectorAll('.entry'));
    const total = () => rows().reduce((sum, el) => sum + height(el), 0);
    let top = scrollTop;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 150 },
      scrollHeight: { get: total },
      scrollTop: { get: () => Math.max(0, Math.min(top, total() - 150)), set: (v: number) => void (top = v) },
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const list = rows();
      const i = list.indexOf(this);
      if (i < 0) return { top: 0, bottom: 0, height: 0 } as DOMRect;
      const y = list.slice(0, i).reduce((sum, el) => sum + height(el), 0) - scroller.scrollTop;
      return { top: y, bottom: y + height(this), height: height(this) } as DOMRect;
    });
    return { scroller, topOf: (text: string) => screen.getByText(text).closest('.entry')!.getBoundingClientRect().top };
  }
  const texts = (...list: string[]) => list.map((t) => entry({ uuid: t, blocks: [{ kind: 'text', text: t }] }));

  it('keeps what is being read in place when entries above it drop out', async () => {
    const view = mount(texts('a', 'b', 'c', 'd', 'e', 'f'));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(6));
    const { topOf } = fakeLayout(view.container, 230); // 30 into c
    expect(topOf('c')).toBe(-30);
    await reread(view, texts('b', 'c', 'd', 'e', 'f', 'g'));
    expect(topOf('c')).toBe(-30);
    await reread(view, texts('b', 'c', 'd', 'e', 'f', 'g', 'h')); // added below
    expect(topOf('c')).toBe(-30);
  });

  it('keeps the next entry in place when the one at the top drops out too', async () => {
    const view = mount(texts('a', 'b', 'c', 'd', 'e', 'f'));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(6));
    const { scroller, topOf } = fakeLayout(view.container, 130); // 30 into b
    expect(topOf('c')).toBe(70);
    await reread(view, texts('c', 'd', 'e', 'f', 'g', 'h'));
    expect(topOf('c')).toBe(0); // as near as it can be: nothing is above it any more
    scroller.scrollTop = 230; // 30 into e
    await reread(view, texts('e', 'f', 'g', 'h', 'i', 'j'));
    expect(topOf('e')).toBe(-30);
  });

  it('follows the end only if it is at the end when the new list arrives', async () => {
    const view = mount(texts('a', 'b', 'c', 'd', 'e'));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(5));
    const { scroller, topOf } = fakeLayout(view.container, 350);
    await reread(view, texts('b', 'c', 'd', 'e', 'f', 'g'));
    expect(scroller.scrollTop).toBe(450);
    const answer = deferred<TranscriptEntry[]>();
    view.api.sessionTranscript = () => answer.promise;
    await reread(view, []);
    scroller.scrollTop = 210; // scrolled up while it was being read: 10 into d
    expect(topOf('d')).toBe(-10);
    answer.resolve(texts('c', 'd', 'e', 'f', 'g', 'h'));
    await settle();
    expect(topOf('d')).toBe(-10);
  });
});
describe('Transcript: links', () => {
  let opened: unknown[][];
  beforeEach(() => {
    opened = [];
    vi.spyOn(window, 'open').mockImplementation(((...args: unknown[]) => (opened.push(args), null)) as typeof window.open);
  });

  // The link is put in the container by hand: what is tested is the handler, not the rendering.
  async function link() {
    const { container } = mount([entry()]);
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(1));
    const a = document.createElement('a');
    a.href = 'https://example.com';
    container.querySelector('.entries')!.append(a);
    return a;
  }
  const aux = (button: number) => new MouseEvent('auxclick', { bubbles: true, cancelable: true, button });

  it.each([2, 3, 4])('does not open a link on auxclick of button %i, and leaves the event alone', async (button) => {
    const event = aux(button);
    (await link()).dispatchEvent(event);
    await settle();
    expect(opened).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  it('opens a link on a middle click, outside the app window', async () => {
    const event = aux(1);
    (await link()).dispatchEvent(event);
    await settle();
    expect(opened).toEqual([['https://example.com', '_blank', 'noopener,noreferrer']]);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('Transcript: Markdown that is slow to parse', () => {
  it.each([
    ['', '*a '], ['', 'a_'], ['', '[a]('], ['', '_a'], ['www.', '?!'],
  ])('shows %j then %j repeated without holding up the page', async (head, unit) => {
    const text = head + unit.repeat(63_000 / unit.length);
    const started = performance.now();
    const { container } = mount([entry({ blocks: [{ kind: 'text', text }] })]);
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(1), { timeout: 60_000 });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(container.querySelector('.md')?.textContent).toBe(text);
  }, 300_000);
});
describe('Transcript: Markdown arrives after the text', () => {
  let asked: string[];
  let answers: Record<string, Deferred<string | null>>;
  beforeEach(() => {
    asked = [];
    answers = {};
    setMarkdownRenderer({
      cached: () => undefined,
      render: (text) => (asked.push(text), (answers[text] ??= deferred()).promise),
    });
  });
  const texts = (...list: string[]) => list.map((text, i) => entry({ uuid: `u${i}`, blocks: [{ kind: 'text', text }] }));

  it('shows the text as text at once, then the rendered form', async () => {
    const { container } = mount(texts('**a** <b>x</b>\nsecond line'));
    await waitFor(() => expect(asked).toHaveLength(1));
    const md = container.querySelector('.md')!;
    expect(md.textContent).toBe('**a** <b>x</b>\nsecond line');
    expect(md.querySelector('b')).toBeNull();
    answers[asked[0]].resolve('<p><strong>a</strong></p>');
    await waitFor(() => expect(md.querySelector('strong')?.textContent).toBe('a'));
    expect(md.textContent).toBe('a');
  });

  it('keeps the text when it could not be rendered', async () => {
    const { container } = mount(texts('**a**'));
    await waitFor(() => expect(asked).toHaveLength(1));
    answers['**a**'].resolve(null);
    await settle();
    expect(container.querySelector('.md')?.textContent).toBe('**a**');
  });

  it('does not put an answer for old text over new text', async () => {
    const { container, api, rerender, store } = mount(texts('old'));
    await waitFor(() => expect(asked).toEqual(['old']));
    api.transcripts.past = texts('new');
    await rerender({ store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await waitFor(() => expect(asked).toEqual(['old', 'new']));
    answers.old.resolve('<p>OLD</p>');
    await settle();
    expect(container.querySelector('.md')?.textContent).toBe('new');
  });

  it('renders only what comes near the visible part', async () => {
    let seen!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    const observed = new Set<Element>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof seen) {
        seen = callback;
      }
      observe = (el: Element) => void observed.add(el);
      unobserve = (el: Element) => void observed.delete(el);
      disconnect = () => observed.clear();
    });
    const { unmount } = mount(texts('a', 'b', 'c'));
    await waitFor(() => expect(observed.size).toBe(3));
    expect(asked).toEqual([]);
    const [, b] = observed;
    seen([{ target: b, isIntersecting: true }, { target: [...observed][0], isIntersecting: false }]);
    expect(asked).toEqual(['b']);
    expect(observed.size).toBe(2);
    unmount();
    expect(observed.size).toBe(0);
  });

  // jsdom has no layout, so the heights are given: each block is 100 tall as text, 300 rendered.
  function fakeLayout(container: Element, scrollTop: number) {
    const scroller = container.querySelector<HTMLElement>('.entries')!;
    const blocks = Array.from(container.querySelectorAll<HTMLElement>('.md > div'));
    const height = (el: Element) => (el.querySelector('p') ? 300 : 100);
    const total = () => blocks.reduce((sum, el) => sum + height(el), 0);
    let top = scrollTop;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 150 },
      scrollHeight: { get: total },
      scrollTop: { get: () => top, set: (v: number) => void (top = Math.max(0, Math.min(v, total() - 150))) },
    });
    scroller.getBoundingClientRect = () => ({ top: 0, height: 150 }) as DOMRect;
    blocks.forEach((el, i) => {
      el.getBoundingClientRect = () =>
        ({ top: blocks.slice(0, i).reduce((sum, b) => sum + height(b), 0) - top, height: height(el) }) as DOMRect;
    });
    return { scroller, blocks };
  }

  it('keeps what is being read in place when something above it grows, and when something below does', async () => {
    const { container } = mount(texts('a', 'b', 'c', 'd', 'e'));
    await waitFor(() => expect(asked).toHaveLength(5));
    const { scroller, blocks } = fakeLayout(container, 200); // block c is at the top
    answers.a.resolve('<p>A</p>');
    await waitFor(() => expect(blocks[0].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(400);
    expect(blocks[2].getBoundingClientRect().top).toBe(0);
    answers.e.resolve('<p>E</p>');
    await waitFor(() => expect(blocks[4].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(400);
  });

  it('stays at the end when it is at the end', async () => {
    const { container } = mount(texts('a', 'b', 'c'));
    await waitFor(() => expect(asked).toHaveLength(3));
    const { scroller, blocks } = fakeLayout(container, 150);
    answers.c.resolve('<p>C</p>');
    await waitFor(() => expect(blocks[2].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(350);
  });
});
