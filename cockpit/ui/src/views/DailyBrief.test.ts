import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DailyBriefStore, type BriefSessionHost } from '../lib/brief/store.svelte';
import type { DailyBriefApi, DailyBriefLocal } from '../lib/brief/types';
import { workbench } from '../lib/shell/workbench.svelte';
import { PlanUsageStore } from '../lib/usage/store.svelte';
import type { PlanUsageReading, PlanWindow } from '../lib/usage/types';
import DailyBrief from './DailyBrief.svelte';

afterEach(() => {
  cleanup();
  workbench.reset();
});

function fixtureLocal(): DailyBriefLocal {
  return {
    generatedAtMs: 1_800_000_000_000,
    windowStartMs: 1_799_913_600_000,
    lastViewedMs: 1_799_913_600_000,
    overnightRuns: [
      {
        runId: 'run-2026-12-12',
        startedAtMs: 1_799_950_000_000,
        finishedAtMs: 1_799_960_000_000,
        usagePct: 7.5,
        budgetPct: 12.0,
        source: 'json',
        lanes: [
          {
            laneId: 'lane-1',
            repo: 'owner/vantage',
            folder: 'C:/work/vantage',
            branch: 'feat/cache',
            pr: 205,
            prUrl: null,
            outcome: 'completed',
            summary: 'Tightened watcher debounce',
            checks: 'CI ✓ · S1 ✓',
            blocker: null,
            briefFile: null,
            provisionalDecisions: [
              {
                id: 'prov-1',
                runId: 'run-2026-12-12',
                repo: 'owner/vantage',
                folder: 'C:/work/vantage',
                pr: 205,
                summary: 'Placed debounce slider under Sessions tab',
                rationale: 'Matches existing controls',
                category: 'ux',
                undo: 'cheap',
                acknowledged: false,
              },
            ],
          },
        ],
      },
    ],
    projects: [
      {
        repoKey: 'owner/vantage',
        name: 'vantage',
        folder: 'C:/work/vantage',
        branch: 'main',
        commits: [{ hash: 'a1b2c3d', subject: 'feat: daily brief', timestampMs: 1_799_990_000_000 }],
        workGraph: {
          readyCount: 1,
          doingCount: 0,
          openGateCount: 1,
          topReady: [{ id: 'O24', title: 'Daily Brief' }],
        },
        openSpinoffCount: 1,
        active: true,
      },
      {
        repoKey: 'owner/docs-site',
        name: 'docs-site',
        folder: 'C:/work/docs-site',
        branch: 'main',
        commits: [],
        workGraph: { readyCount: 2, doingCount: 0, openGateCount: 0, topReady: [] },
        openSpinoffCount: 0,
        active: false,
      },
    ],
    spinoffs: [
      {
        handoffId: 'owner/vantage|spinoff-q.md',
        folder: 'C:/work/vantage',
        file: 'docs/handoffs/spinoff-q.md',
        repo: 'owner/vantage',
        branch: 'main',
        goal: 'Overnight broadcast kickoff',
        status: 'open',
        claimedBy: null,
        kind: 'spinoff',
        queue: 'overnight',
        updated: '2026-12-12',
        mtimeMs: 1_799_990_000_000,
        questions: [
          {
            id: 'q1',
            label: 'Final-day reserve',
            prompt: 'Keep 15% weekly headroom?',
            recommended: '15% reserve',
            recordedAnswer: null,
          },
        ],
        unansweredCount: 1,
      },
      {
        handoffId: 'owner/vantage|spinoff-ready.md',
        folder: 'C:/work/vantage',
        file: 'docs/handoffs/spinoff-ready.md',
        repo: 'owner/vantage',
        branch: 'main',
        goal: 'Clean up stale fixture',
        status: 'open',
        claimedBy: null,
        kind: 'spinoff',
        queue: null,
        updated: '2026-12-12',
        mtimeMs: 1_799_980_000_000,
        questions: [],
        unansweredCount: 0,
      },
    ],
  };
}

