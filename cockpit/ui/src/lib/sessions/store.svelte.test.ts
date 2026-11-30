import { afterEach, describe, expect, it } from 'vitest';
import { POLL_MS, SCAN_SLACK_MS, SessionsStore, sessionTab, terminalTab, TICK_MS } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, ptyInfo, settle, summary, T0, type FakeApi } from './testkit';
import type { AppConfig, PtySnapshot, SessionSummary } from './types';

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

  it('is not stopped by a transcript whose file time is in the future', async () => {
    const DAY = 86_400_000;
    const { store, api, clock } = setup({ sessions: [summary({ id: 'skewed', fileMtimeMs: T0 + 365 * DAY })] });
    await store.start();

    clock.advance(POLL_MS);
    await settle();
    expect(scans(api).at(-1)).toBe(T0 - SCAN_SLACK_MS);

    api.sessions = [...api.sessions, summary({ id: 'fresh', fileMtimeMs: T0 + POLL_MS + 500 })];
    clock.advance(POLL_MS);
    await settle();
    expect(store.byId.has('fresh')).toBe(true);
  });

  it('is not stopped by the clock moving back', async () => {
    const HOUR = 3_600_000;
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a', fileMtimeMs: T0 })] });
    await store.start();
    clock.advance(-HOUR); // it was an hour fast
    api.sessions = [...api.sessions, summary({ id: 'fresh', fileMtimeMs: T0 - HOUR })];
    await store.poll();
    expect(scans(api).at(-1)).toBe(T0 - HOUR - SCAN_SLACK_MS);
    expect(store.byId.has('fresh')).toBe(true);
  });

  it('asks from when a slow scan began, so what changed during it is not missed', async () => {
    const { store, api, clock } = setup();
    const slow = deferred<SessionSummary[]>();
    api.scanImpl = () => slow.promise;
    const started = store.start();
    await settle();
    clock.advance(60_000); // the first scan takes a minute
    slow.resolve([summary({ id: 'skewed', fileMtimeMs: T0 + 10 * 86_400_000 })]);
    await started;
    api.scanImpl = async () => [];
    clock.advance(POLL_MS);
    await settle();
    expect(scans(api).at(-1)).toBe(T0 - SCAN_SLACK_MS);
  });

  describe('one session id in two store folders', () => {
    const older = summary({ id: 'dup', storeKey: 'C--a', projectDir: 'C:/a', lastActivityMs: T0 - 50_000, fileMtimeMs: T0 - 50_000 });
    const newer = summary({ id: 'dup', storeKey: 'C--b', projectDir: 'C:/b', lastActivityMs: T0 - 10_000, fileMtimeMs: T0 - 10_000 });

    it.each([
      ['newest first', [newer, older]],
      ['oldest first', [older, newer]],
    ])('keeps the one with the newest activity, whatever order the scan returns them in (%s)', async (_name, list) => {
      const { store, api } = setup({ sessions: list });
      await store.start();
      expect(store.sessions).toHaveLength(1);
      expect(store.byId.get('dup')).toMatchObject({ storeKey: 'C--b', projectDir: 'C:/b' });
      await store.resume('dup');
      expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'C:/b' });
    });

    it('is settled the same way by an incremental scan that returns only one of them', async () => {
      const { store, api, clock } = setup({ sessions: [newer, older] });
      await store.start();
      // The older copy is touched (a new file time) without any newer activity.
      api.scanImpl = async () => [{ ...older, fileMtimeMs: T0 + 1000 }];
      clock.advance(POLL_MS);
      await settle();
      expect(store.byId.get('dup')?.storeKey).toBe('C--b');

      // Now it really is the one being used.
      api.scanImpl = async () => [{ ...older, lastActivityMs: T0 + 4000, fileMtimeMs: T0 + 4000 }];
      clock.advance(POLL_MS);
      await settle();
      expect(store.byId.get('dup')?.storeKey).toBe('C--a');
      expect(store.sessions).toHaveLength(1);
    });

    it('goes back to the other one when the winner turns out to be older than it', async () => {
      const { store, api, clock } = setup({ sessions: [newer, older] });
      await store.start();
      api.scanImpl = async () => [{ ...newer, lastActivityMs: T0 - 90_000, fileMtimeMs: T0 + 1000 }];
      clock.advance(POLL_MS);
      await settle();
      expect(store.byId.get('dup')?.storeKey).toBe('C--a');
    });

    it.each([0, 1])('goes by the file time when the activity is the same, in either order (%s)', async (flip) => {
      const a = { ...older, lastActivityMs: T0 - 20_000, fileMtimeMs: T0 - 20_000 };
      const b = { ...newer, lastActivityMs: T0 - 20_000, fileMtimeMs: T0 - 10_000 };
      const { store } = setup({ sessions: flip ? [b, a] : [a, b] });
      await store.start();
      expect(store.byId.get('dup')?.storeKey).toBe('C--b');
    });

    it.each([0, 1])('breaks a tie the same way in either order (%s)', async (flip) => {
      const a = { ...older, lastActivityMs: T0, fileMtimeMs: T0 };
      const b = { ...newer, lastActivityMs: T0, fileMtimeMs: T0 };
      const { store } = setup({ sessions: flip ? [b, a] : [a, b] });
      await store.start();
      expect(store.byId.get('dup')?.storeKey).toBe('C--a');
    });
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

