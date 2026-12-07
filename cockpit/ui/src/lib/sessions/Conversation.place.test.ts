import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from './Conversation.svelte';
import { SessionsStore } from './store.svelte';
import { agent, agentSays, calls, entry, notice, operator, queued, results } from './talk-testkit';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, settle, summary, T0 } from './testkit';
import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
import type { LiveStatus, TranscriptBlock, TranscriptEntry } from './types';

// Where the conversation is scrolled to, what is open in it, and how much of it is shown.

// jsdom has no layout, so it is given: every part is 100 tall, the summary 100 or as tall as asked,
// in the order they are in. 150 of it is in view.
const VIEW = 150;
let summaryHeight = 100;
let restore: (() => void)[] = [];
let skipped = 0;

function layout() {
  const tops = new WeakMap<Element, number>();
  const isList = (el: Element) => el.classList.contains('body');
  const parts = (el: Element) => Array.from(el.querySelectorAll<HTMLElement>('[data-anchor]'));
  const height = (el: HTMLElement) => (el.dataset.testid === 'summary' ? summaryHeight : 100);
  const total = (el: Element) => parts(el).reduce((sum, part) => sum + height(part), 0);
  const max = (el: Element) => Math.max(0, total(el) - VIEW);
  const define = (name: string, get: (this: Element) => number, set?: (this: Element, v: number) => void) => {
    const own = Object.getOwnPropertyDescriptor(Element.prototype, name)!;
    Object.defineProperty(Element.prototype, name, { configurable: true, get, set });
    restore.push(() => Object.defineProperty(Element.prototype, name, own));
  };
  define('clientHeight', function () { return isList(this) ? VIEW : 0; });
  define('scrollHeight', function () { return isList(this) ? total(this) : 0; });
  define('scrollTop', function () { return Math.min(tops.get(this) ?? 0, max(this)); }, function (v) { tops.set(this, Math.max(0, Math.min(v, max(this)))); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const scroller = this.closest('.body');
    const rect = (top: number, h: number) => ({ top, bottom: top + h, height: h }) as DOMRect;
    if (!scroller || scroller === this) return rect(0, 0);
    if (this.classList.contains('talk')) return rect(-scroller.scrollTop, total(scroller));
    const list = parts(scroller);
    const i = list.indexOf(this as HTMLElement);
    if (i < 0) return rect(0, 0);
    return rect(list.slice(0, i).reduce((sum, part) => sum + height(part), 0) - scroller.scrollTop, height(this as HTMLElement));
  });
}

beforeEach(() => {
  summaryHeight = 100;
  skipped = 0;
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
});
afterEach(() => {
  cleanup();
  restore.splice(0).forEach((f) => f());
  vi.restoreAllMocks();
});

let mtime = T0;
async function mount(entries: TranscriptEntry[], { place, shown = false, live = 'idle' }: { place?: TranscriptPlace; shown?: boolean; live?: LiveStatus } = {}) {
  const api = fakeApi({ sessions: [summary({ id: 'past' })] });
  api.transcripts.past = entries;
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  if (shown) {
    api.live = [liveSession({ sessionId: 'past', status: live })];
    await store.start();
    store.openSession('past');
  }
  const view = render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null, place } });
  await settle(5);
  const scroller = view.container.querySelector<HTMLElement>('.body')!;
  const scrollTo = async (top: number) => {
    scroller.scrollTop = top;
    await fireEvent.scroll(scroller);
  };
  const reread = async (list: TranscriptEntry[]) => {
    api.transcripts.past = list;
    skipped += 2000;
    await view.rerender({ summary: summary({ id: 'past', fileMtimeMs: ++mtime }) });
    await settle(6);
  };
  const topOf = (text: string) => screen.getByText(text).closest('[data-anchor]')!.getBoundingClientRect().top;
  return { ...view, api, store, scroller, scrollTo, reread, topOf };
}
/** One turn that goes on, with a part for each text. */
const texts = (...list: string[]) => list.map((text) => agentSays(text, { uuid: text }));
const done = (text: string, over: Partial<TranscriptEntry> = {}) => agentSays(text, { uuid: text, stopReason: 'end_turn', ...over });
const pill = () => screen.queryByRole('button', { name: /^Go to the/ });

