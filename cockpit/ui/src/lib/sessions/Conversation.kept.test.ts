import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from './Conversation.svelte';
import { SessionsStore } from './store.svelte';
import { agent, agentSays, calls, entry, operator, queued, results } from './talk-testkit';
import { FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
import type { LiveStatus, SessionAgent, TranscriptBlock, TranscriptEntry } from './types';

// What stays on screen from read to read, when reads are as the app's backend answers them: without
// a number from the last line that the operator began a turn with, and never past its limits.

const BLOCKS = 2000;
function answer(file: readonly TranscriptEntry[], count?: number): TranscriptEntry[] {
  const list: TranscriptEntry[] = [];
  let blocks = 0;
  for (const line of [...file].reverse()) {
    blocks += line.blocks.length;
    if (list.length >= (count ?? BLOCKS) || blocks > BLOCKS) break;
    list.unshift(line);
    if (count === undefined && line.userKind === 'operator') break;
  }
  return list;
}

// jsdom has no layout, so it is given: every part is 100 tall, and 150 of them are in view.
const VIEW = 150;
let restore: (() => void)[] = [];
function layout() {
  const tops = new WeakMap<Element, number>();
  const isList = (el: Element) => el.classList.contains('body');
  const parts = (el: Element) => Array.from(el.querySelectorAll<HTMLElement>('[data-anchor]'));
  const max = (el: Element) => Math.max(0, parts(el).length * 100 - VIEW);
  const define = (name: string, get: (this: Element) => number, set?: (this: Element, v: number) => void) => {
    const own = Object.getOwnPropertyDescriptor(Element.prototype, name)!;
    Object.defineProperty(Element.prototype, name, { configurable: true, get, set });
    restore.push(() => Object.defineProperty(Element.prototype, name, own));
  };
  define('clientHeight', function () { return isList(this) ? VIEW : 0; });
  define('scrollTop', function () { return Math.min(tops.get(this) ?? 0, max(this)); }, function (v) { tops.set(this, Math.max(0, Math.min(v, max(this)))); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const scroller = this.closest('.body');
    const rect = (top: number, h: number) => ({ top, bottom: top + h, height: h }) as DOMRect;
    if (!scroller || scroller === this) return rect(0, 0);
    if (this.classList.contains('talk')) return rect(-scroller.scrollTop, parts(scroller).length * 100);
    const i = parts(scroller).indexOf(this as HTMLElement);
    return i < 0 ? rect(0, 0) : rect(i * 100 - scroller.scrollTop, 100);
  });
}

let skipped = 0;
beforeEach(() => {
  skipped = 0;
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
});
afterEach(() => {
  cleanup();
  restore.splice(0).forEach((f) => f());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

interface Options {
  place?: TranscriptPlace;
  live?: LiveStatus;
  agents?: SessionAgent[];
  over?: Parameters<typeof summary>[0];
}
let mtime = T0;
async function mount(file: TranscriptEntry[], { place, live, agents = [], over }: Options = {}) {
  const pty = live ? ptyInfo({ ptyId: 'p', sessionId: 'sess-1', startedAtMs: T0 - 7_200_000 }) : null;
  const api = fakeApi({ sessions: [summary(over)], ptys: pty ? [pty] : [] });
  const files: Record<string, TranscriptEntry[]> = { 'sess-1': file };
  const counts: (number | undefined)[] = [];
  api.sessionTranscript = async (_key, id, count) => (counts.push(count), answer(files[id] ?? [], count));
  api.agents['sess-1'] = agents;
  if (live) api.live = [liveSession({ status: live, ptyId: 'p' })];
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  await store.start();
  await settle();
  const view = render(Conversation, { props: { store, summary: summary(over), pty, place } });
  await settle(5);
  const scroller = view.container.querySelector<HTMLElement>('.body')!;
  const scrollTo = async (top: number) => {
    scroller.scrollTop = top;
    await fireEvent.scroll(scroller);
  };
  const reread = async (list: TranscriptEntry[]) => {
    files['sess-1'] = list;
    skipped += 2000;
    await view.rerender({ summary: summary({ ...over, fileMtimeMs: ++mtime }) });
    await settle(8);
  };
  const topOf = (text: string) => screen.getByText(text).closest('[data-anchor]')!.getBoundingClientRect().top;
  return { ...view, api, store, files, counts, scroller, scrollTo, reread, topOf };
}

const says = (...list: string[]) => list.map((text) => agentSays(text, { uuid: text }));
const asks = (text: string) => operator(text, { uuid: text });
const done = (text: string) => agentSays(text, { uuid: text, stopReason: 'end_turn' });
const lines = () => screen.queryAllByTestId('turn-line').map((el) => el.getAttribute('aria-label') ?? el.querySelector('.title')!.textContent);
const earlier = () => screen.queryByRole('button', { name: /earlier messages/ });
const texts = () => screen.queryAllByTestId('prose').map((el) => el.textContent);

describe('when the operator sends the next message', () => {
  const one = [asks('One'), ...says('a', 'b'), done('One is done.')];

  it('the turn that was on screen stays, open', async () => {
    const { reread } = await mount(one);
    await reread([...one, asks('Two')]);
    expect(lines()).toEqual(['Earlier turn: One']);
    expect(screen.getByText('One is done.')).toBeTruthy();
    expect(screen.getByText('Two')).toBeTruthy();
    expect(texts()).toEqual(['a', 'b']);
    await reread([...one, asks('Two'), ...says('c')]);
    expect(texts()).toEqual(['a', 'b', 'c']);
  });

  it('and those before it are a line each, unless the operator opened them', async () => {
    const two = [...one, asks('Two'), done('Two is done.')];
    const three = [...two, asks('Three'), done('Three is done.')];
    const { reread } = await mount(one);
    await reread(two);
    await reread(three);
    expect(lines()).toEqual(['One', 'Earlier turn: Two']);
    await fireEvent.click(screen.getAllByTestId('turn-line')[0]);
    await reread([...three, asks('Four')]);
    expect(lines()).toEqual(['Earlier turn: One', 'Two', 'Earlier turn: Three']);
  });

  it('what was written before it and not read yet is there, too', async () => {
    const { reread, counts } = await mount([asks('One'), ...says('a')]);
    await reread([asks('One'), ...says('a', 'b'), done('One is done.'), asks('Two'), ...says('c')]);
    expect(texts()).toEqual(['a', 'b', 'c']);
    expect(screen.getByText('One is done.')).toBeTruthy();
    expect(counts.filter((n) => n !== undefined)).toEqual([402]);
    expect(lines()).toEqual(['Earlier turn: One']);
  });

  it('what is read does not move', async () => {
    layout();
    const { scrollTo, reread, topOf } = await mount([asks('One'), ...says('a', 'b', 'c', 'd'), done('One is done.')]);
    await scrollTo(130);
    expect(topOf('a')).toBe(-30);
    const more = [asks('One'), ...says('a', 'b', 'c', 'd'), done('One is done.'), asks('Two'), ...says('e', 'f')];
    await reread(more);
    expect(topOf('a')).toBe(-30);
    await reread([...more, done('Two is done.'), asks('Three')]);
    expect(topOf('a')).toBe(-30);
    expect(texts()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('what came in the meantime is said to be missing when there is too much of it', async () => {
    const { reread, counts } = await mount(one);
    const flood = Array.from({ length: 2100 }, (_, i) => agentSays(`f${i}`, { uuid: `f${i}` }));
    await reread([...one, ...flood, asks('Two'), ...says('c')]);
    expect(counts.filter((n) => n !== undefined)).toEqual([402, 2000]);
    expect(screen.getAllByTestId('note').map((el) => el.textContent?.trim())).toContain('What came after this is not shown');
    expect(lines()[0]).toContain('One');
    expect(screen.getByText('c')).toBeTruthy();
  }, 30_000);

  it('a read that is only to close that gap may fail', async () => {
    const { api, reread } = await mount(one);
    const read = api.sessionTranscript;
    api.sessionTranscript = async (key, id, count) => (count === undefined ? read(key, id) : Promise.reject('no'));
    await reread([...one, ...says('x'), asks('Two'), ...says('c')]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('One is done.')).toBeTruthy();
    expect(screen.getByText('c')).toBeTruthy();
    expect(screen.getAllByTestId('note')).toHaveLength(1);
  });
});

describe('what is kept', () => {
  it('is replaced by what the file holds now, when none of it is left there', async () => {
    const { reread } = await mount([asks('One'), ...says('a')]);
    await reread([asks('New'), ...says('b')]);
    expect(texts()).toEqual(['b']);
    expect(lines()).toEqual([]);
    expect(screen.queryByTestId('note')).toBeNull();
  });

  it('is what the file holds of an entry that was written again, and not what is gone from its end', async () => {
    const { reread } = await mount([asks('One'), ...says('a', 'b', 'c')]);
    await reread([asks('One'), ...says('a'), agentSays('b again', { uuid: 'b' })]);
    expect(texts()).toEqual(['a', 'b again']);
  });

  it('is all there where ids are missing or repeated', async () => {
    const at = (text: string, i: number, uuid: unknown) => agentSays(text, { uuid: uuid as string, timestampMs: T0 + i });
    for (const id of [undefined, '', 'x']) {
      const list = [asks('One'), at('a', 1, id), at('b', 2, id)];
      const view = await mount(list);
      await view.reread([...list, asks('Two'), at('c', 3, id)]);
      expect(texts()).toEqual(['a', 'b', 'c']);
      cleanup();
    }
  });

  it('is nothing of another session that comes into its place', async () => {
    const { rerender, files, api } = await mount([asks('One'), calls({ id: 'c', tool: 'agent' }), results('c'), done('One is done.')], { agents: [agent({ toolUseId: 'c', description: 'Old one' })] });
    expect(screen.getByText('Old one')).toBeTruthy();
    files.other = [asks('Cleared'), ...says('z')];
    api.agents.other = [];
    skipped += 2000;
    // So large that nobody can tell whether there is more before it.
    await rerender({ summary: summary({ id: 'other', fileMtimeMs: T0 + 50_000, fileSizeBytes: 200 * 1024 * 1024 }) });
    await settle(8);
    expect(texts()).toEqual(['z']);
    expect(lines()).toEqual([]);
    expect(screen.queryByText('Old one')).toBeNull();
  });

  it('is nothing of a read that was out when another session came', async () => {
    const { rerender, files, api, reread } = await mount([asks('One'), ...says('a')]);
    let give!: (list: TranscriptEntry[]) => void;
    const read = api.sessionTranscript;
    api.sessionTranscript = (key, id, count) => (id === 'sess-1' ? new Promise((r) => (give = r)) : read(key, id, count));
    await reread([]);
    files.other = [asks('Cleared'), ...says('z')];
    skipped += 2000;
    await rerender({ summary: summary({ id: 'other', fileMtimeMs: T0 + 50_000 }) });
    await settle();
    give([asks('One'), ...says('late')]);
    await settle(8);
    expect(texts()).toEqual(['z']);
  });

  it('is bounded, the oldest dropped first, and earlier messages are said not to be shown', async () => {
    const turn = (n: number) => [asks(`Say ${n}`), ...Array.from({ length: 498 }, (_, i) => agentSays(`t${n}-${i}`, { uuid: `t${n}-${i}` })), done(`Done ${n}`)];
    let file = turn(0);
    const { reread } = await mount(file);
    for (let n = 1; n <= 6; n++) {
      file = [...file, ...turn(n)];
      await reread(file);
    }
    expect(lines().length).toBeLessThanOrEqual(4);
    expect(lines().at(-1)).toContain('Say 5');
    expect(screen.queryByText('Say 0')).toBeNull();
    expect(earlier() ?? screen.getByText('Earlier messages are not shown.')).toBeTruthy();
  }, 60_000);

  it('is there again when the conversation is opened again', async () => {
    const place = newTranscriptPlace();
    const file = [asks('One'), done('One is done.'), asks('Two'), done('Two is done.')];
    const { reread, unmount } = await mount(file.slice(0, 2), { place });
    await reread(file);
    unmount();
    await mount(file, { place });
    expect(lines()).toEqual(['One']);
  });
});

describe('a last turn that is longer than a read', () => {
  const line = (i: number) => agentSays(`t${i}`, { uuid: `t${i}` });
  const span = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i));

  it('is not made anew when it is read again', async () => {
    const { reread, container } = await mount([asks('Go'), ...span(0, 2100)]);
    const section = () => container.querySelector('[data-testid="turn"]');
    const first = section();
    const shown = screen.getByText('t2099');
    await fireEvent.click(screen.getByRole('button', { name: /^Show 100 more/ }));
    expect(texts()).toHaveLength(200);
    const text = screen.getByText('t1900');
    const selection = document.getSelection()!;
    selection.selectAllChildren(text);
    for (let n = 1; n <= 3; n++) {
      await reread([asks('Go'), ...span(0, 2100 + 40 * n)]);
      expect(section()).toBe(first);
      expect(screen.getByText('t2099')).toBe(shown);
      expect(screen.getByText('t1900')).toBe(text);
      expect(selection.anchorNode).toBe(text);
      expect(texts().length).toBeGreaterThanOrEqual(200);
    }
    expect(texts().at(-1)).toBe('t2219');
    expect(lines()).toEqual([]);
  }, 60_000);

  it('is not made anew when its first entries drop out either', async () => {
    const { reread, container } = await mount([asks('Go'), ...span(0, 2100)]);
    const first = container.querySelector('[data-testid="turn"]');
    for (const to of [2900, 3400, 4100, 4800]) await reread([asks('Go'), ...span(0, to)]);
    expect(container.querySelector('[data-testid="turn"]')).toBe(first);
    expect(texts().at(-1)).toBe('t4799');
  }, 60_000);

  it('keeps an open call open though the first ones drop out', async () => {
    const call = (i: number) => entry({ uuid: `c${i}`, role: 'assistant', userKind: null, blocks: [{ kind: 'tool_use', name: 'n', inputPreview: `in ${i}`, id: `c${i}`, tool: 'command', target: `t${i}` } satisfies TranscriptBlock] });
    const list = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => call(from + i));
    const { reread } = await mount([asks('Go'), agentSays('x', { uuid: 'x' }), ...list(0, 1990)]);
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    const opened = screen.getAllByTestId('call').find((el) => el.textContent!.includes('t1950'))!;
    await fireEvent.click(opened.querySelector('button[aria-expanded]')!);
    await reread([asks('Go'), agentSays('x', { uuid: 'x' }), ...list(0, 2300)]);
    const now = screen.getAllByTestId('call').filter((el) => el.querySelector('pre'));
    expect(now.map((el) => el.querySelector('pre')!.textContent)).toEqual(['in 1950']);
  }, 60_000);
});

describe('earlier messages', () => {
  const file = [asks('One'), done('One is done.'), asks('Two'), done('Two is done.')];

  it('are not offered once it is known that there are none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opened = mount(file.slice(2));
    await vi.advanceTimersByTimeAsync(100);
    const { counts } = await opened;
    expect(earlier()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1100);
    expect(counts).toEqual([undefined, 22]);
    expect(earlier()).toBeNull();
    expect(screen.queryByText(/not shown/)).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts).toHaveLength(2);
  });

  it('are looked for once the window comes back from the tray or from being minimised', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opened = mount(file.slice(2));
    await vi.advanceTimersByTimeAsync(100);
    const { api, counts } = await opened;
    api.showWindow(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(counts).toEqual([undefined]);
    api.showWindow(true);
    await vi.advanceTimersByTimeAsync(1100);
    expect(counts).toEqual([undefined, 22]);
    expect(earlier()).toBeNull();
  });

  it('are offered, and not shown, when it is found that there are some', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opened = mount(file);
    await vi.advanceTimersByTimeAsync(100);
    await opened;
    await vi.advanceTimersByTimeAsync(1100);
    expect(earlier()).not.toBeNull();
    expect(lines()).toEqual([]);
    await fireEvent.click(earlier()!);
    await vi.advanceTimersByTimeAsync(50);
    expect(lines()).toEqual(['One']);
    expect(earlier()).toBeNull();
  });

  it('are said not to be shown when the limit of blocks stopped the read', async () => {
    const block = (text: string): TranscriptBlock => ({ kind: 'text', text });
    const big = (id: string) => entry({ uuid: id, role: 'assistant', userKind: null, blocks: Array.from({ length: 450 }, (_, i) => block(`${id}-${i}`)) });
    const { counts } = await mount([asks('One'), big('a'), big('b'), big('c'), asks('Two'), big('d'), big('e')]);
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(counts).toEqual([undefined, 403]);
    expect(earlier()).toBeNull();
    expect(screen.getByText('Earlier messages are not shown.')).toBeTruthy();
  });

  it('are said not to be shown when the part of the file that is looked at may have stopped it', async () => {
    await mount(file, { over: { fileSizeBytes: 200 * 1024 * 1024 } });
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(lines()).toEqual(['One']);
    expect(screen.getByText('Earlier messages are not shown.')).toBeTruthy();
  });
});

