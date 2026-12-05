import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppConfigStore, defaultConfig } from '../config.svelte';
import { POLL_MS, SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { AppConfig, LiveSession, PtyInfo, SessionSummary } from './types';

// What the store does with the parts of the workbench: attention, Next and Return, back and forward,
// groups, archiving, the approval guard. Their rules have tests of their own.

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const MIN = 60_000;
const cache = (leftMs: number, ttlSeconds = 3600) => ({ lastTouchMs: T0 + leftMs - ttlSeconds * 1000, ttlSeconds, cachedTokens: 80_000 });

/** Sessions running here, each in a terminal of its own, waiting since ten minutes ago. */
function hosted(specs: Record<string, { leftMs?: number; status?: LiveSession['status']; folder?: string }>) {
  const sessions: SessionSummary[] = [];
  const ptys: PtyInfo[] = [];
  const live: LiveSession[] = [];
  for (const [id, { leftMs, status = 'idle', folder = 'C:/work/alpha' }] of Object.entries(specs)) {
    sessions.push(summary({ id, title: id, projectDir: folder, lastActivityMs: T0 - 10 * MIN, cache: leftMs === undefined ? null : cache(leftMs) }));
    ptys.push(ptyInfo({ ptyId: `p-${id}`, sessionId: id, cwd: folder, startedAtMs: T0 - 60 * MIN }));
    live.push(liveSession({ sessionId: id, ptyId: `p-${id}`, status, statusSinceMs: T0 - 10 * MIN }));
  }
  return { sessions, ptys, live };
}

async function start(init: { sessions?: SessionSummary[]; ptys?: PtyInfo[]; live?: LiveSession[]; config?: Partial<AppConfig> } = {}) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  api.live = init.live ?? [];
  const config = memoryConfig(init.config);
  let n = 0;
  const store = new SessionsStore({ api, clock, config: config.store, newId: () => `id-${++n}` });
  stores.push(store);
  await store.start();
  await settle();
  const poll = async () => {
    clock.advance(POLL_MS);
    await settle();
  };
  return { store, api, clock, config, poll };
}

/** "a b* | (c*)": see groups.test.ts. */
const show = (s: SessionsStore) =>
  s.tabGroups
    .map((g) => {
      const tabs = g.tabs.map((t) => t.key.slice(2) + (t.key === g.selected?.key ? '*' : '') + (t.key === s.previewTab ? '?' : '')).join(' ');
      return g.focused ? `(${tabs})` : tabs;
    })
    .join(' | ');