describe('where it opens', () => {
  beforeEach(layout);

  it('is the end of a turn that goes on', async () => {
    const { scroller } = await mount([operator('Go', { uuid: 'o' }), ...texts('a', 'b', 'c', 'd')]);
    expect(scroller.scrollTop).toBe(350);
    expect(pill()).toBeNull();
  });

  it('is the summary, with as much before it as fits', async () => {
    const { topOf } = await mount([operator('Go', { uuid: 'o' }), ...texts('a', 'b', 'c'), done('It is done.')]);
    expect(topOf('It is done.')).toBe(50);
    expect(topOf('c')).toBe(-50);
  });

  it('is the top of the summary when that is too tall to be seen whole', async () => {
    summaryHeight = 900;
    const { topOf } = await mount([operator('Go', { uuid: 'o' }), ...texts('a', 'b', 'c'), done('It is done.')]);
    expect(topOf('It is done.')).toBeGreaterThanOrEqual(0);
    expect(topOf('It is done.')).toBeLessThanOrEqual(30);
  });

  it('is the new summary when the operator was at the end as it came', async () => {
    summaryHeight = 900;
    const { reread, topOf } = await mount([operator('Go', { uuid: 'o' }), ...texts('a', 'b')], { shown: true });
    await reread([operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('It is done.')]);
    expect(topOf('It is done.')).toBeGreaterThanOrEqual(0);
    expect(topOf('It is done.')).toBeLessThanOrEqual(30);
  });
});