describe('agents that go on by themselves', () => {
  const turn = [asks('Go'), calls({ id: 'c', tool: 'agent' }), results('c'), done('Started.')];
  const going = agent({ toolUseId: 'c', description: 'Look', finished: false });

  async function ticking(agents: SessionAgent[], live?: LiveStatus) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const view = await mount(turn, { live, agents });
    const reads = () => view.api.callsTo('sessionAgents').length;
    const pass = async (ms: number) => {
      skipped += ms;
      vi.advanceTimersByTime(ms);
      await settle(4);
    };
    return { ...view, reads, pass };
  }

  it('are read again while one may still work, though the session’s own agent does not', async () => {
    const { api, reads, pass } = await ticking([going], 'idle');
    expect(reads()).toBe(1);
    await pass(10_100);
    expect(reads()).toBe(2);
    api.agents['sess-1'] = [{ ...going, finished: true, report: 'All fine, and nothing else to say.' }];
    await pass(10_100);
    expect(reads()).toBe(3);
    expect(screen.getByTestId('agent').textContent).toContain('All fine');
    expect(screen.getByTestId('summary').textContent).not.toContain('working');
    await pass(30_000);
    expect(reads()).toBe(3);
  });

  it('are not while it cannot be seen', async () => {
    const { reads, pass } = await ticking([going], 'idle');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await pass(30_000);
    expect(reads()).toBe(1);
  });

  it.each([
    ['the session does not run', [going], undefined],
    ['all have finished', [{ ...going, finished: true }], 'idle'],
    ['they were cut off by an earlier end of it', [{ ...going, lastMs: T0 - 8_000_000 }], 'idle'],
  ] as [string, SessionAgent[], LiveStatus | undefined][])('are not when %s', async (_, agents, live) => {
    const { reads, pass } = await ticking(agents, live);
    await pass(30_000);
    expect(reads()).toBe(1);
  });

  it('are said to be silent, and not finished, when they have not been heard of for long', async () => {
    await mount(turn, { live: 'idle', agents: [{ ...going, lastMs: T0 - 1_260_000 }] });
    expect(screen.getByTestId('agent').textContent).toContain('No word for 21 min');
    expect(screen.getByTestId('summary').textContent).toMatch(/1 agent not finished, with no word for a while/);
    cleanup();
    await mount(turn, { live: 'idle', agents: [{ ...going, lastMs: T0 - 1_260_000 }, agent({ id: 'b', toolUseId: 'c', finished: false })] });
    expect(screen.getByRole('button', { name: /^Agents/ }).textContent).toMatch(/1 working\s+1 silent/);
    expect(screen.getByTestId('summary').textContent).toMatch(/2 agents still working, 1 of them with no word for a while/);
  });

  it('of earlier turns are counted and shown while they work, and folded away after', async () => {
    const old = agent({ id: 'old', toolUseId: 'c', description: 'From before', finished: false });
    const file = [...turn, asks('Next'), done('Next is done.')];
    const { api, reads } = await mount(turn, { live: 'idle', agents: [old] }).then(async (view) => {
      await view.reread(file);
      return { ...view, reads: () => view.api.callsTo('sessionAgents').length };
    });
    expect(within(screen.getByTestId('agent')).getByText('From before')).toBeTruthy();
    const cards = screen.getAllByTestId('summary');
    expect(cards.at(-1)!.textContent).toContain('1 agent still working');
    expect(screen.queryByRole('button', { name: /Earlier turns/ })).toBeNull();
    void api;
    void reads;
    cleanup();
    await mount(file, { live: 'idle', agents: [{ ...old, finished: true }], place: { ...newTranscriptPlace(), asked: 400 } });
    expect(screen.queryByTestId('agent')).toBeNull();
    expect(screen.getByRole('button', { name: /Earlier turns/ })).toBeTruthy();
  });

  it('are there quickly when there are very many with long reports, and only an opened one is shown whole', async () => {
    const agents = Array.from({ length: 190 }, (_, i) => agent({ id: `a${i}`, toolUseId: 'c', description: `Agent ${i}`, finished: true, startedMs: T0 - i * 1000, report: `Report ${i} begins here, and goes on.\n\n${'words of it '.repeat(5400)}` }));
    const started = performance.now();
    const { container } = await mount(turn, { agents });
    expect(screen.getAllByTestId('agent')).toHaveLength(190);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(container.textContent!.length).toBeLessThan(100_000);
    expect(screen.queryByTestId('report')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /Agent 7 / }));
    expect(screen.getAllByTestId('report')).toHaveLength(1);
  }, 30_000);
});

