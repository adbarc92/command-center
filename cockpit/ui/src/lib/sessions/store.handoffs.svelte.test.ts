import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickUpPrompt } from './handoffs';
import { defaultConfig } from '../config.svelte';
import { HANDOFF_FOLDERS_MAX, HANDOFF_SCAN_MS, POLL_MS, SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, handoff, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { AppConfig, Handoff, LaunchProfile, LiveSession, PtyInfo, PtySpawnRequest, SessionSummary } from './types';

// Handoff briefs ready to resume: when they are looked for, and what picking one up starts.

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const MIN = 60_000;

type Init = { sessions?: SessionSummary[]; ptys?: PtyInfo[]; live?: LiveSession[]; handoffs?: Handoff[]; config?: Partial<AppConfig> };
async function start(init: Init = {}) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  api.live = init.live ?? [];
  api.handoffs = init.handoffs ?? [];
  const config = memoryConfig(init.config);
  let n = 0;
  const store = new SessionsStore({ api, clock, config: config.store, newId: () => `id-${++n}` });
  stores.push(store);
  await store.start();
  await settle();
  const poll = async (ms = POLL_MS) => {
    clock.advance(ms);
    await settle();
  };
  return { store, api, clock, config, poll };
}

const scans = (api: ReturnType<typeof fakeApi>) => api.callsTo('handoffsScan') as string[][][];
const spawned = (api: ReturnType<typeof fakeApi>) => api.callsTo('ptySpawn').map(([req]) => req as PtySpawnRequest);

describe('looking for briefs', () => {
  it('looks in every folder it knows, once, after the first scan', async () => {
    const { store, api } = await start({
      sessions: [
        summary({ id: 'a', projectDir: 'C:/work/alpha' }),
        summary({ id: 'b', projectDir: 'C:/work/alpha' }),
        summary({ id: 'c', projectDir: 'C:/work/beta' }),
      ],
      config: { workspaces: [{ path: 'D:/repos/gamma', name: null, pinned: true, hidden: false }] },
      handoffs: [handoff()],
    });
    expect(scans(api)).toHaveLength(1);
    expect([...scans(api)[0][0]].sort()).toEqual(['C:/work/alpha', 'C:/work/beta', 'D:/repos/gamma']);
    expect(store.handoffs.map((h) => h.id)).toEqual(['owner/alpha|a.md']);
  });

  it('does not look again on every poll', async () => {
    const { api, poll } = await start({ sessions: [summary()] });
    await poll();
    await poll();
    expect(scans(api)).toHaveLength(1);
  });

  it('looks again when the sessions change, at most every so often', async () => {
    const { api, poll } = await start({ sessions: [summary({ fileMtimeMs: T0 - MIN })] });
    api.sessions = [summary({ fileMtimeMs: T0, lastActivityMs: T0 })];
    await poll();
    expect(scans(api)).toHaveLength(1);
    await poll(HANDOFF_SCAN_MS);
    expect(scans(api)).toHaveLength(2);
    await poll(HANDOFF_SCAN_MS);
    expect(scans(api)).toHaveLength(2); // nothing changed since
  });

  it('looks again at once when there is a new folder', async () => {
    const { api, poll } = await start({ sessions: [summary()] });
    api.sessions = [summary(), summary({ id: 'new', projectDir: 'C:/work/delta', fileMtimeMs: T0, lastActivityMs: T0 })];
    await poll();
    expect(scans(api)).toHaveLength(2);
    expect(scans(api)[1][0]).toContain('C:/work/delta');
  });

  it('looks again when the window comes back into view', async () => {
    const { api } = await start({ sessions: [summary()] });
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(scans(api)).toHaveLength(2);
  });

  it('looks again when the window comes back from the tray, which the page is not told of', async () => {
    const { api } = await start({ sessions: [summary()] });
    api.showWindow(false);
    await settle();
    expect(scans(api)).toHaveLength(1);
    api.showWindow(true);
    await settle();
    expect(scans(api)).toHaveLength(2);
  });

  it('leaves out folders on another machine, unless the operator pinned one or allowed its machine', async () => {
    const { store, api } = await start({
      sessions: [
        summary({ id: 'a', projectDir: 'C:/work/alpha' }),
        summary({ id: 'b', projectDir: '\\\\host\\share\\proj' }),
        summary({ id: 'c', projectDir: '//other/share/proj' }),
      ],
      config: { workspaces: [{ path: '//pinned/share/repo', name: null, pinned: true, hidden: false }] },
    });
    expect([...scans(api)[0][0]].sort()).toEqual(['//pinned/share/repo', 'C:/work/alpha']);

    // Once the operator agrees to contact a machine, its folders are looked in too.
    const starting = store.startSession({ cwd: '//other/share/new', profileId: 'shell' });
    await settle();
    store.networkPrompt!.answer(true);
    await starting;
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(scans(api).at(-1)![0]).toContain('//other/share/proj');
    expect(scans(api).at(-1)![0].some((f) => f.includes('host'))).toBe(false);
  });

  it('looks first in workspaces, then running sessions, then the most recent, up to a limit', async () => {
    const old = Array.from({ length: HANDOFF_FOLDERS_MAX }, (_, i) =>
      summary({ id: `old-${i}`, projectDir: `C:/old/${String(i).padStart(3, '0')}`, lastActivityMs: T0 - 10 * MIN - i }),
    );
    const { api } = await start({
      sessions: [
        ...old,
        summary({ id: 'recent', projectDir: 'C:/zz/recent', lastActivityMs: T0 - MIN }),
        summary({ id: 'busy', projectDir: 'C:/zz/running', lastActivityMs: T0 - 99 * MIN }),
      ],
      ptys: [ptyInfo({ ptyId: 'p-busy', sessionId: 'busy' })],
      config: { workspaces: [{ path: 'Z:/mine', name: null, pinned: false, hidden: false }] },
    });
    const folders = scans(api)[0][0];
    expect(folders).toHaveLength(HANDOFF_FOLDERS_MAX);
    expect(folders.slice(0, 3)).toEqual(['Z:/mine', 'C:/zz/running', 'C:/zz/recent']);
    expect(folders).not.toContain(`C:/old/${String(HANDOFF_FOLDERS_MAX - 1).padStart(3, '0')}`);
  });

  it('keeps what it had when a look fails', async () => {
    const { store, api, poll } = await start({ sessions: [summary()], handoffs: [handoff()] });
    api.handoffsImpl = async () => {
      throw new Error('disk gone');
    };
    document.dispatchEvent(new Event('visibilitychange'));
    await poll();
    expect(store.handoffs).toHaveLength(1);
  });
});

