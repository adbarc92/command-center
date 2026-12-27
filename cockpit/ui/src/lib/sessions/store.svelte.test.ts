import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { whyWaiting } from './alerts';
import { cacheWords, stateWords } from './attention';
import type { ChatListing, ChatOpenRequest, ChatSnapshot } from './chat-types';
import { sessionMenu } from './explorer-menu';
import { pickUpPrompt } from './handoffs';
import { CHAT_CLOSE_WAIT_MS, POLL_MS, SCAN_SLACK_MS, SessionsStore, sessionTab, terminalTab, TICK_MS } from './store.svelte';
import { AppConfigStore, defaultConfig } from '../config.svelte';
import { deferred, FakeClock, fakeApi, handoff, liveSession, memoryConfig, ptyInfo, settle, summary, T0, type FakeApi } from './testkit';
import type { AppConfig, Handoff, LaunchProfile, PtySnapshot, PtySpawnRequest, SessionSummary } from './types';

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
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

const waitingIds = (store: SessionsStore) => [...store.standings.values()].filter((s) => s.status === 'waiting').map((s) => s.id);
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

  it('stops while the window is in the tray or minimised, which the page is not told of', async () => {
    const { store, api, clock } = setup();
    await store.start();
    api.showWindow(false);
    clock.advance(900);
    expect(store.now).toBe(T0);
    expect(clock.timerCount).toBe(1);
    expect(store.windowShown).toBe(false);

    api.showWindow(true);
    expect(store.now).toBe(T0 + 900);
    expect(clock.timerCount).toBe(2);
    expect(store.windowShown).toBe(true);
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

  // MODEL PROVIDERS: the backend starts a keyed profile from what is saved, so a pending change is
  // saved first, and it is told which run it is.
  it('saves pending settings before a start, and tells the backend a keyed start is new', async () => {
    const { store, api, config } = setup({
      config: {
        profiles: [
          {
            id: 'claude',
            label: 'Claude Code',
            program: 'claude',
            newArgs: ['--session-id', '{sessionId}'],
            resumeArgs: ['--resume', '{sessionId}'],
            source: 'claude-code',
            secretEnv: { ANTHROPIC_AUTH_TOKEN: { keychain: 'k1' } },
          },
        ],
      },
    });
    await store.start();
    config.store.update((d) => void (d.ui.marker = 'pending'));
    let savedAtSpawn: unknown;
    const spawn = api.ptySpawn.bind(api);
    api.ptySpawn = async (req) => {
      savedAtSpawn = config.saved().ui.marker;
      return spawn(req);
    };
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    expect(savedAtSpawn).toBe('pending');
    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({ profileId: 'claude', resume: false, prompt: null });
  });

  it('lists a provisional row that is archived under Archived, not nowhere', async () => {
    const { store } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    store.setArchived('id-1', true);

    expect(store.sections.idle).toEqual([]);
    expect(store.archived.map((s) => s.id)).toEqual(['id-1']);
    store.setArchived('id-1', false);
    expect(store.archived).toEqual([]);
    expect(store.sections.idle.map((s) => s.id)).toEqual(['id-1']);
  });

  it('lists under Archived exactly the archived sessions whose standing says so, as time passes', async () => {
    const HOUR = 3_600_000;
    const at = T0 - HOUR / 2;
    const saved = ['old', 'went-on', 'ghost', 'hosted', 'there', 'busy'];
    // Archived between polls, each after it went on: one quiet by then, one with a process reporting.
    const ids = [...saved, 'later', 'there-later'];
    const { store, api, clock } = setup({
      sessions: [
        summary({ id: 'old', lastActivityMs: T0 - HOUR }),
        summary({ id: 'went-on', lastActivityMs: T0 - HOUR / 4 }),
        summary({ id: 'hosted', lastActivityMs: T0 - HOUR }),
        summary({ id: 'there', lastActivityMs: T0 - HOUR }),
        summary({ id: 'busy', lastActivityMs: T0 - HOUR }),
        summary({ id: 'later', lastActivityMs: T0 + HOUR / 6 }),
        summary({ id: 'there-later', lastActivityMs: T0 - HOUR }),
      ],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'hosted' })],
      config: { ui: { sessions: { archived: Object.fromEntries(saved.map((id) => [id, at])) } } } as Partial<AppConfig>,
    });
    api.live = [
      liveSession({ sessionId: 'there', status: 'waiting', statusSinceMs: T0 - HOUR, entrypoint: 'claude-vscode' }),
      liveSession({ sessionId: 'busy', status: 'busy', statusSinceMs: T0 - HOUR }),
      liveSession({ sessionId: 'there-later', status: 'waiting', statusSinceMs: T0 + HOUR / 6, entrypoint: 'claude-vscode' }),
    ];
    const bystanding = () => ids.filter((id) => store.standing(id).archived).sort();
    await store.start();
    await settle();
    expect([...store.archivedIds].sort()).toEqual(['ghost', 'hosted', 'old', 'there']);
    expect([...store.archivedIds].sort()).toEqual(bystanding());

    store.now = clock.now() + 2 * HOUR;
    expect([...store.archivedIds].sort()).toEqual(bystanding());
    // Archived at the clock's time, before they went on: neither is listed, and no poll has run.
    store.setArchived('later', true);
    store.setArchived('there-later', true);
    expect([...store.archivedIds].sort()).toEqual(['ghost', 'hosted', 'old', 'there']);
    expect([...store.archivedIds].sort()).toEqual(bystanding());
    clock.advance(POLL_MS);
    await settle();
    expect([...store.archivedIds].sort()).toEqual(bystanding());
  });

  it('shows a provisional row until the scan returns the real summary with the same id', async () => {
    const { store, api, clock } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });

    expect(store.sessions).toEqual([]);
    expect(store.provisional).toHaveLength(1);
    expect(store.provisional[0]).toMatchObject({ id: 'id-1', projectDir: 'C:/work/alpha', source: 'claude-code', cache: null });
    // Nothing asked of it yet: under Idle, and so not under its folder as well.
    expect(store.sections.idle.map((s) => s.id)).toEqual(['id-1']);
    expect(store.folders.projects[0]).toMatchObject({ name: 'alpha', sessions: [], total: 1 });
    expect(store.statusOf('id-1')).toEqual({ status: 'waiting', reason: 'Started' });
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'id-1', summary: null });

    api.sessions = [summary({ id: 'id-1', title: 'Add a health check', lastEntry: 'user', fileMtimeMs: clock.now() + 100, lastActivityMs: clock.now() + 100 })];
    clock.advance(POLL_MS);
    await settle();

    expect(store.provisional).toEqual([]);
    expect(store.sections.running.map((s) => store.titleOf(s.id))).toEqual(['Add a health check']);
    expect(store.folders.projects[0].total).toBe(1);
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'id-1', title: 'Add a health check' });
    expect(store.selected?.pty?.ptyId).toBe('id-2');
    expect(store.statusOf('id-1').status).toBe('working');
    expect(store.tabs).toEqual([sessionTab('id-1')]);
  });

  it('lists a plain terminal, with no session id', async () => {
    const { store, api } = setup();
    await store.start();
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });

    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({ sessionId: null, program: '', args: [] });
    expect(store.provisional).toEqual([]);
    expect(store.terminals.map((t) => t.ptyId)).toEqual(['id-1']);
    expect(store.sections.terminals.map((t) => t.ptyId)).toEqual(['id-1']);
    expect(store.folderLive.get('c:/work/alpha')).toMatchObject({ idle: 1 });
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
  const live = summary({ id: 's1', lastEntry: 'user', lastActivityMs: T0 - 30_000 });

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
    expect(store.sections.running.map((s) => s.id)).toEqual(['s1']);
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
    expect(store.folders.projects).toEqual([]);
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
  it('counts working and waiting sessions, and no ended or past ones', async () => {
    const hour = (touchedAgoMs: number) => ({ lastTouchMs: T0 - touchedAgoMs, ttlSeconds: 3600, cachedTokens: 1 });
    const { store } = setup({
      sessions: [
        summary({ id: 'working-here', lastEntry: 'user', lastActivityMs: T0 - 30_000, cache: hour(10 * 60_000) }),
        summary({ id: 'waiting-here', lastEntry: 'assistant_text', cache: hour(50 * 60_000) }),
        summary({ id: 'elsewhere', lastActivityMs: T0 - 5000, fileMtimeMs: T0 - 5000, cache: hour(59 * 60_000) }),
        summary({ id: 'idle', cache: hour(58 * 60_000) }),
        summary({ id: 'ended-here', lastEntry: 'assistant_text', cache: hour(57 * 60_000) }),
      ],
      ptys: [
        ptyInfo({ ptyId: 'p1', sessionId: 'working-here' }),
        ptyInfo({ ptyId: 'p2', sessionId: 'waiting-here', startedAtMs: T0 - 2 * 3_600_000 }),
        ptyInfo({ ptyId: 'p3', sessionId: 'ended-here', alive: false, exitCode: 0 }),
      ],
    });
    await store.start();
    const { running, waiting } = store.sections;
    expect(running.map((s) => s.id).sort()).toEqual(['elsewhere', 'working-here']);
    expect(waiting.map((s) => s.id)).toEqual(['waiting-here']);
    // Only a session that waits burns, however close to cold the others are.
    expect([...store.standings.values()].filter((s) => s.burning).map((s) => s.id)).toEqual(['waiting-here']);
    expect(cacheWords(waiting[0], store.now)).toBe('10m left');
  });

  it('has nothing to say when nothing is running', async () => {
    const { store } = setup({ sessions: [summary({ id: 'idle' })] });
    await store.start();
    expect(store.sections).toEqual({ waiting: [], running: [], idle: [], terminals: [] });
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
    expect(store.folders.projects.map((p) => p.name)).toEqual(['old', 'picked']);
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
    expect(store.folders.projects[0]).toMatchObject({ name: 'alpha', pinned: true });
    store.setPinned('C:/work/alpha', false);
    expect(store.folders.projects[0].pinned).toBe(false);
    store.hideFolder('C:/work/alpha');
    expect(store.folders.projects).toEqual([]);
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
    store.setExplorerOpen(false);
    store.toggleSection('idle');
    store.toggleCollapsed('c:/work/alpha', false);
    await settle();

    expect(config.saved().ui).toEqual({
      other: { keep: true },
      sessions: {
        sidebarWidth: 333,
        explorerOpen: false,
        collapsed: ['c:/work/alpha'],
        collapsedSections: ['idle'],
        archived: {},
        views: {},
        layout: { groups: [{ id: 'g1', tabs: ['s:a', 's:b'], selected: 's:a', size: 1 }], focus: 0, preview: null, split: 'auto' },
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
    expect(store.explorerOpen).toBe(true); // what was open on the right says nothing of the left
    expect(store.folders.projects[0].collapsed).toBe(true);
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
    expect(store.sidebarWidth).toBe(300);
  });
});

describe('sidebar options', () => {
  it('caps a folder, and says how many it has in all', async () => {
    const sessions = Array.from({ length: 70 }, (_, i) => summary({ id: `s${i}`, lastActivityMs: T0 - 3_600_000 - i * 1000 }));
    const { store } = setup({ sessions });
    await store.start();
    expect(store.folders.projects[0].sessions).toHaveLength(5);
    expect(store.folders.projects[0]).toMatchObject({ moreCount: 65, total: 70 });
  });

  it('filters the tree', async () => {
    const { store } = setup({ sessions: [summary({ id: 'a', title: 'Fix login' }), summary({ id: 'b', title: 'Write docs' })] });
    await store.start();
    store.filter = 'docs';
    expect(store.folders.projects[0].sessions.map((s) => s.id)).toEqual(['b']);
  });
});

describe('a launch that finishes late', () => {
  function slow(api: FakeApi) {
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return gate;
  }
  const world = () => setup({
    sessions: [summary({ id: 'past' }), summary({ id: 'live' })],
    ptys: [ptyInfo({ ptyId: 'p-live', sessionId: 'live' })],
  });

  it('does not take a resumed session to the front when another tab was chosen meanwhile', async () => {
    const { store, api } = world();
    await store.start();
    store.openSession('past');
    const gate = slow(api);
    const resuming = store.resume('past');
    store.openSession('live');
    const focus = store.focusTick;
    gate.resolve();
    await resuming;
    expect(store.hostBySession.get('past')?.alive).toBe(true);
    expect(store.tabs).toEqual([sessionTab('past'), sessionTab('live')]);
    expect(store.selectedTab).toBe(sessionTab('live'));
    expect(store.focusTick).toBe(focus);
  });

  it('nor a new one, which still gets its tab', async () => {
    const { store, api } = world();
    await store.start();
    const gate = slow(api);
    const starting = store.startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    store.openSession('live');
    gate.resolve();
    await starting;
    expect(store.selectedTab).toBe(sessionTab('live'));
    expect(store.tabs).toHaveLength(2);
  });

  it('does select it when nothing else was chosen', async () => {
    const { store, api } = world();
    await store.start();
    store.openSession('live');
    const gate = slow(api);
    const resuming = store.resume('past');
    gate.resolve();
    await resuming;
    expect(store.selectedTab).toBe(sessionTab('past'));
  });

  it('nor when the tab in front was chosen again, or its terminal used, meanwhile', async () => {
    for (const use of [
      (store: SessionsStore) => store.selectTab(sessionTab('live')),
      (store: SessionsStore) => store.openSession('live'),
      (store: SessionsStore) => store.noteUse('p-live'),
    ]) {
      const { store, api } = world();
      await store.start();
      store.openSession('live');
      const gate = slow(api);
      const resuming = store.resume('past');
      await settle();
      use(store);
      gate.resolve();
      await resuming;
      expect(store.tabs).toEqual([sessionTab('live'), sessionTab('past')]);
      expect(store.selectedTab).toBe(sessionTab('live'));
    }
  });

  it('nor when the tab in front was closed meanwhile, which brought another one there', async () => {
    const { store, api } = world();
    await store.start();
    store.openSession('live');
    store.openTerminal('none');
    const gate = slow(api);
    const resuming = store.resume('past');
    store.closeTab(terminalTab('none'));
    gate.resolve();
    await resuming;
    expect(store.selectedTab).toBe(sessionTab('live'));
  });

  it('but a terminal that has ended is not in use', async () => {
    const { store, api } = world();
    await store.start();
    store.openSession('live');
    const gate = slow(api);
    const resuming = store.resume('past');
    await settle();
    api.emitExit('p-live', 0);
    store.noteUse('p-live');
    gate.resolve();
    await resuming;
    expect(store.selectedTab).toBe(sessionTab('past'));
  });
});

describe('live sessions', () => {
  const tick = async (clock: FakeClock) => {
    clock.advance(POLL_MS);
    await settle();
  };

  it('are asked about with every poll, and decide the status', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'here', lastEntry: 'user' }), summary({ id: 'there' }), summary({ id: 'past' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'here' })],
    });
    api.live = [
      liveSession({ sessionId: 'here', status: 'idle', ptyId: 'p1' }),
      liveSession({ sessionId: 'there', status: 'waiting', entrypoint: 'claude-vscode' }),
    ];
    await store.start();
    await settle();
    expect(store.statusOf('here')).toEqual({ status: 'waiting', reason: 'Your turn' });
    expect(store.statusOf('there')).toEqual({ status: 'waiting', reason: 'Needs your answer, in another window' });
    expect(store.statusOf('past').reason).toBe('Not running here');
    expect(waitingIds(store).sort()).toEqual(['here', 'there']);

    api.live = [liveSession({ sessionId: 'there', status: 'busy' })];
    await tick(clock);
    expect(api.callsTo('sessionsLive')).toHaveLength(2);
    expect(store.statusOf('there')).toEqual({ status: 'working', reason: 'Active in another window' });
  });

  it('are optional: a rejection, an empty list or nonsense falls back to the transcripts, silently', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    api.live = [liveSession({ sessionId: 'a', status: 'busy', ptyId: 'p1' })];
    await store.start();
    await settle();
    expect(store.statusOf('a').status).toBe('working');
    for (const impl of [async () => Promise.reject('unknown command'), async () => [], async () => null as never, async () => [null, 7, {}] as never]) {
      api.liveImpl = impl;
      await tick(clock);
      expect(store.statusOf('a')).toEqual({ status: 'waiting', reason: 'Your turn' });
      expect(store.scanError).toBeNull();
      api.liveImpl = async () => structuredClone(api.live);
      await tick(clock);
      expect(store.statusOf('a').status).toBe('working');
    }
  });

  it('never hold up the scans, and are not asked about twice at once', async () => {
    const { store, api, clock } = setup();
    api.liveImpl = () => new Promise(() => {});
    await store.start();
    await tick(clock);
    await tick(clock);
    expect(scans(api)).toHaveLength(3);
    expect(api.callsTo('sessionsLive')).toHaveLength(1);
  });

  it('after /clear, the terminal, its tab and its row follow the new session', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'old', fileMtimeMs: T0 - 1000, lastActivityMs: T0 - 1000 }), summary({ id: 'x' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'old', title: 'Fix the login bug' })],
      config: { ui: { sessions: { openTabs: ['s:old', 's:x'], selectedTab: 's:old' } } },
    });
    api.live = [liveSession({ sessionId: 'old', ptyId: 'p1' })];
    await store.start();
    await settle();
    expect(store.selected?.pty?.ptyId).toBe('p1');

    api.live = [liveSession({ sessionId: 'fresh', status: 'idle', statusSinceMs: T0, ptyId: 'p1', cwd: 'C:/work/alpha' })];
    await tick(clock);
    expect(store.tabs).toEqual(['s:fresh', 's:x']);
    expect(store.selected).toMatchObject({ kind: 'session', sessionId: 'fresh', title: 'New session', pty: { ptyId: 'p1', alive: true } });
    expect(store.provisional.map((s) => s.id)).toEqual(['fresh']);
    expect(store.hostBySession.has('old')).toBe(false);
    // The old one is past at once, although its transcript was written seconds ago.
    expect(store.statusOf('old')).toEqual({ status: 'idle', reason: 'Not running here' });
    expect(waitingIds(store)).toEqual(['fresh']);

    // The one running here is not started a second time; the old one can be resumed.
    await store.resume('fresh');
    expect(api.callsTo('ptySpawn')).toEqual([]);
    await store.resume('old');
    expect(api.callsTo('ptySpawn')).toHaveLength(1);

    // Input, size and exit still belong to the same terminal, and it stays with the new session.
    api.emitExit('p1', 0);
    expect(store.statusOf('fresh').reason).toBe('Ended');
    api.live = [];
    await tick(clock);
    expect(store.hostBySession.get('fresh')?.ptyId).toBe('p1');
  });

  it('after /resume, joins the tab that session already had', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'old' }), summary({ id: 'other', title: 'Another' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'old' })],
      config: { ui: { sessions: { openTabs: ['s:other', 's:old'], selectedTab: 's:old' } } },
    });
    await store.start();
    api.live = [liveSession({ sessionId: 'other', ptyId: 'p1' })];
    await tick(clock);
    expect(store.tabs).toEqual(['s:other']);
    expect(store.selected).toMatchObject({ sessionId: 'other', title: 'Another', pty: { ptyId: 'p1' } });
  });

  it('a plain terminal becomes the host of an agent started in it by hand, until that ends', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'byhand', projectDir: 'C:/work/beta', fileMtimeMs: T0 - 500, lastActivityMs: T0 - 500 })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: null, profileId: 'shell', title: 'Terminal', cwd: 'C:/work/alpha' })],
      config: { ui: { sessions: { openTabs: ['t:p1'], selectedTab: 't:p1' } } },
    });
    await store.start();
    api.live = [liveSession({ sessionId: 'byhand', status: 'waiting', ptyId: 'p1', cwd: 'C:/work/beta' })];
    await tick(clock);
    expect(store.tabs).toEqual(['s:byhand']);
    expect(store.selected).toMatchObject({ kind: 'session', pty: { ptyId: 'p1' } });
    expect(store.terminals).toEqual([]);
    expect(store.statusOf('byhand')).toEqual({ status: 'waiting', reason: 'Needs your answer' });

    // One poll without it could be a record caught half written.
    api.live = [];
    await tick(clock);
    expect(store.tabs).toEqual(['s:byhand']);
    await tick(clock);
    expect(store.tabs).toEqual(['t:p1']);
    expect(store.terminals).toMatchObject([{ ptyId: 'p1', title: 'Terminal', sessionId: null }]);
    expect(store.statusOf('byhand').reason).toBe('Not running here');
  });

  it('a new session by hand is listed in the folder it runs in', async () => {
    const { store, api, clock } = setup({ ptys: [ptyInfo({ ptyId: 'p1', sessionId: null, cwd: 'C:/work/alpha' })] });
    await store.start();
    api.live = [liveSession({ sessionId: 'n1', ptyId: 'p1', cwd: 'C:/work/beta' })];
    await tick(clock);
    expect(store.provisional).toMatchObject([{ id: 'n1', projectDir: 'C:/work/beta', title: 'New session' }]);
  });

  it('an agent started by the agent in a terminal does not take the terminal over', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    await store.start();
    api.live = [liveSession({ sessionId: 'nested', ptyId: 'p1', entrypoint: 'sdk-cli' }), liveSession({ sessionId: 'a', ptyId: 'p1' })];
    await tick(clock);
    expect(store.ptys[0].sessionId).toBe('a');
    // Cleared while the nested one runs: the interactive one is followed.
    api.live = [liveSession({ sessionId: 'nested', ptyId: 'p1', entrypoint: 'sdk-cli' }), liveSession({ sessionId: 'b', ptyId: 'p1' })];
    await tick(clock);
    expect(store.ptys[0].sessionId).toBe('b');
  });

  describe('an agent started by the agent in a terminal', () => {
    const nested = (over = {}) => liveSession({ sessionId: 'nested', ptyId: 'p1', entrypoint: 'sdk-cli', ...over });
    const own = (sessionId = 'a') => liveSession({ sessionId, ptyId: 'p1' });
    const world = () => setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });

    it('does not take it over when the main one is missing for a poll', async () => {
      const { store, api, clock } = world();
      await store.start();
      store.openSession('a');
      for (const list of [[nested()], [own(), nested()], [nested()], [own(), nested()]]) {
        api.live = list;
        await tick(clock);
        expect(store.ptys[0].sessionId).toBe('a');
        expect(store.tabs).toEqual(['s:a']);
      }
      await store.resume('a');
      expect(api.callsTo('ptySpawn')).toEqual([]);
    });

    it('not even when it reports being started from the command line, as it may have inherited', async () => {
      const { store, api, clock } = world();
      const cli = nested({ entrypoint: 'cli' });
      await store.start();
      for (const list of [[own(), cli], [cli], [own(), cli]]) {
        api.live = list;
        await tick(clock);
        expect(store.ptys[0].sessionId).toBe('a');
      }
      // Cleared while that one runs.
      api.live = [cli, own('b')];
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('b');
    });

    it('gives it back when it took it over after all, as soon as the main one is there again', async () => {
      const { store, api, clock } = world();
      await store.start();
      store.openSession('a');
      api.live = [nested({ entrypoint: 'cli' })]; // never seen beside the main one: looks like /clear
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('nested');
      api.live = [nested({ entrypoint: 'cli' }), own()];
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('a');
      expect(store.tabs).toEqual(['s:a']);
      api.live = [nested({ entrypoint: 'cli' })];
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('a');
    });

    it('does, in a terminal of its own, once the main one is gone for good', async () => {
      const { store, api, clock } = world();
      await store.start();
      api.live = [own(), nested()];
      await tick(clock);
      api.live = [nested()];
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('a');
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('nested');
    });

    it('nor when neither says it was started from the command line', async () => {
      const { store, api, clock } = world();
      const main = (sessionId: string) => liveSession({ sessionId, ptyId: 'p1', entrypoint: null });
      await store.start();
      for (const list of [[nested()], [nested()], [main('a'), nested()]]) {
        api.live = list;
        await tick(clock);
      }
      expect(store.ptys[0].sessionId).toBe('a');
      api.live = [main('b'), nested()]; // cleared
      await tick(clock);
      await tick(clock);
      expect(store.ptys[0].sessionId).toBe('b');
    });

    it('nor when it goes on with a session that was cleared before', async () => {
      const { store, api, clock } = world();
      await store.start();
      for (const list of [[own('a')], [own('b')], [own('b'), nested({ sessionId: 'a' })]]) {
        api.live = list;
        await tick(clock);
      }
      expect(store.ptys[0].sessionId).toBe('b');
    });

    it('nor a terminal in which the main one was started by hand', async () => {
      const { store, api, clock } = setup({ ptys: [ptyInfo({ ptyId: 'p1', sessionId: null, title: 'Terminal' })] });
      await store.start();
      for (const list of [[own()], [own(), nested()], [nested()], [own(), nested()]]) {
        api.live = list;
        await tick(clock);
        expect(store.ptys[0].sessionId).toBe('a');
      }
      api.live = [];
      await tick(clock);
      await tick(clock);
      expect(store.ptys[0]).toMatchObject({ sessionId: null, title: 'Terminal' });
    });
  });

  it('two terminals that exchange sessions are both followed, and keep their places', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'a', title: 'A' }), summary({ id: 'b', title: 'B' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' }), ptyInfo({ ptyId: 'p2', sessionId: 'b' })],
      config: { ui: { sessions: { openTabs: ['s:a', 's:b'], selectedTab: 's:a' } } },
    });
    await store.start();
    api.live = [liveSession({ sessionId: 'a', ptyId: 'p2' }), liveSession({ sessionId: 'b', ptyId: 'p1', status: 'busy' })];
    await tick(clock);
    expect(store.ptys.map((p) => [p.ptyId, p.sessionId, p.title])).toEqual([['p1', 'b', 'B'], ['p2', 'a', 'A']]);
    expect(store.tabs).toEqual(['s:b', 's:a']);
    expect(store.selected?.pty?.ptyId).toBe('p1');
    expect(store.statusOf('b').status).toBe('working');
    expect(store.hostBySession.get('a')?.ptyId).toBe('p2');
  });

  it('a terminal moves to a session that another one is leaving in the same moment', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'a' }), summary({ id: 'b' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' }), ptyInfo({ ptyId: 'p2', sessionId: 'b' })],
      config: { ui: { sessions: { openTabs: ['s:a', 's:b'], selectedTab: 's:b' } } },
    });
    await store.start();
    api.live = [liveSession({ sessionId: 'b', ptyId: 'p1' }), liveSession({ sessionId: 'c', ptyId: 'p2' })];
    await tick(clock);
    expect(store.ptys.map((p) => p.sessionId)).toEqual(['b', 'c']);
    expect(store.tabs).toEqual(['s:b', 's:c']);
    expect(store.selected?.pty?.ptyId).toBe('p2');
  });

  it('never leaves two running terminals on one tab', async () => {
    const { store, api, clock } = setup({
      sessions: [summary({ id: 'a' }), summary({ id: 'b' })],
      ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' }), ptyInfo({ ptyId: 'p2', sessionId: 'b' })],
    });
    await store.start();
    api.live = [liveSession({ sessionId: 'b', ptyId: 'p1' })];
    await tick(clock);
    expect(store.ptys.map((p) => p.sessionId)).toEqual(['a', 'b']);
  });

  it('resuming one that runs elsewhere asks first', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'there', title: 'Port it' })] });
    api.live = [liveSession({ sessionId: 'there' })];
    await store.start();
    await settle();
    expect(store.runningElsewhere('there')).toBe(true);
    let resuming = store.resume('there');
    await settle();
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.resumePrompt).toMatchObject({ title: 'Port it' });
    store.resumePrompt!.answer(false);
    await resuming;
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.resumePrompt).toBeNull();
    expect(store.tabErrors).toEqual({});

    resuming = store.resume('there');
    await settle();
    store.resumePrompt!.answer(true);
    await resuming;
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('knows of one that ended here and went on elsewhere by its transcript alone', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    await store.start();
    api.sessions = [summary({ id: 'a', lastEntry: 'assistant_text', fileMtimeMs: T0 - 100, lastActivityMs: T0 - 100 })];
    await tick(clock);
    api.emitExit('p1', 0);
    // Its own last words are not a reason to ask.
    expect(store.statusOf('a').reason).toBe('Ended');
    expect(store.runningElsewhere('a')).toBe(false);

    clock.advance(600_000);
    await settle();
    api.sessions = [summary({ id: 'a', lastEntry: 'tool_use', fileMtimeMs: clock.now() - 100, lastActivityMs: clock.now() - 100 })];
    await tick(clock);
    expect(store.statusOf('a')).toEqual({ status: 'working', reason: 'Active in another window' });
    expect(store.sections.running.map((s) => s.id)).toEqual(['a']);
    expect(store.runningElsewhere('a')).toBe(true);
  });

  it('takes a question nobody answered as a no when the view goes away', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'there' })] });
    api.live = [liveSession({ sessionId: 'there', status: 'unknown' })];
    await store.start();
    await settle();
    const resuming = store.resume('there');
    expect(store.resumePrompt).not.toBeNull();
    store.stop();
    await resuming;
    expect(api.callsTo('ptySpawn')).toEqual([]);
  });

  it('a record not yet gone for a terminal that has just ended is not another window', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    api.live = [liveSession({ sessionId: 'a', status: 'busy', ptyId: 'p1' })];
    await store.start();
    await settle();
    api.emitExit('p1', 0);
    expect(store.statusOf('a')).toEqual({ status: 'idle', reason: 'Ended' });
    await store.resume('a');
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('nor after its tab has been closed', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    api.live = [liveSession({ sessionId: 'a', status: 'busy', ptyId: 'p1' })];
    await store.start();
    await settle();
    store.openSession('a');
    api.emitExit('p1', 0);
    store.closeTab(sessionTab('a'));
    expect(store.statusOf('a')).toEqual({ status: 'idle', reason: 'Not running here' });
    expect(store.runningElsewhere('a')).toBe(false);
    const resuming = store.resume('a');
    expect(store.resumePrompt).toBeNull();
    await resuming;
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });

  it('are forgotten while a call goes unanswered, and its late answer does not count', async () => {
    const { store, api, clock } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    api.live = [liveSession({ sessionId: 'a', status: 'busy', ptyId: 'p1' })];
    await store.start();
    await settle();
    expect(store.statusOf('a').reason).toBe('Busy');
    const gate = deferred<void>();
    api.liveImpl = () => gate.promise.then(() => [liveSession({ sessionId: 'old', ptyId: 'p1' })]);
    await tick(clock);
    expect(store.statusOf('a').reason).toBe('Busy'); // it may just be slow
    for (let i = 0; i < 5; i++) await tick(clock);
    expect(store.statusOf('a')).toEqual({ status: 'waiting', reason: 'Your turn' });
    expect(api.callsTo('sessionsLive')).toHaveLength(2);
    gate.resolve();
    await settle();
    expect(store.ptys[0].sessionId).toBe('a');
    api.liveImpl = async () => structuredClone(api.live);
    await tick(clock);
    expect(store.statusOf('a').reason).toBe('Busy');
  });
});

