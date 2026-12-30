import { describe, expect, it } from 'vitest';
import {
  attentionCount,
  filterProjects,
  filterQueue,
  formatBlockerLabel,
  formatDistance,
  formatElapsed,
  isRedCi,
  samePath,
  spinoffPayloadForItem,
  spinoffPayloadForProject,
} from './logic';
import type { LaunchRadarSnapshot, RadarProject, RadarQueueItem } from './types';

function project(over: Partial<RadarProject> = {}): RadarProject {
  return {
    repoKey: 'acme/alpha',
    name: 'alpha',
    path: '/work/alpha',
    exists: true,
    pillarClass: 'core',
    weight: 5,
    program: null,
    freeze: null,
    quarantined: false,
    launchReadinessPct: 60,
    doneNodes: 6,
    totalNodes: 10,
    doingNodes: 1,
    readyNodes: 2,
    openGates: 0,
    distanceToLaunch: 4,
    branch: 'main',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    untrackedCount: 0,
    stagedCount: 0,
    gitError: null,
    openPrs: [],
    prError: null,
    openDeskCount: 0,
    openRemoteCount: 0,
    openOvernightCount: 0,
    nextBlocker: { kind: 'gate', id: 'G-1', title: 'Approve pricing', sourcePath: 'plan.md' },
    leverageScore: 10,
    ...over,
  };
}

function item(over: Partial<RadarQueueItem> = {}): RadarQueueItem {
  return {
    id: 'Q-1',
    source: 'desk',
    title: 'Ship checkout',
    repoKey: 'acme/alpha',
    folder: '/work/alpha',
    pillarClass: 'core',
    weight: 5,
    status: 'open',
    kind: 'task',
    gates: [],
    estMin: 30,
    priority: 'P1',
    quarantined: false,
    leverageScore: 10,
    sourcePath: null,
    url: null,
    summary: null,
    ...over,
  };
}

function snapshot(over: Partial<LaunchRadarSnapshot> = {}): LaunchRadarSnapshot {
  return {
    configured: true,
    pillarsPath: '/cfg/pillars.json',
    docsHubDir: '/cfg/docs',
    generatedAtMs: 0,
    elapsedMs: 0,
    cacheStats: { hits: 0, misses: 0, gitSkipped: 0, gitRan: 0 },
    weights: {},
    backpressure: {
      maxOpenDeskP1: 10,
      openDeskP1: 0,
      throttled: false,
      quarantinedRepos: 0,
      quarantinedItems: 0,
    },
    prCacheUpdatedAtMs: null,
    projects: [],
    queue: [],
    warnings: [],
    ...over,
  };
}

const redPr = {
  number: 7,
  title: 'Fix',
  url: 'https://example.com/7',
  isDraft: false,
  checksState: 'FAILURE',
};

describe('filterProjects', () => {
  const alpha = project();
  const beta = project({
    repoKey: 'acme/beta',
    name: 'beta',
    pillarClass: 'lab',
    quarantined: true,
  });

  it('hides quarantined projects only when asked', () => {
    expect(filterProjects([alpha, beta], { hideQuarantined: true })).toEqual([alpha]);
    expect(filterProjects([alpha, beta], { hideQuarantined: false })).toEqual([alpha, beta]);
  });

  it('filters by pillar and by every search term', () => {
    expect(filterProjects([alpha, beta], { pillarClass: 'lab' })).toEqual([beta]);
    expect(filterProjects([alpha, beta], { query: 'ALPHA pricing' })).toEqual([alpha]);
    expect(filterProjects([alpha, beta], { query: 'alpha missing' })).toEqual([]);
  });
});

describe('filterQueue', () => {
  it('sorts by leverage without mutating the input', () => {
    const items = [item({ id: 'low', leverageScore: 1 }), item({ id: 'high', leverageScore: 9 })];
    expect(filterQueue(items, {}).map((i) => i.id)).toEqual(['high', 'low']);
    expect(items.map((i) => i.id)).toEqual(['low', 'high']);
  });

  it('filters by source, quarantine and gate text', () => {
    const desk = item({ id: 'a', gates: ['legal-review'] });
    const remote = item({ id: 'b', source: 'remote', quarantined: true });
    expect(filterQueue([desk, remote], { source: 'remote' })).toEqual([remote]);
    expect(filterQueue([desk, remote], { hideQuarantined: true })).toEqual([desk]);
    expect(filterQueue([desk, remote], { query: 'legal' })).toEqual([desk]);
  });
});