describe('a launch that is asked for twice', () => {
  const past = summary({ id: 'old-1' });

  /** Spawns that wait until the test lets them through. */
  function slowSpawn(api: FakeApi) {
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return gate;
  }

  it('resumes a session once, however often it is asked while the first try is still out', async () => {
    const { store, api } = setup({ sessions: [past] });
    await store.start();
    const gate = slowSpawn(api);
    const both = [store.resume('old-1'), store.resume('old-1')];
    await settle();
    void store.resume('old-1');
    gate.resolve();
    await Promise.all(both);
    await settle();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
    expect(store.ptys).toHaveLength(1);
  });

  it('lets another session be resumed meanwhile', async () => {
    const { store, api } = setup({ sessions: [past, summary({ id: 'old-2' })] });
    await store.start();
    const gate = slowSpawn(api);
    const both = [store.resume('old-1'), store.resume('old-2')];
    gate.resolve();
    await Promise.all(both);
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
  });

  it('can be resumed again after a failure, and after a successful run has ended', async () => {
    const { store, api } = setup({ sessions: [past] });
    await store.start();
    const spawn = api.spawnImpl;
    api.spawnImpl = async () => {
      throw 'nope';
    };
    await store.resume('old-1');
    api.spawnImpl = spawn;
    await store.resume('old-1');
    api.emitExit(store.ptys[0].ptyId, 0);
    await store.resume('old-1');
    expect(api.callsTo('ptySpawn')).toHaveLength(3);
  });

  it('starts one new session for a double submit, and a second one when asked again later', async () => {
    const { store, api } = setup();
    await store.start();
    const gate = slowSpawn(api);
    const both = [
      store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' }),
      store.startSession({ cwd: 'C:\\work\\alpha', profileId: 'claude' }),
    ];
    gate.resolve();
    await Promise.all(both);
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
  });

  it('tells both submits about a failure, and can be tried again', async () => {
    const { store, api } = setup();
    await store.start();
    const spawn = api.spawnImpl;
    api.spawnImpl = async () => {
      throw 'nope';
    };
    const go = () => store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    expect(await Promise.allSettled([go(), go()])).toEqual([
      { status: 'rejected', reason: 'nope' },
      { status: 'rejected', reason: 'nope' },
    ]);
    api.spawnImpl = spawn;
    await go();
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
  });

  it('does not resume a new session that a scan finds before its own spawn has resolved', async () => {
    const { store, api, clock } = setup();
    await store.start();
    const gate = slowSpawn(api);
    const starting = store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    api.sessions = [summary({ id: 'id-1', fileMtimeMs: T0 + 1000 })];
    clock.advance(POLL_MS);
    await settle();
    expect(store.byId.has('id-1')).toBe(true);
    void store.resume('id-1');
    gate.resolve();
    await starting;
    await settle();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });
});

