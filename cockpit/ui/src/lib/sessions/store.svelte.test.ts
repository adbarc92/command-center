import { afterEach, describe, expect, it } from 'vitest';
import { POLL_MS, SCAN_SLACK_MS, SessionsStore, sessionTab, terminalTab, TICK_MS } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, ptyInfo, settle, summary, T0, type FakeApi } from './testkit';
import type { AppConfig, SessionSummary } from './types';

const stores: SessionsStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

function setup(init: { sessions?: SessionSummary[]; ptys?: ReturnType<typeof ptyInfo>[]; config?: Partial<AppConfig> } = {}) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  const config = memoryConfig(init.config);
  let n = 0;
  const store = new SessionsStore({ api, clock, config: config.store, newId: () => `id-${++n}` });
  stores.push(store);
  return { store, api, clock, config };
}

const text = (chunks: Uint8Array[]) => chunks.map((c) => new TextDecoder().decode(c));
const scans = (api: FakeApi) => api.callsTo('sessionsScan').map((args) => args[0]);

describe('scanning', () => {
  it('scans everything once, then asks only for what changed since the newest file time, less 2 s', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'a', fileMtimeMs: T0 - 50_000 }), summary({ id: 'b', fileMtimeMs: T0 - 9000 })],
    });
    await store.start();
    expect(scans(api)).toEqual([undefined]);
    expect(store.sessions.map((s) => s.id).sort()).toEqual(['a', 'b']);
    expect(store.ready).toBe(true);

    clock.advance(POLL_MS);
    await settle();
    expect(SCAN_SLACK_MS).toBe(2000);
    expect(scans(api)).toEqual([undefined, T0 - 9000 - SCAN_SLACK_MS]);
  });

  it('merges by id: a changed session replaces its old self, a new one is added, the rest stay', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'a', title: 'Old title', fileMtimeMs: T0 - 50_000 }), summary({ id: 'b', fileMtimeMs: T0 - 40_000 })],
    });
    await store.start();
    const untouched = store.byId.get('b');

    api.sessions = [
      summary({ id: 'a', title: 'New title', fileMtimeMs: T0 + 1000 }),
      summary({ id: 'b', fileMtimeMs: T0 - 40_000 }),
      summary({ id: 'c', fileMtimeMs: T0 + 2000 }),
    ];
    clock.advance(POLL_MS);
    await settle();

    expect(store.sessions).toHaveLength(3);
    expect(store.byId.get('a')?.title).toBe('New title');
    expect(store.byId.get('c')).toBeDefined();
    expect(store.byId.get('b')).toBe(untouched);
    // The next poll starts from the newest file time seen.
    clock.advance(POLL_MS);
    await settle();
    expect(scans(api).at(-1)).toBe(T0 + 2000 - SCAN_SLACK_MS);
  });

  it('does not replace the list when a poll brings nothing new', async () => {
    const { store, clock } = setup({ sessions: [summary({ id: 'a', fileMtimeMs: T0 - 1000 })] });
    await store.start();
    const before = store.sessions;
    clock.advance(POLL_MS); // the slack window returns "a" again, unchanged
    await settle();
    expect(store.sessions).toBe(before);
  });

  it('never runs two scans at once', async () => {
    const { store, api, clock } = setup();
    const slow = deferred<SessionSummary[]>();
    api.scanImpl = () => slow.promise;
    const started = store.start();
    await settle();
    expect(scans(api)).toHaveLength(1);

    clock.advance(POLL_MS * 5); // five poll ticks while the first scan is still out
    await settle();
    expect(scans(api)).toHaveLength(1);

    slow.resolve([summary({ id: 'a' })]);
    await started;
    api.scanImpl = async () => [];
    clock.advance(POLL_MS);
    await settle();
    expect(scans(api)).toHaveLength(2);
  });

  it('survives a failed scan: says so, keeps the last data, and keeps polling', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a', fileMtimeMs: T0 - 5000 })] });
    await store.start();
    expect(store.scanError).toBeNull();

    api.scanImpl = async () => {
      throw 'The session store is locked';
    };
    clock.advance(POLL_MS);
    await settle();
    expect(store.scanError).toBe('Could not read sessions: The session store is locked');
    expect(store.sessions.map((s) => s.id)).toEqual(['a']);

    api.scanImpl = async () => [summary({ id: 'b', fileMtimeMs: T0 + 10 })];
    clock.advance(POLL_MS);
    await settle();
    expect(store.scanError).toBeNull();
    expect(store.sessions.map((s) => s.id).sort()).toEqual(['a', 'b']);
  });

  it('asks for everything again if the first scan failed', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })] });
    const real = api.scanImpl;
    api.scanImpl = async () => {
      throw new Error('not ready');
    };
    await store.start();
    expect(store.ready).toBe(true);
    expect(store.scanError).toContain('not ready');

    api.scanImpl = real;
    clock.advance(POLL_MS);
    await settle();
    expect(scans(api)).toEqual([undefined, undefined]);
    expect(store.sessions).toHaveLength(1);
  });

  it('stops polling and listening when stopped', async () => {
    const { store, api, clock } = setup();
    await store.start();
    store.stop();
    clock.advance(POLL_MS * 3);
    await settle();
    expect(scans(api)).toHaveLength(1);
    expect(clock.timerCount).toBe(0);
  });
});

