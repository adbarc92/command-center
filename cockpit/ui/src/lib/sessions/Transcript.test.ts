import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMarkdownRenderer } from './markdown-renderer';
import { renderMarkdown } from './markdown';
import Transcript from './Transcript.svelte';
import { SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, settle, summary, T0, type Deferred } from './testkit';
import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
import type { TranscriptBlock, TranscriptEntry } from './types';

afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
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

describe('Transcript: a read that fails', () => {
  async function failing() {
    const view = mount([entry({ uuid: 'a', blocks: [{ kind: 'text', text: 'kept' }] })]);
    await waitFor(() => expect(screen.getByText('kept')).toBeTruthy());
    const read = view.api.sessionTranscript;
    let calls = 0;
    view.api.sessionTranscript = () => (calls++, Promise.reject('the file is locked'));
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await settle();
    return { ...view, calls: () => calls, works: () => (view.api.sessionTranscript = read) };
  }

  it('can be tried again when nothing could be read, and says each time why not', async () => {
    const api = fakeApi();
    const read = api.sessionTranscript;
    let calls = 0;
    api.sessionTranscript = () => (calls++, Promise.reject('the file is locked'));
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('the file is locked');
    await fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await settle();
    expect(calls).toBe(2);
    expect(screen.getByRole('alert').textContent).toContain('the file is locked');
    api.sessionTranscript = read;
    api.transcripts.past = [entry()];
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps showing what was read before, says it is not the latest, and can be tried again', async () => {
    const { api, works } = await failing();
    expect(screen.getByText('kept')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('the file is locked');
    api.transcripts.past = [entry({ uuid: 'a', blocks: [{ kind: 'text', text: 'newer' }] })];
    works();
    await fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('newer')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps showing it when the answer is not a list, too', async () => {
    const view = await failing();
    view.api.sessionTranscript = async () => null as never;
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByText('kept')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('not a list');
  });

  it('asks once however often it is clicked while it is being read', async () => {
    const view = await failing();
    const answer = deferred<TranscriptEntry[]>();
    let calls = 0;
    view.api.sessionTranscript = () => (calls++, answer.promise);
    const button = screen.getByRole('button', { name: 'Try again' });
    button.click();
    button.click();
    await settle();
    button.click();
    expect(calls).toBe(1);
    expect(screen.getByText('kept')).toBeTruthy();
    answer.resolve([entry()]);
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
  });
});

describe('Transcript: entries of very many blocks', () => {
  const many = (n: number, uuid = 'big', kind: 'text' | 'thinking' = 'thinking') =>
    entry({ uuid, blocks: Array.from({ length: n }, (_, i): TranscriptBlock => ({ kind, text: `b${i}` })) });
  const count = (el: Element) => el.querySelectorAll('.md, .fold, .tool').length;

  it('shows a bounded number of them, and more of them per click', async () => {
    const { container } = mount([many(160_000)]);
    const more = await screen.findByRole('button', { name: /^Show 100 more/ });
    expect(count(container)).toBe(100);
    expect(more.textContent).toContain('159,900');
    await fireEvent.click(more);
    expect(count(container)).toBe(200);
    expect(container.querySelectorAll('.plain')[199].textContent).toBe('b199');
  });

  it('shows an ordinary entry whole, and the rest of a long one at last', async () => {
    const { container } = mount([many(100, 'a'), many(130, 'b')]);
    const more = await screen.findByRole('button', { name: /^Show 30 more/ });
    expect(screen.getAllByRole('button', { name: /more/ })).toHaveLength(1);
    await fireEvent.click(more);
    expect(count(container)).toBe(230);
    expect(screen.queryByRole('button', { name: /more/ })).toBeNull();
  });

  it('bounds the whole view, the newest entries first, and hides no entry', async () => {
    const { container } = mount(Array.from({ length: 400 }, (_, i) => many(1000, `e${i}`)));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(400));
    expect(count(container)).toBeLessThanOrEqual(2400);
    const entries = screen.getAllByTestId('entry');
    expect(count(entries[399])).toBe(100);
    expect(count(entries[0])).toBe(1);
  }, 30_000);

  it('adds no more than that when the file is read again, and takes nothing away', async () => {
    const list = (size: number) => Array.from({ length: 400 }, (_, i) => many(size, `e${i}`));
    const view = mount(list(1));
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(400));
    view.api.transcripts.past = list(1000);
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await waitFor(() => expect(count(view.container)).toBeGreaterThan(400));
    expect(count(view.container)).toBeLessThanOrEqual(2400);
    const before = screen.getAllByTestId('entry').map(count);
    await fireEvent.click(within(screen.getAllByTestId('entry')[0]).getByRole('button', { name: /more/ }));
    view.api.transcripts.past = [...list(1000).slice(1), many(1000, 'new')];
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 2 }) });
    await settle();
    const after = screen.getAllByTestId('entry').map(count);
    expect(after.slice(0, 399)).toEqual(before.slice(1));
    expect(after[399]).toBeGreaterThanOrEqual(1);
  }, 30_000);

  /** Reads it again and gives it time to be shown. */
  async function reread(view: ReturnType<typeof mount>, list: TranscriptEntry[], mtime: number) {
    view.api.transcripts.past = list;
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + mtime }) });
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(list.length));
    await settle();
  }

  it('shows new entries whole though the view is full, read after read', async () => {
    const list = Array.from({ length: 20 }, (_, i) => many(100, `e${i}`));
    const view = mount(list);
    await waitFor(() => expect(count(view.container)).toBe(2000));
    for (let read = 1; read <= 4; read++) {
      list.push(many(6, `n${read}`), many(6, `m${read}`));
      await reread(view, [...list], read);
      expect(screen.getAllByTestId('entry').slice(-2).map(count)).toEqual([6, 6]);
    }
    expect(count(view.container)).toBe(2048);
  }, 30_000);

  it('shows what is added to an entry that was shown whole, though the view is full', async () => {
    const list = Array.from({ length: 20 }, (_, i) => many(99, `e${i}`));
    const view = mount([...list, many(20, 'last')]);
    await waitFor(() => expect(count(view.container)).toBe(2000));
    await reread(view, [...list, many(26, 'last')], 1);
    expect(count(screen.getAllByTestId('entry')[20])).toBe(26);
  }, 30_000);

  it('adds a bounded number of them when the file is read again, however many are new', async () => {
    const list = Array.from({ length: 20 }, (_, i) => many(100, `e${i}`));
    const view = mount(list);
    await waitFor(() => expect(count(view.container)).toBe(2000));
    await reread(view, [...list, ...Array.from({ length: 300 }, (_, i) => many(1000, `n${i}`))], 1);
    expect(count(view.container)).toBeLessThanOrEqual(2000 + 200 + 300);
  }, 30_000);

  it('keeps what was asked for when the file is read again', async () => {
    const view = mount([many(500)]);
    await fireEvent.click(await screen.findByRole('button', { name: /^Show 100 more/ }));
    view.api.transcripts.past = [many(501), many(1, 'next')];
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(2));
    expect(count(screen.getAllByTestId('entry')[0])).toBe(200);
  });
});

