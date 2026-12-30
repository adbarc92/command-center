// @vitest-environment jsdom
/**
 * Frozen Red Acceptance Oracle — Two-Regime (`runway` | `sovereign`) Switch & Skopos Burn Display
 * in LaunchRadar.svelte.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchRadarSnapshot, RadarProject } from '../lib/radar/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  tauri: { value: true },
  config: { ui: {} as Record<string, unknown> },
  workbench: {
    view: 'launch-radar',
    blocked: false,
    newSession: null as unknown,
    spinoff: null as unknown,
    show: vi.fn(),
    store: {
      sessions: [] as { id: string }[],
      folderOf: (_id: unknown): string | undefined => undefined,
      openSession: vi.fn(),
    },
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../lib/config.svelte', () => ({
  inTauri: () => mocks.tauri.value,
  appConfig: {
    get value() {
      return mocks.config;
    },
    update: async (mutate: (draft: unknown) => void) => mutate(mocks.config),
  },
}));
vi.mock('../lib/shell/workbench.svelte', () => ({ workbench: mocks.workbench }));

import { LaunchRadarStore } from '../lib/radar/store.svelte';
import LaunchRadar from './LaunchRadar.svelte';

const cashProject: RadarProject = {
  repoKey: 'adbarc92/ownground',
  name: 'ownground',
  path: '/work/ownground',
  exists: true,
  pillarClass: 'P1',
  weight: 45,
  program: 'ownground',
  freeze: null,
  quarantined: false,
  launchReadinessPct: 80,
  doneNodes: 8,
  totalNodes: 10,
  doingNodes: 1,
  readyNodes: 1,
  openGates: 1,
  distanceToLaunch: 2,
  branch: 'main',
  ahead: 0,
  behind: 0,
  dirtyCount: 0,
  untrackedCount: 0,
  stagedCount: 0,
  gitError: null,
  openPrs: [],
  prError: null,
  openDeskCount: 1,
  openRemoteCount: 0,
  openOvernightCount: 0,
  nextBlocker: { kind: 'gate', id: 'G-1', title: 'Flip live Stripe', sourcePath: null },
  leverageScore: 36,
  burnTokens: 42000,
  burnUsd: 1.25,
  burnRuns: 3,
};

const creativeProject: RadarProject = {
  ...cashProject,
  repoKey: 'adbarc92/primamateria',
  name: 'primamateria',
  path: '/work/primamateria',
  pillarClass: 'low-burn',
  weight: 3,
  program: 'games',
  quarantined: false,
  launchReadinessPct: 50,
  doneNodes: 5,
  totalNodes: 10,
  burnTokens: 18000,
  burnUsd: 0.4,
  burnRuns: 1,
};

function makeRegimeSnapshot(regime: 'runway' | 'sovereign'): LaunchRadarSnapshot {
  return {
    configured: true,
    pillarsPath: '/cfg/pillars.json',
    docsHubDir: '/cfg/docs',
    generatedAtMs: 1_700_000_000_000,
    elapsedMs: 18,
    cacheStats: { hits: 4, misses: 1, gitSkipped: 2, gitRan: 0 },
    weights: { P1: 45, 'low-burn': 3 },
    backpressure: {
      maxOpenDeskP1: 10,
      openDeskP1: 2,
      throttled: false,
      quarantinedRepos: regime === 'runway' ? 1 : 0,
      quarantinedItems: 0,
    },
    prCacheUpdatedAtMs: null,
    regime,
    totalBurnTokens: 60000,
    totalBurnUsd: 1.65,
    projects: [
      cashProject,
      { ...creativeProject, quarantined: regime === 'runway' },
    ],
    queue: [],
    warnings: [],
  };
}

describe('LaunchRadar Two-Regime Toggle & Skopos Burn Framing', () => {
  let component: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    mocks.config.ui = {};
    mocks.invoke.mockReset();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    if (component) unmount(component);
    component = null;
  });

  it('renders Burn -> Launch Readiness / Cash Gate in runway mode and flips 1-click to Burn -> Shipped Milestones in sovereign mode', async () => {
    mocks.invoke.mockImplementation(async (_cmd: string, args?: Record<string, unknown>) => {
      const reg = args?.regime === 'sovereign' ? 'sovereign' : 'runway';
      return makeRegimeSnapshot(reg);
    });

    const store = new LaunchRadarStore();
    component = mount(LaunchRadar, { target: document.body, props: { radar: store } });
    await vi.waitFor(() => {
      flushSync();
      expect(document.querySelector('[data-testid="radar-burn-framing"]')).not.toBeNull();
    });

    const framingRunway = document.querySelector('[data-testid="radar-burn-framing"]')!;
    expect(framingRunway.textContent).toContain('Burn -> Launch Readiness / Cash Gate');
    expect(document.body.textContent).toContain('$1.65');
    expect(document.body.textContent).toContain('ownground');
    expect(document.body.textContent).not.toContain('primamateria');
    const initialCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'launch_radar_scan');
    expect(initialCalls.length).toBe(1);
    expect((initialCalls[0][1] as Record<string, unknown>)?.regime ?? 'runway').toBe('runway');

    const scanCallsBeforeToggle = initialCalls.length;

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="radar-regime-toggle"]');
    expect(toggle).not.toBeNull();
    toggle!.click();

    await vi.waitFor(() => {
      flushSync();
      const framingSov = document.querySelector('[data-testid="radar-burn-framing"]')!;
      expect(framingSov.textContent).toContain('Burn -> Shipped Milestones');
      expect(document.body.textContent).toContain('primamateria');
    });
    const scanCallsAfterToggle = mocks.invoke.mock.calls.filter(
      ([cmd]) => cmd === 'launch_radar_scan',
    );
    expect(scanCallsAfterToggle.length).toBe(scanCallsBeforeToggle + 1);
    expect(scanCallsAfterToggle[scanCallsAfterToggle.length - 1][1]).toEqual(
      expect.objectContaining({ regime: 'sovereign' }),
    );
    expect(store.regime).toBe('sovereign');
  });
});