describe('the shared clock', () => {
  it('ticks every second while the view is in front, and stops while it is not', async () => {
    const { store, clock } = setup();
    await store.start();
    clock.advance(TICK_MS);
    expect(store.now).toBe(T0 + 1000);
    clock.advance(TICK_MS);
    expect(store.now).toBe(T0 + 2000);

    store.setActive(false);
    clock.advance(900); // would have ticked at 3000; the next poll is also at 3000
    expect(store.now).toBe(T0 + 2000);
    expect(clock.timerCount).toBe(1); // only the poll is left running

    store.setActive(true); // catches up at once
    expect(store.now).toBe(T0 + 2900);
    expect(clock.timerCount).toBe(2);
  });

  it('still moves with each poll while in the background, so the status bar stays roughly right', async () => {
    const { store, clock } = setup();
    await store.start();
    store.setActive(false);
    clock.advance(POLL_MS);
    await settle();
    expect(store.now).toBe(T0 + POLL_MS);
  });
});

describe('starting sessions', () => {
  it('spawns the profile with {sessionId} and {cwd} filled in, and opens its tab', async () => {
    const { store, api } = setup({
      config: {
        profiles: [
          {
            id: 'claude',
            label: 'Claude Code',
            program: 'claude',
            newArgs: ['--session-id', '{sessionId}', '--add-dir', '{cwd}'],
            resumeArgs: ['--resume', '{sessionId}'],
            source: 'claude-code',
            env: { FORCE_COLOR: '1' },
          },
        ],
      },
    });
    await store.start();
    await store.startSession({ cwd: 'C:\\work\\alpha\\', profileId: 'claude' });

    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({
      ptyId: 'id-2',
      sessionId: 'id-1',
      cwd: 'C:/work/alpha',
      program: 'claude',
      args: ['--session-id', 'id-1', '--add-dir', 'C:/work/alpha'],
      env: { FORCE_COLOR: '1' },
      profileId: 'claude',
    });
    expect(req.cols).toBeGreaterThan(0);
    expect(req.rows).toBeGreaterThan(0);
    expect(store.tabs).toEqual([sessionTab('id-1')]);
    expect(store.selectedTab).toBe(sessionTab('id-1'));
  });

  it('shows a provisional row until the scan returns the real summary with the same id', async () => {
    const { store, api, clock } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });

    expect(store.sessions).toEqual([]);
    expect(store.provisional).toHaveLength(1);
    expect(store.provisional[0]).toMatchObject({ id: 'id-1', projectDir: 'C:/work/alpha', source: 'claude-code', cache: null });
    expect(store.tree.projects[0].sessions.map((s) => s.id)).toEqual(['id-1']);
    expect(store.statusOf('id-1')).toEqual({ status: 'waiting', reason: 'Started' });
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'id-1', summary: null });

    api.sessions = [summary({ id: 'id-1', title: 'Add a health check', lastEntry: 'user', fileMtimeMs: clock.now() + 100, lastActivityMs: clock.now() + 100 })];
    clock.advance(POLL_MS);
    await settle();

    expect(store.provisional).toEqual([]);
    expect(store.tree.projects[0].sessions).toHaveLength(1);
    expect(store.tree.projects[0].sessions[0].title).toBe('Add a health check');
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'id-1', title: 'Add a health check' });
    expect(store.selected?.pty?.ptyId).toBe('id-2');
    expect(store.statusOf('id-1').status).toBe('working');
    expect(store.tabs).toEqual([sessionTab('id-1')]);
  });

  it('lists a plain terminal under its folder, with no session id', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });

    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({ sessionId: null, program: '', args: [] });
    expect(store.provisional).toEqual([]);
    expect(store.terminals.map((t) => t.ptyId)).toEqual(['id-1']);
    expect(store.tree.projects[0]).toMatchObject({ name: 'alpha', sessions: [] });
    expect(store.tree.projects[0].terminals).toHaveLength(1);
    expect(store.selected).toMatchObject({ kind: 'terminal', key: terminalTab('id-1') });
  });

  it('rejects with the backend error and opens nothing when the spawn fails', async () => {
    const { store, api } = setup();
    await store.start();
    api.spawnImpl = async () => {
      throw 'claude was not found on PATH';
    };
    await expect(store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' })).rejects.toBe('claude was not found on PATH');
    expect(store.ptys).toEqual([]);
    expect(store.tabs).toEqual([]);
  });

  it('brings a hidden folder back when a session is started in it', async () => {
    const { store } = setup({ config: { workspaces: [{ path: 'C:/work/alpha', name: null, pinned: false, hidden: true }] } });
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    expect(store.workspaceFor('C:/work/alpha')?.hidden).toBe(false);
  });
});