describe('resuming a session that was cut off', () => {
  it('waits for the operator instead of claiming to work', async () => {
    const { store, clock } = setup({ sessions: [summary({ id: 'a', lastEntry: 'user', lastActivityMs: T0 - 86_400_000 })] });
    await store.start();
    await store.resume('a');
    expect(store.statusOf('a')).toEqual({ status: 'waiting', reason: 'Resumed' });
    clock.advance(3_600_000);
    expect(store.sections.running).toEqual([]);
    expect(waitingIds(store)).toEqual(['a']);
  });
});

describe('a transcript that could not be read for a moment', () => {
  const blank = (over: Partial<SessionSummary>) =>
    summary({ title: null, lastPrompt: null, projectDir: '', gitBranch: null, model: null, permissionMode: null, startedAtMs: null, lastEntry: null, lastStopReason: null, contextTokens: null, totalCostUsd: null, ...over });

  it('does not replace what is known about the session', async () => {
    const good = summary({ id: 'a', fileMtimeMs: T0 - 5000, lastActivityMs: T0 - 5000 });
    const { store, api, clock } = setup({ sessions: [good] });
    await store.start();
    api.scanImpl = async () => [blank({ id: 'a', fileMtimeMs: T0, lastActivityMs: T0 })];
    clock.advance(POLL_MS);
    await settle();
    expect(store.byId.get('a')).toMatchObject({ title: 'Fix the login bug', projectDir: 'C:/work/alpha' });
  });

  it('is asked for again, although newer files have been seen since', async () => {
    const a = { id: 'a', fileMtimeMs: T0 - 60_000, lastActivityMs: T0 - 60_000 };
    const { store, api, clock } = setup({ sessions: [blank(a), summary({ id: 'b', fileMtimeMs: T0, lastActivityMs: T0 })] });
    await store.start();
    expect(store.byId.get('a')?.projectDir).toBe('');
    api.sessions = [summary(a), api.sessions[1]];
    for (let i = 0; i < 4; i++) {
      clock.advance(POLL_MS);
      await settle();
    }
    expect(store.byId.get('a')).toMatchObject({ title: 'Fix the login bug', projectDir: 'C:/work/alpha' });
    // Then the polls are back to what has changed lately.
    clock.advance(POLL_MS);
    await settle();
    expect(scans(api).at(-1)).toBe(T0 - SCAN_SLACK_MS);
  });

  it('is not asked for over and over when there is nothing in it', async () => {
    const { api, clock, store } = setup({ sessions: [blank({ id: 'a', fileMtimeMs: T0 - 60_000 }), summary({ id: 'b', fileMtimeMs: T0 })] });
    await store.start();
    for (let i = 0; i < 400; i++) {
      clock.advance(POLL_MS);
      for (let turn = 0; turn < 20; turn++) await null;
    }
    const wide = scans(api).slice(1).filter((since) => (since as number) < T0 - SCAN_SLACK_MS);
    expect(wide.length).toBeGreaterThan(3);
    expect(wide.length).toBeLessThan(12);
  });
});

