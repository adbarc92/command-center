import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POLL_MS, SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { AppConfig, LiveSession, PtyInfo, SessionSummary } from './types';

// Which of the two a session shows, its conversation or its terminal, and what that does to its keys.
// Most of these are as it is for an operator who prefers conversations (Settings); what changes for
// one who keeps the default, terminals, is at the end.

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const MIN = 60_000;
const START = T0 - 60 * MIN;

type Init = { sessions?: SessionSummary[]; ptys?: PtyInfo[]; live?: LiveSession[]; config?: Partial<AppConfig> };
function make(init: Init = {}) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  api.live = init.live ?? [];
  const ui = init.config?.ui ?? {};
  const config = memoryConfig({ ...init.config, ui: { workbench: { openIn: 'conversation' }, ...ui } });
  let n = 0;
  const store = new SessionsStore({ api, clock, config: config.store, newId: () => `id-${++n}` });
  stores.push(store);
  const poll = async () => {
    clock.advance(POLL_MS);
    await settle();
  };
  return { store, api, clock, config, poll };
}
async function start(init: Init = {}) {
  const w = make(init);
  await w.store.start();
  await settle();
  return w;
}
const chosen = (views: unknown): Partial<AppConfig> => ({ ui: { sessions: { views } } });

/** A session running here since before the window was loaded. */
const attached = (id: string, status: LiveSession['status'] = 'idle') => ({
  sessions: [summary({ id, lastActivityMs: T0 - 10 * MIN })],
  ptys: [ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: START })],
  live: [liveSession({ sessionId: id, ptyId: `p-${id}`, status })],
});
const both = (...parts: ReturnType<typeof attached>[]) => ({
  sessions: parts.flatMap((p) => p.sessions),
  ptys: parts.flatMap((p) => p.ptys),
  live: parts.flatMap((p) => p.live),
});
const key = { pointer: false };
const mouse = { pointer: true };
/** Shown, can converse, offers it. */
const says = (s: SessionsStore, k: string) => [s.shownView(k), s.canConverse(k), s.offersConversation(k)];

/** Starts a new session: session id-1 in terminal id-2. */
async function startNew(init: Init = {}) {
  const w = await start(init);
  await w.store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
  /** What its transcript says now. */
  const wrote = async (over: Partial<SessionSummary>) => {
    const at = w.clock.now();
    const now = summary({ id: 'id-1', startedAtMs: T0, lastActivityMs: at, ...over });
    w.api.sessions = [...w.api.sessions.filter((s) => s.id !== 'id-1'), now];
    await w.poll();
  };
  return { ...w, wrote };
}