describe('resuming', () => {
  const past = summary({ id: 'old-1', projectDir: 'C:/work/alpha', title: 'Fix the login bug' });

  it('spawns the session profile with the resume arguments, in the session folder', async () => {
    const { store, api } = setup({ sessions: [past] });
    await store.start();
    store.openSession('old-1');
    expect(store.selected).toMatchObject({ kind: 'session', pty: null });

    await store.resume('old-1');
    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({
      cwd: 'C:/work/alpha',
      program: 'claude',
      args: ['--resume', 'old-1'],
      sessionId: 'old-1',
      profileId: 'claude',
      title: 'Fix the login bug',
    });
    // The same tab now shows the terminal.
    expect(store.tabs).toEqual([sessionTab('old-1')]);
    expect(store.selected?.pty).toMatchObject({ sessionId: 'old-1', alive: true });
    expect(store.statusOf('old-1')).toEqual({ status: 'waiting', reason: 'Your turn' });
  });

  it('shows the backend error on the tab when the folder is gone, and clears it on the next try', async () => {
    const { store, api } = setup({ sessions: [past] });
    await store.start();
    store.openSession('old-1');
    const spawn = api.spawnImpl;
    api.spawnImpl = async () => {
      throw 'The folder does not exist: C:/work/alpha';
    };
    await store.resume('old-1');
    expect(store.tabErrors[sessionTab('old-1')]).toBe('The folder does not exist: C:/work/alpha');
    expect(store.ptys).toEqual([]);

    api.spawnImpl = spawn;
    await store.resume('old-1');
    expect(store.tabErrors).toEqual({});
    expect(store.ptys).toHaveLength(1);
  });

  it('says why when no profile can resume, without calling the backend', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'x', source: 'some-other-agent' })] });
    await store.start();
    await store.resume('x');
    expect(store.tabErrors[sessionTab('x')]).toContain('No launch profile can resume');
    expect(api.callsTo('ptySpawn')).toEqual([]);
  });

  it('does not start a second terminal for a session that is already running here', async () => {
    const { store, api } = setup({ sessions: [past], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'old-1' })] });
    await store.start();
    await store.resume('old-1');
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.selectedTab).toBe(sessionTab('old-1'));
  });

  it('forgets the ended terminal once the session is running again', async () => {
    const { store, api } = setup({ sessions: [past], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'old-1', alive: false, exitCode: 0 })] });
    await store.start();
    await store.resume('old-1');
    await settle();
    expect(api.callsTo('ptyForget')).toEqual([['p1']]);
    expect(store.ptys.map((p) => p.ptyId)).toEqual(['id-1']);
    expect(store.tabs).toEqual([sessionTab('old-1')]);
  });
});