describe('it never moves while the operator reads', () => {
  beforeEach(layout);

  it('further up, whatever is added below; a button leads to what is new', async () => {
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b', 'c', 'd')];
    const { scrollTo, reread, topOf, scroller } = await mount(turn);
    await scrollTo(130);
    expect(topOf('a')).toBe(-30);
    expect(pill()!.textContent).toMatch(/newest/);
    await reread([...turn, done('It is done.')]);
    expect(topOf('a')).toBe(-30);
    expect(pill()!.textContent).toMatch(/summary/);
    await fireEvent.click(pill()!);
    await settle();
    expect(topOf('It is done.')).toBe(50);
    expect(pill()).toBeNull();
    expect(document.activeElement).toBe(scroller);
  });

  it('a summary, though the agent goes on after it', async () => {
    summaryHeight = 120;
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('First ending.')];
    const { reread, topOf } = await mount(turn, { shown: true });
    const before = topOf('First ending.');
    await reread([...turn, notice('x', 'Agent ended'), ...texts('c', 'd')]);
    expect(topOf('First ending.')).toBe(before);
    await reread([...turn, notice('x', 'Agent ended'), ...texts('c', 'd'), done('Second ending.')]);
    expect(topOf('First ending.')).toBe(before);
    expect(pill()!.textContent).toMatch(/summary/);
  });

  it('the end of a long summary, whatever changes around it', async () => {
    summaryHeight = 900;
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('It is done.')];
    const { api, scrollTo, scroller, reread, topOf } = await mount(turn, { shown: true });
    await scrollTo(scroller.scrollHeight);
    const before = topOf('It is done.');
    expect(before).toBe(-750);
    api.agents.past = [agent({ id: 'x' })];
    await reread([...turn, notice('x', 'Agent ended')]);
    expect(topOf('It is done.')).toBe(before);
    await reread([...turn, notice('x', 'Agent ended'), operator('Next', { uuid: 'n' })]);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEW);
  });

  it('but goes to the card that says the agent waits, when it was at the end', async () => {
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), calls({ id: 'c' })];
    const { api, scroller, store } = await mount(turn, { shown: true, live: 'busy' });
    const before = scroller.scrollTop;
    api.live = [liveSession({ sessionId: 'past', status: 'waiting' })];
    await store.poll();
    await settle();
    expect(screen.getByTestId('waiting-card').getBoundingClientRect().top).toBe(50);
    expect(scroller.scrollTop).toBe(before + 100);
  });

  it('but goes to the newer summary when nobody was there to read the first', async () => {
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('First ending.')];
    const { reread, topOf } = await mount(turn); // in no tab
    await reread([...turn, ...texts('c', 'd'), done('Second ending.')]);
    expect(topOf('Second ending.')).toBe(50);
  });

  it('but goes to the newer summary when the window was in the tray as it came, and not once it is back', async () => {
    // WebView2 is not told when its window is hidden or minimised: `document.hidden` stays false.
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('First ending.')];
    const { api, reread, topOf } = await mount(turn, { shown: true });
    api.showWindow(false);
    const second = [...turn, ...texts('c', 'd'), done('Second ending.')];
    await reread(second);
    expect(topOf('Second ending.')).toBe(50);

    api.showWindow(true);
    await reread([...second, ...texts('e', 'f'), done('Third ending.')]);
    expect(topOf('Second ending.')).toBe(50);
    expect(pill()!.textContent).toMatch(/summary/);
  });

  it('but follows the operator’s own next message', async () => {
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b'), done('First ending.')];
    const { reread, scroller } = await mount(turn, { shown: true });
    await reread([...turn, queued('And more'), ...texts('c', 'd', 'e')]);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEW);
  });

  it('an earlier turn’s lines stay open when a turn begins below what is read', async () => {
    const turn = [operator('Go', { uuid: 'o' }), ...texts('a', 'b', 'c', 'd'), done('Ending.')];
    const { scrollTo, reread, topOf } = await mount(turn);
    await scrollTo(130);
    await reread([...turn, operator('Next', { uuid: 'p' }), ...texts('e')]);
    expect(topOf('a')).toBe(-30);
  });

  it('keeps what is being read in place when parts above it drop out', async () => {
    const { scrollTo, reread, topOf } = await mount(texts('a', 'b', 'c', 'd', 'e', 'f'));
    await scrollTo(230);
    expect(topOf('c')).toBe(-30);
    await reread(texts('b', 'c', 'd', 'e', 'f', 'g'));
    expect(topOf('c')).toBe(-30);
    await reread(texts('b', 'c', 'd', 'e', 'f', 'g', 'h')); // added below
    expect(topOf('c')).toBe(-30);
  });

  it('keeps what is being read in place when the read begins after it', async () => {
    const { scrollTo, scroller, reread, topOf } = await mount(texts('a', 'b', 'c', 'd', 'e', 'f'));
    await scrollTo(130);
    expect(topOf('c')).toBe(70);
    await reread(texts('c', 'd', 'e', 'f', 'g', 'h'));
    expect(topOf('c')).toBe(70);
    scroller.scrollTop = 430;
    await reread(texts('e', 'f', 'g', 'h', 'i', 'j'));
    expect(topOf('e')).toBe(-30);
  });

  it('follows the end only if it is at the end when the new list arrives', async () => {
    const { api, scroller, reread, topOf } = await mount(texts('a', 'b', 'c', 'd', 'e'));
    await reread(texts('b', 'c', 'd', 'e', 'f', 'g'));
    expect(scroller.scrollTop).toBe(550);
    const answer = deferred<TranscriptEntry[]>();
    api.sessionTranscript = () => answer.promise;
    await reread([]);
    scroller.scrollTop = 310; // scrolled up while it was being read: 10 into d
    expect(topOf('d')).toBe(-10);
    answer.resolve(texts('c', 'd', 'e', 'f', 'g', 'h'));
    await settle(5);
    expect(topOf('d')).toBe(-10);
  });

  it('stays when earlier messages are put above, so that they are in sight', async () => {
    const last = [operator('Last', { uuid: 'l' }), ...texts('a', 'b', 'c'), done('Done.')];
    const { api, scrollTo, scroller } = await mount(last);
    await scrollTo(0);
    api.transcripts.past = [operator('Earlier', { uuid: 'e' }), done('Was done.'), ...last];
    await fireEvent.click(screen.getByRole('button', { name: /earlier messages/ }));
    await settle(6);
    expect(screen.getByRole('button', { name: /Earlier/ })).toBeTruthy();
    expect(scroller.scrollTop).toBe(0);
  });
});