describe('what a session shows', () => {
  it('is its conversation when it is not running here', async () => {
    const { store } = await start({ sessions: [summary({ id: 'past' })] });
    expect(says(store, 's:past')).toEqual(['conversation', true, false]);
  });

  it('is its conversation when this window came back to it', async () => {
    const { store } = await start(attached('a', 'busy'));
    expect(says(store, 's:a')).toEqual(['conversation', true, false]);
  });

  it('is its conversation when it has been resumed', async () => {
    const { store } = await start({ sessions: [summary({ id: 'past' })] });
    await store.resume('past');
    expect(store.viewOf('s:past')?.pty?.alive).toBe(true);
    expect(says(store, 's:past')).toEqual(['conversation', true, false]);
  });

  it('is the terminal of a plain terminal, of nothing, and of one whose transcript cannot be read', async () => {
    const odd = { projectDir: '', title: null, startedAtMs: null, lastEntry: null } as const;
    const w = attached('odd');
    const ptys = [...w.ptys, ptyInfo({ ptyId: 'shell' })];
    const { store } = await start({ ...w, sessions: [summary({ id: 'odd', ...odd })], ptys });
    for (const k of ['t:shell', 's:gone', 't:gone', '', 's:odd']) {
      expect([k, ...says(store, k)]).toEqual([k, 'terminal', false, false]);
      store.setView(k, 'conversation');
      expect(store.shownView(k)).toBe('terminal');
    }
  });

  it('is the terminal of a new one, which then offers its conversation once its first turn has ended', async () => {
    const { store, wrote } = await startNew();
    expect(says(store, 's:id-1')).toEqual(['terminal', false, false]);
    await wrote({ lastEntry: 'user', lastStopReason: null });
    expect(says(store, 's:id-1')).toEqual(['terminal', false, false]);
    await wrote({ lastEntry: 'assistant_text', lastStopReason: null });
    expect(says(store, 's:id-1')).toEqual(['terminal', false, false]);
    await wrote({ lastEntry: 'assistant_text', lastStopReason: 'tool_use' });
    expect(says(store, 's:id-1')).toEqual(['terminal', false, false]);
    await wrote({ lastEntry: 'assistant_text', lastStopReason: 'end_turn' });
    expect(says(store, 's:id-1')).toEqual(['terminal', true, true]);
    // And it stays so when it goes on.
    await wrote({ lastEntry: 'tool_use', lastStopReason: 'tool_use' });
    expect(says(store, 's:id-1')).toEqual(['terminal', true, true]);
  });

  it('a first turn that was interrupted has ended when the agent says it is idle', async () => {
    const { store, api, clock, wrote } = await startNew();
    const live = (status: LiveSession['status'], statusSinceMs: number) => {
      api.live = [liveSession({ sessionId: 'id-1', ptyId: 'id-2', status, statusSinceMs })];
    };
    // Idle since before it was asked anything says nothing.
    live('idle', T0);
    clock.advance(10_000);
    await wrote({ lastEntry: 'user', lastStopReason: null });
    expect(store.canConverse('s:id-1')).toBe(false);
    // Nor does it when nothing has been asked at all.
    live('idle', clock.now() + POLL_MS);
    await wrote({ lastEntry: 'other', lastStopReason: null });
    expect(store.canConverse('s:id-1')).toBe(false);
    live('busy', clock.now());
    await wrote({ lastEntry: 'user', lastStopReason: null });
    expect(store.canConverse('s:id-1')).toBe(false);
    live('idle', clock.now() + POLL_MS);
    await wrote({ lastEntry: 'user', lastStopReason: null });
    expect(says(store, 's:id-1')).toEqual(['terminal', true, true]);
  });

  it('the offer is taken, or declined, by choosing', async () => {
    for (const view of ['conversation', 'terminal'] as const) {
      const { store, wrote } = await startNew();
      await wrote({});
      store.setView('s:id-1', view);
      expect(says(store, 's:id-1')).toEqual([view, true, false]);
    }
  });

  it('a new one whose process ended in its first turn can still be read, and stays on its terminal', async () => {
    const { store, api, wrote } = await startNew();
    await wrote({ lastEntry: 'user', lastStopReason: null });
    api.emitExit('id-2', 1);
    expect(says(store, 's:id-1')).toEqual(['terminal', true, true]);
  });

  it('stays the conversation when the process ends, and when it is resumed from there', async () => {
    const { store, api } = await start(attached('a'));
    store.openSession('a', mouse);
    api.emitExit('p-a', 0);
    expect(store.shownView('s:a')).toBe('conversation');
    store.setView('s:a', 'terminal');
    expect(store.shownView('s:a')).toBe('terminal');
    store.setView('s:a', 'conversation');
    await store.resume('a');
    expect([store.viewOf('s:a')?.pty?.alive, store.shownView('s:a')]).toEqual([true, 'conversation']);
  });

  it('is not a terminal before the first scan, that would then give way under the keyboard', async () => {
    const scan = deferred<SessionSummary[]>();
    const w = make({ ...attached('a'), config: { ui: { sessions: { openTabs: ['s:a'], selectedTab: 's:a' } } } });
    w.api.scanImpl = () => scan.promise;
    void w.store.start();
    await settle();
    expect([w.store.ready, w.store.shownView('s:a')]).toEqual([false, 'conversation']);
    scan.resolve([summary({ id: 'a' })]);
    await settle();
    expect([w.store.ready, w.store.shownView('s:a')]).toEqual([true, 'conversation']);
  });

  it('without a transcript at the first scan, is the terminal, and stays it: the conversation is only offered', async () => {
    const { store, api, poll } = await start({ ...attached('a'), sessions: [], config: chosen({ a: 'conversation' }) });
    store.openSession('a', mouse);
    expect(store.shownView('s:a')).toBe('terminal');
    api.sessions = [summary({ id: 'a', lastActivityMs: T0 })];
    await poll();
    expect(says(store, 's:a')).toEqual(['terminal', true, true]);
  });

  it('the terminal can be chosen before the first scan has come back', async () => {
    const w = make(attached('a'));
    w.api.scanImpl = () => new Promise(() => {});
    void w.store.start();
    await settle();
    w.store.setView('s:a', 'terminal');
    expect(w.store.shownView('s:a')).toBe('terminal');
  });
});

