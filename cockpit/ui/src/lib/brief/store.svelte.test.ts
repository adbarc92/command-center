import { describe, expect, it, vi } from 'vitest';
import { DailyBriefStore, LAUNCH_ALL_CAP, type BriefSessionHost } from './store.svelte';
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
});
