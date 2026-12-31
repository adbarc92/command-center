// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchRadarSnapshot, RadarProject, RadarQueueItem } from '../lib/radar/types';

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

const alpha: RadarProject = {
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
  openGates: 1,
  distanceToLaunch: 4,
  branch: 'main',
  ahead: 2,
  behind: 0,
  dirtyCount: 3,
  untrackedCount: 0,
  stagedCount: 0,
  gitError: null,
  openPrs: [
    {
      number: 7,
      title: 'Fix checkout',
      url: 'https://example.com/pr/7',
      isDraft: false,
      checksState: 'FAILURE',
    },
  ],
  prError: null,
  openDeskCount: 1,
  openRemoteCount: 0,
  openOvernightCount: 0,
  nextBlocker: { kind: 'gate', id: 'G-1', title: 'Approve pricing', sourcePath: null },
  leverageScore: 20,
};

const beta: RadarProject = {
  ...alpha,
  repoKey: 'acme/beta',
  name: 'beta',
  path: '/work/beta',
  pillarClass: 'lab',
  quarantined: true,
  launchReadinessPct: null,
  openPrs: [],
};

const alphaItem: RadarQueueItem = {
  id: 'Q-1',
  source: 'desk',
  title: 'Ship checkout',
  repoKey: 'acme/alpha',
  folder: null,
  pillarClass: 'core',
  weight: 5,
  status: 'open',
  kind: 'task',
  gates: ['G-1'],
  estMin: 30,
  priority: 'P1',
  quarantined: false,
  leverageScore: 12,
  sourcePath: null,
  url: null,
  summary: null,
};

const betaItem: RadarQueueItem = {
  ...alphaItem,
  id: 'Q-2',
  source: 'remote',
  title: 'Explore idea',
  repoKey: 'acme/beta',
  pillarClass: 'lab',
  quarantined: true,
  leverageScore: 3,
};

function makeSnapshot(over: Partial<LaunchRadarSnapshot> = {}): LaunchRadarSnapshot {
  return {
    configured: true,
    pillarsPath: '/cfg/pillars.json',
    docsHubDir: '/cfg/docs',
    generatedAtMs: 0,
    elapsedMs: 42,
    cacheStats: { hits: 8, misses: 1, gitSkipped: 2, gitRan: 3 },
    weights: { core: 5, lab: 1 },
    backpressure: {
      maxOpenDeskP1: 10,
      openDeskP1: 4,
      throttled: false,
      quarantinedRepos: 1,
      quarantinedItems: 1,
    },
    prCacheUpdatedAtMs: null,
    projects: [alpha, beta],
    queue: [betaItem, alphaItem],
    warnings: [],
    ...over,
  };
}

let snapshot: LaunchRadarSnapshot;
let component: ReturnType<typeof mount> | null = null;
const fetchSpy = vi.fn();

const all = (id: string) => [
  ...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];

