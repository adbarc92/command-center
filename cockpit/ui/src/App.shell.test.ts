import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The Tauri mocks must be installed before App.svelte is imported (it imports invoke/listen
// at module scope), hence `vi.hoisted` for the state the factories close over.
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: () => Promise.resolve(() => {}),
}));
// The real Sessions view hosts terminals; the shell's tests use a stub in its place. The
// stub exposes the one prop of the contract (`active`) as `data-active`.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));

import { render, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import App from './App.svelte';
import * as api from './lib/api';
import { appConfig } from './lib/config.svelte';
import { fleet } from './lib/store.svelte';
import { fleetControl } from './lib/shell/fleetControl.svelte';
import { statusBar } from './lib/shell/statusbar.svelte';

// The frame: activity bar, the view in front, status bar. Pins which destinations exist,
// that exactly one is in front, that Sessions is never unmounted, and that the optional
// fleet engine is left alone until the operator asks for it.

const HEALTH = { docker: true, anthropic_key: true, version: '0.1.0' };
const calls = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd);

/** What the backend answers when every source is reachable and has nothing to report. */
function quietBackend(cmd: string): Promise<unknown> {
  switch (cmd) {
    case 'plugins_list':
    case 'halyard_status':
    case 'halyard_queue':
    case 'announce_posts':
    case 'scan_local_projects':
      return Promise.resolve([]);
    case 'announce_health':
      return Promise.resolve(true);
    case 'feedback_issues':
      return Promise.resolve({ issues: [], errors: [] });
    default:
      return Promise.resolve(undefined);
  }
}