describe('a choice made by hand', () => {
  it('is each session’s own, and is kept over a restart', async () => {
    const w = both(attached('a'), attached('b'));
    const { store, config } = await start(w);
    store.setView('s:a', 'terminal');
    expect([store.shownView('s:a'), store.shownView('s:b')]).toEqual(['terminal', 'conversation']);
    await settle();
    sessionStorage.clear();
    const again = await start({ ...w, config: config.saved() });
    expect([again.store.shownView('s:a'), again.store.shownView('s:b')]).toEqual(['terminal', 'conversation']);
  });

  it('is kept over a reload that the settings were not saved before', async () => {
    const w = attached('a');
    const { store } = await start(w);
    store.setView('s:a', 'terminal');
    const again = await start(w);
    expect(again.store.shownView('s:a')).toBe('terminal');
  });

  it('counts again when the session is resumed', async () => {
    const { store } = await start({ sessions: [summary({ id: 'past' })], config: chosen({ past: 'terminal' }) });
    expect(store.shownView('s:past')).toBe('conversation');
    await store.resume('past');
    expect(store.shownView('s:past')).toBe('terminal');
  });

  it('is kept for the 200 sessions chosen for last', async () => {
    const old = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`old-${i}`, 'terminal']));
    const { store, config } = await start({ ...attached('a'), config: chosen({ a: 'conversation', ...old }) });
    store.setView('s:a', 'terminal');
    await settle();
    const saved = Object.keys((config.saved().ui.sessions as { views: Record<string, string> }).views);
    expect([saved.length, saved.at(-1), saved[0]]).toEqual([200, 'a', 'old-201']);
  });

  it('that is saved as something else is left out', async () => {
    for (const views of [null, 'x', [1], { a: 'both' }, { a: 7 }, { a: null }]) {
      sessionStorage.clear();
      const { store } = await start({ ...attached('a'), config: chosen(views) });
      expect(store.shownView('s:a')).toBe('conversation');
    }
  });
});