describe('the explorer’s sections', () => {
  it('list what is running, in order, and the folder tree leaves it out', async () => {
    const w = hosted({ warm: { leftMs: 40 * MIN }, ask: { status: 'waiting' }, busy: { status: 'busy' }, last: { leftMs: 2 * MIN } });
    const past = summary({ id: 'past', lastActivityMs: T0 - 3_600_000 });
    const { store } = await start({ ...w, sessions: [...w.sessions, past], ptys: [...w.ptys, ptyInfo({ ptyId: 'shell' })] });
    const { waiting, running, idle, terminals } = store.sections;
    expect([waiting, running, idle].map((l) => l.map((s) => s.id))).toEqual([['last', 'ask', 'warm'], ['busy'], []]);
    expect(terminals.map((t) => t.ptyId)).toEqual(['shell']);
    expect(store.folders.projects[0]).toMatchObject({ key: 'c:/work/alpha', count: 1, terminals: [] });
    expect(store.folders.projects[0].sessions.map((s) => s.id)).toEqual(['past']);
    expect(store.folderLive.get('c:/work/alpha')).toEqual({ waiting: 3, approvals: 1, running: 1, idle: 1 });
    // What the sections list counts for the folder all the same.
    expect(store.folders.projects[0].total).toBe(5);
  });

  it('do not make the folder tree be worked out again every second', async () => {
    const w = hosted({ a: { leftMs: 40 * MIN }, b: { status: 'busy' } });
    const { store, clock } = await start(w);
    store.setActive(true);
    const off = $effect.root(() => {
      $effect(() => void store.folders);
    });
    const before = store.folders;
    const { sections } = store;
    clock.advance(1000);
    await settle();
    expect(store.sections).not.toBe(sections);
    expect(store.folders).toBe(before);
    off();
  });

  it('a session with nothing asked yet is idle, and so is one resumed since it last did anything', async () => {
    const { store, api } = await start({ sessions: [summary({ id: 'old', lastActivityMs: T0 - 60 * MIN })] });
    await store.resume('old');
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    expect(store.sections.waiting).toEqual([]);
    expect(store.sections.idle.map((s) => [s.id, s.ready]).sort()).toEqual([['id-2', true], ['old', true]]);
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
  });

  it('a folder with only running sessions stays in the tree, also when it is old or its sessions are', async () => {
    const w = hosted({ a: {} });
    w.sessions[0] = { ...w.sessions[0], lastActivityMs: T0 - 40 * 86_400_000, fileMtimeMs: T0 - 40 * 86_400_000 };
    w.ptys[0] = { ...w.ptys[0], startedAtMs: T0 - 41 * 86_400_000 };
    const { store } = await start(w);
    expect(store.folders.projects).toMatchObject([{ key: 'c:/work/alpha', older: false, sessions: [] }]);
    store.hideFolder('C:/work/alpha');
    expect(store.folders.projects).toEqual([]);
    expect(store.sections.waiting.map((s) => s.id)).toEqual(['a']);
  });

  it('the one solid fill is on the strip, else the row, else the status bar', async () => {
    const { store } = await start(hosted({ a: { leftMs: 2 * MIN }, b: { leftMs: 40 * MIN } }));
    expect(store.solid).toEqual({ id: 'a', where: 'row' });
    store.toggleSection('waiting');
    expect(store.solid).toEqual({ id: 'a', where: 'status' });
    store.openSession('a');
    expect(store.solid).toEqual({ id: 'a', where: 'strip' });
    store.openHistory();
    expect(store.solid!.where).toBe('status');
    store.toggleSection('waiting');
    expect(store.solid!.where).toBe('row');
    store.filter = 'nothing like it';
    expect(store.solid!.where).toBe('status');
    store.filter = 'alpha a';
    expect(store.solid!.where).toBe('row');
    store.setExplorerOpen(false);
    expect(store.solid!.where).toBe('status');
    store.setExplorerOpen(true);
    store.setActive(false);
    expect(store.solid!.where).toBe('status');
  });

  it('a folder goes by the name it was given: on rows, in the filter, and for the solid fill', async () => {
    const { store } = await start({
      ...hosted({ a: { leftMs: 2 * MIN, folder: 'C:/work/x1' }, b: { leftMs: 40 * MIN } }),
      config: { workspaces: [{ path: 'C:/work/x1', name: 'Ledger', pinned: false, hidden: false }] },
    });
    expect([store.nameOfFolder('c:\\WORK\\x1\\'), store.nameOfFolder('C:/work/never-seen')]).toEqual(['Ledger', 'never-seen']);
    store.filter = 'ledger a';
    expect([store.matchesFilter('a'), store.matchesFilter('b')]).toEqual([true, false]);
    expect(store.solid).toEqual({ id: 'a', where: 'row' });
    store.filter = 'ledger';
    expect(store.folders.projects.map((p) => p.name)).toEqual(['Ledger']);
  });
});