describe('its place, when it is left and opened again', () => {
  beforeEach(layout);

  /** One turn, with a fold and a text for each id. */
  const list = (...ids: string[]) => ids.flatMap((id) => [calls({ id: `c-${id}`, target: `cmd ${id}` }), results(`c-${id}`), agentSays(`text ${id}`, { uuid: id })])
    .map((e, i) => ({ ...e, uuid: `${ids[Math.floor(i / 3)]}${i % 3}` }));
  const foldButtons = () => screen.getAllByTestId('fold').map((el) => within(el).getAllByRole('button')[0]);
  const folds = () => foldButtons().map((b) => (b.getAttribute('aria-expanded') === 'true' ? 1 : 0)).join('');

  it('opens with every fold closed the first time', async () => {
    await mount(list('a', 'b', 'c'), { place: newTranscriptPlace() });
    expect(folds()).toBe('000');
  });

  it('is where it was left, folds included', async () => {
    const place = newTranscriptPlace();
    const first = await mount(list('a', 'b', 'c', 'd', 'e'), { place });
    await first.scrollTo(130);
    for (const i of [1, 2, 2, 4]) await fireEvent.click(foldButtons()[i]);
    first.unmount();
    const again = await mount(list('a', 'b', 'c', 'd', 'e'), { place });
    expect(again.scroller.scrollTop).toBe(130);
    expect(folds()).toBe('01001');
    // And it goes on being recorded.
    await fireEvent.click(foldButtons()[1]);
    again.unmount();
    await mount(list('a', 'b', 'c', 'd', 'e'), { place });
    expect(folds()).toBe('00001');
  });

  it('is the same part, though some were added and some dropped out meanwhile', async () => {
    const place = newTranscriptPlace();
    const first = await mount(list('a', 'b', 'c', 'd', 'e'), { place });
    await first.scrollTo(330); // 30 into the text of b
    await fireEvent.click(foldButtons()[1]);
    expect(first.topOf('text b')).toBe(-30);
    first.unmount();
    const again = await mount(list('b', 'c', 'd', 'e', 'f', 'g'), { place });
    expect(again.topOf('text b')).toBe(-30);
    expect(folds()).toBe('100000');
  });

  it('stays at the end if it was left there', async () => {
    const place = newTranscriptPlace();
    const first = await mount(texts('a', 'b', 'c', 'd', 'e'), { place });
    await first.scrollTo(100);
    await first.scrollTo(350);
    first.unmount();
    expect((await mount(texts('a', 'b', 'c', 'd', 'e', 'f', 'g'), { place })).scroller.scrollTop).toBe(550);
  });

  it('is not at the end any more after something was opened there', async () => {
    const place = newTranscriptPlace();
    const view = await mount([operator('One', { uuid: '1' }), done('1 done'), operator('Two', { uuid: '2' }), ...texts('a', 'b'), done('2 done')], { place });
    await view.scrollTo(0);
    await fireEvent.click(screen.getByTestId('turn-line'));
    await settle();
    view.unmount();
    expect(place.atEnd).toBe(false);
    await mount([operator('One', { uuid: '1' }), done('1 done'), operator('Two', { uuid: '2' }), ...texts('a', 'b'), done('2 done')], { place });
    expect(screen.getByTestId('turn-line').getAttribute('aria-expanded')).toBe('true');
  });

  it('is not kept at all without a place to keep it', async () => {
    const first = await mount(list('a', 'b', 'c'));
    await first.scrollTo(130);
    await fireEvent.click(foldButtons()[1]);
    first.unmount();
    const again = await mount(list('a', 'b', 'c'));
    expect(again.scroller.scrollTop).toBe(450);
    expect(folds()).toBe('000');
  });
});