function one(id: string): HTMLElement {
  const [element] = all(id);
  if (!element) throw new Error(`Missing ${id}`);
  return element;
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

async function click(element: HTMLElement) {
  element.click();
  await settle();
}

async function type(id: string, value: string) {
  const input = one(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

async function render() {
  component = mount(LaunchRadar, {
    target: document.body,
    props: { radar: new LaunchRadarStore() },
  });
  flushSync();
  await settle();
}

const commands = () => mocks.invoke.mock.calls.map(([command]) => command);

beforeEach(() => {
  snapshot = makeSnapshot();
  mocks.invoke.mockReset().mockImplementation(async () => snapshot);
  mocks.tauri.value = true;
  mocks.config.ui = {};
  mocks.workbench.blocked = false;
  mocks.workbench.newSession = null;
  mocks.workbench.spinoff = null;
  mocks.workbench.show.mockReset();
  mocks.workbench.store.sessions = [];
  mocks.workbench.store.folderOf = () => undefined;
  mocks.workbench.store.openSession.mockReset();
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('LaunchRadar', () => {
  it('saves paths from the unconfigured card and rescans with them', async () => {
    snapshot = makeSnapshot({
      configured: false,
      pillarsPath: null,
      docsHubDir: null,
      projects: [],
      queue: [],
    });
    await render();
    expect(all('radar-unconfigured')).toHaveLength(1);

    await type('radar-pillars-path', ' /cfg/pillars.json ');
    await type('radar-docs-hub-dir', '/cfg/docs');
    snapshot = makeSnapshot();
    await click(one('radar-config-save'));

    expect(mocks.config.ui.launchRadar).toEqual({
      pillarsPath: '/cfg/pillars.json',
      docsHubDir: '/cfg/docs',
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith('launch_radar_scan', {
      pillarsPath: '/cfg/pillars.json',
      docsHubDir: '/cfg/docs',
      force: true,
    });
    expect(all('radar-unconfigured')).toHaveLength(0);
    expect(all('radar-project-row')).toHaveLength(1);
  });

  it('shows the unconfigured card outside Tauri without any IPC', async () => {
    mocks.tauri.value = false;
    await render();
    expect(all('radar-unconfigured')).toHaveLength(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('renders readiness, blocker, git, PR and telemetry details', async () => {
    await render();
    const row = one('radar-project-row').textContent;
    expect(row).toContain('alpha');
    expect(row).toContain('60%');
    expect(row).toContain('4 to launch');
    expect(row).toContain('gate: G-1 · Approve pricing');
    expect(row).toContain('↑2');
    expect(row).toContain('3 dirty');
    expect(one('radar-pr-chip').classList.contains('bad')).toBe(true);
    expect(one('radar-elapsed').textContent).toContain('42 ms');
    expect(one('radar-queue-row').textContent).toContain('Ship checkout');
    expect(one('radar-queue-row').textContent).toContain('30 min');
  });

  it('hides quarantined work by default and persists the toggle', async () => {
    await render();
    expect(all('radar-project-row')).toHaveLength(1);
    expect(all('radar-queue-row')).toHaveLength(1);

    await click(one('radar-quarantine-toggle'));

    expect(all('radar-project-row')).toHaveLength(2);
    expect(all('radar-queue-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('Ship checkout'),
      expect.stringContaining('Explore idea'),
    ]);
    expect(all('radar-readiness')[1].textContent).toBe('—');
    expect(mocks.config.ui.launchRadar).toEqual({ hideQuarantined: false });
  });

  it('filters both lists by search', async () => {
    await render();
    await type('radar-search', 'no-such-thing');
    expect(all('radar-project-row')).toHaveLength(0);
    expect(all('radar-queue-row')).toHaveLength(0);
  });

  it('shows THROTTLED only when the desk is over its limit', async () => {
    await render();
    expect(one('radar-backpressure').textContent).toContain('Desk P1: 4 / 10');
    expect(all('radar-throttled')).toHaveLength(0);

    snapshot = makeSnapshot({
      backpressure: { ...snapshot.backpressure, openDeskP1: 11, throttled: true },
    });
    await click(one('radar-refresh'));
    expect(one('radar-backpressure').textContent).toContain('Desk P1: 11 / 10');
    expect(one('radar-throttled').textContent).toBe('THROTTLED');
    const bar = one('radar-backpressure').querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('10');
    expect(bar?.getAttribute('aria-valuemax')).toBe('10');
    expect(bar?.getAttribute('aria-valuetext')).toBe('11 of 10 (throttled)');
  });

  it('toggles the inline Paths panel without popping outside the container', async () => {
    await render();
    expect(all('radar-pillars-path')).toHaveLength(0);
    const pathsBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Paths',
    );
    if (!pathsBtn) throw new Error('Missing Paths button');
    expect(pathsBtn.getAttribute('aria-expanded')).toBe('false');
    await click(pathsBtn);
    expect(pathsBtn.getAttribute('aria-expanded')).toBe('true');
    expect(all('radar-pillars-path')).toHaveLength(1);
    expect(all('radar-docs-hub-dir')).toHaveLength(1);
  });

  it('jumps to an existing session, or starts a new one in the folder', async () => {
    await render();
    await click(one('radar-jump-btn'));
    expect(mocks.workbench.newSession).toEqual({ folder: '/work/alpha' });
    expect(mocks.workbench.store.openSession).not.toHaveBeenCalled();

    mocks.workbench.newSession = null;
    mocks.workbench.store.sessions = [{ id: 's1' }];
    mocks.workbench.store.folderOf = (id) => (id === 's1' ? '/work/alpha/' : undefined);
    await click(one('radar-jump-btn'));
    expect(mocks.workbench.store.openSession).toHaveBeenCalledWith('s1');
    expect(mocks.workbench.newSession).toBeNull();
    expect(mocks.workbench.show).toHaveBeenCalledWith('sessions');
  });

  it('prefills a spinoff from a project and from a queue item', async () => {
    await render();
    const [fromProject, fromItem] = all('radar-spinoff-btn');
    await click(fromProject);
    expect(mocks.workbench.spinoff).toMatchObject({
      folder: '/work/alpha',
      repo: 'acme/alpha',
      goal: 'alpha: Approve pricing',
    });
    await click(fromItem);
    expect(mocks.workbench.spinoff).toMatchObject({
      folder: '/work/alpha',
      repo: 'acme/alpha',
      goal: 'Ship checkout',
    });
  });

  it('only scans locally on mount and Refresh; PRs need their own click', async () => {
    await render();
    await click(one('radar-refresh'));
    // Exact command list: no LLM, worker, agent or PR command may appear.
    expect(commands()).toEqual(['launch_radar_scan', 'launch_radar_scan']);
    expect(mocks.invoke.mock.calls.map(([, args]) => args.force)).toEqual([false, true]);

    await click(one('radar-refresh-prs'));
    expect(commands()).toEqual([
      'launch_radar_scan',
      'launch_radar_scan',
      'launch_radar_refresh_prs',
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the last snapshot and reports the error when a refresh fails', async () => {
    await render();
    mocks.invoke.mockRejectedValueOnce(new Error('pillars unreadable'));
    await click(one('radar-refresh'));
    expect(one('radar-error').textContent).toContain('pillars unreadable');
    expect(all('radar-project-row')).toHaveLength(1);
  });

  it('returns to sessions on Escape unless the workbench is blocked', async () => {
    await render();
    const escape = () =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    mocks.workbench.blocked = true;
    escape();
    expect(mocks.workbench.show).not.toHaveBeenCalled();
    mocks.workbench.blocked = false;
    escape();
    expect(mocks.workbench.show).toHaveBeenCalledWith('sessions');
  });
});