describe('a config that could not be read at first', () => {
  it('brings the saved layout back once it can be, without saving over it', async () => {
    const saved: AppConfig = {
      ...defaultConfig(),
      workspaces: [{ path: 'C:/work/alpha', name: null, pinned: true, hidden: false }],
      ui: { sessions: { sidebarWidth: 333, explorerOpen: false, collapsed: ['c:/x'], openTabs: ['s:a'], selectedTab: 's:a' } },
    };
    let fail = true;
    const sets: AppConfig[] = [];
    const config = new AppConfigStore(
      {
        get: async () => {
          if (fail) throw new Error('locked');
          return structuredClone(saved);
        },
        set: async (c) => void sets.push(structuredClone(c)),
      },
      0,
      [],
    );
    const clock = new FakeClock();
    const api = fakeApi({ sessions: [summary({ id: 'a' }), summary({ id: 'b' })], now: () => clock.now() });
    const store = new SessionsStore({ api, clock, config });
    stores.push(store);
    await store.start();
    store.openSession('b');
    await settle();
    expect(sets).toEqual([]);

    fail = false;
    await config.retry();
    await settle();
    expect(store.tabs).toEqual(['s:a', 's:b']);
    expect(store.selectedTab).toBe('s:b'); // what the operator has in front stays there
    expect(store.sidebarWidth).toBe(333);
    expect(store.explorerOpen).toBe(false);
    expect(store.workspaces).toEqual(saved.workspaces);
    store.selectTab('s:a');
    await settle();
    expect((sets.at(-1)!.ui.sessions as { openTabs: string[] }).openTabs).toEqual(['s:a', 's:b']);
    expect(sets.at(-1)!.workspaces).toEqual(saved.workspaces);
  });
});

