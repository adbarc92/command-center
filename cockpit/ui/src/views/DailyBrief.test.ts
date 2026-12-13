import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DailyBriefStore, type BriefSessionHost } from '../lib/brief/store.svelte';
import type { DailyBriefApi, DailyBriefLocal } from '../lib/brief/types';
import { workbench } from '../lib/shell/workbench.svelte';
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
      props: { brief, host, usage: { running: false, rows: [] } },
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
      props: { brief, host, usage: { running: false, rows: [] } },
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
      props: { brief, host, usage: { running: false, rows: [] } },
    });
    await waitFor(() => expect(localMock).toHaveBeenCalledTimes(2));
    expect(localMock).toHaveBeenLastCalledWith(
      ['C:/work/vantage', 'C:/work/docs-site'],
      ['C:/work/vantage', 'C:/work/docs-site'],
      1_799_913_600_000,
    );
  });
});