describe('how the session that has a brief is doing', () => {
  it('is its section, or gone when it is not running', async () => {
    const { store } = await start({
      sessions: [summary({ id: 'busy', lastEntry: 'tool_use', lastActivityMs: T0 - 1000, fileMtimeMs: T0 - 1000 }), summary({ id: 'old' })],
      ptys: [ptyInfo({ ptyId: 'p-busy', sessionId: 'busy' })],
      live: [liveSession({ sessionId: 'busy', ptyId: 'p-busy', status: 'busy' })],
    });
    expect(store.claimantOf('busy')).toBe('running');
    expect(store.claimantOf('old')).toBe('gone');
    expect(store.claimantOf('never-seen')).toBe('gone');
  });
});

describe('picking up a brief', () => {
  it('starts Claude in its folder with the prompt as one more argument', async () => {
    const { store, api } = await start({ sessions: [summary()], handoffs: [handoff({ folder: 'C:/work/alpha-wt' })] });
    await store.pickUp('owner/alpha|a.md');
    const [req] = spawned(api);
    expect(req.cwd).toBe('C:/work/alpha-wt');
    expect(req.program).toBe('claude');
    expect(req.sessionId).toBe('id-1');
    expect(req.args).toEqual(['--session-id', 'id-1', pickUpPrompt('docs/handoffs/a.md', 'id-1')]);
    expect(store.inFront).toBe('s:id-1');
  });

  it('then counts it as picked up by that session until a look says otherwise', async () => {
    const { store, api } = await start({ sessions: [summary()], handoffs: [handoff()] });
    await store.pickUp('owner/alpha|a.md');
    expect(store.resumable[0]).toMatchObject({ status: 'active', claimedBy: 'id-1' });

    api.handoffs = [handoff({ status: 'active', claimedBy: 'someone-else' })];
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(store.resumable[0]).toMatchObject({ status: 'active', claimedBy: 'someone-else' });

    api.handoffs = [];
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(store.resumable).toEqual([]);
  });

  it('uses the default profile, and adds no prompt to one that is not Claude', async () => {
    const { store, api } = await start({ sessions: [summary()], handoffs: [handoff()], config: { defaultProfileId: 'shell' } });
    await store.pickUp('owner/alpha|a.md');
    const [req] = spawned(api);
    expect(req.program).toBe('');
    expect(req.args).toEqual([]);
  });

  it('does not count it as picked up when the agent was not told about it', async () => {
    const codex: LaunchProfile = { id: 'codex', label: 'Codex CLI', program: 'codex', newArgs: [], resumeArgs: null, source: 'codex' };
    const { store, api } = await start({
      sessions: [summary()],
      handoffs: [handoff()],
      config: { profiles: [...defaultConfig().profiles, codex], defaultProfileId: 'codex' },
    });
    expect(store.pickUpTells).toBe(false);
    await store.pickUp('owner/alpha|a.md');
    const [req] = spawned(api);
    expect(req.program).toBe('codex');
    expect(req.args).toEqual([]);
    expect(req.sessionId).toBe('id-1');
    expect(store.resumable[0]).toMatchObject({ status: 'open' });
  });

  it('is a start of its own beside a new session in the same folder', async () => {
    const { store, api } = await start({ sessions: [summary()], handoffs: [handoff()] });
    await Promise.all([store.pickUp('owner/alpha|a.md'), store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' })]);
    expect(spawned(api)).toHaveLength(2);
  });

  it('says so when the brief is gone', async () => {
    const { store } = await start({ sessions: [summary()] });
    await expect(store.pickUp('nope')).rejects.toThrow(/no longer/i);
  });

  it('reads a brief’s text', async () => {
    const { store, api } = await start({ sessions: [summary()], handoffs: [handoff()] });
    api.briefs['docs/handoffs/a.md'] = '# Hello';
    await expect(store.readHandoff(store.resumable[0])).resolves.toBe('# Hello');
    expect(api.callsTo('handoffRead')).toEqual([['C:/work/alpha', 'docs/handoffs/a.md']]);
  });

  it('starts Antigravity terminal with --prompt-interactive when chat is off', async () => {
    const agy: LaunchProfile = {
      id: 'antigravity',
      label: 'Antigravity (Neon)',
      program: 'agy',
      newArgs: ['--model', 'gemini-4-neon-high'],
      resumeArgs: ['--conversation', '{sessionId}'],
      source: 'antigravity',
    };
    const { store, api } = await start({
      sessions: [summary()],
      handoffs: [handoff({ folder: 'C:/work/alpha-wt' })],
      config: { profiles: [...defaultConfig().profiles, agy], defaultProfileId: 'antigravity' },
    });
    expect(store.pickUpTells).toBe(true);
    await store.pickUp('owner/alpha|a.md');
    const [req] = spawned(api);
    expect(req.program).toBe('agy');
    expect(req.args).toEqual([
      '--model',
      'gemini-4-neon-high',
      '--prompt-interactive',
      pickUpPrompt('docs/handoffs/a.md', null),
    ]);
    expect(store.resumable[0]).toMatchObject({ status: 'active', claimedBy: 'id-1' });
  });

  it('createSpinoff queues on disk with overnight tag and closeHandoff removes it', async () => {
    const { store, api } = await start({ sessions: [summary()] });
    const created = await store.createSpinoff({
      folder: 'C:/work/alpha',
      goal: 'Fix watcher reconnect',
      body: 'Check backoff loop',
      queue: 'overnight',
    });
    expect(created.file).toBe('docs/handoffs/spinoff-fix-watcher-reconnect.md');
    expect(store.resumable).toHaveLength(1);
    expect(store.resumable[0]).toMatchObject({ kind: 'spinoff', queue: 'overnight' });

    await store.closeHandoff(created.id);
    expect(api.callsTo('handoffClose')).toEqual([['C:/work/alpha', created.file]]);
    expect(store.resumable).toEqual([]);
  });

  it('createSpinoff with startNow opens a background tab right after the active one without stealing focus', async () => {
    const { store } = await start({ sessions: [summary({ id: 'parent' }), summary({ id: 'other' })] });
    store.openSession('parent');
    store.openSession('other');
    store.openSession('parent');
    expect(store.inFront).toBe('s:parent');
    expect(store.tabs).toEqual(['s:parent', 's:other']);
    await store.createSpinoff({
      folder: 'C:/work/alpha',
      goal: 'Separate audit task',
      startNow: true,
      profileId: 'claude',
    });
    expect(store.inFront).toBe('s:parent');
    expect(store.tabs).toEqual(['s:parent', 's:id-1', 's:other']);
  });

  it('createSpinoff forwards priority and setHandoffPriority updates or rolls back on failure', async () => {
    const { store, api } = await start({ sessions: [summary()] });
    const created = await store.createSpinoff({
      folder: 'C:/work/alpha',
      goal: 'Prioritized task',
      priority: 'P1',
    });
    expect(created.priority).toBe('P1');
    expect(store.resumable[0].priority).toBe('P1');

    await store.setHandoffPriority(created.id, 'P0');
    expect(api.callsTo('handoffSetPriority')).toEqual([['C:/work/alpha', created.file, 'P0']]);
    expect(store.resumable[0].priority).toBe('P0');

    api.handoffSetPriorityImpl = async () => {
      throw new Error('disk full');
    };
    await expect(store.setHandoffPriority(created.id, 'P3')).rejects.toThrow('disk full');
    expect(store.resumable[0].priority).toBe('P0');
  });

  it('persists and restores handoffSort across restarts', async () => {
    const { store, config } = await start({
      sessions: [summary()],
      config: { ui: { sessions: { handoffSort: 'project' } } },
    });
    expect(store.handoffSort).toBe('project');

    store.setHandoffSort('recent');
    await settle();
    expect(store.handoffSort).toBe('recent');
    expect((config.saved().ui.sessions as { handoffSort?: string }).handoffSort).toBe('recent');

    // Switching back to default 'priority' clears the persisted override so restart restores 'priority'.
    store.setHandoffSort('priority');
    await settle();
    expect(store.handoffSort).toBe('priority');
    expect((config.saved().ui.sessions as { handoffSort?: string }).handoffSort).toBeUndefined();
    const restarted = await start({ sessions: [summary()], config: config.saved() });
    expect(restarted.store.handoffSort).toBe('priority');
  });
});