describe('a terminal that goes on with another session', () => {
  const move = async (w: Awaited<ReturnType<typeof start>>, ptyId: string, to: string) => {
    w.api.live = w.api.live.map((r) => (r.ptyId === ptyId ? { ...r, sessionId: to } : r));
    await w.poll();
    await w.poll();
  };
  const fresh = () => summary({ id: 'b', startedAtMs: T0, lastActivityMs: T0 });
  const older = () => summary({ id: 'b', startedAtMs: START - MIN, lastActivityMs: T0 - 30 * MIN });

  it('takes the choice with it', async () => {
    const w = await start({ ...attached('a'), config: chosen({ a: 'terminal' }) });
    w.store.openSession('a', mouse);
    await move(w, 'p-a', 'b');
    expect(w.store.selectedTab).toBe('s:b');
    w.api.sessions = [...w.api.sessions, fresh()];
    await w.poll();
    expect(says(w.store, 's:b')).toEqual(['terminal', true, false]);
    // The one it left is a past session now, and starts over.
    expect(w.store.shownView('s:a')).toBe('conversation');
    await w.store.resume('a');
    expect(w.store.shownView('s:a')).toBe('conversation');
  });

  it('can converse about a new session only when that has ended its own first turn', async () => {
    const w = await start({ ...attached('a', 'busy'), config: chosen({ a: 'terminal' }) });
    w.store.openSession('a', mouse);
    await move(w, 'p-a', 'b');
    w.api.sessions = [...w.api.sessions, { ...fresh(), lastEntry: 'user', lastStopReason: null }];
    await w.poll();
    expect(w.store.canConverse('s:b')).toBe(false);
  });

  it('that can be read already goes on showing its terminal, whatever was chosen for that one', async () => {
    const a = attached('a');
    const w = await start({ ...a, sessions: [...a.sessions, older()], config: chosen({ a: 'terminal', b: 'conversation' }) });
    w.store.openSession('a', mouse);
    await move(w, 'p-a', 'b');
    expect([w.store.selectedTab, w.store.shownView('s:b'), w.store.canConverse('s:b')]).toEqual(['s:b', 'terminal', true]);
  });

  it('goes on showing the conversation when that one has one', async () => {
    const a = attached('a');
    const w = await start({ ...a, sessions: [...a.sessions, older()], config: chosen({ b: 'terminal' }) });
    w.store.openSession('a', mouse);
    await move(w, 'p-a', 'b');
    expect([w.store.selectedTab, w.store.shownView('s:b')]).toEqual(['s:b', 'conversation']);
  });

  it('that has none shows its terminal, keys held as it came under the keyboard by itself, and never goes back by itself', async () => {
    const w = await start({ ...attached('a'), config: chosen({ a: 'conversation' }) });
    w.store.openSession('a');
    expect(w.store.shownView('s:a')).toBe('conversation');
    await move(w, 'p-a', 'b');
    expect([w.store.selectedTab, w.store.shownView('s:b')]).toEqual(['s:b', 'terminal']);
    expect(w.store.guardOf('p-a')).not.toBeNull();
    w.api.sessions = [...w.api.sessions, fresh()];
    await w.poll();
    expect(says(w.store, 's:b')).toEqual(['terminal', true, true]);
  });

  it('an agent started by hand in a plain terminal does not cover it, and its end holds the keys of the shell', async () => {
    const w = await start({ ptys: [ptyInfo({ ptyId: 'sh', startedAtMs: START })] });
    w.store.openTerminal('sh');
    w.api.live = [liveSession({ sessionId: 'b', ptyId: 'sh' })];
    w.api.sessions = [fresh()];
    await w.poll();
    expect(w.store.selectedTab).toBe('s:b');
    expect(says(w.store, 's:b')).toEqual(['terminal', true, true]);
    expect(w.store.guardOf('sh')).toBeNull();
    w.store.setView('s:b', 'conversation');
    w.api.live = [];
    await w.poll();
    await w.poll();
    expect([w.store.selectedTab, w.store.shownView('t:sh')]).toEqual(['t:sh', 'terminal']);
    expect(w.store.guardOf('sh')).not.toBeNull();
  });

  it('two that exchange sessions each go on showing what they did', async () => {
    const w = await start({ ...both(attached('a'), attached('b')), config: chosen({ a: 'terminal' }) });
    w.store.openSession('a', mouse);
    w.store.openSession('b', mouse);
    w.api.live = [liveSession({ sessionId: 'b', ptyId: 'p-a' }), liveSession({ sessionId: 'a', ptyId: 'p-b' })];
    await w.poll();
    await w.poll();
    expect(w.store.hostBySession.get('b')?.ptyId).toBe('p-a');
    expect([w.store.shownView('s:b'), w.store.shownView('s:a')]).toEqual(['terminal', 'conversation']);
  });
});

