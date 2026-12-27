import { describe, expect, it, vi } from 'vitest';
import { briefOfLane, DailyBriefStore, folderOfLane, LAUNCH_ALL_CAP, WINDOW_KEEP_MS, type BriefSessionHost } from './store.svelte';
import type { LaunchProfile } from '../sessions/types';
import { rowsOf } from '../usage/logic';
import type { PlanWindow } from '../usage/types';
import type {
  DailyBriefApi,
  DailyBriefLocal,
  DailyBriefRemote,
  SpinoffDecisionCard,
} from './types';

function makeHost(overrides: Partial<BriefSessionHost> = {}): BriefSessionHost {
  return {
    workspaces: [
      { path: 'C:/work/alpha', name: 'alpha', pinned: true, hidden: false },
      { path: 'C:/work/beta', name: 'beta', pinned: true, hidden: false },
      { path: 'C:/work/hidden', name: 'hidden', pinned: true, hidden: true },
    ],
    handoffFolders: ['C:/work/alpha', 'C:/work/alpha-wt/lane1', 'C:/work/beta'],
    resumable: [
      {
        id: 'owner/alpha|spinoff-a.md',
        folder: 'C:/work/alpha',
        file: 'docs/handoffs/spinoff-a.md',
        status: 'open',
        goal: 'Fix watcher',
        session: null,
        claimedBy: null,
        repo: 'owner/alpha',
        branch: 'main',
        updated: '2026-12-12',
        mtimeMs: 1_800_000_000_000,
      },
    ],
    profiles: [
      {
        id: 'antigravity',
        label: 'Antigravity (Neon)',
        program: 'agy',
        newArgs: [],
        resumeArgs: null,
        source: 'antigravity',
      },
    ],
    selectedTab: 'session:s1',
    config: { defaultProfileId: 'antigravity' },
    pickUp: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeCard(overrides: Partial<SpinoffDecisionCard> = {}): SpinoffDecisionCard {
  return {
    handoffId: 'owner/alpha|spinoff-a.md',
    folder: 'C:/work/alpha',
    file: 'docs/handoffs/spinoff-a.md',
    repo: 'owner/alpha',
    branch: 'main',
    goal: 'Fix watcher race',
    status: 'open',
    claimedBy: null,
    kind: 'spinoff',
    queue: 'overnight',
    updated: '2026-12-12',
    mtimeMs: 1_800_000_000_000,
    questions: [
      {
        id: 'q1',
        label: 'Retry cap',
        prompt: 'Max retries?',
        recommended: '3',
        recordedAnswer: null,
      },
    ],
    unansweredCount: 1,
    ...overrides,
  };
}

function makeLocal(overrides: Partial<DailyBriefLocal> = {}): DailyBriefLocal {
  return {
    generatedAtMs: 1_800_000_000_000,
    windowStartMs: 1_799_913_600_000,
    lastViewedMs: 1_799_913_600_000,
    overnightRuns: [
      {
        runId: 'run-1',
        startedAtMs: 1_799_950_000_000,
        finishedAtMs: 1_799_960_000_000,
        usagePct: 6.2,
        budgetPct: 11.4,
        source: 'json',
        lanes: [
          {
            laneId: 'l1',
            repo: 'owner/alpha',
            folder: 'C:/work/alpha',
            branch: 'feat/x',
            pr: 201,
            prUrl: null,
            outcome: 'completed',
            summary: 'Shipped caching',
            checks: 'CI ✓',
            blocker: null,
            briefFile: null,
            provisionalDecisions: [
              {
                id: 'prov-1',
                runId: 'run-1',
                repo: 'owner/alpha',
                folder: 'C:/work/alpha',
                pr: 201,
                summary: 'Placed toggle in Sessions tab',
                rationale: '1-line move',
                category: 'ux',
                undo: 'cheap',
                acknowledged: false,
              },
            ],
          },
          {
            laneId: 'l2',
            repo: 'owner/beta',
            folder: 'C:/work/beta',
            branch: 'feat/y',
            pr: null,
            prUrl: null,
            outcome: 'parked',
            summary: 'Needs API scope ruling',
            checks: null,
            blocker: 'Waiting on owner security gate',
            briefFile: null,
            provisionalDecisions: [],
          },
        ],
      },
    ],
    projects: [
      {
        repoKey: 'owner/alpha',
        name: 'alpha',
        folder: 'C:/work/alpha',
        branch: 'main',
        commits: [{ hash: 'abc1234', subject: 'feat: brief', timestampMs: 1_799_990_000_000 }],
        workGraph: { readyCount: 1, doingCount: 0, openGateCount: 0, topReady: [{ id: 'O24', title: 'Daily Brief' }] },
        openSpinoffCount: 1,
        active: true,
      },
      {
        repoKey: 'owner/beta',
        name: 'beta',
        folder: 'C:/work/beta',
        branch: 'main',
        commits: [],
        workGraph: { readyCount: 2, doingCount: 0, openGateCount: 0, topReady: [] },
        openSpinoffCount: 0,
        active: false,
      },
    ],
    spinoffs: [makeCard()],
    ...overrides,
  };
}

describe('DailyBriefStore', () => {
  it('renders local data immediately while async remote enrichment is still pending, and refreshes with preserved window', async () => {
    let resolveRemote!: (r: DailyBriefRemote) => void;
    const remotePromise = new Promise<DailyBriefRemote>((r) => (resolveRemote = r));
    const localMock = vi.fn().mockResolvedValue(makeLocal());
    const api: DailyBriefApi = {
      local: localMock,
      remote: vi.fn().mockReturnValue(remotePromise),
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed: vi.fn(),
    };

    const host = makeHost();
    const store = new DailyBriefStore(api, () => 1_800_000_000_000);

    // Passive cold-start count before load uses store.resumable (zero subprocesses)
    expect(store.attentionCount(host)).toBe(1);

    await store.load(host);
    // Local resolved immediately while remote is still in flight
    expect(store.local).not.toBeNull();
    expect(store.loadingLocal).toBe(false);
    expect(store.loadingRemote).toBe(true);
    expect(store.activeProjects.map((p) => p.name)).toEqual(['alpha']);
    expect(store.quietProjects.map((p) => p.name)).toEqual(['beta']);
    // Exact attention count after load: 1 unanswered card + 1 unseen parked run
    expect(store.attentionCount(host)).toBe(2);

    // Passes separate projectFolders (pinned non-hidden) and handoffFolders (all worktrees)
    expect(localMock).toHaveBeenCalledWith(
      ['C:/work/alpha', 'C:/work/beta'],
      ['C:/work/alpha', 'C:/work/alpha-wt/lane1', 'C:/work/beta'],
      null,
    );

    // Remote resolves and upgrades beta from quiet -> active because it has an open PR
    resolveRemote({
      status: 'ok',
      repos: [
        {
          repoKey: 'owner/beta',
          folder: 'C:/work/beta',
          prs: [{ number: 12, title: 'WIP', url: 'https://example.com/12', isDraft: false, checksState: 'failing' }],
          error: null,
        },
      ],
    });
    await remotePromise;
    await Promise.resolve();
    expect(store.loadingRemote).toBe(false);
    expect(store.activeProjects.map((p) => p.name)).toEqual(['alpha', 'beta']);
    expect(store.quietProjects).toHaveLength(0);

    // Refresh preserves activeWindowStartMs instead of advancing to now
    await store.refresh(host);
    expect(localMock).toHaveBeenLastCalledWith(
      ['C:/work/alpha', 'C:/work/beta'],
      ['C:/work/alpha', 'C:/work/alpha-wt/lane1', 'C:/work/beta'],
      1_799_913_600_000,
    );
  });

  it('never silently pre-commits recommended defaults and Launch all ready strictly launches disk-ready cards up to cap 4', async () => {
    const cards: SpinoffDecisionCard[] = [
      // Card 0 has open question with Rec — must NOT be launched by Launch all ready
      makeCard({ handoffId: 'owner/alpha|needs-q.md', unansweredCount: 1 }),
      // 5 disk-ready cards — only first 4 (LAUNCH_ALL_CAP) should launch
      ...Array.from({ length: 5 }, (_, i) =>
        makeCard({
          handoffId: `owner/alpha|ready-${i + 1}.md`,
          file: `docs/handoffs/ready-${i + 1}.md`,
          goal: `Ready task ${i + 1}`,
          questions: [],
          unansweredCount: 0,
        }),
      ),
    ];
    const recordDecisions = vi.fn();
    const api: DailyBriefApi = {
      local: vi.fn().mockResolvedValue(makeLocal({ spinoffs: cards })),
      remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
      recordDecisions,
      ackProvisional: vi.fn(),
      markViewed: vi.fn(),
    };
    const host = makeHost();
    const store = new DailyBriefStore(api);
    await store.load(host);

    // Recommended default is NOT pre-filled into draft answers
    expect(store.answerOf(cards[0], cards[0].questions[0])).toBe('');
    expect(store.diskReadyCards).toHaveLength(5);

    const res = await store.launchAllReady(host, 'antigravity');
    expect(res).toEqual({ launched: LAUNCH_ALL_CAP, failed: 0 });
    expect(recordDecisions).not.toHaveBeenCalled();
    expect(host.pickUp).toHaveBeenCalledTimes(LAUNCH_ALL_CAP);
    expect(host.pickUp).not.toHaveBeenCalledWith('owner/alpha|needs-q.md', expect.anything());
  });

  describe('the usage budget of Launch all ready', () => {
    const claude: LaunchProfile = { id: 'claude', label: 'Claude Code', program: 'claude', newArgs: [], resumeArgs: null, source: 'claude-code' };
    const windowAt = (utilization: number, kind: PlanWindow['kind'] = 'fiveHour'): PlanWindow => ({
      kind, label: null, utilization, utilizationPrecise: null, resetsAtMs: null,
    });
    const usageAt = (windows: PlanWindow[], { running = true, rejected = [] as string[] } = {}) => ({
      running,
      rows: rowsOf(windows, { nowMs: 0, rejected: new Set(rejected), burn: new Map() }),
    });
    const spent = usageAt([windowAt(100), windowAt(40, 'sevenDay')]);
    const cloudSwitches = [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    ];

    async function readyStore(profile: LaunchProfile) {
      const card = (n: number) =>
        makeCard({ handoffId: `owner/alpha|ready-${n}.md`, file: `docs/handoffs/ready-${n}.md`, questions: [], unansweredCount: 0 });
      const host = makeHost({ profiles: [profile], config: { defaultProfileId: profile.id } });
      const store = new DailyBriefStore({
        local: vi.fn().mockResolvedValue(makeLocal({ spinoffs: [card(1), card(2)] })),
        remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
        recordDecisions: vi.fn(),
        ackProvisional: vi.fn(),
        markViewed: vi.fn(),
      });
      await store.load(host);
      return { store, host };
    }

    it('starts nothing on a Claude plan with a window at its limit, or one that refuses requests', async () => {
      for (const usage of [spent, usageAt([windowAt(60)], { rejected: ['fiveHour'] })]) {
        const { store, host } = await readyStore(claude);
        // With the profile named, and with the one `pickUp` falls back on.
        for (const id of ['claude', undefined, 'gone']) {
          expect(await store.launchAllReady(host, id, usage)).toEqual({
            launched: 0, failed: 0, held: 'Claude plan 5-hour: limit reached',
          });
        }
        expect(host.pickUp).not.toHaveBeenCalled();
        expect(store.launchingAll).toBe(false);
        // The operator can still choose to start one.
        expect(await store.applyAndLaunch(store.cardsFor(host)[0], host, 'claude')).toBe(true);
      }
    });

    it('starts them while there is budget, and while the usage is off or unknown', async () => {
      const usages = [usageAt([windowAt(99)]), usageAt([]), usageAt([windowAt(100)], { running: false })];
      for (const usage of usages) {
        const { store, host } = await readyStore(claude);
        expect(await store.launchAllReady(host, 'claude', usage)).toEqual({ launched: 2, failed: 0 });
      }
    });

    it('does not hold back what the Claude plan does not pay for', async () => {
      const others: LaunchProfile[] = [
        makeHost().profiles[0],
        { ...claude, program: 'codex', source: null },
        { ...claude, provider: 'ollama' },
        { ...claude, env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } },
        { ...claude, provider: 'anthropic-key', secretEnv: { ANTHROPIC_API_KEY: { keychain: 'k' } } },
        // By its switch alone: a cloud provider can have a login of its own, and no key saved here.
        ...cloudSwitches.map((name) => ({ ...claude, env: { [name]: '1' } })),
      ];
      for (const profile of others) {
        const { store, host } = await readyStore(profile);
        expect(await store.launchAllReady(host, profile.id, spent)).toEqual({ launched: 2, failed: 0 });
      }
    });

    it('holds back a profile whose cloud provider is switched off', async () => {
      for (const name of cloudSwitches) {
        const { store, host } = await readyStore({ ...claude, env: { [name]: '0' } });
        expect(await store.launchAllReady(host, 'claude', spent)).toEqual({
          launched: 0, failed: 0, held: 'Claude plan 5-hour: limit reached',
        });
        expect(host.pickUp).not.toHaveBeenCalled();
      }
    });

    it('reads the variables that name another provider in any case on Windows only', async () => {
      const envs: Record<string, string>[] = [{ Anthropic_Base_Url: 'https://gateway.example' }, { Claude_Code_Use_Vertex: '1' }];
      const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
      try {
        for (const env of envs) {
          userAgent.mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
          const free = await readyStore({ ...claude, env });
          expect(await free.store.launchAllReady(free.host, 'claude', spent)).toEqual({ launched: 2, failed: 0 });
          // Elsewhere it is another variable, which Claude Code does not read.
          userAgent.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)');
          const held = await readyStore({ ...claude, env });
          expect(await held.store.launchAllReady(held.host, 'claude', spent)).toEqual({
            launched: 0, failed: 0, held: 'Claude plan 5-hour: limit reached',
          });
          expect(held.host.pickUp).not.toHaveBeenCalled();
        }
      } finally {
        userAgent.mockRestore();
      }
    });

    describe('with the window of one model at its limit', () => {
      const withEnv = (env: Record<string, string>, ...newArgs: string[]): LaunchProfile => ({ ...claude, newArgs, env });
      const pinned = (...newArgs: string[]): LaunchProfile => ({ ...claude, newArgs });
      const sonnet = pinned('--model', 'claude-sonnet-5-5');
      const opus = pinned('--model', 'claude-opus-5-5');
      const usageOf = (five: number, week: number, opusWeek: number, sonnetWeek: number) =>
        usageAt([windowAt(five), windowAt(week, 'sevenDay'), windowAt(opusWeek, 'sevenDayOpus'), windowAt(sonnetWeek, 'sevenDaySonnet')]);
      const holdOf = (profile: LaunchProfile, usage: ReturnType<typeof usageAt>) =>
        new DailyBriefStore().launchAllHold(makeHost({ profiles: [profile], config: { defaultProfileId: profile.id } }), undefined, usage);
      const opusSpent = usageOf(10, 20, 100, 5);
      const sonnetSpent = usageOf(10, 20, 5, 100);
      const opusHeld = 'Claude plan Week (Opus): limit reached';
      /** Which of the two windows holds `profile` back, each when it is the only one at its limit. */
      const heldBy = (profile: LaunchProfile) =>
        Object.entries({ opus: opusSpent, sonnet: sonnetSpent }).flatMap(([model, usage]) => (holdOf(profile, usage) ? [model] : []));

      it('holds back a profile pinned to that model, and not one pinned to another', async () => {
        const free = await readyStore(sonnet);
        expect(await free.store.launchAllReady(free.host, 'claude', opusSpent)).toEqual({ launched: 2, failed: 0 });
        for (const profile of [opus, withEnv({ ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-opus-5-5' }, '--model', 'sonnet')]) {
          const held = await readyStore(profile);
          expect(await held.store.launchAllReady(held.host, 'claude', opusSpent)).toEqual({ launched: 0, failed: 0, held: opusHeld });
          expect(held.host.pickUp).not.toHaveBeenCalled();
        }

        expect(holdOf(sonnet, sonnetSpent)).toBe('Claude plan Week (Sonnet): limit reached');
        expect(holdOf(opus, sonnetSpent)).toBeNull();
      });

      it('holds back both when a window that every model uses is at its limit', () => {
        for (const profile of [sonnet, opus]) {
          expect(holdOf(profile, usageOf(100, 20, 10, 5))).toBe('Claude plan 5-hour: limit reached');
          expect(holdOf(profile, usageOf(10, 100, 10, 5))).toBe('Claude plan Week: limit reached');
        }
        // Only what holds it back is named.
        expect(holdOf(sonnet, usageOf(100, 20, 100, 5))).toBe('Claude plan 5-hour: limit reached');
      });

      it('reads the pinned model however it is written', () => {
        for (const free of [pinned('--model=sonnet[1m]'), pinned('--model', 'haiku'), { ...claude, env: { ANTHROPIC_MODEL: 'sonnet' } }]) {
          expect(holdOf(free, opusSpent)).toBeNull();
        }
        for (const held of [pinned('--model=opus'), pinned('--model', 'opusplan'), { ...claude, env: { ANTHROPIC_MODEL: 'claude-opus-5-5' } }]) {
          expect(holdOf(held, opusSpent)).toBe(opusHeld);
        }
        expect(holdOf(pinned('--model', 'opusplan'), sonnetSpent)).toBe('Claude plan Week (Sonnet): limit reached');
      });

      it('goes by the models that an alias stands for in the profile', () => {
        const [opusId, sonnetId, haikuId] = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
        const cases: [model: string, env: Record<string, string>, held: string[]][] = [
          ['sonnet', { ANTHROPIC_DEFAULT_SONNET_MODEL: opusId }, ['opus']],
          ['opus', { ANTHROPIC_DEFAULT_OPUS_MODEL: sonnetId }, ['sonnet']],
          ['fable', { ANTHROPIC_DEFAULT_FABLE_MODEL: opusId }, ['opus']],
          [' Sonnet[1M] ', { ANTHROPIC_DEFAULT_SONNET_MODEL: ' Claude-Opus-4-6[1m] ' }, ['opus']],
          // Planning is with Opus for `opusplan`, and with Sonnet for `haiku`.
          ['opusplan', {}, ['opus', 'sonnet']],
          ['opusplan', { ANTHROPIC_DEFAULT_OPUS_MODEL: sonnetId }, ['sonnet']],
          ['opusplan[1m]', { ANTHROPIC_DEFAULT_SONNET_MODEL: opusId }, ['opus']],
          ['haiku', {}, ['sonnet']],
          ['haiku', { ANTHROPIC_DEFAULT_HAIKU_MODEL: opusId }, ['opus', 'sonnet']],
          ['haiku', { ANTHROPIC_DEFAULT_SONNET_MODEL: opusId }, ['opus']],
          // A blank variable is as good as none, and that of another alias says nothing of this one.
          ['sonnet', { ANTHROPIC_DEFAULT_SONNET_MODEL: ' ' }, ['sonnet']],
          ['sonnet', { ANTHROPIC_DEFAULT_OPUS_MODEL: haikuId }, ['sonnet']],
          // It names a model of a family that is not known: that may be any.
          ['sonnet', { ANTHROPIC_DEFAULT_SONNET_MODEL: 'my-deployment' }, ['opus', 'sonnet']],
          ['opusplan', { ANTHROPIC_DEFAULT_OPUS_MODEL: 'my-deployment' }, ['opus', 'sonnet']],
          // An id is no alias: it is the model itself.
          [sonnetId, { ANTHROPIC_DEFAULT_SONNET_MODEL: opusId }, ['sonnet']],
          [haikuId, { ANTHROPIC_DEFAULT_SONNET_MODEL: opusId }, []],
        ];
        for (const [model, env, held] of cases) {
          for (const profile of [withEnv(env, '--model', model), withEnv({ ...env, ANTHROPIC_MODEL: model })]) {
            expect(heldBy(profile), JSON.stringify([profile.newArgs, profile.env])).toEqual(held);
          }
        }
      });

      it('reads the variable of an alias in any case on Windows only', () => {
        const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
        try {
          const mixed = withEnv({ Anthropic_Default_Sonnet_Model: 'claude-opus-5-5' }, '--model', 'sonnet');
          const differ = ['claude-sonnet-5-5', ''].map((upper) =>
            withEnv({ ANTHROPIC_DEFAULT_SONNET_MODEL: upper, Anthropic_Default_Sonnet_Model: 'claude-opus-5-5' }, '--model', 'sonnet'),
          );
          userAgent.mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
          expect(heldBy(mixed)).toEqual(['opus']);
          // Either copy may be the one the agent gets.
          for (const profile of differ) expect(heldBy(profile)).toEqual(['opus', 'sonnet']);
          // Elsewhere it is another variable, which Claude Code does not read.
          userAgent.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)');
          for (const profile of [mixed, ...differ]) expect(heldBy(profile)).toEqual(['sonnet']);
        } finally {
          userAgent.mockRestore();
        }
      });

      it('reads the model variable in any case on Windows', () => {
        const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
        try {
          userAgent.mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
          expect(holdOf(withEnv({ Anthropic_Model: 'sonnet' }), opusSpent)).toBeNull();
          expect(holdOf(withEnv({ Anthropic_Model: 'opus' }), opusSpent)).toBe(opusHeld);
          // Either copy may be the one the agent gets.
          expect(holdOf(withEnv({ ANTHROPIC_MODEL: 'sonnet', Anthropic_Model: 'opus' }), opusSpent)).toBe(opusHeld);
          // Elsewhere it is another variable, which Claude Code does not read.
          userAgent.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)');
          expect(holdOf(withEnv({ Anthropic_Model: 'sonnet' }), opusSpent)).toBe(opusHeld);
        } finally {
          userAgent.mockRestore();
        }
      });

      it('holds back a profile whose model is not known: it may be that one', () => {
        // `best` is Opus or Fable, by the version of Claude Code.
        for (const unknown of [claude, pinned('--model', 'default'), pinned('--model', 'best'), pinned('--model', 'my-alias')]) {
          expect(holdOf(unknown, opusSpent)).toBe(opusHeld);
        }
      });

      it('goes by the name the server gives a window', () => {
        const named = (label: string) => usageAt([{ ...windowAt(100, 'model'), label }]);
        expect(holdOf(pinned('--model', 'fable'), named('Fable'))).toBe('Claude plan Week (Fable): limit reached');
        expect(holdOf(opus, named('Claude Opus 5.5'))).toBe('Claude plan Week (Claude Opus 5.5): limit reached');
        for (const label of ['Fable', 'Claude Opus 5.5', 'Other']) expect(holdOf(sonnet, named(label))).toBeNull();
        const toFable = withEnv({ ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-fable-5-2' }, '--model', 'sonnet');
        expect(holdOf(toFable, named('Fable'))).toBe('Claude plan Week (Fable): limit reached');
      });
    });

    it('stops between two cards when the budget runs out', async () => {
      const { store, host } = await readyStore(claude);
      const usage = usageAt([windowAt(99)]);
      vi.mocked(host.pickUp).mockImplementation(async () => {
        usage.rows = spent.rows;
      });
      expect(await store.launchAllReady(host, 'claude', usage)).toEqual({
        launched: 1, failed: 0, held: 'Claude plan 5-hour: limit reached',
      });
      expect(store.diskReadyCardsFor(host)).toHaveLength(1);
      expect(store.launchingAll).toBe(false);
    });
  });

  it('saves explicit answers before Apply & Launch and clears acknowledged provisionals', async () => {
    const card = makeCard();
    const recordDecisions = vi.fn().mockResolvedValue({
      updated: '2026-12-12',
      recordedCount: 1,
      unansweredCount: 0,
    });
    const ackProvisional = vi.fn().mockResolvedValue(undefined);
    const markViewed = vi.fn().mockResolvedValue(undefined);
    const api: DailyBriefApi = {
      local: vi.fn().mockResolvedValue(makeLocal({ spinoffs: [card] })),
      remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
      recordDecisions,
      ackProvisional,
      markViewed,
    };
    const host = makeHost();
    const store = new DailyBriefStore(api, () => 1_800_000_000_000);
    await store.load(host);

    // Apply & Launch blocked until questions answered
    expect(await store.applyAndLaunch(card, host, 'antigravity')).toBe(false);
    expect(host.pickUp).not.toHaveBeenCalled();

    // Fill recommended explicitly, then Apply & Launch
    store.fillRecommended(card);
    expect(store.answerOf(card, card.questions[0])).toBe('3');
    expect(await store.applyAndLaunch(card, host, 'antigravity')).toBe(true);
    expect(recordDecisions).toHaveBeenCalledWith({
      folder: 'C:/work/alpha',
      file: 'docs/handoffs/spinoff-a.md',
      answers: [{ label: 'Retry cap', prompt: 'Max retries?', answer: '3' }],
      expectedMtimeMs: 1_800_000_000_000,
    });
    expect(host.pickUp).toHaveBeenCalledWith('owner/alpha|spinoff-a.md', {
      profileId: 'antigravity',
      afterTab: 'session:s1',
    });

    // Provisional ack clears unackedProvisionals
    expect(store.unackedProvisionals).toHaveLength(1);
    await store.ackProvisional('run-1', 'prov-1');
    expect(store.unackedProvisionals).toHaveLength(0);

    // Mark viewed advances lastViewedMs and clears unseen blocker from attentionCount
    await store.markViewed();
    expect(markViewed).toHaveBeenCalledWith(1_800_000_000_000);
    expect(store.attentionCount(host)).toBe(0);
  });

  it('shows externally saved disk answers on refresh, clears loadingRemote on failed local, and reconciles already-active resumable briefs', async () => {
    const initialCard = makeCard({
      handoffId: 'owner/alpha:spinoff-a.md',
      questions: [
        { id: 'q1', label: 'Retry cap', prompt: 'Max retries?', recommended: '3', recordedAnswer: null },
      ],
      unansweredCount: 1,
    });
    const externallyAnsweredCard = makeCard({
      handoffId: 'owner/alpha:spinoff-a.md',
      questions: [
        { id: 'q1', label: 'Retry cap', prompt: 'Max retries?', recommended: '3', recordedAnswer: '5 from editor' },
      ],
      unansweredCount: 0,
    });

    const neverResolvingRemote = new Promise<DailyBriefRemote>(() => {});
    const localMock = vi
      .fn()
      .mockResolvedValueOnce(makeLocal({ spinoffs: [initialCard] }))
      .mockResolvedValueOnce(makeLocal({ spinoffs: [externallyAnsweredCard] }))
      .mockRejectedValueOnce(new Error('disk offline'));

    const api: DailyBriefApi = {
      local: localMock,
      remote: vi.fn().mockReturnValue(neverResolvingRemote),
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed: vi.fn(),
    };
    const refreshHandoffs = vi.fn();
    const host = makeHost({
      refreshHandoffs,
      resumable: [
        {
          id: 'owner/alpha:spinoff-a.md',
          folder: 'C:/work/alpha',
          file: 'docs/handoffs/spinoff-a.md',
          status: 'active',
          goal: 'Fix watcher',
          session: null,
          claimedBy: 'sess-9',
          repo: 'owner/alpha',
          branch: 'main',
          updated: '2026-12-12',
          mtimeMs: 1_800_000_000_000,
        },
      ],
    });
    const store = new DailyBriefStore(api, () => 1_800_000_000_000);

    await store.load(host);
    expect(store.loadingRemote).toBe(true);
    // Already-active brief in host.resumable is excluded from attentionCount and Launch all ready
    expect(store.cardsFor(host)[0].status).toBe('active');
    expect(store.diskReadyCardsFor(host)).toHaveLength(0);
    // Only the 1 unseen parked overnight run counts (the already-active spinoff is excluded)
    expect(store.attentionCount(host)).toBe(1);

    // Refresh loads externally saved answer from disk — must NOT be masked by an empty draft
    await store.refresh(host);
    expect(store.answerOf(externallyAnsweredCard, externallyAnsweredCard.questions[0])).toBe('5 from editor');
    expect(store.diskReadyCardsFor(host)).toHaveLength(0);
    expect(await store.launchAllReady(host, 'antigravity')).toEqual({ launched: 0, failed: 0 });

    // Superseded remote + failed local clears loadingRemote so "Checking PRs…" never sticks
    await store.refresh(host);
    expect(store.error).toContain('disk offline');
    expect(store.loadingRemote).toBe(false);
  });

  it('keeps the window all morning, and counts it anew the next workday from what the last digest had shown', async () => {
    const HOUR = 60 * 60 * 1000;
    let now = 1_800_000_000_000;
    const windowStart = now - 14 * HOUR;
    const local = vi.fn<DailyBriefApi['local']>(async (_projects, _handoffs, sinceMs) =>
      makeLocal({ generatedAtMs: now, windowStartMs: sinceMs ?? windowStart }),
    );
    const markViewed = vi.fn<DailyBriefApi['markViewed']>().mockResolvedValue(undefined);
    const api: DailyBriefApi = {
      local,
      remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed,
    };
    const host = makeHost();
    // One store for days: the app stays open, in the tray, while overnight work runs.
    const store = new DailyBriefStore(api, () => now);
    const open = () => store.load(host, { preserveWindow: true });
    const askedSince = () => local.mock.lastCall![2];

    await open();
    expect(askedSince()).toBeNull();

    now += WINDOW_KEEP_MS - 1;
    await open();
    expect(askedSince()).toBe(windowStart);

    // It is on screen for an hour before the operator leaves: what happens in that hour was not shown.
    now += HOUR;
    await store.markViewed();
    expect(markViewed).toHaveBeenLastCalledWith(now - HOUR);

    // The next morning "since last visit" is asked of the backend again, which knows when that was.
    now += 16 * HOUR;
    await open();
    expect(askedSince()).toBeNull();

    // A preset of hours moves along as well, but not within a morning.
    await store.setWindowPreset('24h', host);
    const chosenAt = now;
    now += HOUR;
    await store.refresh(host);
    expect(askedSince()).toBe(chosenAt - 24 * HOUR);
    now += 24 * HOUR;
    await store.refresh(host);
    expect(askedSince()).toBe(now - 24 * HOUR);
  });

  it('keeps a 7-day window whole all morning, though it is longer than 7 days by then', async () => {
    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;
    let now = 1_800_000_000_000;
    const api: DailyBriefApi = {
      // Cuts a window off where the backend does: `MAX_WINDOW_MS` in daily_brief.rs.
      local: async (_projects, _handoffs, sinceMs) =>
        makeLocal({ generatedAtMs: now, windowStartMs: Math.max(sinceMs ?? now - DAY, now - 8 * DAY) }),
      remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed: vi.fn(),
    };
    const host = makeHost();
    const store = new DailyBriefStore(api, () => now);

    await store.setWindowPreset('7d', host);
    const start = now - 7 * DAY;
    expect(store.local?.windowStartMs).toBe(start);

    now += HOUR;
    await store.refresh(host);
    expect(store.local?.windowStartMs).toBe(start);

    now += WINDOW_KEEP_MS - HOUR - 1;
    await store.refresh(host);
    expect(store.local?.windowStartMs).toBe(start);

    now += 1;
    await store.refresh(host);
    expect(store.local?.windowStartMs).toBe(now - 7 * DAY);
  });
});

describe('briefOfLane', () => {
  const lane = { repo: 'Owner/Alpha', folder: 'C:\\work\\alpha-wt\\lane1\\', briefFile: 'docs\\handoffs\\spinoff-a.md' };
  const own = makeCard({ folder: 'c:/work/alpha-wt/lane1' });
  const newerCopy = makeCard({ folder: 'C:/work/alpha' });
  const sameNameElsewhere = makeCard({ handoffId: 'owner/beta|spinoff-a.md', repo: 'owner/beta', folder: 'C:/work/beta' });

  it('is the one in the folder of the lane, before one of that name anywhere else', () => {
    expect(briefOfLane(lane, [sameNameElsewhere, newerCopy, own])).toBe(own);
  });

  it('is the copy that the scan kept, when that is in another worktree of the repo', () => {
    expect(briefOfLane(lane, [sameNameElsewhere, newerCopy])).toBe(newerCopy);
    expect(briefOfLane({ ...lane, folder: null }, [sameNameElsewhere, newerCopy])).toBe(newerCopy);
  });

  it('is none when the lane left none, or it is no longer open: never that of another repo', () => {
    expect(briefOfLane({ ...lane, briefFile: null }, [own])).toBeNull();
    expect(briefOfLane(lane, [sameNameElsewhere])).toBeNull();
    expect(briefOfLane(lane, [makeCard({ folder: 'C:/work/alpha-wt/lane1', file: 'docs/handoffs/spinoff-b.md' })])).toBeNull();
  });

  // Two repos, one folder: a worktree's folder can go to another repo after the run.
  const sameNameSameFolder = makeCard({ handoffId: 'owner/beta|spinoff-a.md', repo: 'owner/beta', folder: own.folder });

  it('is not that of another repo in the same folder either', () => {
    expect(briefOfLane(lane, [sameNameSameFolder])).toBeNull();
    expect(briefOfLane(lane, [sameNameSameFolder, newerCopy])).toBe(newerCopy);
  });

  it('may have its repo without the owner, but only in the folder of the lane: other repos can have that name', () => {
    const byName = { ...lane, repo: 'Alpha' };
    const namesake = makeCard({ handoffId: 'other/alpha|spinoff-a.md', repo: 'other/alpha', folder: 'D:/clones/alpha' });
    expect(briefOfLane(byName, [namesake, own])).toBe(own);
    expect(briefOfLane(byName, [namesake])).toBeNull();
    expect(briefOfLane(byName, [sameNameSameFolder])).toBeNull();

    const ownByName = { ...own, repo: 'alpha' };
    expect(briefOfLane(lane, [namesake, ownByName])).toBe(ownByName);
  });

  it('is not that of a repo in another folder that has the same name, when neither name has an owner', () => {
    const bare = { ...lane, repo: 'alpha', folder: 'C:/work/alpha' };
    const namesake = makeCard({ handoffId: 'alpha|spinoff-a.md', repo: 'alpha', folder: 'D:/other/alpha' });
    expect(briefOfLane(bare, [namesake])).toBeNull();
    expect(briefOfLane({ ...bare, folder: null }, [namesake])).toBeNull();

    const inItsFolder = { ...namesake, folder: 'C:/work/alpha' };
    expect(briefOfLane(bare, [namesake, inItsFolder])).toBe(inItsFolder);
  });
});

describe('folderOfLane', () => {
  const { projects } = makeLocal();

  it('is its own, or else that of the workspace of its repo', () => {
    expect(folderOfLane({ repo: 'owner/beta', folder: 'C:/work/beta-wt/lane1' }, projects)).toBe('C:/work/beta-wt/lane1');
    expect(folderOfLane({ repo: 'Owner/Beta', folder: null }, projects)).toBe('C:/work/beta');
  });

  it('is none when no workspace is known to be of its repo: a name without the owner does not say so', () => {
    expect(folderOfLane({ repo: 'owner/gamma', folder: null }, projects)).toBeNull();
    expect(folderOfLane({ repo: 'other/beta', folder: null }, projects)).toBeNull();
    expect(folderOfLane({ repo: 'beta', folder: null }, projects)).toBeNull();
    expect(folderOfLane({ repo: 'beta', folder: null }, [{ ...projects[1], repoKey: 'beta' }])).toBeNull();
  });

  // The run was in this folder when it was a worktree of alpha. The scan now finds beta in it.
  const betaFolder = 'c:\\work\\Beta\\';
  const reassigned = { repo: 'owner/alpha', folder: betaFolder };

  it('is the workspace of its repo when its own folder has gone to another repo', () => {
    expect(folderOfLane(reassigned, projects)).toBe('C:/work/alpha');
  });

  it('is none when its own folder has gone to another repo and its repo has no workspace', () => {
    expect(folderOfLane(reassigned, [projects[1]])).toBeNull();
    expect(folderOfLane({ ...reassigned, repo: 'other/beta' }, projects)).toBeNull();
    expect(folderOfLane({ ...reassigned, repo: 'alpha' }, projects)).toBeNull();
  });

  it('is still its own when the scan finds its repo there, even if a name lacks the owner', () => {
    expect(folderOfLane({ repo: 'Owner/Beta', folder: betaFolder }, projects)).toBe(betaFolder);
    expect(folderOfLane({ repo: 'beta', folder: betaFolder }, projects)).toBe(betaFolder);
    expect(folderOfLane({ repo: 'owner/beta', folder: betaFolder }, [{ ...projects[1], repoKey: 'beta' }])).toBe(betaFolder);
  });
});