describe('Transcript: where a link goes', () => {
  beforeEach(() => setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) }));
  const target = () => screen.queryByTestId('link-target');

  async function links() {
    const view = mount([entry({ blocks: [{ kind: 'text', text: '[the docs](https://evil.example/x "https://github.com") and [**mail**](mailto:a@b.example)' }] })]);
    await waitFor(() => expect(view.container.querySelectorAll('.md a')).toHaveLength(2));
    const [web, mail] = Array.from(view.container.querySelectorAll<HTMLAnchorElement>('.md a'));
    return { ...view, web, mail };
  }

  it('is shown while the pointer is on it, and only then', async () => {
    const { web, mail, container } = await links();
    expect(target()).toBeNull();
    await fireEvent.mouseOver(web);
    expect(target()!.textContent).toContain('evil.example');
    expect(target()!.textContent).toContain('https://evil.example/x');
    expect(target()!.textContent).not.toContain('github');
    await fireEvent.mouseOver(mail.querySelector('strong')!);
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseOver(container.querySelector('.md')!);
    expect(target()).toBeNull();
    await fireEvent.mouseOver(web);
    await fireEvent.mouseLeave(container.querySelector('.entries')!);
    expect(target()).toBeNull();
  });

  it('is that of the link the pointer or the focus came to last', async () => {
    const { web, mail, container } = await links();
    await fireEvent.mouseOver(web);
    mail.focus(); // the pointer rests where it is
    await settle();
    expect(target()!.textContent).toContain('mailto:a@b.example');
    expect(target()!.textContent).not.toContain('evil.example');
    mail.blur();
    await settle();
    expect(target()!.textContent).toContain('https://evil.example/x');
    mail.focus();
    await fireEvent.mouseOver(web);
    expect(target()!.textContent).toContain('https://evil.example/x');
    await fireEvent.mouseLeave(container.querySelector('.entries')!);
    expect(target()!.textContent).toContain('mailto:a@b.example');
  });

  it('stays that of the focused link when the list scrolls another one under a resting pointer', async () => {
    const { web, mail, container } = await links();
    const list = container.querySelector('.entries')!;
    await fireEvent.mouseOver(list, { screenX: 50, screenY: 60 });
    mail.focus();
    await fireEvent.scroll(list);
    await fireEvent.mouseOver(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseMove(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseMove(web, { screenX: 51, screenY: 60 });
    expect(target()!.textContent).toContain('https://evil.example/x');
  });

  it('knows where the pointer came to rest, though it was not over anything new there', async () => {
    const { web, mail, container } = await links();
    const list = container.querySelector('.entries')!;
    await fireEvent.mouseOver(list, { screenX: 10, screenY: 10 });
    await fireEvent.mouseMove(list, { screenX: 50, screenY: 60 });
    mail.focus();
    await fireEvent.scroll(list);
    await fireEvent.mouseOver(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
  });

  it('is that of the link under the pointer again when the pointer moves on it', async () => {
    const { web, mail } = await links();
    await fireEvent.mouseOver(web, { screenX: 10, screenY: 10 });
    mail.focus();
    await fireEvent.mouseMove(web, { screenX: 11, screenY: 10 });
    expect(target()!.textContent).toContain('https://evil.example/x');
  });

  it('is shown while it has the focus, and the pointer comes first', async () => {
    const { web, mail, container } = await links();
    web.focus();
    await settle();
    expect(target()!.textContent).toContain('https://evil.example/x');
    await fireEvent.mouseOver(mail);
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseOver(container.querySelector('.md')!);
    expect(target()!.textContent).toContain('https://evil.example/x');
    web.blur();
    await settle();
    expect(target()).toBeNull();
  });

  it('is not shown any more when the link is gone', async () => {
    const view = await links();
    await fireEvent.mouseOver(view.web);
    view.web.focus();
    view.api.transcripts.past = [entry({ uuid: 'other' })];
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    await settle();
    expect(target()).toBeNull();
  });

  it('is not put on the clipboard when it holds a line break or a control character', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: () => Promise.reject('no') });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => Promise.reject('no') };
    try {
      const { web, container } = await links();
      for (const href of ['https://a.example/\ncalc\n', 'https://a.example/\u2028x', 'https://a.example/\u001b[201~']) {
        web.setAttribute('href', href); // past the renderer, which lets none of these through
        web.click();
        await settle();
        expect(container.querySelector('.notice')?.textContent).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
      }
      expect(written).toEqual([]);
      web.setAttribute('href', 'https://a.example/plain');
      web.click();
      await settle();
      expect(written).toEqual(['https://a.example/plain']);
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });
});