describe('the approval guard', () => {
  it('holds no keys on arrival at a conversation, and holds them once its terminal is shown by keyboard', async () => {
    const { store } = await start(attached('ask', 'waiting'));
    store.openSession('ask', key);
    expect(store.guardOf('p-ask')).toBeNull();
    store.setView('s:ask', 'terminal', key);
    expect(store.guardOf('p-ask')).not.toBeNull();
    expect(store.write('p-ask', '1')).toBe(false);
  });

  it('holds none for any way to a conversation', async () => {
    const { store } = await start(both(attached('ask', 'waiting'), attached('b')));
    store.openSession('b', mouse);
    store.goNext(key);
    expect([store.selectedTab, store.guardOf('p-ask')]).toEqual(['s:ask', null]);
    store.goReturn(key);
    store.goAlong(-1, key);
    expect([store.selectedTab, store.guardOf('p-ask')]).toEqual(['s:ask', null]);
    store.openHistory();
    store.closeHistory(key);
    store.setActive(false);
    store.setActive(true, key);
    expect(store.guardOf('p-ask')).toBeNull();
  });

  it('is not held when a pointer shows the terminal, which also lets held keys through', async () => {
    const { store } = await start(attached('ask', 'waiting'));
    store.openSession('ask', key);
    store.setView('s:ask', 'terminal', mouse);
    expect(store.guardOf('p-ask')).toBeNull();
    store.setView('s:ask', 'conversation', key);
    store.setView('s:ask', 'terminal', key);
    expect(store.guardOf('p-ask')).not.toBeNull();
    store.setView('s:ask', 'conversation', key);
    store.setView('s:ask', 'terminal', mouse);
    expect(store.guardOf('p-ask')).toBeNull();
  });

  it('does not hold the keys of one that waits for nothing, unless every jump does', async () => {
    for (const [guard, held] of [['approval', false], ['every', true]] as const) {
      sessionStorage.clear();
      const { store } = await start({ ...attached('a'), config: { ui: { workbench: { guard } } } });
      store.openSession('a', key);
      store.setView('s:a', 'terminal', key);
      expect(store.guardOf('p-a') !== null).toBe(held);
    }
  });

  it('never holds where the operator wants none held', async () => {
    const { store } = await start({ ...attached('ask', 'waiting'), config: { ui: { workbench: { guard: 'never' } } } });
    store.openSession('ask', key);
    store.setView('s:ask', 'terminal', key);
    expect(store.guardOf('p-ask')).toBeNull();
  });

  it('stays through the conversation and back, with the pause starting over', async () => {
    const { store, api, clock, poll } = await start(attached('ask', 'waiting'));
    store.openSession('ask', key);
    store.setView('s:ask', 'terminal', key);
    api.live = [];
    await poll();
    for (let i = 0; i < 5; i++) {
      store.setView('s:ask', 'conversation', key);
      store.setView('s:ask', 'terminal', key);
    }
    expect(store.guardOf('p-ask')?.quietSinceMs).toBe(clock.now());
    store.guardKey('p-ask', { key: 'Enter' });
    expect(store.guardOf('p-ask')).not.toBeNull();
  });

  it('is not armed by a choice of what is shown already', async () => {
    const { store } = await start({ ...attached('ask', 'waiting'), config: chosen({ ask: 'terminal' }) });
    store.openSession('ask', mouse);
    store.setView('s:ask', 'terminal', key);
    expect(store.guardOf('p-ask')).toBeNull();
  });

  it('holds keys when Next goes to a session that shows its terminal, as ever', async () => {
    const { store } = await start({ ...attached('ask', 'waiting'), config: chosen({ ask: 'terminal' }) });
    store.goNext(key);
    expect(store.guardOf('p-ask')).not.toBeNull();
  });

  it('is not armed where the keyboard does not come: in a tab that is not in front, or under History', async () => {
    const { store } = await start(both(attached('ask', 'waiting'), attached('b')));
    store.openSession('ask', key);
    store.openSession('b', key);
    store.setView('s:ask', 'terminal', key);
    expect([store.selectedTab, store.guardOf('p-ask')]).toEqual(['s:b', null]);
    store.openSession('ask', key);
    expect(store.guardOf('p-ask')).not.toBeNull();
    store.openHistory();
    store.setView('s:ask', 'conversation', key);
    expect(store.history).not.toBeNull();
  });

  it('goes to the group whose session is to show its terminal', async () => {
    const { store } = await start(both(attached('a'), attached('ask', 'waiting')));
    store.setStage(2000, 900, 8);
    store.openSession('a', mouse);
    store.openToSide('s:ask', mouse);
    store.focusGroup(0, mouse);
    store.setView('s:ask', 'terminal', key);
    expect([store.selectedTab, store.shownView('s:a')]).toEqual(['s:ask', 'conversation']);
    expect(store.guardOf('p-ask')).not.toBeNull();
  });

  it('holds the keys when the group of a terminal is gone to, and not when that of a conversation is', async () => {
    const { store } = await start({ ...both(attached('a', 'waiting'), attached('b', 'waiting')), config: chosen({ b: 'terminal' }) });
    store.setStage(2000, 900, 8);
    store.openSession('a', mouse);
    store.openToSide('s:b', mouse);
    store.stepGroup(1, key);
    expect([store.selectedTab, store.guardOf('p-a')]).toEqual(['s:a', null]);
    store.stepGroup(1, key);
    expect(store.selectedTab).toBe('s:b');
    expect(store.guardOf('p-b')).not.toBeNull();
  });
});

describe('writing to a terminal', () => {
  it('says whether it was sent', async () => {
    const { store, api } = await start({ ...attached('ask', 'waiting'), config: chosen({ ask: 'terminal' }) });
    expect(store.write('p-ask', 'x')).toBe(true);
    expect(store.write('nothing', 'x')).toBe(false);
    store.openSession('ask', key);
    expect(store.write('p-ask', 'x')).toBe(false);
    expect(store.write('p-ask', '\x1b[<0;1;1M')).toBe(false);
    expect(store.write('p-ask', '\x1b[?1;2c')).toBe(true);
    await settle();
    api.emitExit('p-ask', 0);
    expect(store.write('p-ask', 'x')).toBe(false);
    await settle();
    expect(api.callsTo('ptyWrite').map((c) => c[1])).toEqual(['x', '\x1b[?1;2c']);
  });
});