describe('a call without its result', () => {
  const going = [asks('Go'), calls({ id: 'a', target: 'ls' }), results('a'), calls({ id: 'b', target: 'npm test' })];
  const label = () => screen.getByTestId('fold').querySelector('.line')!.textContent;

  it('is being made while the agent works', async () => {
    await mount(going, { live: 'busy' });
    expect(label()).toContain('Ran 1 command, running 1 command');
  });

  it('is not said to have been made, nor to be, when it does not', async () => {
    await mount(going, { live: 'waiting' });
    expect(label()).toContain('Ran 1 command, 1 command without a result');
  });

  it('was made in a turn that has ended', async () => {
    await mount([...going, operator('x', { userKind: 'interruption' })], { live: 'idle' });
    expect(label()).toContain('Ran 2 commands');
  });

  it('leaves a turn finished that the agent went on past', async () => {
    await mount([...going, done('One is done.'), asks('Two'), ...says('On it.')], { live: 'busy', place: { ...newTranscriptPlace(), asked: 400 } });
    await fireEvent.click(screen.getByTestId('turn-line'));
    expect(within(screen.getByTestId('summary')).getByText('One is done.')).toBeTruthy();
  });
});

describe('how a turn began', () => {
  it('is the command, where that began it', async () => {
    const skill = operator('<command-name>/review</command-name>', { userKind: 'command' });
    await mount([skill, ...says('Reviewing.')]);
    expect(screen.queryByText(/start of this turn is not shown/i)).toBeNull();
    expect(screen.getByTestId('said').textContent).toContain('/review');
  });

  it('is a message sent while it worked, in its place', async () => {
    const { reread } = await mount([asks('One'), ...says('a')]);
    await reread([asks('One'), ...says('a'), queued('And this'), ...says('b')]);
    expect(screen.getAllByTestId('said')).toHaveLength(2);
  });
});