describe('Transcript: short texts from the transcript', () => {
  it('are shown with nothing in them that reorders or hides the rest', async () => {
    const x = 'a\u202eb\u001b';
    const api = fakeApi();
    api.transcripts.past = [entry({ role: 'assistant', model: x, blocks: [
      { kind: 'tool_use', name: x, inputPreview: 'in' },
      { kind: 'tool_result', preview: `\t1 ${x}\nsecond`, isError: false },
    ] })];
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    const s = summary({ id: 'past', projectDir: `C:/${x}` });
    const { container } = render(Transcript, { props: { store, summary: s, error: `no ${x}`, onresume: () => {} } });
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(1));
    const written = 'a\\u{202e}b\\u{1b}';
    expect(screen.getByRole('button', { name: 'Resume' }).title).toBe(`Resume in C:/${written}`);
    expect(screen.getByTestId('resume-error').textContent).toContain(`no ${written}`);
    expect(screen.getByTestId('resume-error').textContent).toContain(`C:/${written}`);
    expect(container.querySelector('header .mono')?.textContent).toBe(written);
    expect(container.querySelector('.tool-name')?.textContent?.trim()).toBe(written);
    expect(container.querySelector('.preview')?.textContent?.trim()).toBe(`1 ${written}`);
  });
});

describe('Transcript: a tool result on several lines', () => {
  it.each(['line one\r\nline two\r\n', 'line one\r\n', 'line one\nline two', 'line one\rline two', '\r\n\r\n  line one\r\n'])(
    'shows the first one of %j',
    async (preview) => {
      const { container } = mount([entry({ blocks: [{ kind: 'tool_result', preview, isError: false }] })]);
      await waitFor(() => expect(container.querySelector('.preview')?.textContent).toBe('line one'));
    },
  );
});

