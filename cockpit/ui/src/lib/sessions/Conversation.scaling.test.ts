import { cleanup, render } from '@testing-library/svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from './Conversation.svelte';
import { setMarkdownRenderer } from './markdown-renderer';
import { SessionsStore } from './store.svelte';
import { bigSession, openTurnSize } from './testing/big-session';
import { FakeClock, fakeApi, memoryConfig, settle, summary } from './testkit';
import type { TranscriptEntry } from './types';

// How much work one streamed fragment costs, counted, never timed: the entries handed to
// `mergeLive` and `groupTurns`, and the Markdown rendered. It is to stay within the open turn,
// however long the session. The `it.fails` ones do not yet (performance foundation, step 2); each
// becomes `it` with its fix.

const seen = vi.hoisted(() => ({ groupTurns: [] as number[], mergeLive: [] as number[] }));

vi.mock('./turns', async (importOriginal) => {
  const real = await importOriginal<typeof import('./turns')>();
  return {
    ...real,
    groupTurns: (...args: Parameters<typeof real.groupTurns>) => {
      seen.groupTurns.push(args[0].length);
      return real.groupTurns(...args);
    },
  };
});

vi.mock('./chat.svelte', async (importOriginal) => {
  const real = await importOriginal<typeof import('./chat.svelte')>();
  return {
    ...real,
    mergeLive: (...args: Parameters<typeof real.mergeLive>) => {
      seen.mergeLive.push(args[0].length);
      return real.mergeLive(...args);
    },
  };
});

/** Texts rendered as Markdown, in order. Each text is rendered once and then cached, as the real one does. */
let rendered: string[];
/** Frames asked for and not drawn yet. No frame passes until a test draws one. */
let frames: FrameRequestCallback[];

beforeEach(() => {
  seen.groupTurns.length = seen.mergeLive.length = 0;
  rendered = [];
  const cache = new Map<string, string>();
  setMarkdownRenderer({
    cached: (text) => cache.get(text),
    render: async (text) => {
      rendered.push(text);
      cache.set(text, `<p>${text}</p>`);
      return cache.get(text)!;
    },
  });
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  vi.unstubAllGlobals();
});

function drawFrame() {
  for (const callback of frames.splice(0)) callback(performance.now());
}

/** A chat's conversation over `entries`, with nothing heard yet. */
async function mount(entries: TranscriptEntry[]) {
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
  /** One more fragment of the message being written. */
  const fragment = (i: number) => partials.set('m1:0', (partials.get('m1:0') ?? '') + `word${i} `);
  return { ...view, fragment };
}

/** The most entries `groupTurns` and `mergeLive` were each handed for any one of 20 fragments. */
async function perFragment(entries: TranscriptEntry[]) {
  const { fragment } = await mount(entries);
  expect(seen.groupTurns.at(-1)).toBe(entries.length);
  const most = { groupTurns: 0, mergeLive: 0 };
  for (let i = 0; i < 20; i++) {
    seen.groupTurns.length = seen.mergeLive.length = 0;
    fragment(i);
    await settle();
    // Each fragment is grouped: there is something to count.
    expect(seen.groupTurns.length).toBeGreaterThan(0);
    most.groupTurns = Math.max(most.groupTurns, ...seen.groupTurns);
    most.mergeLive = Math.max(most.mergeLive, ...seen.mergeLive);
  }
  return most;
}

describe('a streamed fragment', () => {
  it.fails('regroups only the open turn (many turns)', async () => {
    const entries = bigSession(5000, 'turns');
    const bound = openTurnSize(entries) + 1;
    const most = await perFragment(entries);
    // Today: 5000 entries to mergeLive and 5001 to groupTurns, per fragment.
    expect(most.groupTurns).toBeLessThanOrEqual(bound);
    expect(most.mergeLive).toBeLessThanOrEqual(bound);
  }, 60_000);

  it.fails('regroups only the open turn (one giant turn)', async () => {
    const most = await perFragment(bigSession(5000, 'one-turn'));
    expect(most.groupTurns).toBeLessThanOrEqual(50);
    expect(most.mergeLive).toBeLessThanOrEqual(50);
  }, 60_000);

  it.fails('renders Markdown at most once per frame', async () => {
    const { fragment } = await mount(bigSession(5000, 'turns'));
    rendered.length = 0;
    // Each in a task of its own, as they come from the agent, and all of them within one frame.
    for (let i = 0; i < 20; i++) {
      fragment(i);
      await settle(1);
    }
    const duringFragments = rendered.length;
    drawFrame();
    await settle();
    // The whole message is rendered in the end.
    expect(rendered.at(-1)).toMatch(/word19 $/);
    // Today: one render per fragment, each of the whole message so far.
    expect(duringFragments).toBeLessThanOrEqual(1);
  }, 60_000);

  it('does not change what is shown other than the open turn', async () => {
    const entries = bigSession(5000, 'turns');
    const { container, fragment } = await mount(entries);
    const closed = () => container.querySelector('.lines')?.textContent;
    const before = closed();
    expect(before).toContain(`Question ${entries.length / 5 - 1}`);
    for (let i = 0; i < 20; i++) {
      fragment(i);
      await settle();
    }
    drawFrame();
    await settle();
    expect(closed()).toBe(before);
    expect(container.textContent).toContain('word19');
  }, 60_000);
});