function setShell(on: boolean) {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

beforeEach(() => {
  vi.spyOn(api, 'health').mockRejectedValue(new Error('no daemon in test'));
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  localStorage.clear();
  fleet.units = {};
  fleet.order = [];
  fleet.selectedId = null;
  fleet.pendingLaunch = null;
  fleet.daemon = null;
  fleetControl.startError = null;
  fleetControl.launchError = null;

  invokeMock.mockReset();
  invokeMock.mockImplementation(quietBackend);
});

afterEach(() => {
  cleanup();
  setShell(false);
  statusBar.clear('test');
  vi.restoreAllMocks();
});

describe('App shell: frame', () => {
  it('opens on Sessions, with an activity bar, one view in front and a status bar', async () => {
    const { getByTestId, queryByTestId } = render(App);
    expect(getByTestId('activity-sessions').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('true');
    expect(getByTestId('view-sessions').hidden).toBe(false);
    expect(getByTestId('status-bar')).not.toBeNull();
    // Nothing else is mounted until it is opened.
    expect(queryByTestId('view-fleet')).toBeNull();
    expect(queryByTestId('view-projects')).toBeNull();
    expect(queryByTestId('view-settings')).toBeNull();
  });

  it('lists Sessions, Projects, Fleet and each view plugin, with Settings pinned last', async () => {
    const { getByTestId } = render(App);
    const ids = [...getByTestId('activity-bar').querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual([
      'activity-sessions',
      'activity-projects',
      'activity-fleet',
      'activity-view:reference',
      'activity-settings',
    ]);
    expect(getByTestId('activity-view:reference').getAttribute('title')).toBe('Reference (view plugin)');
  });

  it('has no top bar and none of the old HUD wording', async () => {
    const { container } = render(App);
    expect(container.querySelector('header.topbar')).toBeNull();
    expect(container.textContent).not.toMatch(/FLEET\s*COMMAND|NEEDS YOU|BURN|LAUNCH/);
  });

  it('renders status items a view contributes, and they outlive a view switch', async () => {
    const { getByTestId } = render(App);
    statusBar.set('test', [{ id: 'a', text: '2 sessions waiting', tone: 'waiting' }]);
    await waitFor(() => expect(getByTestId('status-left').textContent).toContain('2 sessions waiting'));
    await fireEvent.click(getByTestId('activity-settings'));
    await waitFor(() => expect(getByTestId('view-settings')).not.toBeNull());
    expect(getByTestId('status-left').textContent).toContain('2 sessions waiting');
  });
});

describe('App shell: switching views', () => {
  it('keeps Sessions mounted and tells it when it is not in front', async () => {
    const { getByTestId } = render(App);
    const sessions = getByTestId('sessions-view'); // the very node; it must survive every switch

    for (const dest of ['projects', 'fleet', 'settings', 'view:reference']) {
      await fireEvent.click(getByTestId(`activity-${dest}`));
      await waitFor(() => expect(getByTestId(`activity-${dest}`).getAttribute('aria-current')).toBe('page'));
      expect(getByTestId('sessions-view')).toBe(sessions);
      expect(sessions.isConnected).toBe(true);
      expect(sessions.getAttribute('data-active')).toBe('false');
      expect(getByTestId('view-sessions').hidden).toBe(true);
      expect(getByTestId('activity-sessions').hasAttribute('aria-current')).toBe(false);
    }

    await fireEvent.click(getByTestId('activity-sessions'));
    await waitFor(() => expect(sessions.getAttribute('data-active')).toBe('true'));
    expect(getByTestId('sessions-view')).toBe(sessions);
    expect(getByTestId('view-sessions').hidden).toBe(false);
  });

  it('has exactly one destination in front at a time', async () => {
    const { getByTestId, queryByTestId } = render(App);
    const inFront = () =>
      ['view-sessions', 'view-fleet', 'view-projects', 'view-settings', 'view-plugin-frame', 'app-plugin-rect']
        .map((id) => queryByTestId(id))
        .filter((el): el is HTMLElement => el !== null && !el.hidden)
        .map((el) => el.getAttribute('data-testid'));
    expect(inFront()).toEqual(['view-sessions']);

    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(inFront()).toEqual(['view-fleet']));
    await fireEvent.click(getByTestId('activity-projects'));
    await waitFor(() => expect(inFront()).toEqual(['view-projects']));
    await fireEvent.click(getByTestId('activity-view:reference'));
    await waitFor(() => expect(inFront()).toEqual(['view-plugin-frame']));
    await fireEvent.click(getByTestId('activity-settings'));
    await waitFor(() => expect(inFront()).toEqual(['view-settings']));

    const current = [...getByTestId('activity-bar').querySelectorAll('[aria-current]')];
    expect(current.map((b) => b.getAttribute('data-testid'))).toEqual(['activity-settings']);
  });

  it('keeps the Fleet view mounted once opened, so a half-written task survives a switch', async () => {
    vi.mocked(api.health).mockResolvedValue(HEALTH); // a hand-run daemon: the view connects itself
    const { getByTestId, getByLabelText } = render(App);
    await fireEvent.click(getByTestId('activity-fleet'));
    const task = (await waitFor(() => getByLabelText('Task'))) as HTMLTextAreaElement;
    await fireEvent.input(task, { target: { value: 'half-written task' } });

    await fireEvent.click(getByTestId('activity-projects'));
    await waitFor(() => expect(getByTestId('view-fleet').hidden).toBe(true));
    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(getByTestId('view-fleet').hidden).toBe(false));

    expect(getByLabelText('Task')).toBe(task);
    expect(task.value).toBe('half-written task');
  });
});

describe('App shell: the fleet engine is optional', () => {
  it('does not start the fleet store or touch the daemon at mount', async () => {
    const { queryByTestId } = render(App);
    await new Promise((r) => setTimeout(r, 50)); // past the config load
    expect(fleet.started).toBe(false);
    expect(api.health).not.toHaveBeenCalled();
    expect(api.listUnits).not.toHaveBeenCalled();
    expect(api.openStream).not.toHaveBeenCalled();
    expect(calls('fleetd_start')).toHaveLength(0);
    expect(queryByTestId('status-fleet')).toBeNull(); // and the status bar says nothing about it
  });

  it('opening the Fleet view shows the empty state and probes once, without starting anything', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(getByTestId('fleet-empty')).not.toBeNull());
    await waitFor(() => expect(api.health).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(api.health).toHaveBeenCalledTimes(1);
    expect(fleet.started).toBe(false);
    expect(calls('fleetd_start')).toHaveLength(0);
  });

  it('"Start fleet daemon" asks the shell to start it, then connects the store', async () => {
    setShell(true);
    const { getByTestId, queryByTestId } = render(App);
    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(getByTestId('fleet-start')).not.toBeNull());
    await waitFor(() => expect(api.health).toHaveBeenCalledTimes(1)); // the probe, which missed

    vi.mocked(api.health).mockResolvedValue(HEALTH);
    await fireEvent.click(getByTestId('fleet-start'));

    await waitFor(() => expect(fleet.started).toBe(true));
    expect(calls('fleetd_start')).toHaveLength(1);
    await waitFor(() => expect(getByTestId('fleet-launch')).not.toBeNull()); // the three-column view
    expect(queryByTestId('fleet-empty')).toBeNull();
    // Now the status bar reports the daemon.
    await waitFor(() => expect(getByTestId('status-fleet').textContent).toContain('Fleet: 0 running'));
  });

  it('keeps the fleet running across view switches once started', async () => {
    setShell(true);
    vi.mocked(api.health).mockResolvedValue(HEALTH);
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(fleet.started).toBe(true));

    await fireEvent.click(getByTestId('activity-sessions'));
    await fireEvent.click(getByTestId('activity-settings'));
    await waitFor(() => expect(getByTestId('view-settings')).not.toBeNull());
    expect(fleet.started).toBe(true);
    expect(getByTestId('status-fleet')).not.toBeNull();

    // The status bar's fleet item brings the Fleet view back.
    await fireEvent.click(getByTestId('status-fleet'));
    await waitFor(() => expect(getByTestId('activity-fleet').getAttribute('aria-current')).toBe('page'));
  });

  it('shows why the daemon could not be started', async () => {
    setShell(true);
    invokeMock.mockImplementation((cmd: string) =>
      cmd === 'fleetd_start' ? Promise.reject('fleetd sidecar is missing') : quietBackend(cmd),
    );
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('activity-fleet'));
    await fireEvent.click(await waitFor(() => getByTestId('fleet-start')));

    const error = await waitFor(() => getByTestId('fleet-start-error'));
    expect(error.textContent).toContain('fleetd sidecar is missing');
    expect(fleet.started).toBe(false);
  });

  it('badges the Fleet entry with the units that need the operator', async () => {
    setShell(true);
    vi.mocked(api.health).mockResolvedValue(HEALTH);
    vi.mocked(api.listUnits).mockResolvedValue([
      { unit_id: 'u1', phase: 'needs_human', cost: 0, usd_cap: 5, tier: 't1', task: 'a', last_seq: 0 },
      { unit_id: 'u2', phase: 'halted', cost: 0, usd_cap: 5, tier: 't1', task: 'b', last_seq: 0 },
      { unit_id: 'u3', phase: 'building', cost: 0, usd_cap: 5, tier: 't1', task: 'c', last_seq: 0 },
    ]);
    const { getByTestId, queryByTestId } = render(App);
    expect(queryByTestId('activity-badge-fleet')).toBeNull();
    await fireEvent.click(getByTestId('activity-fleet'));
    await waitFor(() => expect(getByTestId('activity-badge-fleet').textContent).toBe('2'));
    expect(getByTestId('activity-fleet').getAttribute('aria-label')).toBe('Fleet · 2 units need you');
  });
});