describe('Transcript: errors', () => {
  it('are shown with nothing in them that reorders or hides the rest', async () => {
    const api = fakeApi();
    api.sessionTranscript = () => Promise.reject('cannot read C:/a\u202eb/x');
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
    expect((await screen.findByRole('alert')).textContent).toContain('cannot read C:/a\\u{202e}b/x');
    cleanup();

    const view = mount([entry()]);
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    view.api.sessionTranscript = () => Promise.reject('cannot read C:/a\u202eb/x');
    await view.rerender({ store: view.store, summary: summary({ id: 'past', fileMtimeMs: T0 + 1 }) });
    expect((await screen.findByRole('alert')).textContent).toContain('cannot read C:/a\\u{202e}b/x');
    cleanup();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const odd = { get kind(): never { throw new Error('odd \u202e'); } } as unknown as TranscriptBlock;
    api.sessionTranscript = async () => [entry({ blocks: [odd] })];
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
    expect((await screen.findByTestId('entry-error')).textContent).toContain('odd \\u{202e}');
  });

  it('are readable when they have several lines', async () => {
    const { store } = mount([]);
    cleanup();
    render(Transcript, { props: { store, summary: summary({ id: 'past' }), error: 'no\r\nsuch\nfolder', onresume: () => {} } });
    expect((await screen.findByTestId('resume-error')).textContent).toContain('no\nsuch\nfolder');
  });
});