describe('terminal output', () => {
  it('keeps output that arrives before the terminal widget exists, in order', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    api.emitData('id-1', 'one ');
    api.emitData('id-1', 'two ');

    const got: Uint8Array[] = [];
    store.attachTerminal('id-1', (b) => got.push(b));
    api.emitData('id-1', 'three');
    expect(text(got)).toEqual(['one ', 'two ', 'three']);
    expect(api.callsTo('ptySnapshot')).toEqual([]);
  });

  it('keeps output that arrives while the spawn call is still out', async () => {
    const { store, api } = setup();
    await store.start();
    const spawned = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await spawned.promise;
      return spawn(req);
    };
    const starting = store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    api.emitData('id-1', 'early');
    spawned.resolve();
    await starting;

    const got: Uint8Array[] = [];
    store.attachTerminal('id-1', (b) => got.push(b));
    expect(text(got)).toEqual(['early']);
  });

  it('routes each chunk to its own pty and passes bytes through untouched', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'shell' });
    const a: Uint8Array[] = [];
    const b: Uint8Array[] = [];
    store.attachTerminal('id-1', (x) => a.push(x));
    store.attachTerminal('id-2', (x) => b.push(x));
    api.emitData('id-2', 'for b');
    api.emitData('id-1', 'for a ✓');
    expect(text(a)).toEqual(['for a ✓']);
    expect(text(b)).toEqual(['for b']);
    expect(a[0]).toBeInstanceOf(Uint8Array);
  });

  it('re-attaches a terminal that was already running: snapshot first, then live output', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1', sessionId: 's1' })] });
    const snapshot = deferred<string>();
    api.snapshotImpl = () => snapshot.promise;
    await store.start();
    expect(store.ptys.map((p) => p.ptyId)).toEqual(['p1']);

    // Output from before the snapshot is asked for is part of the snapshot: not kept twice.
    api.emitData('p1', 'already in snapshot');

    const got: Uint8Array[] = [];
    store.attachTerminal('p1', (b) => got.push(b));
    expect(api.callsTo('ptySnapshot')).toEqual([['p1']]);

    // Output that arrives while the snapshot is on its way waits behind it.
    api.emitData('p1', 'live 1 ');
    api.emitData('p1', 'live 2 ');
    expect(got).toEqual([]);

    snapshot.resolve(btoa('SNAPSHOT '));
    await settle();
    expect(text(got)).toEqual(['SNAPSHOT ', 'live 1 ', 'live 2 ']);

    api.emitData('p1', 'live 3');
    expect(text(got)).toEqual(['SNAPSHOT ', 'live 1 ', 'live 2 ', 'live 3']);
  });

  it('falls back to live output alone when the snapshot cannot be read', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    api.snapshotImpl = async () => {
      throw 'gone';
    };
    await store.start();
    const got: Uint8Array[] = [];
    store.attachTerminal('p1', (b) => got.push(b));
    api.emitData('p1', 'held');
    await settle();
    api.emitData('p1', ' after');
    expect(text(got)).toEqual(['held', ' after']);
  });

  it('asks for the snapshot again when a new widget replaces a detached one', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    api.snapshots.p1 = 'SNAP';
    await store.start();
    const detach = store.attachTerminal('p1', () => {});
    await settle();
    detach();
    api.emitData('p1', 'while detached');

    const got: Uint8Array[] = [];
    store.attachTerminal('p1', (b) => got.push(b));
    await settle();
    expect(api.callsTo('ptySnapshot')).toHaveLength(2);
    expect(text(got)).toEqual(['SNAP']);
  });

  it('sends keystrokes and sizes to a running terminal only', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    store.write('p1', 'ls\r');
    store.resize('p1', 120, 40);
    expect(api.callsTo('ptyWrite')).toEqual([['p1', 'ls\r']]);
    expect(api.callsTo('ptyResize')).toEqual([['p1', 120, 40]]);

    api.emitExit('p1', 0);
    store.write('p1', 'more');
    store.resize('p1', 80, 24);
    expect(api.callsTo('ptyWrite')).toHaveLength(1);
    expect(api.callsTo('ptyResize')).toHaveLength(1);
  });

  it('starts the next terminal at the size the last one was measured at', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    store.resize('p1', 132, 43);
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cols: 132, rows: 43 });
  });
});