describe('App shell: Projects board', () => {
  it('with no scan folder configured, scans nothing and points to Settings', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('activity-projects'));
    const open = await waitFor(() => getByTestId('open-settings'));
    expect(getByTestId('empty').textContent).toContain('Add a folder to scan for projects');
    expect(calls('scan_local_projects')).toHaveLength(0); // no personal default path, no scan

    await fireEvent.click(open);
    await waitFor(() => expect(getByTestId('activity-settings').getAttribute('aria-current')).toBe('page'));
    expect(getByTestId('scan-root-input')).not.toBeNull();
  });

  it('scans the folders from the config, and only those', async () => {
    // The config is read once per app run and an earlier render in this file already read
    // it, so change it the way Settings does.
    await appConfig.load();
    appConfig.update((d) => {
      d.scanRoots = ['D:/work', 'D:/play'];
    });
    try {
      const { getByTestId, queryByTestId } = render(App);
      await fireEvent.click(getByTestId('activity-projects'));
      await waitFor(() => expect(calls('scan_local_projects')).toHaveLength(1));
      expect(calls('scan_local_projects')[0][1]).toEqual({
        config: { scanRoots: ['D:/work', 'D:/play'], maxDepth: 5, pins: [], excludes: [] },
      });
      expect(queryByTestId('open-settings')).toBeNull(); // folders are configured: no pointer to Settings
    } finally {
      appConfig.update((d) => {
        d.scanRoots = [];
      });
      await appConfig.flush();
    }
  });
});