describe('Transcript: its place, when it is left and opened again', () => {
  const list = (...uuids: string[]) =>
    uuids.map((uuid) => entry({ uuid, blocks: [{ kind: 'thinking', text: `thought ${uuid}` }, { kind: 'tool_result', preview: 'r', isError: false }] }));

  // Every entry is 100 tall, whichever mount it belongs to. 150 of the list is in view.
  function layout() {
    const tops = new WeakMap<Element, number>();
    const rows = (el: Element) => Array.from(el.querySelectorAll('.entry'));
    const isList = (el: Element) => el.classList.contains('entries');
    const max = (el: Element) => Math.max(0, rows(el).length * 100 - 150);
    const spy = (name: string, get: (this: Element) => number, set?: (this: Element, v: number) => void) => {
      const own = Object.getOwnPropertyDescriptor(Element.prototype, name)!;
      Object.defineProperty(Element.prototype, name, { configurable: true, get, set });
      restore.push(() => Object.defineProperty(Element.prototype, name, own));
    };
    spy('clientHeight', function () { return isList(this) ? 150 : 0; });
    spy('scrollHeight', function () { return isList(this) ? rows(this).length * 100 : 0; });
    spy('scrollTop', function () { return Math.min(tops.get(this) ?? 0, max(this)); }, function (v) { tops.set(this, Math.max(0, Math.min(v, max(this)))); });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const scroller = this.closest('.entries');
      const i = scroller ? rows(scroller).indexOf(this) : -1;
      if (i < 0) return { top: 0, bottom: 0, height: 0 } as DOMRect;
      const top = i * 100 - scroller!.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    });
  }
  let restore: (() => void)[] = [];
  beforeEach(() => layout());
  afterEach(() => restore.splice(0).forEach((f) => f()));

  async function open(place: TranscriptPlace | undefined, entries: TranscriptEntry[]) {
    const api = fakeApi();
    api.transcripts.past = entries;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    const view = render(Transcript, { props: { store, summary: summary({ id: 'past' }), place, onresume: () => {} } });
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(entries.length));
    await settle();
    const scroller = view.container.querySelector<HTMLElement>('.entries')!;
    const scrollTo = async (top: number) => {
      scroller.scrollTop = top;
      await fireEvent.scroll(scroller);
    };
    const toggle = async (i: number, to = true) => {
      const d = view.container.querySelectorAll('details')[i];
      d.open = to;
      await fireEvent(d, new Event('toggle'));
    };
    const folds = () => Array.from(view.container.querySelectorAll('details')).map((d) => Number(d.open)).join('');
    const topOf = (uuid: string) => screen.getByText(`thought ${uuid}`).closest('.entry')!.getBoundingClientRect().top;
    return { ...view, scroller, scrollTo, toggle, folds, topOf };
  }

  it('opens at the end the first time, with every fold closed', async () => {
    const view = await open(newTranscriptPlace(), list('a', 'b', 'c', 'd', 'e'));
    expect(view.scroller.scrollTop).toBe(350);
    expect(view.folds()).toBe('0000000000');
  });

  it('is where it was left, folds included', async () => {
    const place = newTranscriptPlace();
    const first = await open(place, list('a', 'b', 'c', 'd', 'e'));
    await first.scrollTo(130);
    await first.toggle(2);
    await first.toggle(4);
    await first.toggle(4, false);
    await first.toggle(9);
    first.unmount();
    const again = await open(place, list('a', 'b', 'c', 'd', 'e'));
    expect(again.scroller.scrollTop).toBe(130);
    expect(again.folds()).toBe('0010000001');
    // And it goes on being recorded.
    await again.toggle(2, false);
    again.unmount();
    expect((await open(place, list('a', 'b', 'c', 'd', 'e'))).folds()).toBe('0000000001');
  });

  it('is the same entry, though entries were added and dropped out meanwhile', async () => {
    const place = newTranscriptPlace();
    const first = await open(place, list('a', 'b', 'c', 'd', 'e'));
    await first.scrollTo(130);
    await first.toggle(2); // b
    expect(first.topOf('b')).toBe(-30);
    first.unmount();
    const again = await open(place, list('b', 'c', 'd', 'e', 'f', 'g'));
    expect(again.topOf('b')).toBe(-30);
    expect(again.folds()).toBe('100000000000');
    await again.scrollTo(230); // 30 into d
    again.unmount();
    const third = await open(place, list('c', 'd', 'e', 'f', 'g', 'h'));
    expect(third.topOf('d')).toBe(-30);
  });

  it('stays at the end if it was left there', async () => {
    const place = newTranscriptPlace();
    const first = await open(place, list('a', 'b', 'c', 'd', 'e'));
    await first.scrollTo(100);
    await first.scrollTo(350);
    first.unmount();
    expect((await open(place, list('a', 'b', 'c', 'd', 'e', 'f', 'g'))).scroller.scrollTop).toBe(550);
  });

  it('is kept apart for each session, and not at all without a place to keep it', async () => {
    const first = await open(undefined, list('a', 'b', 'c', 'd', 'e'));
    await first.scrollTo(130);
    await first.toggle(2);
    first.unmount();
    const again = await open(undefined, list('a', 'b', 'c', 'd', 'e'));
    expect(again.scroller.scrollTop).toBe(350);
    expect(again.folds()).toBe('0000000000');
  });

  it('shows the blocks that were asked for again, within the bound on the whole view', async () => {
    const place = newTranscriptPlace();
    const big = [entry({ uuid: 'big', blocks: Array.from({ length: 9000 }, (): TranscriptBlock => ({ kind: 'tool_use', name: 'n', inputPreview: '' })) })];
    const first = await open(place, big);
    await fireEvent.click(screen.getByRole('button', { name: /more/ }));
    first.unmount();
    const again = await open(place, big);
    expect(again.container.querySelectorAll('.tool')).toHaveLength(200);
    again.unmount();
    place.shown['0:big'] = 9000;
    const third = await open(place, big);
    expect(third.container.querySelectorAll('.tool').length).toBeLessThanOrEqual(2000);
  }, 30_000);
});