describe('the size a terminal is laid out at before it is shown', () => {
  it('is the one its process was started with, then the last one it was given', async () => {
    const { store } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    expect(store.sizeOf('p1')).toBeUndefined();
    store.resize('p1', 120, 40);
    expect(store.sizeOf('p1')).toEqual({ cols: 120, rows: 40 });
    await store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    expect(store.sizeOf('id-1')).toEqual({ cols: 120, rows: 40 });
  });

  it('is still known after the window is reloaded', async () => {
    const first = setup({ ptys: [ptyInfo({ ptyId: 'p1' }), ptyInfo({ ptyId: 'p2' })] });
    await first.store.start();
    first.store.resize('p1', 120, 40);
    first.store.resize('p2', 100, 31);
    first.store.stop();

    const again = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    await again.store.start();
    expect(again.store.sizeOf('p1')).toEqual({ cols: 120, rows: 40 });
    // What is gone is not kept for ever.
    again.store.resize('p1', 90, 20);
    expect(sessionStorage.getItem('command-center.pty-sizes')).not.toContain('p2');
  });

  it('ignores a stored size that is not one', async () => {
    for (const stored of ['nope', '[]', '{"p1":[0,0]}', '{"p1":["a",1]}', '{"p1":[1e9,1e9]}', 'null']) {
      sessionStorage.setItem('command-center.pty-sizes', stored);
      const { store } = setup({ ptys: [ptyInfo({ ptyId: 'p1' })] });
      await store.start();
      expect(store.sizeOf('p1'), stored).toBeUndefined();
    }
  });
});