describe('Next and Return', () => {
  const world = () => {
    const w = hosted({ a: { leftMs: 2 * MIN }, b: { status: 'waiting' }, c: { leftMs: 30 * MIN }, busy: { status: 'busy' } });
    return { ...w, sessions: [...w.sessions, summary({ id: 'past', title: 'Past one' })] };
  };

  it('walk every waiting session, most urgent first, and one press goes back', async () => {
    const { store } = await start(world());
    store.openSession('busy');
    expect(store.returnPlace).toBeNull();
    const went: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      went.push([store.next!.title, store.next!.place, store.next!.total]);
      store.goNext({ pointer: true });
    }
    expect(went).toEqual([['a', 1, 3], ['b', 2, 3], ['c', 3, 3], ['a', 1, 3]]);
    expect(store.selectedTab).toBe('s:a');
    expect(store.returnPlace).toMatchObject({ key: 's:busy', title: 'busy' });
    expect(store.goReturn()).toBe(true);
    expect(store.selectedTab).toBe('s:busy');
    expect([store.returnPlace, store.goReturn()]).toEqual([null, false]);
  });

  it('are apart from back and forward, which do not end the walk', async () => {
    const { store } = await start(world());
    store.openSession('busy');
    store.goNext({ pointer: true });
    store.goNext({ pointer: true });
    expect(store.goAlong(-1, { pointer: true })).toBe(true);
    expect(store.selectedTab).toBe('s:a');
    expect(store.returnPlace!.key).toBe('s:busy');
    expect(store.next!.key).toBe('s:c'); // a and b were seen
    expect(store.goAlong(1, { pointer: true })).toBe(true);
    expect(store.selectedTab).toBe('s:b');
    expect(store.canGoForward).toBe(false);
  });

  it('going somewhere by hand ends the walk; choosing what is in front again does not', async () => {
    const { store } = await start(world());
    store.openSession('busy');
    store.goNext();
    store.selectTab('s:a');
    expect(store.returnPlace).not.toBeNull();
    store.openSession('past', { preview: true });
    expect(store.returnPlace).toBeNull();
    expect(store.next!.key).toBe('s:a');
  });

  it('behind another view, offer also what was in front there', async () => {
    const { store } = await start(hosted({ only: { leftMs: 40 * MIN } }));
    store.openSession('only', { pointer: true });
    expect(store.next).toBeNull();
    store.setActive(false);
    expect(store.next).toMatchObject({ key: 's:only', place: 1, total: 1 });
    expect(store.goNext()).toBe(true);
    expect([store.selectedTab, store.returnPlace]).toEqual(['s:only', null]);
    store.setActive(true);
    expect(store.next).toBeNull();
  });

  it('say nothing when nothing else waits', async () => {
    const { store } = await start(hosted({ a: {} }));
    expect(store.next!.key).toBe('s:a');
    store.openSession('a');
    expect([store.next, store.goNext()]).toEqual([null, false]);
  });

  it('come back to a preview that has gone since, and to History', async () => {
    const { store } = await start(world());
    store.openSession('past', { preview: true });
    store.goNext();
    store.closeTab('s:past');
    expect(store.returnPlace!.title).toBe('Past one');
    store.goReturn();
    expect([store.selectedTab, store.previewTab]).toEqual(['s:past', 's:past']);

    store.openHistory({ query: 'retry' });
    expect(store.inFront).toBeNull();
    store.goNext();
    expect(store.history).toBeNull();
    expect(store.returnPlace!.title).toBe('History');
    store.goReturn();
    expect(store.history).toMatchObject({ query: 'retry' });
  });

  it('have nothing to return to when nothing was open', async () => {
    const { store } = await start(world());
    store.goNext();
    expect(store.returnPlace).toBeNull();
  });

  it('follow a terminal whose session changes under it', async () => {
    const { store, api, poll } = await start(world());
    store.openSession('busy');
    store.goNext();
    api.live = [...api.live.filter((l) => l.sessionId !== 'busy'), liveSession({ sessionId: 'fresh', ptyId: 'p-busy', status: 'busy' })];
    await poll();
    expect(store.returnPlace!.key).toBe('s:fresh');
  });
});

describe('back, forward and the most recent', () => {
  const world = { sessions: ['a', 'b', 'c'].map((id) => summary({ id, title: id })) };

  it('back from History goes to what it covers, and skips tabs that cannot be shown', async () => {
    const { store } = await start(world);
    expect([store.canGoBack, store.goAlong(-1)]).toEqual([false, false]);
    for (const id of ['a', 'b']) store.openSession(id);
    store.openHistory();
    expect(store.canGoBack).toBe(true);
    store.goAlong(-1);
    expect([store.history, store.selectedTab]).toEqual([null, 's:b']);
    store.closeTab('s:a');
    store.goAlong(-1); // it is opened again
    expect(store.selectedTab).toBe('s:a');
  });

  it('a round through the most recent opens only what it ends on', async () => {
    const { store } = await start(world);
    for (const id of ['a', 'b', 'c']) store.openSession(id);
    expect(store.recent.map((t) => t.key)).toEqual(['s:c', 's:b', 's:a']);
    store.cycle(1);
    store.cycle(1);
    expect([store.selectedTab, store.cycling!.keys[store.cycling!.at]]).toEqual(['s:c', 's:a']);
    store.endCycle(true);
    expect([store.selectedTab, store.cycling]).toEqual(['s:a', null]);
    store.cycle(-1);
    store.endCycle(false);
    expect(store.selectedTab).toBe('s:a');
  });

  it('a round goes on with a terminal whose session changes under it, and opens no second tab for it', async () => {
    const w = hosted({ a: {}, d: {} });
    const { store, api, poll } = await start({
      ...w,
      ptys: [...w.ptys, ptyInfo({ ptyId: 'sh' })],
      sessions: [...w.sessions, summary({ id: 'zz' }), summary({ id: 'dd' })],
    });
    store.openTerminal('sh');
    store.openSession('d');
    store.openSession('a');
    store.cycle(1);
    store.cycle(1);
    expect(store.cycling!.keys).toEqual(['s:a', 's:d', 't:sh']);
    api.live = [api.live[0], liveSession({ sessionId: 'dd', ptyId: 'p-d' }), liveSession({ sessionId: 'zz', ptyId: 'sh' })];
    await poll();
    await poll();
    expect(store.cycling).toEqual({ keys: ['s:a', 's:dd', 's:zz'], at: 2 });
    store.endCycle(true);
    expect(show(store)).toBe('(zz* dd a)');
    expect(store.selected?.pty?.ptyId).toBe('sh');

    store.cycle(1);
    store.cycle(1);
    api.live = [api.live[0], liveSession({ sessionId: 'd', ptyId: 'p-d' }), api.live[2]];
    await poll();
    await poll();
    store.endCycle(true);
    expect(store.selected).toMatchObject({ key: 's:d', pty: { ptyId: 'p-d' } });
    expect(show(store)).toBe('(zz d* a)');
  });
});