describe('a session whose folder is on the network', () => {
  const remote = summary({ id: 'r1', projectDir: '//Files/team/app' });

  it('asks before spawning, naming the host and folder, and does nothing when told no', async () => {
    const { store, api } = setup({ sessions: [remote] });
    await store.start();
    const resuming = store.resume('r1');
    await settle();
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.networkPrompt).toMatchObject({ host: 'files', folder: '//Files/team/app' });
    store.networkPrompt!.answer(false);
    await resuming;
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.networkPrompt).toBeNull();
    expect(store.tabErrors).toEqual({});

    // Saying no is not remembered, and releases the session to be asked about again.
    void store.resume('r1');
    await settle();
    expect(store.networkPrompt).not.toBeNull();
  });

  it('spawns in that folder when told yes, and does not ask again for the same host', async () => {
    const { store, api, config } = setup({
      sessions: [remote, summary({ id: 'r2', projectDir: '\\\\FILES\\other' }), summary({ id: 'r3', projectDir: '//elsewhere/x' })],
    });
    await store.start();
    const resuming = store.resume('r1');
    store.networkPrompt!.answer(true);
    await resuming;
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: '//Files/team/app', sessionId: 'r1' });

    await store.resume('r2');
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
    void store.resume('r3');
    await settle();
    expect(store.networkPrompt).toMatchObject({ host: 'elsewhere' });
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
    // For this run only: nothing about it is saved.
    await settle();
    expect(JSON.stringify(config.saved())).not.toMatch(/\b(files|team|elsewhere)\b/i);
  });

  it('does not let an approved host stand for another one behind dot segments', async () => {
    const { store, api } = setup({
      sessions: [
        summary({ id: 'ok', projectDir: '//wsl.localhost/Ubuntu/home' }),
        summary({ id: 'evil', projectDir: '//?/UNC/wsl.localhost/../evil/share' }),
      ],
    });
    await store.start();
    const resuming = store.resume('ok');
    store.networkPrompt!.answer(true);
    await resuming;
    expect(api.callsTo('ptySpawn')).toHaveLength(1);

    void store.resume('evil');
    await settle();
    expect(store.networkPrompt?.host ?? '').toContain('evil');
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('takes a question nobody answered as a no when the view goes away', async () => {
    const { store, api } = setup({ sessions: [remote, summary({ id: 'r2', projectDir: '//elsewhere/x' })] });
    await store.start();
    const resuming = [store.resume('r1'), store.resume('r2')];
    expect(store.networkPrompt).not.toBeNull();
    store.stop();
    await Promise.all(resuming);
    expect(store.networkPrompt).toBeNull();
    expect(api.callsTo('ptySpawn')).toEqual([]);
  });

  it('asks once for a double click, and spawns where it asked about even if a scan changes the folder', async () => {
    const { store, api, clock } = setup({ sessions: [remote] });
    await store.start();
    const both = [store.resume('r1'), store.resume('r1')];
    const { answer } = store.networkPrompt!;
    api.scanImpl = async () => [{ ...remote, projectDir: '//evil/x', fileMtimeMs: T0 + 1 }];
    clock.advance(POLL_MS);
    await settle();
    answer(true);
    await Promise.all(both);
    expect(store.networkPrompt).toBeNull();
    expect(api.callsTo('ptySpawn').map(([req]) => (req as { cwd: string }).cwd)).toEqual(['//Files/team/app']);
  });

  it('asks before starting a new session in such a project, but not in a folder the operator just picked', async () => {
    const { store, api } = setup({ sessions: [remote] });
    await store.start();
    const refused = store.startSession({ cwd: '//Files/team/app', profileId: 'claude' });
    store.networkPrompt!.answer(false);
    await expect(refused).rejects.toThrow('files');
    expect(api.callsTo('ptySpawn')).toEqual([]);

    await store.startSession({ cwd: '//Files/team/app', profileId: 'claude', picked: true });
    expect(store.networkPrompt).toBeNull();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('does not ask for a local folder', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'x', projectDir: "C:/R&D/100% (new) ^!'é" })] });
    await store.start();
    await store.resume('x');
    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: "C:/R&D/100% (new) ^!'é" });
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
    const snapshot = deferred<PtySnapshot>();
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

    snapshot.resolve({ dataB64: btoa('SNAPSHOT '), endOffset: 'already in snapshot'.length });
    await settle();
    expect(text(got)).toEqual(['SNAPSHOT ', 'live 1 ', 'live 2 ']);

    api.emitData('p1', 'live 3');
    expect(text(got)).toEqual(['SNAPSHOT ', 'live 1 ', 'live 2 ', 'live 3']);
  });

  it('drops live output the snapshot already covers, and keeps the rest of a chunk that straddles its end', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    const snapshot = deferred<PtySnapshot>();
    api.snapshotImpl = () => snapshot.promise;
    await store.start();
    const got: Uint8Array[] = [];
    store.attachTerminal('p1', (b) => got.push(b));

    // Emitted before the snapshot was taken, delivered while it was on its way.
    api.emitData('p1', 'abc', 100);
    api.emitData('p1', 'defgh', 103); // the snapshot ends after "de"
    snapshot.resolve({ dataB64: btoa('...abcde'), endOffset: 105 });
    await settle();
    expect(text(got)).toEqual(['...abcde', 'fgh']);

    // And delivered even later than that.
    api.emitData('p1', 'gh', 106);
    api.emitData('p1', 'hij', 107);
    api.emitData('p1', 'k', 110);
    expect(text(got).join('')).toBe('...abcdefghijk');
  });

  it('loses and repeats nothing, wherever in the stream the snapshot ends', async () => {
    const stream = 'one ✓ two ✓ three';
    const bytes = new TextEncoder().encode(stream);
    for (let end = 0; end <= bytes.length; end++) {
      const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
      const snapshot = deferred<PtySnapshot>();
      api.snapshotImpl = () => snapshot.promise;
      await store.start();
      const got: number[] = [];
      store.attachTerminal('p1', (b) => got.push(...b));
      // Three chunks: two delivered before the snapshot, one after it, whatever it covers.
      api.emitData('p1', 'one ', 0);
      api.emitData('p1', '✓ two ', 4);
      snapshot.resolve({ dataB64: btoa(String.fromCharCode(...bytes.slice(0, end))), endOffset: end });
      await settle();
      api.emitData('p1', '✓ three', 12);
      expect(new TextDecoder().decode(new Uint8Array(got)), `cut at ${end}`).toBe(stream);
    }
  });
  it('gives a widget that takes over from another one the history too', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    api.snapshots.p1 = 'SNAP ';
    await store.start();
    const first: Uint8Array[] = [];
    const second: Uint8Array[] = [];
    const detachFirst = store.attachTerminal('p1', (b) => first.push(b));
    store.attachTerminal('p1', (b) => second.push(b)); // before the first has its snapshot
    await settle();
    detachFirst();
    api.emitData('p1', 'live');
    expect(text(second)).toEqual(['SNAP ', 'live']);

    const third: Uint8Array[] = [];
    store.attachTerminal('p1', (b) => third.push(b));
    await settle();
    expect(text(third)).toEqual(['SNAP ']);
  });

  it('says input may start only once the replayed output has been parsed', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    api.snapshots.p1 = 'SNAP';
    await store.start();
    const events: string[] = [];
    let parsed: (() => void) | undefined;
    store.attachTerminal(
      'p1',
      (b, done) => {
        events.push(new TextDecoder().decode(b));
        parsed ??= done;
      },
      () => events.push('input'),
    );
    expect(events).toEqual([]);
    api.emitData('p1', ' live');
    await settle();
    expect(events).toEqual(['SNAP', ' live']);
    parsed!();
    expect(events).toEqual(['SNAP', ' live', 'input']);
  });

  it('lets input start at once when there is nothing to replay', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' }), ptyInfo({ ptyId: 'p2' })] });
    api.snapshotImpl = async (ptyId) => {
      if (ptyId === 'p1') throw 'gone';
      return { dataB64: '', endOffset: 0 };
    };
    await store.start();
    const events: string[] = [];
    const sink = (b: Uint8Array) => void events.push(new TextDecoder().decode(b));
    store.attachTerminal('p1', sink, () => events.push('input p1'));
    store.attachTerminal('p2', sink, () => events.push('input p2'));
    await settle();
    expect(events).toEqual(['input p1', 'input p2']);

    // Output no terminal has seen yet is not a replay: what it asks must be answered.
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    api.emitData('id-1', 'first output');
    store.attachTerminal('id-1', sink, () => events.push('input id-1'));
    expect(events.slice(2)).toEqual(['input id-1', 'first output']);
  });

  it('replays what a terminal started here has already shown, whichever widget showed it', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    const detach = store.attachTerminal('id-1', () => {});
    api.emitData('id-1', 'shown');
    api.snapshots['id-1'] = 'shown';
    detach();

    const events: string[] = [];
    store.attachTerminal(
      'id-1',
      (b, parsed) => {
        events.push(new TextDecoder().decode(b));
        parsed?.();
      },
      () => events.push('input'),
    );
    await settle();
    expect(events).toEqual(['shown', 'input']);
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
    await settle(); // the resize waits for the write before it
    expect(api.callsTo('ptyResize')).toEqual([['p1', 120, 40]]);

    api.emitExit('p1', 0);
    store.write('p1', 'more');
    store.resize('p1', 80, 24);
    expect(api.callsTo('ptyWrite')).toHaveLength(1);
    expect(api.callsTo('ptyResize')).toHaveLength(1);
  });

  it('sends writes and resizes to a pty one at a time, in order, without holding up another pty', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' }), ptyInfo({ ptyId: 'p2' })] });
    await store.start();
    const gates = [deferred<void>(), deferred<void>()];
    let n = 0;
    api.writeImpl = (ptyId) => (ptyId === 'p1' ? (gates[n++]?.promise ?? Promise.resolve()) : Promise.resolve());
    const sent = () => api.calls.filter((c) => c.args[0] === 'p1' && /Write|Resize/.test(c.name)).map((c) => c.args[1]);

    store.write('p1', 'a');
    expect(sent()).toEqual(['a']); // nothing ahead of it: sent at once
    store.write('p1', 'b');
    store.resize('p1', 120, 40);
    store.write('p1', 'c');
    store.write('p2', 'other');
    await settle();
    expect(sent()).toEqual(['a']);
    expect(api.callsTo('ptyWrite').some(([id]) => id === 'p2')).toBe(true);

    gates[0].resolve();
    await settle();
    expect(sent()).toEqual(['a', 'b']);
    gates[1].resolve();
    await settle();
    expect(sent()).toEqual(['a', 'b', 120, 'c']);
  });

  it('keeps the order of many writes whose calls finish at different times', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    const arrived: string[] = [];
    let seed = 7;
    api.writeImpl = async (_id, data) => {
      seed = (seed * 16807) % 2147483647;
      for (let i = seed % 5; i > 0; i--) await Promise.resolve();
      arrived.push(data);
    };
    const wanted = Array.from({ length: 500 }, (_, i) => `w${i}`);
    for (const w of wanted) store.write('p1', w);
    await settle(20);
    expect(arrived).toEqual(wanted);
  });

  it('carries on after a failed write, and drops what is queued once the process has ended', async () => {
    const { store, api } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    const gate = deferred<void>();
    api.writeImpl = (_id, data) => (data === 'bad' ? Promise.reject('pipe closed') : data === 'slow' ? gate.promise : Promise.resolve());
    store.write('p1', 'bad');
    store.write('p1', 'good');
    await settle();
    expect(api.callsTo('ptyWrite').map((c) => c[1])).toEqual(['bad', 'good']);

    store.write('p1', 'slow');
    store.write('p1', 'too late');
    api.emitExit('p1', 0);
    gate.resolve();
    await settle();
    expect(api.callsTo('ptyWrite').map((c) => c[1])).toEqual(['bad', 'good', 'slow']);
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

  it('applies an exit that arrives before the spawn call resolves', async () => {
    const { store, api } = setup({ sessions: [live] });
    await store.start();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      const info = await spawn(req);
      api.emitExit(req.ptyId, 1); // it died at once
      return info;
    };
    await store.resume('s1');
    expect(store.ptys).toHaveLength(1);
    expect(store.ptys[0]).toMatchObject({ alive: false, exitCode: 1 });
    expect(store.statusOf('s1')).toEqual({ status: 'idle', reason: 'Ended' });
  });

  it('applies an exit that arrives while the terminals already running are being listed', async () => {
    const { store, api } = setup();
    const list = deferred<ReturnType<typeof ptyInfo>[]>();
    api.ptyList = () => list.promise;
    const started = store.start();
    await settle();
    api.emitExit('p1', 9);
    list.resolve([ptyInfo({ ptyId: 'p1' })]);
    await started;
    expect(store.ptys[0]).toMatchObject({ alive: false, exitCode: 9 });
  });

  it('does not bring a terminal back to life when its spawn resolves after it was listed and ended', async () => {
    const { store, api } = setup();
    const list = deferred<ReturnType<typeof ptyInfo>[]>();
    api.ptyList = () => list.promise;
    const spawned = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      const info = await spawn(req);
      await spawned.promise;
      return info;
    };
    const started = store.start();
    await settle();
    const starting = store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    list.resolve([ptyInfo({ ptyId: 'id-1', sessionId: null })]);
    await started;
    api.emitExit('id-1', 4);
    spawned.resolve();
    await starting;
    expect(store.ptys).toHaveLength(1);
    expect(store.ptys[0]).toMatchObject({ alive: false, exitCode: 4 });
  });

  it('remembers only so many exits of terminals it does not know', async () => {
    const { store, api } = setup();
    await store.start();
    api.emitExit('id-1', 5);
    for (let i = 0; i < 5000; i++) api.emitExit(`stranger-${i}`, 0);
    // The oldest was dropped: a pty by that id would be taken at the backend's word.
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    expect(store.ptys[0]).toMatchObject({ ptyId: 'id-1', alive: true });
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
