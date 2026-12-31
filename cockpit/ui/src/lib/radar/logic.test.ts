import { describe, expect, it } from 'vitest';
import {
  attentionCount,
  filterProjects,
  filterQueue,
  formatBlockerLabel,
  formatDistance,
  formatElapsed,
  groupProjectsByTier,
  isRedCi,
  samePath,
  spinoffPayloadForItem,
  spinoffPayloadForProject,
  tierIdForProject,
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

describe('tierIdForProject & groupProjectsByTier', () => {
  it('classifies pillar classes and quarantined projects into the four tiers', () => {
    expect(tierIdForProject({ pillarClass: 'P1', quarantined: false })).toBe('p1');
    expect(tierIdForProject({ pillarClass: 'p1-growth', quarantined: false })).toBe('p1');
    expect(tierIdForProject({ pillarClass: 'P2', quarantined: false })).toBe('p2-p4');
    expect(tierIdForProject({ pillarClass: 'P3', quarantined: false })).toBe('p2-p4');
    expect(tierIdForProject({ pillarClass: 'P4', quarantined: false })).toBe('p2-p4');
    expect(tierIdForProject({ pillarClass: 'runway-bridge', quarantined: false })).toBe('p2-p4');
    expect(tierIdForProject({ pillarClass: 'force-multiplier', quarantined: false })).toBe('force-internal');
    expect(tierIdForProject({ pillarClass: 'internal', quarantined: false })).toBe('force-internal');
    expect(tierIdForProject({ pillarClass: 'core', quarantined: false })).toBe('force-internal');
    expect(tierIdForProject({ pillarClass: 'low-burn', quarantined: false })).toBe('low-burn');
    expect(tierIdForProject({ pillarClass: 'P1', quarantined: true })).toBe('low-burn');
  });

  it('groups in canonical tier order, omits empty tiers, preserves within-tier order, and totals stats', () => {
    const p1a = project({ repoKey: 'a/p1-first', pillarClass: 'P1', openGates: 2, burnUsd: 1.5, burnTokens: 1000, openPrs: [redPr] });
    const p1b = project({ repoKey: 'a/p1-second', pillarClass: 'P1', openGates: 1, burnUsd: Number.NaN, burnTokens: 500 });
    const p2 = project({ repoKey: 'a/p2', pillarClass: 'P2', openGates: 0, burnUsd: 0.25, burnTokens: 200 });
    const lb = project({ repoKey: 'a/lb', pillarClass: 'low-burn', quarantined: false, openGates: 1, openPrs: [redPr, redPr] });

    const tiers = groupProjectsByTier([lb, p2, p1a, p1b]);
    expect(tiers.map((t) => t.id)).toEqual(['p1', 'p2-p4', 'low-burn']);
    expect(tiers[0].projects.map((p) => p.repoKey)).toEqual(['a/p1-first', 'a/p1-second']);
    expect(tiers[0].openGates).toBe(3);
    expect(tiers[0].redCiCount).toBe(1);
    expect(tiers[0].burnUsd).toBeCloseTo(1.5, 5);
    expect(tiers[0].burnTokens).toBe(1500);
    expect(tiers[2].redCiCount).toBe(2);
    expect(groupProjectsByTier([])).toEqual([]);
  });
});