describe('formatting', () => {
  it('labels blockers', () => {
    expect(formatBlockerLabel(project().nextBlocker)).toBe('gate: G-1 · Approve pricing');
    expect(
      formatBlockerLabel({ kind: 'ready_node', id: null, title: 'Build', sourcePath: null }),
    ).toBe('ready node: Build');
    expect(formatBlockerLabel({ kind: 'none', id: null, title: '', sourcePath: null })).toBe(
      'No open blocker',
    );
  });

  it('formats elapsed time', () => {
    expect(formatElapsed(42.4)).toBe('42 ms');
    expect(formatElapsed(1250)).toBe('1.3 s');
    expect(formatElapsed(Number.NaN)).toBe('—');
  });

  it('formats distance, treating missing readiness as unknown', () => {
    expect(formatDistance({ distanceToLaunch: 4, launchReadinessPct: 60 })).toBe('4 to launch');
    expect(formatDistance({ distanceToLaunch: 0, launchReadinessPct: 100 })).toBe('At launch');
    expect(formatDistance({ distanceToLaunch: 0, launchReadinessPct: null })).toBe('—');
  });

  it('recognises red CI', () => {
    expect(['FAILURE', 'failing', 'error'].every((s) => isRedCi({ checksState: s }))).toBe(true);
    expect(['SUCCESS', 'pending', ''].some((s) => isRedCi({ checksState: s }))).toBe(false);
  });
});

describe('spinoff payloads', () => {
  it('carries the project blocker', () => {
    const payload = spinoffPayloadForProject(project());
    expect(payload).toMatchObject({
      folder: '/work/alpha',
      repo: 'acme/alpha',
      goal: 'alpha: Approve pricing',
    });
    expect(payload.body).toContain('Next blocker: gate: G-1 · Approve pricing');
    expect(payload.body).toContain('Source: plan.md');
  });

  it('uses the item folder, then the project folder, then gives up', () => {
    expect(spinoffPayloadForItem(item({ folder: '/work/other' }))?.folder).toBe('/work/other');
    expect(spinoffPayloadForItem(item({ folder: null }), [project()])?.folder).toBe('/work/alpha');
    expect(spinoffPayloadForItem(item({ folder: null }), [project({ exists: false })])).toBeNull();
    expect(spinoffPayloadForItem(item({ folder: null }))).toBeNull();
  });

  it('includes gates and estimate', () => {
    const body = spinoffPayloadForItem(item({ gates: ['G-1', 'G-2'] }))?.body;
    expect(body).toContain('Gates: G-1, G-2');
    expect(body).toContain('Estimate: 30 min');
  });
});

describe('attentionCount', () => {
  it('is zero without a configured snapshot', () => {
    expect(attentionCount(null)).toBe(0);
    expect(
      attentionCount(snapshot({ configured: false, projects: [project({ openGates: 1 })] })),
    ).toBe(0);
  });

  it('counts each active project once and adds the throttle', () => {
    const snap = snapshot({
      projects: [
        project({ openGates: 2, openPrs: [redPr] }),
        project({ openPrs: [redPr] }),
        project({ openGates: 1, quarantined: true }),
        project(),
      ],
    });
    expect(attentionCount(snap)).toBe(2);
    expect(
      attentionCount({ ...snap, backpressure: { ...snap.backpressure, throttled: true } }),
    ).toBe(3);
  });
});

describe('samePath', () => {
  it('ignores separators and trailing slashes, and case only on Windows paths', () => {
    expect(samePath('C:\\Work\\Alpha\\', 'c:/work/alpha')).toBe(true);
    expect(samePath('/work/Alpha', '/work/alpha')).toBe(false);
  });
});