describe('the preview tab', () => {
  it('is for past sessions: the next one takes its place, and resuming keeps it', async () => {
    const w = hosted({ live: {} });
    const { store } = await start({ ...w, sessions: [...w.sessions, summary({ id: 'p' }), summary({ id: 'q' })] });
    store.openSession('p', { preview: true });
    store.openSession('q', { preview: true });
    expect(show(store)).toBe('(q*?)');
    store.openSession('live', { preview: true });
    expect(show(store)).toBe('(q? live*)');
    await store.resume('q');
    expect(show(store)).toBe('(q* live)');
    store.openSession('p', { preview: true });
    store.keepTab('s:p');
    expect(show(store)).toBe('(q live p*)');
  });

  it('is not the one that a terminal here has gone on with, which the next past session must not replace', async () => {
    const w = hosted({ d: {} });
    const { store, api, poll } = await start({ ...w, sessions: [...w.sessions, summary({ id: 'p1' }), summary({ id: 'p2' })] });
    store.openSession('d');
    store.openSession('p1', { preview: true });
    expect(show(store)).toBe('(d p1*?)');
    api.live = [liveSession({ sessionId: 'p1', ptyId: 'p-d' })];
    await poll();
    await poll();
    expect(show(store)).toBe('(p1*)');
    expect(store.selected?.pty?.ptyId).toBe('p-d');
    store.openSession('p2', { preview: true });
    expect(show(store)).toBe('(p1 p2*?)');
  });

  it('stays one when the keyboard comes back to it', async () => {
    const w = hosted({ a: {} });
    const { store } = await start({ ...w, sessions: [...w.sessions, summary({ id: 'p1' })] });
    store.openSession('a');
    store.openSession('p1', { preview: true });
    store.openSession('a');
    store.goAlong(-1);
    expect(show(store)).toBe('(a p1*?)');
    store.openSession('a');
    store.cycle(1);
    store.endCycle(true);
    expect(show(store)).toBe('(a p1*?)');
  });
});