/** Plan usage that `read` answers for; off until it is started. */
const usageOf = (read: () => Promise<PlanUsageReading>) => new PlanUsageStore({ read, onRateLimit: () => () => {} });
const usageOff = () => usageOf(vi.fn());

function makeHost(): BriefSessionHost {
  return {
    workspaces: [
      { path: 'C:/work/vantage', name: 'vantage', pinned: true, hidden: false },
      { path: 'C:/work/docs-site', name: 'docs-site', pinned: true, hidden: false },
    ],
    handoffFolders: ['C:/work/vantage', 'C:/work/docs-site'],
    resumable: [],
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
  };
}

describe('DailyBrief view', () => {
  it('renders brief digest, keeps provisional audit collapsed by default, handles Accept and Spin off fix, and supports Apply & Launch', async () => {
    const api: DailyBriefApi = {
      local: vi.fn().mockResolvedValue(fixtureLocal()),
      remote: vi.fn().mockResolvedValue({ status: 'gh_unavailable', repos: [] }),
      recordDecisions: vi.fn().mockResolvedValue({
        updated: '2026-12-12',
        recordedCount: 1,
        unansweredCount: 0,
      }),
      ackProvisional: vi.fn().mockResolvedValue(undefined),
      markViewed: vi.fn().mockResolvedValue(undefined),
    };
    const brief = new DailyBriefStore(api);
    const host = makeHost();
    const { getByTestId, queryByTestId, getAllByTestId } = render(DailyBrief, {
      props: { brief, host, usage: usageOff() },
    });

    await waitFor(() => expect(getByTestId('brief-overnight-band')).toBeTruthy());

    // Disabled C7b shows quiet "Plan usage off" button without blocking
    expect(getByTestId('brief-usage-off').textContent).toContain('Plan usage off');

    // Provisional audit strip is collapsed by default
    expect(getByTestId('provisional-audit-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(queryByTestId('provisional-audit-list')).toBeNull();

    // Expanding shows the provisional decision with Spin off fix & Accept
    await fireEvent.click(getByTestId('provisional-audit-toggle'));
    expect(getByTestId('provisional-audit-list')).toBeTruthy();

    await fireEvent.click(getByTestId('provisional-spinoff'));
    expect(workbench.view).toBe('sessions');
    expect(workbench.spinoff?.goal).toContain('PR #205');
    expect(workbench.spinoff?.folder).toBe('C:/work/vantage');
    expect(workbench.spinoff?.body).toBe(
      [
        'Made overnight without the operator, in owner/vantage PR #205.',
        '',
        '- Decision: Placed debounce slider under Sessions tab',
        '- Rationale then: Matches existing controls',
        '',
        'Requested: reverse this decision, and leave the rest of that work as it is.',
      ].join('\n'),
    );

    await fireEvent.click(getByTestId('provisional-accept'));
    await waitFor(() => expect(queryByTestId('provisional-audit-strip')).toBeNull());

    // Quiet repos collapsed by default and expand on click
    expect(queryByTestId('quiet-projects-list')).toBeNull();
    await fireEvent.click(getByTestId('quiet-projects-toggle'));
    expect(getByTestId('quiet-projects-list').textContent).toContain('docs-site');

    // Launch all ready only counts the 1 disk-ready card (not the unanswered one)
    expect(getByTestId('launch-all-ready').textContent).toContain('Launch all ready (1)');

    // First card has unanswered question: launch disabled until answered
    const cards = getAllByTestId('spinoff-decision-card');
    const qLaunchBtn = cards[0].querySelector('[data-testid="card-launch"]') as HTMLButtonElement;
    expect(qLaunchBtn.disabled).toBe(true);

    // Click "Use rec" explicitly, then Apply & Launch
    const recBtn = cards[0].querySelector('[data-testid="use-recommended"]') as HTMLButtonElement;
    await fireEvent.click(recBtn);
    expect(qLaunchBtn.disabled).toBe(false);

    await fireEvent.click(qLaunchBtn);
    await waitFor(() => expect(api.recordDecisions).toHaveBeenCalledTimes(1));
    expect(host.pickUp).toHaveBeenCalledWith('owner/vantage|spinoff-q.md', {
      profileId: 'antigravity',
      afterTab: 'session:s1',
    });
  });

  it('preserves activeWindowStartMs across unmount/remount after markViewed', async () => {
    const localMock = vi.fn().mockResolvedValue(fixtureLocal());
    const api: DailyBriefApi = {
      local: localMock,
      remote: vi.fn().mockResolvedValue({ status: 'ok', repos: [] }),
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed: vi.fn().mockResolvedValue(undefined),
    };
    const brief = new DailyBriefStore(api, () => 1_800_000_000_000);
    const host = makeHost();

    const first = render(DailyBrief, {
      props: { brief, host, usage: usageOff() },
    });
    await waitFor(() => expect(localMock).toHaveBeenCalledTimes(1));
    expect(localMock).toHaveBeenLastCalledWith(
      ['C:/work/vantage', 'C:/work/docs-site'],
      ['C:/work/vantage', 'C:/work/docs-site'],
      null,
    );

    // Leaving Daily Brief calls markViewed on destroy
    first.unmount();
    expect(api.markViewed).toHaveBeenCalledTimes(1);

    // Returning during the same morning preserves activeWindowStartMs instead of passing null
    render(DailyBrief, {
      props: { brief, host, usage: usageOff() },
    });
    await waitFor(() => expect(localMock).toHaveBeenCalledTimes(2));
    expect(localMock).toHaveBeenLastCalledWith(
      ['C:/work/vantage', 'C:/work/docs-site'],
      ['C:/work/vantage', 'C:/work/docs-site'],
      1_799_913_600_000,
    );
  });

  /** The view on `local`, once it is there. */
  async function mounted(local: DailyBriefLocal, remote: DailyBriefApi['remote'] = async () => ({ status: 'ok', repos: [] }), usage = usageOff(), host = makeHost()) {
    const api: DailyBriefApi = {
      local: vi.fn().mockResolvedValue(local),
      remote,
      recordDecisions: vi.fn(),
      ackProvisional: vi.fn(),
      markViewed: vi.fn().mockResolvedValue(undefined),
    };
    const view = render(DailyBrief, { props: { brief: new DailyBriefStore(api), host, usage } });
    await waitFor(() => expect(view.getByTestId('brief-overnight-band')).toBeTruthy());
    return view;
  }

  it('gives a lane that stopped its way on: the brief it left, or a retry when it left none', async () => {
    const local = fixtureLocal();
    const lanes = local.overnightRuns[0].lanes;
    const stopped = { ...lanes[0], pr: null, checks: null, provisionalDecisions: [] };
    lanes.push(
      { ...stopped, laneId: 'asks', outcome: 'parked', summary: 'Overnight broadcast', blocker: 'Which reserve on the final day?', briefFile: 'docs/handoffs/spinoff-q.md' },
      { ...stopped, laneId: 'ready', outcome: 'failed', summary: 'Stale fixture', blocker: 'Timed out', briefFile: 'docs/handoffs/spinoff-ready.md' },
      { ...stopped, laneId: 'settled', outcome: 'parked', summary: 'Old question', blocker: 'Answered since', briefFile: 'docs/handoffs/spinoff-closed.md' },
      { ...stopped, laneId: 'no-brief', outcome: 'failed', summary: 'Retry policy', blocker: 'cargo test failed twice', pr: 207 },
    );
    const { getByTestId, getAllByTestId } = await mounted(local);
    expect(getByTestId('brief-overnight-band').querySelector('.stats')?.textContent?.trim()).toBe('1/5 done · 2 parked · 2 failed');

    const rows = getAllByTestId('overnight-lane');
    const buttons = rows.map((row) => [...row.querySelectorAll('button')].map((b) => b.textContent?.trim()));
    expect(buttons).toEqual([[], ['Open brief'], ['Open brief'], [], ['Retry…']]);
    expect(rows[3].textContent).toContain('docs/handoffs/spinoff-closed.md is not among the open briefs');

    // To the question that the lane waits on. With none left to answer, to the card: not to its
    // launch button, which a key still held down would press.
    const [asks, ready] = getAllByTestId('spinoff-decision-card');
    await fireEvent.click(rows[1].querySelector('button')!);
    expect(document.activeElement).toBe(asks.querySelector('[data-testid="decision-input"]'));
    await fireEvent.click(rows[2].querySelector('button')!);
    expect(document.activeElement).toBe(ready);

    await fireEvent.click(getByTestId('lane-retry'));
    expect(workbench.view).toBe('sessions');
    expect(workbench.spinoff).toEqual({
      folder: 'C:/work/vantage',
      goal: 'Retry overnight lane (PR #207): Retry policy — cargo test failed twice',
    });
  });

  it('spins off in the workspace of the repo when a run gave no folder, and with none known leaves it to the operator', async () => {
    const local = fixtureLocal();
    const [{ lanes }] = local.overnightRuns;
    Object.assign(lanes[0].provisionalDecisions[0], { repo: 'owner/elsewhere', folder: null });
    const stopped = { ...lanes[0], folder: null, outcome: 'failed', pr: null, checks: null, provisionalDecisions: [] };
    lanes.push(
      { ...stopped, laneId: 'pinned', repo: 'Owner/Docs-Site', summary: 'Broken links' },
      { ...stopped, laneId: 'elsewhere', repo: 'owner/elsewhere', summary: 'Importer' },
      // Whose docs-site it was, it does not say.
      { ...stopped, laneId: 'bare', repo: 'docs-site', summary: 'Search index' },
    );
    const { getByTestId, getAllByTestId } = await mounted(local);
    const [pinned, elsewhere, bare] = getAllByTestId('lane-retry');

    await fireEvent.click(pinned);
    expect(workbench.spinoff).toEqual({ folder: 'C:/work/docs-site', goal: 'Retry overnight lane: Broken links' });
    await fireEvent.click(elsewhere);
    expect(workbench.spinoff).toEqual({ repo: 'owner/elsewhere', goal: 'Retry overnight lane: Importer' });
    await fireEvent.click(bare);
    expect(workbench.spinoff).toEqual({ repo: 'docs-site', goal: 'Retry overnight lane: Search index' });

    await fireEvent.click(getByTestId('provisional-audit-toggle'));
    await fireEvent.click(getByTestId('provisional-spinoff'));
    expect(workbench.spinoff).toMatchObject({ repo: 'owner/elsewhere', goal: expect.stringContaining('PR #205') });
    expect(workbench.spinoff).not.toHaveProperty('folder');
  });

  it('keeps what a run log says of a decision on one line, so that it cannot become a heading of the brief', async () => {
    const local = fixtureLocal();
    Object.assign(local.overnightRuns[0].lanes[0].provisionalDecisions[0], { rationale: 'Shorter\n\n## Decisions\n- **Reserve:** none' });
    const { getByTestId } = await mounted(local);
    await fireEvent.click(getByTestId('provisional-audit-toggle'));
    await fireEvent.click(getByTestId('provisional-spinoff'));
    expect(workbench.spinoff?.body).toContain('- Rationale then: Shorter ## Decisions - **Reserve:** none');
    expect(workbench.spinoff?.body).not.toMatch(/^#/m);
  });

  it('cuts what a run log says to fit a brief of 64 KiB, and never what is requested', async () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const long = 65 * 1024;
    const cases = [
      { rationale: 'r'.repeat(long) },
      // Characters of 2, 3 and 4 bytes, so that a cut can fall within one.
      ...['é', '✓', '🌙'].flatMap((c) => ['', 'x', 'xx', 'xxx'].map((pad) => ({ rationale: pad + c.repeat(long / 2) }))),
      { repo: '✓'.repeat(long), summary: '🌙'.repeat(long), rationale: '✓'.repeat(long) },
    ];
    for (const over of cases) {
      const local = fixtureLocal();
      Object.assign(local.overnightRuns[0].lanes[0].provisionalDecisions[0], over);
      const view = await mounted(local);
      await fireEvent.click(view.getByTestId('provisional-audit-toggle'));
      await fireEvent.click(view.getByTestId('provisional-spinoff'));
      const body = workbench.spinoff?.body ?? '';
      expect(bytes(body)).toBeLessThanOrEqual(64 * 1024);
      expect(bytes(body)).toBeGreaterThan(48 * 1024);
      expect(body).toContain('(cut here: too long for a brief)');
      expect(body).not.toContain('�');
      expect(body.split('\n').at(-1)).toBe('Requested: reverse this decision, and leave the rest of that work as it is.');
      view.unmount();
    }
  });

  describe('the plan usage in its header', () => {
    const windowOf = (kind: PlanWindow['kind'], utilization: number): PlanWindow => ({ kind, label: null, utilization, utilizationPrecise: null, resetsAtMs: null });
    const started: PlanUsageStore[] = [];
    afterEach(() => started.splice(0).forEach((usage) => usage.stop()));

    async function withUsage(read: () => Promise<PlanUsageReading>, host = makeHost()) {
      const usage = usageOf(read);
      started.push(usage);
      usage.start();
      return mounted(fixtureLocal(), undefined, usage, host);
    }

    it('has every window in use, also a third one at its limit, and is read again only when asked', async () => {
      const read = vi.fn(async (): Promise<PlanUsageReading> => ({
        state: 'windows',
        readAtMs: 1,
        windows: [windowOf('fiveHour', 12), windowOf('sevenDay', 85), windowOf('sevenDayOpus', 100)],
      }));
      const { getAllByTestId, getByTestId } = await withUsage(read);
      await waitFor(() =>
        expect(getAllByTestId('brief-usage-chip').map((c) => [c.textContent?.trim(), c.dataset.level])).toEqual([
          ['Claude 5-hour 12%', 'neutral'],
          ['Claude Week 85%', 'warning'],
          ['Claude Week (Opus) 100%', 'limit'],
        ]),
      );
      expect(getByTestId('brief-usage-chips').getAttribute('aria-label')).toBe('Claude plan usage');
      expect(read).toHaveBeenCalledTimes(1);
      await fireEvent.click(getByTestId('brief-usage-check'));
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('says when it could not be read, and why', async () => {
      const { getByTestId } = await withUsage(async () => ({ state: 'unavailable', reason: 'claude was not found' }));
      await waitFor(() => expect(getByTestId('brief-usage-state').textContent?.trim()).toBe('Claude plan usage unavailable'));
      expect(getByTestId('brief-usage-state').title).toBe('claude was not found');
    });

    it('says whose plan it is that has no limits, or no window in use', async () => {
      const none = await withUsage(async () => ({ state: 'noPlanLimits', readAtMs: 1 }));
      await waitFor(() => expect(none.getByTestId('brief-usage-state').textContent?.trim()).toBe('No Claude plan limits'));
      none.unmount();
      const unused = await withUsage(async () => ({ state: 'windows', readAtMs: 1, windows: [] }));
      await waitFor(() => expect(unused.getByTestId('brief-usage-state').textContent?.trim()).toBe('No Claude plan window in use'));
    });

    it('holds Launch all ready back while the Claude plan it would use is at its limit, and says so', async () => {
      const host: BriefSessionHost = {
        ...makeHost(),
        profiles: [{ id: 'claude', label: 'Claude Code', program: 'claude', newArgs: [], resumeArgs: null, source: 'claude-code' }],
        config: { defaultProfileId: 'claude' },
      };
      let used = 100;
      const read = async (): Promise<PlanUsageReading> => ({ state: 'windows', readAtMs: 1, windows: [windowOf('fiveHour', used)] });

      const { getByTestId, queryByTestId, unmount } = await withUsage(read, host);
      await waitFor(() => expect(getByTestId('launch-all-held').textContent).toContain('Claude plan 5-hour: limit reached'));
      expect((getByTestId('launch-all-ready') as HTMLButtonElement).disabled).toBe(true);

      // The window has reset.
      used = 3;
      await fireEvent.click(getByTestId('brief-usage-check'));
      await waitFor(() => expect(queryByTestId('launch-all-held')).toBeNull());
      await fireEvent.click(getByTestId('launch-all-ready'));
      await waitFor(() => expect(getByTestId('launch-all-status').textContent).toContain('Launched 1 ready spinoff'));
      expect(host.pickUp).toHaveBeenCalledTimes(1);
      unmount();

      // Another provider's agents do not use it.
      used = 100;
      const neon = await withUsage(read);
      await waitFor(() => expect(neon.getByTestId('brief-usage-chip').dataset.level).toBe('limit'));
      expect((neon.getByTestId('launch-all-ready') as HTMLButtonElement).disabled).toBe(false);
      expect(neon.queryByTestId('launch-all-held')).toBeNull();
    });

    it('does not hold up the brief while it is being read', async () => {
      const { getByTestId } = await withUsage(() => new Promise(() => {}));
      expect(getByTestId('brief-usage-state').textContent?.trim()).toBe('Reading Claude plan usage…');
      expect((getByTestId('brief-usage-check') as HTMLButtonElement).disabled).toBe(true);
    });

    it('offers no check while the setting is off, and asks nothing', async () => {
      const read = vi.fn();
      const { getByTestId, queryByTestId } = await mounted(fixtureLocal(), undefined, usageOf(read));
      expect(getByTestId('brief-usage-off').textContent).toContain('Plan usage off');
      expect(queryByTestId('brief-usage-check')).toBeNull();
      expect(read).not.toHaveBeenCalled();
    });
  });

  it('has the Learning Pulse when there is one', async () => {
    const without = await mounted(fixtureLocal());
    expect(without.queryByTestId('brief-learning-pulse')).toBeNull();
    without.unmount();

    const learningPulse = { regime: 'sovereign', regimeLabel: 'Sovereign', weeklyRepsDone: 1, weeklyRunGoal: 3, weeklyBudgetMinutes: null, slots: [], sourceDir: 'C:/work/LEARNING' };
    const { getByTestId } = await mounted({ ...fixtureLocal(), learningPulse });
    expect(getByTestId('brief-learning-pulse').textContent).toContain('Sovereign');
  });

  it('says whose PRs could not be read, so that none shown does not pass for none open', async () => {
    const failed = { repoKey: 'Owner/docs-site', folder: 'C:/work/docs-site', prs: [], error: 'gh pr list timed out or failed' };
    const read = { repoKey: 'owner/vantage', folder: 'C:/work/vantage', prs: [], error: null };
    const some = await mounted(fixtureLocal(), async () => ({ status: 'partial', repos: [read, failed] }));
    await waitFor(() => expect(some.getByTestId('projects-pr-unread').textContent?.trim()).toBe('PRs not read for 1 repo'));
    expect(some.getByTestId('projects-pr-unread').title).toBe('docs-site');
    some.unmount();

    const none = await mounted(fixtureLocal(), () => Promise.reject(new Error('gone')));
    await waitFor(() => expect(none.getByTestId('projects-pr-unread').textContent?.trim()).toBe('PRs could not be read'));
    none.unmount();

    const all = await mounted(fixtureLocal(), async () => ({ status: 'ok', repos: [read] }));
    await waitFor(() => expect(all.getByTestId('brief-projects-band').textContent).not.toContain('Checking PRs'));
    expect(all.queryByTestId('projects-pr-unread')).toBeNull();
  });
});
