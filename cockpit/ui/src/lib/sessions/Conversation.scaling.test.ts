import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel } from './chat.svelte';
import type { ChatEvent, KeyedEntry } from './chat-types';
import Conversation from './Conversation.svelte';
import { setMarkdownRenderer } from './markdown-renderer';
import { SessionsStore } from './store.svelte';
import { agentSays, calls, operator, results } from './talk-testkit';
import { bigSession } from './testing/big-session';
import { FakeClock, fakeApi, memoryConfig, settle, summary, T0 } from './testkit';
import { onGroupTurns, type GroupTurnsMetrics } from './turns';
import type { TranscriptEntry } from './types';

// Deterministic scaling tests for streaming in long conversations: no wall-clock timing flakes.
// Counts entries processed by `groupTurnsWithTail`, layout frames, and Markdown renders per
// streamed fragment. The `it.fails` cases mark the remaining step-2 items from Decision 0013
// (single giant open turn and Markdown render cadence); each becomes `it` with its fix.

const CH = 'ch-scale';
let skipped = 0;

beforeEach(() => {
  skipped = 0;
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
});

afterEach(() => {
  onGroupTurns(null);
  setMarkdownRenderer(null);
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountStreaming(transcript: TranscriptEntry[]) {
  const api = fakeApi({ sessions: [summary()] });
  api.transcripts['sess-1'] = transcript;
  api.agents['sess-1'] = [];
  api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'running', mode: 'auto', pending: [] });
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  await store.start();
  await settle();
  const channel = new ChatChannel(api, 'sess-1', CH);
  await channel.attach();
  const extra = {
    live: () => channel.live,
    partials: channel.partials,
    status: () => channel.status,
    liveSinceMs: () => channel.liveSinceMs,
    onSettledRead: (list: readonly TranscriptEntry[]) => channel.trimSettled(list),
  };
  const view = render(Conversation, {
    props: { store, summary: store.byId.get('sess-1')!, pty: null, extra },
  });
  await settle(6);
  await tick();
  let seq = 0;
  const emit = (...events: ChatEvent[]) => {
    for (const event of events) api.emitChat(CH, ++seq, event);
  };
  return { ...view, api, store, channel, emit };
}

describe('Conversation streaming scaling', () => {
  it('streams partials on a 2,000-entry session by processing only the open turn', async () => {
    // 500 finished turns (2,000 entries) + 1 active open turn (3 entries)
    const finished = Array.from({ length: 500 }, (_, i) => [
      operator(`Turn ${i}`, { uuid: `op-${i}` }),
      calls({ id: `c-${i}` }),
      results(`c-${i}`),
      agentSays(`Done ${i}`, { uuid: `done-${i}`, stopReason: 'end_turn' }),
    ]).flat();
    const activeTurn = [
      operator('Active question', { uuid: 'active-op' }),
      calls({ id: 'active-call' }),
      results('active-call'),
    ];
    const transcript = [...finished, ...activeTurn];
    expect(transcript).toHaveLength(2003);

    const { emit } = await mountStreaming(transcript);

    const callsSeen: GroupTurnsMetrics[] = [];
    onGroupTurns((m) => callsSeen.push(m));

    // Stream 15 partial fragments into the open turn
    for (let i = 0; i < 15; i++) {
      emit({ type: 'partial', messageId: 'm-stream', blockIndex: 0, text: `chunk-${i} ` });
      await tick();
    }

    expect(callsSeen.length).toBe(15);
    for (const metric of callsSeen) {
      expect(metric.usedCache).toBe(true);
      expect(metric.totalEntries).toBe(2004);
      // Only the 3 open-turn entries + 1 partial entry = 4 entries (NOT 2,004)
      expect(metric.entriesProcessed).toBe(4);
    }
    expect(screen.getByText(/chunk-14/)).toBeTruthy();
  });

  it('coalesces streaming scroll/layout checks via requestAnimationFrame across rapid partial chunks', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const { emit } = await mountStreaming([operator('Go', { uuid: 'o1' })]);
    // Flush any initial frame scheduled during mount
    while (frames.length) frames.shift()!(0);

    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    rectSpy.mockClear();

    // Emit 25 partial chunks in the same frame
    for (let i = 0; i < 25; i++) {
      emit({ type: 'partial', messageId: 'm-raf', blockIndex: 0, text: `t${i} ` });
      await tick();
    }

    // Zero synchronous forced layouts during streaming ticks, and only ONE rAF scheduled!
    expect(frames).toHaveLength(1);
    expect(rectSpy).toHaveBeenCalledTimes(0);

    // Executing the single animation frame performs the coalesced layout check
    frames.shift()!(16);
    expect(rectSpy.mock.calls.length).toBeGreaterThan(0);
    expect(screen.getByText(/t24/)).toBeTruthy();
  });

  it('prunes settled live entries via onSettledRead when disk reads catch up', async () => {
    const op = operator('Hello', { uuid: 'u-op' });
    const reply = agentSays('World', { uuid: 'u-rep', stopReason: 'end_turn' });
    const keyed = (entry: TranscriptEntry): KeyedEntry => ({ ...entry, key: entry.uuid });

    const { api, channel, emit, rerender } = await mountStreaming([]);
    emit(
      { type: 'message', entries: [keyed(op), keyed(reply)], parentToolUseId: null, messageId: 'm1' },
      { type: 'status', status: 'idle', mode: 'auto' },
    );
    await tick();
    expect(channel.live).toHaveLength(2);

    // Disk transcript catches up with both entries
    api.transcripts['sess-1'] = [keyed(op), keyed(reply)];
    skipped += 2000;
    await rerender({ summary: summary({ fileMtimeMs: T0 + 5000 }) });
    await settle(6);
    await tick();

    expect(channel.live).toEqual([]);
    expect(screen.getByText('Hello')).toBeTruthy();
    expect(screen.getByText('World')).toBeTruthy();
  });
});