describe('exit, end and close', () => {
  const live = summary({ id: 's1', lastEntry: 'user' });

  it('marks a terminal ended with its exit code and reads the session as idle', async () => {
    const { store, api } = setup({ sessions: [live], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 's1' })] });
    await store.start();
    expect(store.statusOf('s1').status).toBe('working');

    api.emitExit('p1', 137);
    expect(store.ptys[0]).toMatchObject({ alive: false, exitCode: 137 });
    expect(store.statusOf('s1')).toEqual({ status: 'idle', reason: 'Ended' });
    // The record and its scrollback stay until the operator closes it.
    expect(api.callsTo('ptyForget')).toEqual([]);
  });

  it('ends a session by killing its pty and waits for the exit event to say so', async () => {
    const { store, api } = setup({ sessions: [live], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 's1' })] });
    await store.start();
    await store.endSession('p1');
    expect(api.callsTo('ptyKill')).toEqual([['p1']]);
    expect(store.ptys[0].alive).toBe(true);
    api.emitExit('p1', null);
    expect(store.ptys[0]).toMatchObject({ alive: false, exitCode: null });
  });

  it('closing the tab of a running session neither kills nor forgets it', async () => {
    const { store, api } = setup({ sessions: [live], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 's1' })] });
    await store.start();
    store.openSession('s1');
    store.closeTab(sessionTab('s1'));
    await settle();

    expect(store.tabs).toEqual([]);
    expect(api.callsTo('ptyKill')).toEqual([]);
    expect(api.callsTo('ptyForget')).toEqual([]);
    expect(store.ptys[0].alive).toBe(true);
    expect(store.statusOf('s1').status).toBe('working');
    expect(store.tree.projects[0].sessions.map((s) => s.id)).toEqual(['s1']);
  });

  it('closing the tab of an ended terminal forgets it; the session goes back to its transcript', async () => {
    const { store, api } = setup({ sessions: [live], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 's1' })] });
    await store.start();
    store.openSession('s1');
    api.emitExit('p1', 0);
    store.closeTab(sessionTab('s1'));
    await settle();

    expect(api.callsTo('ptyForget')).toEqual([['p1']]);
    expect(store.ptys).toEqual([]);
    store.openSession('s1');
    expect(store.selected).toMatchObject({ kind: 'session', pty: null });
  });

  it('forgetting an ended plain terminal closes its tab and removes its row', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    api.emitExit('id-1', 0);
    await store.forget('id-1');
    expect(store.tabs).toEqual([]);
    expect(store.selectedTab).toBeNull();
    expect(store.tree.projects).toEqual([]);
  });

  it('selects a neighbouring tab when the selected one closes', async () => {
    const { store } = setup({ sessions: [summary({ id: 'a' }), summary({ id: 'b' }), summary({ id: 'c' })] });
    await store.start();
    for (const id of ['a', 'b', 'c']) store.openSession(id);
    store.selectTab(sessionTab('b'));
    store.closeTab(sessionTab('b'));
    expect(store.selectedTab).toBe(sessionTab('c'));
    store.closeTab(sessionTab('c'));
    expect(store.selectedTab).toBe(sessionTab('a'));
  });
});