describe('hidden folders', () => {
  const hidden = { workspaces: [{ path: 'C:/work/alpha', name: null, pinned: false, hidden: true }] };

  it('come back when a session is resumed in them', async () => {
    const { store } = setup({ sessions: [summary({ id: 'a' })], config: hidden });
    await store.start();
    await store.resume('a');
    store.closeTab(sessionTab('a'));
    expect(store.folders.projects).toMatchObject([{ name: 'alpha', hidden: false, total: 1 }]);
    expect(store.workspaceFor('C:/work/alpha')?.hidden).toBe(false);
  });

  it('keep a running terminal in reach after its tab is closed, and nothing once it has ended', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    store.openTerminal('p1');
    store.hideFolder('C:/work/alpha');
    store.closeTab(terminalTab('p1'));
    expect(store.sections.terminals.map((t) => t.ptyId)).toEqual(['p1']);
    expect(store.folders.projects).toEqual([]);
    api.emitExit('p1', 0);
    expect(store.folders.projects).toEqual([]);
  });
});

describe('pinning a hidden folder', () => {
  it('brings it back for good', async () => {
    const { store, api } = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1' })] });
    await store.start();
    store.hideFolder('C:/work/alpha');
    store.setPinned('C:/work/alpha', true);
    api.emitExit('p1', 0);
    expect(store.folders.projects).toMatchObject([{ pinned: true, hidden: false, sessions: [{ id: 'a' }] }]);
    store.hideFolder('C:/work/alpha');
    store.setPinned('C:/work/alpha', false);
    expect(store.workspaceFor('C:/work/alpha')).toMatchObject({ pinned: false, hidden: true });
  });
});

describe('consent and look-alike hosts', () => {
  it('asks again for a name that only looks like the allowed one', async () => {
    const { store, api } = setup({
      sessions: [summary({ id: 'ok', projectDir: '//backup/share' }), summary({ id: 'evil', projectDir: '//bac\u212aup/share' })],
    });
    await store.start();
    const resuming = store.resume('ok');
    store.networkPrompt!.answer(true);
    await resuming;
    void store.resume('evil');
    await settle();
    expect(store.networkPrompt).not.toBeNull();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });
});

describe('terminals that moved to another session, after the window is reloaded', () => {
  type World = ReturnType<typeof setup>;
  const tick = async ({ clock }: World) => {
    clock.advance(POLL_MS);
    await settle();
  };
  const view = ({ store }: World) => [store.tabs, store.selectedTab, store.selected?.pty?.ptyId ?? null];
  const hosts = ({ store }: World) => Object.fromEntries(store.ptys.map((p) => [p.ptyId, p.sessionId]));

  /** The page goes and comes back. The backend still has the session each terminal was started for. */
  function reload(from: World, over: { config?: Partial<AppConfig> } = {}): World {
    from.store.stop();
    const again = setup({ sessions: from.api.sessions, ptys: from.api.ptys, config: from.config.saved(), ...over });
    again.api.live = from.api.live;
    return again;
  }

  /** X, started for A, is on B after /clear; A runs again in a newer terminal, Y, and is in front. */
  async function duplicateClaim() {
    const w = setup({ sessions: [summary({ id: 'A', title: 'a' }), summary({ id: 'B', title: 'b' })], ptys: [ptyInfo({ ptyId: 'X', sessionId: 'A' })] });
    await w.store.start();
    w.store.openSession('A');
    w.api.live = [liveSession({ sessionId: 'B', ptyId: 'X' })];
    await tick(w);
    w.api.spawnImpl = async (req) => ptyInfo({ ptyId: 'Y', sessionId: req.sessionId ?? null, startedAtMs: T0 });
    await w.store.resume('A');
    w.api.ptys = [...w.api.ptys, ptyInfo({ ptyId: 'Y', sessionId: 'A', startedAtMs: T0 })];
    w.api.live = [liveSession({ sessionId: 'B', ptyId: 'X' }), liveSession({ sessionId: 'A', ptyId: 'Y' })];
    await tick(w);
    await settle();
    expect(view(w)).toEqual([['s:B', 's:A'], 's:A', 'Y']);
    return w;
  }

  it('keep their tabs, also when the old session has since been resumed in another one', async () => {
    const again = reload(await duplicateClaim());
    const answer = deferred<Awaited<ReturnType<FakeApi['liveImpl']>>>();
    again.api.liveImpl = () => answer.promise;
    await again.store.start();
    await settle();
    for (let i = 0; i < 4; i++) {
      expect(view(again)).toEqual([['s:B', 's:A'], 's:A', 'Y']);
      expect(hosts(again)).toEqual({ X: 'B', Y: 'A' });
      expect(again.store.statusOf('A').reason).not.toBe('Ended');
      answer.resolve(again.api.live);
      await tick(again);
    }
  });

  it('stay within reach when an agent run inside one claims to be the main one', async () => {
    const before = await duplicateClaim();
    before.api.live = [...before.api.live, liveSession({ sessionId: 'nested', ptyId: 'X' })];
    await tick(before);
    const again = reload(before);
    await again.store.start();
    for (let i = 0; i < 4; i++) await tick(again);
    expect(view(again)).toEqual([['s:B', 's:A'], 's:A', 'Y']);
    again.store.selectTab('s:B');
    expect(again.store.selected?.pty?.ptyId).toBe('X');
  });

  it('keep their tabs when one has taken over the session another was started for', async () => {
    const w = setup({
      sessions: ['B', 'D', 'N'].map((id) => summary({ id, title: id })),
      ptys: [ptyInfo({ ptyId: 'X', sessionId: 'D' }), ptyInfo({ ptyId: 'Y', sessionId: 'B', startedAtMs: T0 })],
    });
    await w.store.start();
    w.store.openSession('B');
    w.store.openSession('D');
    w.api.live = [liveSession({ sessionId: 'N', ptyId: 'Y' })];
    await tick(w);
    w.api.live = [liveSession({ sessionId: 'N', ptyId: 'Y' }), liveSession({ sessionId: 'B', ptyId: 'X' })];
    await tick(w);
    expect(view(w)).toEqual([['s:N', 's:B'], 's:B', 'X']);

    const again = reload(w);
    await again.store.start();
    for (let i = 0; i < 3; i++) {
      await tick(again);
      expect(view(again)).toEqual([['s:N', 's:B'], 's:B', 'X']);
      expect(hosts(again)).toEqual({ X: 'B', Y: 'N' });
    }
    // And after one more.
    const third = reload(again);
    await third.store.start();
    await tick(third);
    expect(view(third)).toEqual([['s:N', 's:B'], 's:B', 'X']);
  });

  it('keep their tabs when the settings were not saved in time, or at all', async () => {
    const w = await duplicateClaim();
    const again = reload(w, { config: { ui: { sessions: { openTabs: ['s:A'], selectedTab: 's:A' } } } });
    await again.store.start();
    await tick(again);
    expect(view(again)).toEqual([['s:B', 's:A'], 's:A', 'Y']);

    again.store.selectTab('s:B');
    again.store.closeTab('s:A');
    const third = reload(again, { config: { ui: { sessions: { openTabs: ['s:A', 's:other'], selectedTab: 's:A' } } } });
    third.api.sessions = [...third.api.sessions, summary({ id: 'other' })];
    await third.store.start();
    await tick(third);
    expect(third.store.selected?.pty?.ptyId).toBe('X');
    expect(third.store.tabs).toContain('s:other'); // saved, so never dropped
  });

  it('are still given back when they were plain ones, once the agent ends', async () => {
    const w = setup({ sessions: [summary({ id: 'byhand' })], ptys: [ptyInfo({ ptyId: 'p1', title: 'Terminal' })] });
    await w.store.start();
    w.store.openTerminal('p1');
    w.api.live = [liveSession({ sessionId: 'byhand', ptyId: 'p1' })];
    await tick(w);
    expect(view(w)).toEqual([['s:byhand'], 's:byhand', 'p1']);
    const again = reload(w);
    again.api.live = [];
    await again.store.start();
    await settle();
    expect(view(again)).toEqual([['s:byhand'], 's:byhand', 'p1']);
    await tick(again);
    expect(view(again)).toEqual([['t:p1'], 't:p1', 'p1']);
    expect(again.store.terminals).toMatchObject([{ ptyId: 'p1', title: 'Terminal', sessionId: null }]);
    // Plain again, it stays so.
    const third = reload(again);
    await third.store.start();
    await settle();
    expect(view(third)).toEqual([['t:p1'], 't:p1', 'p1']);
  });

  it('are still given back when an agent run inside had taken one over', async () => {
    const w = setup({ sessions: [summary({ id: 'a' })], ptys: [ptyInfo({ ptyId: 'p1', sessionId: 'a' })] });
    await w.store.start();
    w.store.openSession('a');
    w.api.live = [liveSession({ sessionId: 'nested', ptyId: 'p1' })];
    await tick(w);
    expect(hosts(w)).toEqual({ p1: 'nested' });
    const again = reload(w);
    again.api.live = [...w.api.live, liveSession({ sessionId: 'a', ptyId: 'p1' })];
    await again.store.start();
    await tick(again);
    expect(hosts(again)).toEqual({ p1: 'a' });
    expect(view(again)).toEqual([['s:a'], 's:a', 'p1']);
  });

  it('leave the tab of the terminal it shows alone when nothing was remembered', async () => {
    const w = await duplicateClaim();
    for (const stored of [null, 'nope', 'null', '[]', '{"hosts":7,"openTabs":{},"selectedTab":1}', '{"hosts":{"X":null,"Y":{"sessionId":3}},"openTabs":[1]}']) {
      const again = reload(w);
      sessionStorage.clear();
      if (stored !== null) sessionStorage.setItem('command-center.pty-hosts', stored);
      const fresh = reload(again);
      await fresh.store.start();
      await tick(fresh);
      expect(view(fresh), String(stored)).toEqual([['s:B', 's:A'], 's:A', 'Y']);
      expect(hosts(fresh)).toEqual({ X: 'B', Y: 'A' });
    }
  });

  it('are remembered until the terminals have been listed, and not for ever', async () => {
    const w = await duplicateClaim();
    const again = reload(w);
    again.api.ptyList = async () => Promise.reject('busy');
    await again.store.start();
    again.store.selectTab('s:A');
    const third = reload(again);
    await third.store.start();
    await tick(third);
    expect(hosts(third)).toEqual({ X: 'B', Y: 'A' });

    third.store.stop();
    const last = setup({ sessions: w.api.sessions });
    await last.store.start();
    last.store.openSession('A');
    expect(sessionStorage.getItem('command-center.pty-hosts') ?? '').not.toBe('');
    expect(sessionStorage.getItem('command-center.pty-hosts')).not.toContain('"X"');
  });
});