describe('for an operator who prefers terminals', () => {
  const terminals: Partial<AppConfig> = { ui: { workbench: { showAs: 'terminal' } } };
  const plus = (sessions: Record<string, unknown>): Partial<AppConfig> => ({ ui: { workbench: { showAs: 'terminal' }, sessions } });

  it('a session that was resumed shows its terminal, and offers nothing', async () => {
    const { store } = await start({ sessions: [summary({ id: 'past' })], config: terminals });
    expect(store.prefs.showAs).toBe('terminal');
    // Not running here, there is only its conversation.
    expect(says(store, 's:past')).toEqual(['conversation', true, false]);
    await store.resume('past');
    expect(says(store, 's:past')).toEqual(['terminal', true, false]);
  });

  it('a session this window came back to shows its terminal', async () => {
    const { store } = await start({ ...attached('a', 'busy'), config: terminals });
    expect(says(store, 's:a')).toEqual(['terminal', true, false]);
  });

  it('a new one shows its terminal, and does not point at its conversation after its first turn', async () => {
    const { store, wrote } = await startNew({ config: terminals });
    expect(says(store, 's:id-1')).toEqual(['terminal', false, false]);
    await wrote({ lastEntry: 'assistant_text', lastStopReason: 'end_turn' });
    expect(says(store, 's:id-1')).toEqual(['terminal', true, false]);
  });

  it('what was chosen for a session still wins, and is kept', async () => {
    const { store } = await start({ ...both(attached('a'), attached('b')), config: plus({ views: { a: 'conversation' } }) });
    expect([store.shownView('s:a'), store.shownView('s:b')]).toEqual(['conversation', 'terminal']);
    store.setView('s:b', 'conversation', mouse);
    store.setView('s:a', 'terminal', mouse);
    expect([store.shownView('s:a'), store.shownView('s:b')]).toEqual(['terminal', 'conversation']);
  });

  it('a conversation chosen for a session that then went silent is still offered', async () => {
    const { store, api, poll } = await start({ ...attached('a'), sessions: [], config: plus({ views: { a: 'conversation' } }) });
    store.openSession('a', mouse);
    api.sessions = [summary({ id: 'a', lastActivityMs: T0 })];
    await poll();
    expect(says(store, 's:a')).toEqual(['terminal', true, true]);
  });

  it('changing the preference changes what sessions without a choice show', async () => {
    const { store } = await start({ ...both(attached('a'), attached('b')), config: plus({ views: { a: 'terminal' } }) });
    expect([store.shownView('s:a'), store.shownView('s:b')]).toEqual(['terminal', 'terminal']);
    store.prefs.setShowAs('chat');
    expect([store.shownView('s:a'), store.shownView('s:b')]).toEqual(['terminal', 'conversation']);
  });

  it('a session in front when the app opens that waits on a question has its keys held at the first scan', async () => {
    const front = { openTabs: ['s:ask'], selectedTab: 's:ask' };
    const cases: [string, Partial<AppConfig>, LiveSession['status'], boolean][] = [
      ['the default', plus(front), 'waiting', true],
      ['chosen for it', { ui: { workbench: { openIn: 'conversation' }, sessions: { ...front, views: { ask: 'terminal' } } } }, 'waiting', true],
      ['waiting for nothing', plus(front), 'idle', false],
    ];
    for (const [why, config, status, held] of cases) {
      sessionStorage.clear();
      const scan = deferred<SessionSummary[]>();
      const w = make({ ...attached('ask', status), config });
      w.api.scanImpl = () => scan.promise;
      void w.store.start();
      await settle();
      expect([why, w.store.shownView('s:ask')]).toEqual([why, 'terminal']);
      scan.resolve([summary({ id: 'ask', lastActivityMs: T0 - 10 * MIN })]);
      await settle();
      expect([why, w.store.ready, w.store.guardOf('p-ask') !== null]).toEqual([why, true, held]);
      expect([why, w.store.write('p-ask', '1')]).toEqual([why, !held]);
    }
  });
});