describe('a conversation of very many parts', () => {
  const count = (el: ParentNode) => el.querySelectorAll('[data-testid="prose"], [data-testid="call"]').length;
  const many = (n: number, uuid = 'big') =>
    entry({ uuid, role: 'assistant', userKind: null, blocks: Array.from({ length: n }, (_, i): TranscriptBlock => ({ kind: 'text', text: `${uuid}-${i}` })) });
  const manyCalls = (n: number, uuid = 'calls') =>
    entry({ uuid, role: 'assistant', userKind: null, blocks: Array.from({ length: n }, (_, i): TranscriptBlock => ({ kind: 'tool_use', name: 'n', inputPreview: '', id: `${uuid}${i}`, tool: 'command', target: `t${i}` })) });

  it('shows a bounded number of a turn’s, the last ones, and more of them per click', async () => {
    const { container } = await mount([operator('Go'), many(20_000)]);
    expect(count(container)).toBe(100);
    expect(screen.getByText('big-19999')).toBeTruthy();
    const more = screen.getByRole('button', { name: /^Show 100 more/ });
    expect(more.textContent).toContain('19,900');
    await fireEvent.click(more);
    expect(count(container)).toBe(200);
    expect(screen.getByText('big-19800')).toBeTruthy();
  }, 30_000);

  it('shows an ordinary turn whole, and the rest of a longer one at last', async () => {
    const { container } = await mount([operator('Go'), many(130)]);
    await fireEvent.click(screen.getByRole('button', { name: /^Show 30 more/ }));
    expect(count(container)).toBe(130);
    expect(screen.queryByRole('button', { name: /^Show .*more/ })).toBeNull();
    cleanup();
    await mount([operator('Go'), many(100)]);
    expect(screen.queryByRole('button', { name: /^Show .*more/ })).toBeNull();
  });

  it('shows nothing of a closed fold, and a bounded number of an open one', async () => {
    const { container } = await mount([operator('Go'), manyCalls(5000)]);
    expect(count(container)).toBe(0);
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    expect(count(container)).toBe(100);
    await fireEvent.click(screen.getByRole('button', { name: /^Show 100 more/ }));
    expect(count(container)).toBe(200);
  });

  it('shows a bounded number of lines for turns, and more of them per click before it reads more', async () => {
    const { api } = await mount(Array.from({ length: 250 }, (_, i) => [operator(`Say ${i}`, { uuid: `o${i}` }), agentSays(`x${i}`)]).flat());
    expect(screen.getAllByTestId('turn-line')).toHaveLength(100);
    expect(screen.getByText('Say 248')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /earlier messages/ }));
    expect(screen.getAllByTestId('turn-line')).toHaveLength(200);
    expect(api.callsTo('sessionTranscript')).toHaveLength(1);
  });

  it('bounds the whole view when much is open in it, the newest first', async () => {
    const place = newTranscriptPlace();
    const list = Array.from({ length: 60 }, (_, i) => [operator(`Say ${i}`, { uuid: `o${i}` }), many(1000, `e${i}`)]).flat();
    for (let i = 0; i < 60; i++) place.folds.add(`t:0:turn:o${i}`);
    const { container } = await mount(list, { place });
    const turns = Array.from(container.querySelectorAll('[data-testid="turn"]'));
    expect(turns).toHaveLength(60);
    expect(count(turns[59])).toBe(100);
    expect(count(turns[0])).toBe(1);
    expect(count(container)).toBeLessThanOrEqual(2060);
  }, 60_000);

  it('keeps what was asked for when the file is read again, and shows what is new', async () => {
    const { container, reread } = await mount([operator('Go', { uuid: 'o' }), many(500)]);
    await fireEvent.click(screen.getByRole('button', { name: /^Show 100 more/ }));
    await reread([operator('Go', { uuid: 'o' }), many(500), many(6, 'next')]);
    expect(count(container)).toBe(206);
    expect(screen.getByText('big-300')).toBeTruthy();
  });

  it('shows what was asked for again, within the bound on the whole view', async () => {
    const place = newTranscriptPlace();
    const list = [operator('Go', { uuid: 'o' }), manyCalls(9000)];
    const first = await mount(list, { place });
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    await fireEvent.click(screen.getByRole('button', { name: /^Show 100 more/ }));
    first.unmount();
    const again = await mount(list, { place });
    expect(count(again.container)).toBe(200);
    again.unmount();
    for (const key of Object.keys(place.shown)) place.shown[key] = 9000;
    const third = await mount(list, { place });
    expect(count(third.container)).toBeLessThanOrEqual(2000);
    expect(count(third.container)).toBeGreaterThan(200);
  }, 60_000);

  it('puts thousands of entries and a huge result on screen without holding up the page', async () => {
    const list = Array.from({ length: 1000 }, (_, i) => [calls({ id: `c${i}` }), results({ id: `c${i}`, preview: 'x'.repeat(i === 999 ? 2_000_000 : 10) })]).flat();
    const started = performance.now();
    const { container } = await mount([operator('Go'), ...list, done('Done.')]);
    expect(performance.now() - started).toBeLessThan(3000);
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    expect(container.textContent!.length).toBeLessThan(200_000);
    const [last] = screen.getAllByTestId('call').slice(-1);
    await fireEvent.click(last.querySelector('button[aria-expanded]')!);
    expect(last.textContent!.length).toBeLessThan(100_000);
    expect(last.textContent).toMatch(/only the beginning/i);
  }, 30_000);

  it('keeps an open fold when the read begins at it', async () => {
    const turn = (...ids: string[]) => ids.flatMap((id) => [calls({ id, target: `cmd ${id}` }), results(id), agentSays(`text ${id}`)]).map((e, i) => ({ ...e, uuid: `${ids[Math.floor(i / 3)]}${i % 3}` }));
    const { reread } = await mount(turn('a', 'b', 'c'));
    await fireEvent.click(within(screen.getAllByTestId('fold')[1]).getByRole('button'));
    await reread(turn('b', 'c', 'd'));
    await waitFor(() => expect(screen.getAllByTestId('fold')).toHaveLength(4));
    expect(within(screen.getAllByTestId('fold')[1]).getByTestId('call').textContent).toContain('cmd b');
    expect(screen.getAllByTestId('call')).toHaveLength(1);
  });
});