describe('chats', () => {
  async function chatWorld(
    init: { sessions?: SessionSummary[]; config?: Partial<AppConfig>; windows?: boolean; handoffs?: Handoff[]; chats?: ChatListing[] } = {},
  ) {
    const clock = new FakeClock();
    const api = fakeApi({ sessions: init.sessions ?? [summary({ id: 'a' })], now: () => clock.now() });
    api.handoffs = init.handoffs ?? [];
    api.chatsListImpl = async () => init.chats ?? [];
    const config = memoryConfig(init.config);
    let n = 0;
    const store = new SessionsStore({ api, clock, config: config.store, newId: () => `id-${++n}`, windows: init.windows ?? true });
    stores.push(store);
    await store.start();
    await settle();
    const poll = async () => {
      clock.advance(POLL_MS);
      await settle();
    };
    return { store, api, clock, poll };
  }
  const started = (api: FakeApi) => [...api.callsTo('chatOpen'), ...api.callsTo('ptySpawn')];
  const permission = (requestId: string, kind: 'permission' | 'question' = 'permission') => ({
    type: 'permission' as const,
    request: { requestId, kind, toolUseId: `t-${requestId}`, toolName: kind === 'question' ? 'AskUserQuestion' : 'Bash' },
  });

  it('opening a Claude session tab starts no process', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await settle();
    expect(store.showsChat('s:a')).toBe(true);
    expect(store.chatFor('a')).toBeNull();
    expect(started(api)).toEqual([]);
  });

  it('first send asks when the session runs elsewhere, and sends nothing if the operator declines', async () => {
    const { store, api, poll } = await chatWorld();
    api.live = [liveSession({ sessionId: 'a', status: 'idle' })];
    await poll();
    store.openSession('a');
    const declined = store.sendFromChat('a', 'hi');
    await settle();
    expect(store.resumePrompt?.sessionId).toBe('a');
    store.resumePrompt!.answer(false);
    await expect(declined).rejects.toThrow();
    expect(started(api)).toEqual([]);
    expect(api.callsTo('chatSend')).toEqual([]);

    const agreed = store.sendFromChat('a', 'hi');
    await settle();
    store.resumePrompt!.answer(true);
    await agreed;
    expect(api.callsTo('chatOpen')).toHaveLength(1);
    expect(api.callsTo('chatSend').map(([, , text]) => text)).toEqual(['hi']);
  });

  it('first send opens with resume for an existing session and sessionId for a new one', async () => {
    const { store, api } = await chatWorld({ config: { ui: { workbench: { startMode: 'plan' } } } });
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    expect(api.callsTo('chatOpen')).toEqual([
      [{ channelId: 'id-1', sessionId: 'a', resume: true, cwd: 'C:/work/alpha', profileId: 'claude', permissionMode: 'plan' }],
    ]);
    // The channel is attached only once it is open, and the message goes after.
    expect(api.calls.filter((c) => /^chat(Open|Attach|Send)$/.test(c.name)).map((c) => c.name)).toEqual(['chatOpen', 'chatAttach', 'chatSend']);
    expect(store.chatFor('a')?.channelId).toBe('id-1');
    // The next send goes on the same channel.
    await store.sendFromChat('a', 'more');
    expect(api.callsTo('chatOpen')).toHaveLength(1);

    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.selectedTab).toBe('s:id-2');
    expect(store.showsChat('s:id-2')).toBe(true);
    expect(store.folderOfTab('s:id-2')).toBe('C:/work/beta');
    await store.sendFromChat('id-2', 'go');
    expect(api.callsTo('chatOpen')[1]).toEqual([
      { channelId: 'id-3', sessionId: 'id-2', resume: false, cwd: 'C:/work/beta', profileId: 'claude', permissionMode: 'plan' },
    ]);
  });

  it('a new chat stands as one open here before its first message, not as a past session', async () => {
    const { store, api } = await chatWorld();
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    expect(started(api)).toEqual([]);
    const standing = store.standing('id-1');
    expect(standing).toMatchObject({ section: 'idle', here: true, ready: true, elsewhere: false });
    expect(stateWords(standing)).toBe('Ready, nothing asked yet');
    expect(store.sections.idle.map((s) => s.id)).toContain('id-1');
    expect(store.titleOf('id-1')).toBe('New session');
    // It has no terminal to end: its menu does not offer to.
    const labels = sessionMenu(store, 'id-1', { onend: () => {}, onresume: () => {}, onnew: () => {} }).items.map((i) => i.label);
    expect(labels).toContain('Open');
    expect(labels).not.toContain('End session…');
    // Closed unsent, it was never a session: it is in no section.
    store.closeTab('s:id-1');
    expect(store.sections.idle.map((s) => s.id)).not.toContain('id-1');
    // An existing session opened as a chat has no process until it is written in.
    store.openSession('a');
    expect(stateWords(store.standing('a'))).toBe('Past session');
  });

  it('a new chat whose channel cannot be attached is not left standing as ready: it goes on in a terminal', async () => {
    const { store, api } = await chatWorld();
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    api.attachImpl = async () => {
      throw new Error('The chat helper has stopped.');
    };
    await store.sendFromChat('id-1', 'go');
    expect(api.callsTo('chatClose')).toEqual([['id-2']]);
    expect(store.chatFor('id-1')).toBeNull();
    expect(store.showsChat('s:id-1')).toBe(false);
    expect(store.tabErrors['s:id-1']).toMatch(/helper has stopped/);
    const [req] = api.callsTo('ptySpawn')[0] as [PtySpawnRequest];
    expect(req.args).toEqual(['--session-id', 'id-1', 'go']);
    expect(store.hostBySession.get('id-1')?.alive).toBe(true);
  });

  it('a new chat whose channel cannot be attached goes on in a terminal once that channel has closed, or has had its time to', async () => {
    const { store, api, clock } = await chatWorld();
    api.attachImpl = async () => {
      throw new Error('The chat helper has stopped.');
    };
    const closing: { id: string; done: () => void }[] = [];
    api.chatClose = (channelId) => new Promise<void>((resolve) => closing.push({ id: channelId, done: resolve }));
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    const sent = store.sendFromChat('id-1', 'go');
    await settle();
    expect(closing.map((c) => c.id)).toEqual(['id-2']);
    // Two processes on one session would both write its transcript.
    expect(api.callsTo('ptySpawn')).toEqual([]);
    closing[0].done();
    await sent;
    expect(api.callsTo('ptySpawn')).toHaveLength(1);

    // A close that never ends does not keep the session from going on.
    await store.startSession({ cwd: 'C:/work/gamma', profileId: 'claude' });
    const fresh = store.selectedTab!.slice(2);
    const stuck = store.sendFromChat(fresh, 'go');
    await settle();
    expect(closing).toHaveLength(2);
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
    clock.advance(CHAT_CLOSE_WAIT_MS);
    await stuck;
    const [req] = api.callsTo('ptySpawn')[1] as [PtySpawnRequest];
    expect(req.args).toEqual(['--session-id', fresh, 'go']);

    // A store stopped while it waits starts nothing.
    await store.startSession({ cwd: 'C:/work/delta', profileId: 'claude' });
    const late = store.sendFromChat(store.selectedTab!.slice(2), 'go');
    await settle();
    store.stop();
    closing[2].done();
    await expect(late).rejects.toThrow(/Not sent/);
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
  });

  it('a new chat closed while its first send waits for its failed channel to close starts no terminal and stays closed', async () => {
    const { store, api, clock } = await chatWorld();
    api.attachImpl = async () => {
      throw new Error('The chat helper has stopped.');
    };
    api.chatClose = () => new Promise<void>(() => {});
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    const tab = store.selectedTab!;
    const sent = store.sendFromChat(tab.slice(2), 'go');
    await settle();
    store.closeTab(tab);
    clock.advance(CHAT_CLOSE_WAIT_MS);
    await expect(sent).rejects.toThrow(/Not sent: the chat was closed/);
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.tabs).not.toContain(tab);
    expect(store.tabErrors[tab]).toBeUndefined();
  });

  it("a new chat wears the badge of the profile it was started with, before its first message and after", async () => {
    const config = defaultConfig();
    config.profiles.push({ ...config.profiles[0], id: 'work', label: 'Work', badge: { text: 'W', shape: 'filled' } });
    const { store, api, poll } = await chatWorld({ config });
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'work' });
    expect(store.showsChat('s:id-1')).toBe(true);
    expect(store.profileOf('id-1')?.id).toBe('work');
    expect(store.badgeOf('id-1')).toEqual({ text: 'W', shape: 'filled' });
    await store.sendFromChat('id-1', 'go');
    expect((api.callsTo('chatOpen')[0][0] as ChatOpenRequest).profileId).toBe('work');
    // Once its transcript is read, the chat still runs with its own profile, not the one a resume would pick.
    api.sessions = [...api.sessions, summary({ id: 'id-1', projectDir: 'C:/work/beta' })];
    await poll();
    expect(store.byId.has('id-1')).toBe(true);
    expect(store.badgeOf('id-1')).toEqual({ text: 'W', shape: 'filled' });
  });

  /** The default profile, and a second Claude Code one that is not the default. */
  const withWork = () => {
    const config = defaultConfig();
    config.profiles.push({ ...config.profiles[0], id: 'work', label: 'Work', badge: { text: 'W', shape: 'filled' } });
    return config;
  };

  it('a chat switched to its terminal resumes there with the profile it was started with', async () => {
    const { store, api, poll } = await chatWorld({ config: withWork() });
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'work' });
    await store.sendFromChat('id-1', 'go');
    api.sessions = [...api.sessions, summary({ id: 'id-1', projectDir: 'C:/work/beta' })];
    await poll();
    expect(await store.toggleHost('id-1')).toBeNull();
    const [req] = api.callsTo('ptySpawn')[0] as [PtySpawnRequest];
    expect([req.sessionId, req.profileId, req.args]).toEqual(['id-1', 'work', ['--resume', 'id-1']]);
    expect(store.profileOf('id-1')?.id).toBe('work');
  });

  it('a chat taken back after a reload keeps the profile it was opened with, and its terminal does too', async () => {
    const { store, api } = await chatWorld({ config: withWork(), chats: [{ channelId: 'c1', sessionId: 'a', status: 'idle', profileId: 'work' }] });
    expect(store.chatFor('a')?.channelId).toBe('c1');
    expect(store.profileOf('a')?.id).toBe('work');
    expect(store.badgeOf('a')).toEqual({ text: 'W', shape: 'filled' });
    await store.toggleHost('a');
    const [req] = api.callsTo('ptySpawn')[0] as [PtySpawnRequest];
    expect([req.sessionId, req.profileId]).toEqual(['a', 'work']);
  });

  it('a new chat whose channel is still opening when the app stops starts nothing once the open is done', async () => {
    const { store, api } = await chatWorld();
    const opens: ReturnType<typeof deferred<void>>[] = [];
    api.chatOpenImpl = () => {
      const open = deferred<void>();
      opens.push(open);
      return open.promise;
    };
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    const failed = store.sendFromChat('id-1', 'go');
    await store.startSession({ cwd: 'C:/work/gamma', profileId: 'claude' });
    const opened = store.sendFromChat(store.selectedTab!.slice(2), 'go');
    await settle();
    expect(opens).toHaveLength(2);
    store.stop();
    // One that fails goes on in no terminal; one that opens is not attached or written to.
    opens[0].reject('`claude` was not found on PATH.');
    opens[1].resolve();
    await expect(failed).rejects.toThrow(/Not sent: the app is closing/);
    await expect(opened).rejects.toThrow(/Not sent: the app is closing/);
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(api.callsTo('chatAttach')).toEqual([]);
    expect(api.callsTo('chatSend')).toEqual([]);
  });

  it('a chat whose channel is still being attached when the app stops is not written to once it is', async () => {
    const { store, api } = await chatWorld();
    const attached = deferred<ChatSnapshot>();
    api.attachImpl = () => attached.promise;
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    const sent = store.sendFromChat('id-1', 'go');
    await settle();
    expect(api.callsTo('chatAttach')).toHaveLength(1);
    store.stop();
    attached.resolve({ seq: 0, sessionId: 'id-1', status: 'idle', mode: 'auto', pending: [] });
    await expect(sent).rejects.toThrow(/Not sent: the app is closing/);
    expect(api.callsTo('chatSend')).toEqual([]);
    expect(api.callsTo('ptySpawn')).toEqual([]);
    expect(store.chatFor('id-1')).toBeNull();
  });

  it('missing node or claude, or an unknown profile arg, keeps the terminal with the reason', async () => {
    const config = defaultConfig();
    config.profiles.push({ ...config.profiles[0], id: 'opus', label: 'Opus', newArgs: ['--model', 'opus', '--session-id', '{sessionId}'] });
    const { store, api } = await chatWorld({ config });
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'opus' });
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
    expect(api.callsTo('chatOpen')).toEqual([]);
    const key = store.selectedTab!;
    expect(store.showsChat(key)).toBe(false);
    expect(store.tabErrors[key]).toMatch(/--model.*opens in the terminal/);

    api.chatOpenImpl = async () => Promise.reject('`claude` was not found on PATH.');
    store.openSession('a');
    await expect(store.sendFromChat('a', 'hi')).rejects.toThrow(/not found/);
    expect(store.showsChat('s:a')).toBe(false);
    expect(store.tabErrors['s:a']).toMatch(/not found/);
    expect(api.callsTo('chatSend')).toEqual([]);

    // A new one has nothing to resume: it starts in a terminal, with the message.
    await store.startSession({ cwd: 'C:/work/gamma', profileId: 'claude' });
    const fresh = store.selectedTab!;
    expect(store.showsChat(fresh)).toBe(true);
    await store.sendFromChat(fresh.slice(2), 'go');
    const [req] = api.callsTo('ptySpawn')[1] as [PtySpawnRequest];
    expect(req.args).toEqual(['--session-id', fresh.slice(2), 'go']);
    expect(store.showsChat(fresh)).toBe(false);
    expect(store.tabErrors[fresh]).toMatch(/not found/);
  });

  it('a chat with a pending request counts in waiting and raises the alert', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    api.emitChat('id-1', 1, permission('r1'));
    api.emitChat('id-1', 2, { type: 'status', status: 'waiting', mode: 'auto' });
    await settle();
    let s = store.standing('a');
    expect([s.section, s.need, s.here, s.elsewhere]).toEqual(['waiting', 'approval', true, false]);
    expect(whyWaiting(s)).toBe('Needs your answer to go on');
    expect(waitingIds(store)).toContain('a');

    api.emitChat('id-1', 3, { type: 'withdrawn', requestId: 'r1', why: 'aborted' });
    api.emitChat('id-1', 4, permission('q1', 'question'));
    await settle();
    s = store.standing('a');
    expect([s.section, s.need]).toEqual(['waiting', 'question']);
    expect(whyWaiting(s)).toBe('Needs your answer to go on');
  });

  it('toggleHost is refused while a card is pending and confirms while running', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    api.emitChat('id-1', 1, permission('r1'));
    await settle();
    expect(await store.toggleHost('a')).toBe('Answer the card first.');
    expect(api.callsTo('chatClose')).toEqual([]);

    api.emitChat('id-1', 2, { type: 'withdrawn', requestId: 'r1', why: 'aborted' });
    api.emitChat('id-1', 3, { type: 'status', status: 'running', mode: 'auto' });
    await settle();
    let asked = store.toggleHost('a');
    await settle();
    expect(store.switchPrompt?.sessionId).toBe('a');
    store.switchPrompt!.answer(false);
    expect(await asked).toBeNull();
    expect(api.callsTo('chatClose')).toEqual([]);

    asked = store.toggleHost('a');
    await settle();
    store.switchPrompt!.answer(true);
    expect(await asked).toBeNull();
    expect(api.callsTo('chatClose')).toEqual([['id-1']]);
    expect(store.chatFor('a')).toBeNull();
    const [req] = api.callsTo('ptySpawn')[0] as [PtySpawnRequest];
    expect([req.sessionId, req.args]).toEqual(['a', ['--resume', 'a']]);
    expect(store.showsChat('s:a')).toBe(false);
    expect(store.shownView('s:a')).toBe('terminal');

    // And back: the terminal ends, and the session is a chat again, which starts nothing yet.
    expect(await store.toggleHost('a')).toBeNull();
    expect(api.callsTo('ptyKill')).toEqual([[req.ptyId]]);
    api.emitExit(req.ptyId, 0);
    await settle();
    expect(store.showsChat('s:a')).toBe(true);
    expect(api.callsTo('chatOpen')).toHaveLength(1);
  });

  it('Pick up sends the handoff prompt into a chat', async () => {
    const { store, api } = await chatWorld({ handoffs: [handoff()] });
    await store.pickUp(handoff().id);
    expect(api.callsTo('ptySpawn')).toEqual([]);
    const [req] = api.callsTo('chatOpen')[0] as [ChatOpenRequest];
    expect([req.resume, req.cwd]).toEqual([false, 'C:/work/alpha']);
    expect(store.selectedTab).toBe(`s:${req.sessionId}`);
    expect(api.callsTo('chatSend').map(([, , text]) => text)).toEqual([pickUpPrompt('docs/handoffs/a.md', req.sessionId)]);
  });

  it('Antigravity Pick up remaps picked-up claimant id on ACP sessionChanged', async () => {
    const agy: LaunchProfile = {
      id: 'antigravity',
      label: 'Antigravity (Neon)',
      program: 'agy',
      newArgs: ['--model', 'gemini-4-neon-high'],
      resumeArgs: ['--conversation', '{sessionId}'],
      source: 'antigravity',
    };
    const { store, api } = await chatWorld({
      handoffs: [handoff()],
      config: { profiles: [...defaultConfig().profiles, agy], defaultProfileId: 'antigravity' },
    });
    await store.pickUp(handoff().id);
    const [req] = api.callsTo('chatOpen')[0] as [ChatOpenRequest];
    expect(api.callsTo('chatSend').map(([, , text]) => text)).toEqual([pickUpPrompt('docs/handoffs/a.md', null)]);
    expect(store.resumable[0]).toMatchObject({ status: 'active', claimedBy: req.sessionId });
    const channelId = store.chatFor(req.sessionId)!.channelId;
    api.emitChat(channelId, 1, { type: 'sessionChanged', sessionId: 'acp-real-42' });
    expect(store.resumable[0]).toMatchObject({ status: 'active', claimedBy: 'acp-real-42' });
  });

  it('when chats are unsupported on the platform, Claude sessions open in the terminal', async () => {
    const { store, api } = await chatWorld({ windows: false });
    store.openSession('a');
    expect(store.showsChat('s:a')).toBe(false);
    await store.resume('a');
    await store.startSession({ cwd: 'C:/work/beta', profileId: 'claude' });
    expect(api.callsTo('ptySpawn')).toHaveLength(2);
    expect(api.callsTo('chatOpen')).toEqual([]);
  });

  it.each([
    ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'],
    ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'],
    ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15'],
  ])('enables chats on %s user agents (O18)', async (_, userAgent) => {
    const prev = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
    try {
      const api = fakeApi({ sessions: [summary({ id: 'a' })] });
      api.chatsListImpl = async () => [{ channelId: 'c1', sessionId: 'a', status: 'idle', profileId: 'claude' }];
      const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
      stores.push(store);
      await store.start();
      await settle();
      expect(store.showsChat('s:a')).toBe(true);
      expect(store.chatFor('a')?.channelId).toBe('c1');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: prev });
    }
  });

  it('a chat-hosted session counts as hosted here', async () => {
    const { store, api, poll } = await chatWorld({ sessions: [summary({ id: 'a' }), summary({ id: 'b', title: 'B' })] });
    store.openSession('b');
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    // What the backend reports of the chat's own process.
    api.live = [liveSession({ sessionId: 'a', status: 'idle', hostKind: 'chat', ptyId: null })];
    await poll();
    expect(store.hostOf('a')).toEqual({ kind: 'chat', id: 'id-1', alive: true });
    expect(store.hostedIds.has('a')).toBe(true);
    expect(store.runningElsewhere('a')).toBe(false);
    expect(store.standing('a').here).toBe(true);
    expect(store.standing('a').elsewhere).toBe(false);
    expect(store.folderOfTab('s:a')).toBe('C:/work/alpha');

    // Next goes to it while it waits, and Return comes back.
    store.selectTab('s:b');
    api.emitChat('id-1', 1, permission('r1'));
    await settle();
    expect(store.next?.key).toBe('s:a');
    expect(store.goNext()).toBe(true);
    expect(store.selectedTab).toBe('s:a');
    expect(store.goReturn()).toBe(true);
    expect(store.selectedTab).toBe('s:b');
  });

  it('once its channel has closed, the next send asks when the session runs elsewhere now', async () => {
    const { store, api, poll } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    const channel = store.chatFor('a')!;
    api.emitChat('id-1', 1, { type: 'closed', reason: 'idle' });
    await settle();
    expect(channel.closed).toBe(true);
    api.live = [liveSession({ sessionId: 'a', status: 'idle' })];
    await poll();
    expect(store.hostOf('a')).toEqual({ kind: 'chat', id: 'id-1', alive: false });
    expect(store.runningElsewhere('a')).toBe(true);
    // The tab keeps its conversation and composer.
    expect(store.showsChat('s:a')).toBe(true);
    expect(store.chatFor('a')).toBe(channel);

    const declined = store.sendFromChat('a', 'more');
    await settle();
    expect(store.resumePrompt?.sessionId).toBe('a');
    store.resumePrompt!.answer(false);
    await expect(declined).rejects.toThrow(/another window/);
    expect(api.callsTo('chatSend')).toHaveLength(1);

    const agreed = store.sendFromChat('a', 'more');
    await settle();
    store.resumePrompt!.answer(true);
    await agreed;
    expect(api.callsTo('chatSend').map(([, , text]) => text)).toEqual(['hi', 'more']);
    expect(api.callsTo('chatOpen')).toHaveLength(1);
    expect(channel.closed).toBe(false);
  });

  it('sessionChanged moves the chat tab to the new session id', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', '/clear');
    const channel = store.chatFor('a');
    api.emitChat('id-1', 1, { type: 'sessionChanged', sessionId: 'c' });
    await settle();
    expect(store.tabs).toEqual(['s:c']);
    expect(store.chatFor('c')).toBe(channel);
    expect(store.chatFor('a')).toBeNull();
    expect(store.showsChat('s:c')).toBe(true);
  });

  it('the Changes open beside a chat go with it to the new session, and those of another tab stay', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', '/clear');
    await store.openChanges('s:a');
    const opened = store.changes!;
    expect(opened.key).toBe('s:a');
    api.emitChat('id-1', 1, { type: 'sessionChanged', sessionId: 'c' });
    await settle();
    expect(store.changes).toEqual({ ...opened, key: 's:c' });
    // Another chat's /clear is nothing to them: they are not even read again.
    const other = { ...opened, key: 's:other' };
    store.changes = other;
    api.emitChat('id-1', 2, { type: 'sessionChanged', sessionId: 'd' });
    await settle();
    expect(store.changes).toBe(other);
  });

  it('the session a chat left with /clear does not seem to run elsewhere for having just been written', async () => {
    const { store, api, poll } = await chatWorld({ sessions: [summary({ id: 'a', fileMtimeMs: T0 - 1000, lastActivityMs: T0 - 1000 })] });
    store.openSession('a');
    await store.sendFromChat('a', '/clear');
    expect(store.runningElsewhere('a')).toBe(false);
    api.emitChat('id-1', 1, { type: 'sessionChanged', sessionId: 'c' });
    await settle();
    await poll();
    expect(store.runningElsewhere('a')).toBe(false);
    expect(store.standing('a').elsewhere).toBe(false);
  });

  it('stop() detaches active chat channels without closing them on the backend', async () => {
    const { store, api } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    const channel = store.chatFor('a')!;
    store.stop();
    expect(api.callsTo('chatClose')).toEqual([]);
    api.emitChat('id-1', 1, { type: 'task', task: 'after-stop' });
    api.emitChat('id-1', 2, { type: 'status', status: 'running', mode: 'auto' });
    expect(channel.tasks).toEqual([]);
    expect(channel.status).toBe('idle');
  });

  it('follows status and sessionChanged via O(1) channel index even after /clear', async () => {
    const { store, api, clock } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    // Partial events are ignored by store's #onChat without mutating statusSinceMs or tabs.
    api.emitChat('id-1', 1, { type: 'partial', messageId: 'm1', blockIndex: 0, text: 'tok' });
    clock.advance(5000);
    api.emitChat('id-1', 2, { type: 'sessionChanged', sessionId: 'c' });
    await settle();
    expect(store.tabs).toEqual(['s:c']);
    // Status event after sessionChanged resolves via the updated channel index.
    api.emitChat('id-1', 3, { type: 'status', status: 'running', mode: 'auto' });
    await settle();
    expect(store.standing('c').status).toBe('working');
  });

  it('keeps an idle chat session in running while a background subagent works, unless an approval or question waits (O20)', async () => {
    const { store, api, clock, poll } = await chatWorld();
    store.openSession('a');
    await store.sendFromChat('a', 'hi');
    // Transcript records the turn's activity after the chat opened so idle becomes Waiting on you.
    clock.advance(1000);
    api.sessions = [summary({ id: 'a', lastActivityMs: clock.now(), fileMtimeMs: clock.now() })];
    await poll();

    // Main turn is idle, with 1 background subagent running.
    api.emitChat('id-1', 1, { type: 'status', status: 'idle', mode: 'auto' });
    api.emitChat('id-1', 2, {
      type: 'task',
      task: { subtype: 'task_started', task_id: 'sub-1', description: 'Audit module', task_type: 'local_agent' },
    });
    await settle();

    expect(store.standing('a')).toMatchObject({ status: 'working', section: 'running', reason: '1 subagent running' });
    expect(store.sections.running.map((s) => s.id)).toContain('a');
    expect(store.sections.waiting.map((s) => s.id)).not.toContain('a');

    // Explicit approval or question still moves the session to waiting even with the subagent active.
    api.emitChat('id-1', 3, permission('p1', 'permission'));
    await settle();
    expect(store.standing('a')).toMatchObject({ status: 'waiting', section: 'waiting', need: 'approval' });

    api.emitChat('id-1', 4, { type: 'withdrawn', requestId: 'p1', why: 'aborted' });
    api.emitChat('id-1', 5, permission('q1', 'question'));
    await settle();
    expect(store.standing('a')).toMatchObject({ status: 'waiting', section: 'waiting', need: 'question' });

    // Once the question clears, the active subagent keeps it in running again.
    api.emitChat('id-1', 6, { type: 'withdrawn', requestId: 'q1', why: 'aborted' });
    await settle();
    expect(store.standing('a')).toMatchObject({ status: 'working', section: 'running', reason: '1 subagent running' });

    // Completing the subagent returns the session to waiting for the operator's turn.
    api.emitChat('id-1', 7, {
      type: 'task',
      task: { subtype: 'task_notification', task_id: 'sub-1', status: 'completed', summary: 'Done' },
    });
    await settle();
    expect(store.standing('a').status).toBe('waiting');
    expect(store.sections.running.map((s) => s.id)).not.toContain('a');
    expect(store.sections.waiting.map((s) => s.id)).toContain('a');
  });
});