describe('what the status bar is told', () => {
  it('counts working and waiting sessions and finds the cache that goes cold soonest', async () => {
    const hour = (touchedAgoMs: number) => ({ lastTouchMs: T0 - touchedAgoMs, ttlSeconds: 3600, cachedTokens: 1 });
    const { store } = setup({
      sessions: [
        summary({ id: 'working-here', lastEntry: 'user', cache: hour(10 * 60_000) }),
        summary({ id: 'waiting-here', lastEntry: 'assistant_text', cache: hour(50 * 60_000) }),
        summary({ id: 'elsewhere', lastActivityMs: T0 - 5000, fileMtimeMs: T0 - 5000, cache: hour(59 * 60_000) }),
        summary({ id: 'idle', cache: hour(58 * 60_000) }),
        summary({ id: 'ended-here', lastEntry: 'assistant_text', cache: hour(57 * 60_000) }),
      ],
      ptys: [
        ptyInfo({ ptyId: 'p1', sessionId: 'working-here' }),
        ptyInfo({ ptyId: 'p2', sessionId: 'waiting-here' }),
        ptyInfo({ ptyId: 'p3', sessionId: 'ended-here', alive: false, exitCode: 0 }),
      ],
    });
    await store.start();
    const { working, waiting, soonest } = store.attention;
    expect(working.map((s) => s.id).sort()).toEqual(['elsewhere', 'working-here']);
    expect(waiting.map((s) => s.id)).toEqual(['waiting-here']);
    // Only sessions running here count, however close to cold the others are.
    expect(soonest).toMatchObject({ summary: { id: 'waiting-here' }, label: '10m' });
  });

  it('has nothing to say when nothing is running', async () => {
    const { store } = setup({ sessions: [summary({ id: 'idle' })] });
    await store.start();
    expect(store.attention).toEqual({ working: [], waiting: [], soonest: null });
  });
});

describe('workspaces', () => {
  it('adds a picked folder as a pinned workspace, and un-hides it if it was hidden', async () => {
    const { store, api, config } = setup({ config: { workspaces: [{ path: 'C:/work/old', name: null, pinned: false, hidden: true }] } });
    await store.start();
    api.pickImpl = async () => 'C:\\work\\picked\\';
    expect(await store.addFolder()).toBe('C:/work/picked');
    api.pickImpl = async () => 'c:/WORK/old';
    await store.addFolder();
    await settle();
    expect(config.saved().workspaces).toEqual([
      { path: 'C:/work/old', name: null, pinned: true, hidden: false },
      { path: 'C:/work/picked', name: null, pinned: true, hidden: false },
    ]);
    expect(store.tree.projects.map((p) => p.name)).toEqual(['old', 'picked']);
  });

  it('changes nothing when the picker is cancelled', async () => {
    const { store, api } = setup();
    await store.start();
    api.pickImpl = async () => null;
    expect(await store.addFolder()).toBeNull();
    expect(store.workspaces).toEqual([]);
  });

  it('pins, unpins and hides a project that had no workspace entry yet', async () => {
    const { store } = setup({ sessions: [summary({ id: 'a', projectDir: 'C:/work/alpha' })] });
    await store.start();
    store.setPinned('C:/work/alpha', true);
    expect(store.tree.projects[0]).toMatchObject({ name: 'alpha', pinned: true });
    store.setPinned('C:/work/alpha', false);
    expect(store.tree.projects[0].pinned).toBe(false);
    store.hideFolder('C:/work/alpha');
    expect(store.tree.projects).toEqual([]);
  });
});