describe('a streamed fragment (Decision 0013 counters)', () => {
  async function mountBig(entries: TranscriptEntry[]) {
    const api = fakeApi({ sessions: [summary()] });
    api.transcripts['sess-1'] = entries;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    await settle();
    const partials = new SvelteMap<string, string>();
    const live: TranscriptEntry[] = [];
    const extra = { live: () => live, partials };
    const view = render(Conversation, { props: { store, summary: store.byId.get('sess-1')!, pty: null, extra } });
    await settle(6);
    const fragment = (i: number) => partials.set('m1:0', (partials.get('m1:0') ?? '') + `word${i} `);
    return { ...view, fragment };
  }

  it.fails('regroups only the open tail (one giant turn)', async () => {
    const entries = bigSession(5000, 'one-turn');
    const { fragment } = await mountBig(entries);
    const seen: number[] = [];
    onGroupTurns((m) => seen.push(m.entriesProcessed));
    for (let i = 0; i < 20; i++) {
      fragment(i);
      await settle();
    }
    expect(seen.length).toBeGreaterThan(0);
    // Today: a single giant open turn replays all ~5,001 entries per fragment.
    expect(Math.max(...seen)).toBeLessThanOrEqual(50);
  }, 60_000);

  it.fails('renders Markdown at most once per frame', async () => {
    const rendered: string[] = [];
    const cache = new Map<string, string>();
    setMarkdownRenderer({
      cached: (text) => cache.get(text),
      render: async (text) => {
        rendered.push(text);
        cache.set(text, `<p>${text}</p>`);
        return cache.get(text)!;
      },
    });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const { fragment } = await mountBig(bigSession(5000, 'turns'));
    rendered.length = 0;
    for (let i = 0; i < 20; i++) {
      fragment(i);
      await settle(1);
    }
    const duringFragments = rendered.length;
    for (const cb of frames.splice(0)) cb(performance.now());
    await settle();
    expect(rendered.at(-1)).toMatch(/word19 $/);
    // Today: MarkdownBlock renders synchronously on every fragment.
    expect(duringFragments).toBeLessThanOrEqual(1);
  }, 60_000);

  it('does not change what is shown other than the open turn', async () => {
    const entries = bigSession(5000, 'turns');
    const { container, fragment } = await mountBig(entries);
    const closed = () => container.querySelector('.lines')?.textContent;
    const before = closed();
    expect(before).toContain(`Question ${entries.length / 5 - 1}`);
    for (let i = 0; i < 20; i++) {
      fragment(i);
      await settle();
    }
    await settle();
    expect(closed()).toBe(before);
    expect(container.textContent).toContain('word19');
  }, 60_000);
});
