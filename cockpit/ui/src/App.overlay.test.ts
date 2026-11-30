import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

// The real Sessions view hosts terminals; the shell's tests use a stub in its place.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));

import { render, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import App from './App.svelte';
import { fleet } from './lib/store.svelte';
import { fleetControl } from './lib/shell/fleetControl.svelte';
import { newUnit } from './lib/fleet';
import * as api from './lib/api';

// App.overlay integration: the host overlay must pop off the shared `fleet` store
// regardless of the view in front, and freeze the rest of the app with `inert`.
//
// The fleet engine is optional now, so the overlay only answers for a fleet that has been
// started: these tests start the store themselves (`startFleet`), as the Fleet view's button
// or the autostart setting would. The network is stubbed so that start is inert in jsdom.
beforeEach(() => {
  vi.spyOn(api, 'health').mockRejectedValue(new Error('no daemon in test'));
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'sendCommand').mockResolvedValue(200);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  localStorage.clear();
  // Reset shared-store state between tests (it's a module singleton).
  fleet.units = {};
  fleet.order = [];
  fleet.selectedId = null;
  fleet.pendingLaunch = null;
  fleetControl.launchError = null;
  fleetControl.startError = null;
});

afterEach(() => {
  cleanup(); // unmounting App disposes the store, which also marks it not started
  vi.restoreAllMocks();
});

function startFleet() {
  fleet.start();
}

function seedAwaiting(id = 'u1') {
  const u = newUnit(id, 'add sum', 'T1');
  u.phase = 'awaiting_oracle_approval';
  u.oracleFiles = ['test/sum.test.js'];
  fleet.units[id] = u;
  fleet.order = [...fleet.order, id];
}

type Inert = HTMLElement & { inert: boolean };

describe('App host overlay', () => {
  it('does not show the overlay when no unit awaits approval', async () => {
    startFleet();
    const { queryByTestId } = render(App);
    await waitFor(() => expect(queryByTestId('workbench')).not.toBeNull());
    expect(queryByTestId('approval-modal')).toBeNull();
    // `inert` is reflected as a DOM property (jsdom does not mirror it to an attribute).
    expect((queryByTestId('workbench') as Inert).inert).toBe(false);
    expect(queryByTestId('workbench')!.getAttribute('aria-hidden')).toBe('false');
  });

  it('pops the oracle modal and marks the content inert when a unit awaits approval', async () => {
    startFleet();
    seedAwaiting('u1');
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId('approval-modal')).not.toBeNull());
    expect(getByTestId('approval-files').textContent).toContain('test/sum.test.js');
    // The whole workbench is inert so nothing beneath can take input: the activity bar,
    // every view and the status bar are all inside it; the modal is not.
    const workbench = getByTestId('workbench') as Inert;
    expect(workbench.inert).toBe(true);
    expect(workbench.getAttribute('aria-hidden')).toBe('true');
    expect(workbench.contains(getByTestId('activity-bar'))).toBe(true);
    expect(workbench.contains(getByTestId('view-sessions'))).toBe(true);
    expect(workbench.contains(getByTestId('status-bar'))).toBe(true);
    expect(workbench.contains(getByTestId('approval-modal'))).toBe(false);
  });

  it('wires "Approve tests" to fleet.cmd(id, approve_oracle) for the awaiting unit', async () => {
    startFleet();
    seedAwaiting('u7');
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId('approval-approve')).not.toBeNull());
    await fireEvent.click(getByTestId('approval-approve'));
    expect(api.sendCommand).toHaveBeenCalledWith('u7', 'approve_oracle');
  });

  it('wires "Reject tests" to fleet.cmd(id, reject_oracle)', async () => {
    startFleet();
    seedAwaiting('u8');
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId('approval-reject')).not.toBeNull());
    await fireEvent.click(getByTestId('approval-reject'));
    expect(api.sendCommand).toHaveBeenCalledWith('u8', 'reject_oracle');
  });

  it('shows the modal over every view, not only Fleet (view-independent)', async () => {
    startFleet();
    const { getByTestId, queryByTestId } = render(App);
    // Sessions is in front by default. Go to Projects, then let a unit ask for approval.
    await fireEvent.click(getByTestId('activity-projects'));
    await waitFor(() => expect(getByTestId('activity-projects').getAttribute('aria-current')).toBe('page'));
    expect(queryByTestId('approval-modal')).toBeNull();

    seedAwaiting('u1');
    await waitFor(() => expect(getByTestId('approval-modal')).not.toBeNull());
    expect((getByTestId('workbench') as Inert).inert).toBe(true);
    expect(queryByTestId('view-fleet')).toBeNull(); // the Fleet view was never opened
  });

  it('stays closed while the fleet store has not been started, whatever state it holds', async () => {
    seedAwaiting('u1');
    fleet.pendingLaunch = { task: 't', tier: 't1', mode: 'real', min_review_rounds: 2 };
    const { getByTestId, queryByTestId } = render(App);
    await waitFor(() => expect(getByTestId('workbench')).not.toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(queryByTestId('approval-modal')).toBeNull();
    expect((getByTestId('workbench') as Inert).inert).toBe(false);

    // ...and opens as soon as the store is started.
    startFleet();
    await waitFor(() => expect(getByTestId('approval-modal')).not.toBeNull());
  });

  it('confirms a staged real unit from the modal, and frees the workbench afterwards', async () => {
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('real1');
    startFleet();
    const req = { task: 'ship it', tier: 't2', mode: 'real', min_review_rounds: 3 } as const;
    const { getByTestId, queryByTestId } = render(App);
    fleet.requestRealLaunch(req);

    await waitFor(() => expect(getByTestId('approval-modal').textContent).toContain('Start a real unit?'));
    expect(create).not.toHaveBeenCalled(); // staged only
    await fireEvent.click(getByTestId('approval-approve'));

    await waitFor(() => expect(create).toHaveBeenCalledWith(req));
    await waitFor(() => expect(queryByTestId('approval-modal')).toBeNull());
    expect((getByTestId('workbench') as Inert).inert).toBe(false);
  });

  it('cancels a staged real unit without sending anything', async () => {
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('real2');
    startFleet();
    const { getByTestId, queryByTestId } = render(App);
    fleet.requestRealLaunch({ task: 'ship it', tier: 't2', mode: 'real', min_review_rounds: 3 });
    await waitFor(() => expect(getByTestId('approval-reject')).not.toBeNull());
    await fireEvent.click(getByTestId('approval-reject'));

    await waitFor(() => expect(queryByTestId('approval-modal')).toBeNull());
    expect(create).not.toHaveBeenCalled();
    expect(fleet.pendingLaunch).toBeNull();
  });

  it('shows a failed confirmation on the Fleet view’s form, even if confirmed from another view', async () => {
    vi.spyOn(api, 'createMission').mockRejectedValue(new Error('create mission failed: 503 docker down'));
    startFleet();
    const { getByTestId } = render(App);
    fleet.requestRealLaunch({ task: 'ship it', tier: 't2', mode: 'real', min_review_rounds: 3 });
    await waitFor(() => expect(getByTestId('approval-approve')).not.toBeNull());
    await fireEvent.click(getByTestId('approval-approve')); // answered while Sessions is in front

    await waitFor(() => expect(fleetControl.launchError).not.toBeNull());
    await fireEvent.click(getByTestId('activity-fleet'));
    const error = await waitFor(() => getByTestId('fleet-launch-error'));
    expect(error.textContent).toContain('503 docker down');
  });
});