describe('remembered layout', () => {
  it('saves tabs, selection, pane sizes and collapsed projects under config.ui.sessions', async () => {
    const { store, config } = setup({ sessions: [summary({ id: 'a' }), summary({ id: 'b' })], config: { ui: { other: { keep: true } } } });
    await store.start();
    store.openSession('a');
    store.openSession('b');
    store.selectTab(sessionTab('a'));
    store.setSidebarWidth(333);
    store.setInspectorOpen(false);
    store.toggleCollapsed('c:/work/alpha', false);
    await settle();

    expect(config.saved().ui).toEqual({
      other: { keep: true },
      sessions: {
        sidebarWidth: 333,
        inspectorOpen: false,
        collapsed: ['c:/work/alpha'],
        openTabs: ['s:a', 's:b'],
        selectedTab: 's:a',
      },
    });
  });

  it('restores them at start and drops tabs whose session or terminal is gone', async () => {
    const saved = {
      sidebarWidth: 5000, // out of range: clamped
      inspectorOpen: false,
      collapsed: ['c:/work/alpha'],
      openTabs: ['s:a', 's:deleted', 't:dead-pty', 't:p9', 42],
      selectedTab: 's:deleted',
    };
    const { store } = setup({
      sessions: [summary({ id: 'a' })],
      ptys: [ptyInfo({ ptyId: 'p9' })],
      config: { ui: { sessions: saved } },
    });
    await store.start();
    expect(store.tabs).toEqual(['s:a', 't:p9']);
    expect(store.selectedTab).toBe('s:a');
    expect(store.sidebarWidth).toBe(520);
    expect(store.inspectorOpen).toBe(false);
    expect(store.tree.projects[0].collapsed).toBe(true);
  });

  it('keeps restored tabs when the first scan failed, rather than forgetting them', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })], config: { ui: { sessions: { openTabs: ['s:a'], selectedTab: 's:a' } } } });
    const real = api.scanImpl;
    api.scanImpl = async () => {
      throw 'busy';
    };
    await store.start();
    expect(store.tabs).toEqual(['s:a']);
    api.scanImpl = real;
    clock.advance(POLL_MS);
    await settle();
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'a' });
  });

  it('ignores a saved layout that is not the shape it expects', async () => {
    const { store } = setup({ config: { ui: { sessions: 'nonsense' } } });
    await store.start();
    expect(store.tabs).toEqual([]);
    expect(store.sidebarWidth).toBe(280);
  });
});

describe('sidebar options', () => {
  it('raises a project limit by a step each time "Show more" is used', async () => {
    const sessions = Array.from({ length: 70 }, (_, i) => summary({ id: `s${i}`, lastActivityMs: T0 - i * 1000 }));
    const { store } = setup({ sessions });
    await store.start();
    expect(store.tree.projects[0].sessions).toHaveLength(5);
    store.showMore('c:/work/alpha');
    expect(store.tree.projects[0].sessions).toHaveLength(55);
    store.showMore('c:/work/alpha');
    expect(store.tree.projects[0]).toMatchObject({ moreCount: 0 });
    expect(store.tree.projects[0].sessions).toHaveLength(70);
  });

  it('filters the tree', async () => {
    const { store } = setup({ sessions: [summary({ id: 'a', title: 'Fix login' }), summary({ id: 'b', title: 'Write docs' })] });
    await store.start();
    store.filter = 'docs';
    expect(store.tree.projects[0].sessions.map((s) => s.id)).toEqual(['b']);
  });
});