describe('what starts late', () => {
  const late = async () => {
    const w = hosted({ a: {} });
    const s = await start({ ...w, sessions: [...w.sessions, summary({ id: 'past' })] });
    const gate = deferred<void>();
    const spawn = s.api.spawnImpl;
    s.api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return { ...s, gate };
  };
  const starts: [string, (s: SessionsStore) => Promise<void>][] = [
    ['a resumed session', (s) => s.resume('past')],
    ['a new session', (s) => s.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' })],
  ];

  it.each(starts)('%s leaves History open while the operator searches it', async (name, run) => {
    for (const front of ['a', 'past']) {
      sessionStorage.clear();
      const { store, gate } = await late();
      store.openSession(front, { preview: true });
      const started = run(store);
      store.openHistory();
      store.openHistory({ query: 'x' });
      const tick = store.focusTick;
      gate.resolve();
      await started;
      expect(store.history).toMatchObject({ query: 'x' });
      expect([store.focusTick, store.selectedTab]).toEqual([tick, `s:${front}`]);
      const same = front === 'past' && name === 'a resumed session';
      expect(store.tabs).toHaveLength(same ? 1 : 2);
      expect(store.previewTab).toBe(front === 'past' && !same ? 's:past' : null);
    }
  });

  it.each(starts)('%s asked for from History is gone to', async (_name, run) => {
    const { store, gate } = await late();
    store.openSession('a');
    store.openHistory({ query: 'x' });
    const started = run(store);
    gate.resolve();
    await started;
    expect(store.history).toBeNull();
    expect(store.selectedTab).not.toBe('s:a');
  });

  it.each(starts)('%s does not come to the front while the keyboard is used in the explorer', async (_name, run) => {
    const { store, gate } = await late();
    store.openSession('a');
    const started = run(store);
    store.noteBrowsing();
    const tick = store.focusTick;
    gate.resolve();
    await started;
    expect([store.focusTick, store.selectedTab, store.tabs.length]).toEqual([tick, 's:a', 2]);
  });
});

describe('groups', () => {
  const world = () => hosted({ a: {}, b: { status: 'waiting' }, c: { status: 'busy' }, d: {} });

  it('split brings in what matters most, and leaves the keyboard where it is', async () => {
    const { store } = await start(world());
    expect(store.split()).toBe(false);
    store.openSession('a');
    const ticks = store.focusTick;
    expect(store.split()).toBe(true);
    expect(show(store)).toBe('(a*) | b*');
    expect(store.focusTick).toBeGreaterThan(ticks);
    expect(store.tabGroups.map((g) => g.selected?.pty?.ptyId)).toEqual(['p-a', 'p-b']);
    // There is room for two; pressing it again joins them.
    store.splitOrJoin();
    expect(show(store)).toBe('(a* b)');
  });

  it('a third fits a wide stage only, and is joined when that shrinks', async () => {
    const { store } = await start(world());
    store.setStage(2400, 900);
    for (const id of ['a', 'b', 'c']) store.openSession(id);
    store.split('s:a');
    store.openToSide('s:b', { pointer: true });
    expect(show(store)).toBe('c* | (b*) | a*');
    expect(store.direction).toBe('row');
    store.setStage(0, 0); // hidden
    expect(store.tabGroups).toHaveLength(3);
    store.setStage(1400, 900);
    expect(show(store)).toBe('c* | (b* a)');
    store.setStage(900, 900);
    expect(store.direction).toBe('column');
    store.setSplitChoice('row');
    expect(store.direction).toBe('row');
  });

  it('opening a session that another group shows goes there; to the side opens it beside', async () => {
    const { store } = await start(world());
    store.openSession('a');
    store.openToSide('s:c');
    expect(show(store)).toBe('a* | (c*)');
    store.openSession('a');
    expect(show(store)).toBe('(a*) | c*');
    store.openToSide('s:d');
    expect(show(store)).toBe('a* | (c d*)');
    store.openToSide('s:a');
    expect(show(store)).toBe('(a*) | c d*');
    store.stepGroup();
    expect(store.selectedTab).toBe('s:d');
    store.stepTab(-1);
    expect(store.selectedTab).toBe('s:c');
    store.moveTab('s:d', 0);
    expect(show(store)).toBe('(a d*) | c*');
    store.resizeGroups(1, 0.7);
    expect(store.tabGroups.map((g) => Math.round(g.rect.width))).toEqual([100, 100]); // not measured yet: stacked
    expect(store.tabGroups.map((g) => Math.round(g.rect.height))).toEqual([70, 30]);
  });

  it('are stepped through in order, on into the next group at the end of one, and round', async () => {
    const { store } = await start(world());
    store.openSession('a');
    store.openToSide('s:c');
    store.openSession('d');
    store.openSession('a');
    expect(show(store)).toBe('(a*) | c d*');
    const walk = (by: 1 | -1) => [1, 2, 3].map(() => (store.stepTab(by), `${store.layout.focus} ${store.selectedTab}`));
    expect(walk(1)).toEqual(['1 s:c', '1 s:d', '0 s:a']);
    expect(walk(-1)).toEqual(['1 s:d', '1 s:c', '0 s:a']);
  });

  it('stepping from one that has gone stays in its group', async () => {
    const { store } = await start(world());
    store.openSession('a');
    store.openToSide('s:c');
    store.openSession('gone');
    expect([store.selectedTab, store.selected]).toEqual(['s:gone', null]);
    store.stepTab(1);
    expect(`${store.layout.focus} ${store.selectedTab}`).toBe('1 s:c');
  });

  it('are saved, and come back with what was in front', async () => {
    const { store, config } = await start(world());
    store.setStage(1600, 900);
    store.openSession('a');
    store.openToSide('s:c');
    store.resizeGroups(1, 0.6);
    await settle();
    const saved = config.saved();
    store.stop();
    sessionStorage.clear(); // a restart, not a reload
    const again = await start({ ...world(), config: saved });
    expect(show(again.store)).toBe('a* | (c*)');
    expect(again.store.layout.groups.map((g) => g.size)).toEqual([1.2, expect.closeTo(0.8)]);
  });

  it('come back after a reload that the settings were not saved before', async () => {
    const { store } = await start(world());
    store.openSession('a');
    store.openToSide('s:c');
    store.stop();
    const again = await start(world());
    expect(show(again.store)).toBe('a* | (c*)');
  });

  it('a saved layout from before there were groups becomes one, and is saved as groups', async () => {
    const { store, config } = await start({
      ...world(),
      config: { ui: { sessions: { sidebarWidth: 300, inspectorOpen: true, collapsed: ['c:/x'], openTabs: ['s:a', 's:c'], selectedTab: 's:c' } } },
    });
    expect(show(store)).toBe('(a c*)');
    store.setSidebarWidth(310);
    await settle();
    const saved = config.saved().ui.sessions as Record<string, unknown>;
    expect(saved).toMatchObject({ collapsed: ['c:/x'], openTabs: ['s:a', 's:c'], selectedTab: 's:c', layout: { focus: 0 } });
    expect(saved).not.toHaveProperty('inspectorOpen');
  });

  it('are left as they are when settings that could not be read at first are read after all', async () => {
    let fail = true;
    const saved: AppConfig = { ...defaultConfig(), ui: { sessions: { openTabs: ['s:p2', 's:a'], selectedTab: 's:p2' } } };
    const config = new AppConfigStore(
      {
        get: async () => {
          if (fail) throw new Error('locked');
          return structuredClone(saved);
        },
        set: async () => {},
      },
      0,
      [],
    );
    const clock = new FakeClock();
    const w = hosted({ a: {}, b: {}, c: {} });
    const api = fakeApi({ ...w, sessions: [...w.sessions, summary({ id: 'p1' }), summary({ id: 'p2' })], now: () => clock.now() });
    const store = new SessionsStore({ api, clock, config });
    stores.push(store);
    await store.start();
    for (const id of ['a', 'b']) store.openSession(id);
    store.openSession('p1', { preview: true });
    store.split('s:c');
    const before = show(store);
    expect(before).toBe('(a b p1*?) | c*');
    fail = false;
    await config.retry();
    await settle();
    expect(show(store)).toBe('(p2 a b p1*?) | c*');
  });

  it('what ends and is closed goes from its group only', async () => {
    const { store, api } = await start(world());
    store.openSession('a');
    store.openToSide('s:c');
    api.emitExit('p-c', 0);
    store.closeTab('s:c');
    await settle();
    expect(show(store)).toBe('(a*)');
    expect(api.callsTo('ptyForget')).toEqual([['p-c']]);
  });
});

describe('archiving', () => {
  it('takes a waiting session out of every section, its folder and Next, into Archived, until it goes on', async () => {
    const { store, api, clock, poll, config } = await start(hosted({ a: { status: 'waiting' }, b: {} }));
    store.setArchived('a', true);
    expect(store.sections.waiting.map((s) => s.id)).toEqual(['b']);
    expect([...store.sections.idle, ...store.sections.running].map((s) => s.id)).toEqual([]);
    expect(store.standing('a')).toMatchObject({ archived: true, section: null, need: 'approval' });
    expect(store.archived.map((s) => s.id)).toEqual(['a']);
    expect(store.folders.projects.flatMap((p) => p.sessions.map((s) => s.id))).toEqual([]);
    expect(store.next!.key).toBe('s:b');
    await poll();
    expect(store.standing('a').archived).toBe(true);
    await settle();
    expect((config.saved().ui.sessions as { archived: object }).archived).toEqual({ a: T0 });

    api.live = api.live.map((l) => (l.sessionId === 'a' ? { ...l, status: 'busy', statusSinceMs: clock.now() } : l));
    await poll();
    api.live = api.live.map((l) => (l.sessionId === 'a' ? { ...l, status: 'waiting', statusSinceMs: T0 - 10 * MIN } : l));
    await poll();
    expect(store.sections.waiting.map((s) => s.id)).toEqual(['a', 'b']);
    expect(store.archived).toEqual([]);
  });

  it('takes a past session out of its folder, and Unarchive puts it back; one that works cannot be', async () => {
    const past = summary({ id: 'old', title: 'old', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 60 * MIN });
    const w = hosted({ busy: { status: 'busy' } });
    const { store } = await start({ ...w, sessions: [...w.sessions, past] });
    const listed = () => store.folders.projects.flatMap((p) => p.sessions.map((s) => s.id));
    expect(listed()).toEqual(['old']);
    store.setArchived('old', true);
    expect(listed()).toEqual([]);
    expect(store.archived.map((s) => s.id)).toEqual(['old']);
    store.setArchived('old', false);
    expect(listed()).toEqual(['old']);
    expect(store.archived).toEqual([]);
    store.setArchived('busy', true);
    expect(store.standing('busy')).toMatchObject({ archived: false, section: 'running' });
  });

  it('is remembered over a restart', async () => {
    const w = hosted({ a: {} });
    const { store } = await start({ ...w, config: { ui: { sessions: { archived: { a: T0, b: 'x' } } } } });
    expect(store.sections.waiting).toEqual([]);
    expect(store.archived.map((s) => s.id)).toEqual(['a']);
  });
});
describe('the approval guard', () => {
  /** All of them showing their terminals. */
  const terminals = (w: ReturnType<typeof hosted>) => {
    const views = Object.fromEntries(w.sessions.map((s) => [s.id, 'terminal']));
    return { ...w, config: { ui: { sessions: { views } } } };
  };
  const world = () => terminals(hosted({ ask: { status: 'waiting' }, turn: {}, busy: { status: 'busy' } }));
  const writes = (api: ReturnType<typeof fakeApi>) => api.callsTo('ptyWrite');

  it('holds the keys after a keyboard jump to where an answer is awaited, counts and drops them', async () => {
    const { store, api, clock } = await start(world());
    store.openSession('busy');
    store.goNext();
    expect(store.selectedTab).toBe('s:ask');
    expect(store.guardOf('p-ask')).toMatchObject({ dropped: 0 });
    store.guardKey('p-ask', { key: 'y' });
    store.write('p-ask', '1'); // however it came in
    store.write('p-ask', '\r');
    store.write('p-ask', '\x1b[<0;3;3M');
    expect(store.guardOf('p-ask')!.dropped).toBe(3);
    store.write('p-ask', '\x1b[?1;2c'); // what the terminal answers by itself still goes out
    store.guardKey('p-ask', { key: 'Enter' }); // no pause
    expect(store.guardOf('p-ask')!.dropped).toBe(4);
    clock.advance(600);
    const ticks = store.focusTick;
    store.guardKey('p-ask', { key: 'Enter' });
    expect([store.guardOf('p-ask'), store.focusTick]).toEqual([null, ticks + 1]);
    await settle();
    store.write('p-ask', '2');
    await settle();
    // Nothing that was held is sent, then or later, nor the Enter that let the rest through.
    expect(writes(api)).toEqual([['p-ask', '\x1b[?1;2c'], ['p-ask', '2']]);
  });

  it('does not for a mouse click, for a finished turn, or for what is in front already', async () => {
    const { store } = await start(world());
    store.openSession('ask', { pointer: true });
    expect(store.guards.size).toBe(0);
    store.selectTab('s:ask');
    store.openSession('turn');
    store.openSession('busy');
    expect(store.guards.size).toBe(0);
  });

  it('does for every way the keyboard gets there', async () => {
    const { store } = await start(world());
    const ways: [string, () => void][] = [
      ['explorer or switcher', () => store.openSession('ask')],
      ['tab', () => store.selectTab('s:ask')],
      ['next tab', () => store.stepTab(1)],
      ['back', () => store.goAlong(-1)],
      ['recent', () => (store.cycle(1), store.endCycle(true))],
      ['closing the tab over it', () => store.closeTab('s:turn')],
    ];
    store.openSession('ask', { pointer: true });
    for (const [name, go] of ways) {
      store.openSession('turn', { pointer: true });
      go();
      expect([name, store.selectedTab, store.guardOf('p-ask')?.dropped]).toEqual([name, 's:ask', 0]);
      store.releaseGuard('p-ask');
    }
    store.openHistory();
    store.closeHistory();
    expect(store.guardOf('p-ask')).not.toBeNull();
    store.releaseGuard('p-ask');
    store.openToSide('s:turn', { pointer: true });
    store.stepGroup();
    expect([store.selectedTab, store.guardOf('p-ask') !== null]).toEqual(['s:ask', true]);
  });

  it('does when the keyboard comes back from another view, and not when the mouse does', async () => {
    const { store } = await start(world());
    store.openSession('ask', { pointer: true });
    store.setActive(true); // it was already
    expect(store.guards.size).toBe(0);
    store.setActive(false);
    expect(store.guards.size).toBe(0);
    store.setActive(true, { pointer: true });
    expect(store.guards.size).toBe(0);
    store.setActive(false);
    store.setActive(true);
    expect(store.guardOf('p-ask')).toMatchObject({ dropped: 0 });
    // Nothing there under History, which keeps the keyboard.
    store.releaseGuard('p-ask');
    store.openHistory();
    store.setActive(false);
    store.setActive(true);
    expect(store.guards.size).toBe(0);
  });

  it('is released by a click, and by going there with the mouse', async () => {
    const { store } = await start(world());
    store.openSession('busy');
    store.openSession('ask');
    store.releaseGuard('p-ask');
    expect(store.guards.size).toBe(0);
    store.openSession('busy');
    store.openSession('ask');
    store.openSession('busy');
    expect(store.guardOf('p-ask')).not.toBeNull(); // left as it is, until it is dealt with
    store.openSession('ask', { pointer: true });
    expect(store.guards.size).toBe(0);
  });

  it('is kept when the session stops waiting under it, and goes with its process', async () => {
    const { store, api, poll } = await start(world());
    store.openSession('busy');
    store.openSession('ask');
    api.live = api.live.map((l) => ({ ...l, status: 'busy' as const }));
    await poll();
    expect(store.guardOf('p-ask')).not.toBeNull();
    api.emitExit('p-ask', 0);
    expect(store.guards.size).toBe(0);
  });

  it('can be for every keyboard jump, or none', async () => {
    const { store } = await start(world());
    store.prefs.setGuard('every');
    store.openSession('busy');
    expect(store.guardOf('p-busy')).not.toBeNull();
    store.openSession('turn', { pointer: true });
    expect(store.guardOf('p-turn')).toBeNull();
    store.releaseGuard('p-busy');
    store.prefs.setGuard('never');
    store.openSession('ask');
    expect(store.guards.size).toBe(0);
  });

  it('does when History, which covers it, is left by splitting', async () => {
    const { store } = await start(terminals(hosted({ ask: { status: 'waiting' }, b: {} })));
    store.openSession('ask', { pointer: true });
    store.openHistory();
    expect(store.guardOf('p-ask')).toBeNull();
    store.split();
    expect([store.history, show(store)]).toEqual([null, '(ask*) | b*']);
    expect(store.guardOf('p-ask')).not.toBeNull();
  });

  it('never holds what has just been started or resumed', async () => {
    const { store } = await start({ sessions: [summary({ id: 'old' })] });
    store.prefs.setGuard('every');
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    await store.resume('old');
    expect(store.guards.size).toBe(0);
  });
});

describe('with 250 folders and 5,000 sessions', () => {
  it('a tick of the clock costs little', async () => {
    const w = hosted(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`h${i}`, { leftMs: i * MIN }])));
    const many = Array.from({ length: 5000 }, (_, i) =>
      summary({ id: `s${i}`, title: `Task ${i}`, projectDir: `C:/work/f${i % 250}`, lastActivityMs: T0 - MIN - i * 60_000 }),
    );
    const { store, clock } = await start({ ...w, sessions: [...w.sessions, ...many] });
    void [store.sections, store.folders, store.folderLive, store.solid, store.next];
    const started = performance.now();
    for (let i = 0; i < 20; i++) {
      clock.advance(1000);
      void [store.sections, store.folderLive, store.solid, store.next];
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
