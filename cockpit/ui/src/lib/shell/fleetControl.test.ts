import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// `fleetd_start` is a Tauri command; the mock must be in place before the module under
// test imports `invoke`.
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

import * as api from '../api';
import { FleetStore } from '../store.svelte';
import { FleetControl, reason } from './fleetControl.svelte';

const HEALTH = { docker: true, anthropic_key: true, version: '0.1.0' };
const REQ: api.CreateReq = { task: 'add sum', tier: 't1', mode: 'demo', min_review_rounds: 2 };

/** Pretend to be inside (or outside) the desktop shell. */
function setShell(on: boolean) {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

let store: FleetStore;
let control: FleetControl;

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  store = new FleetStore();
  control = new FleetControl(store, { attempts: 3, delayMs: 0 });
});

afterEach(() => {
  setShell(false);
  vi.restoreAllMocks();
});

describe('FleetControl.probe', () => {
  it('connects the store when a daemon already answers, with a single request', async () => {
    const health = vi.spyOn(api, 'health').mockResolvedValue(HEALTH);
    expect(await control.probe()).toBe(true);
    expect(store.started).toBe(true);
    // One look by the probe; the store's own connect then reads the health it shows.
    expect(health).toHaveBeenCalledTimes(2);
    expect(invokeMock).not.toHaveBeenCalled(); // a probe never starts a daemon
  });

  it('leaves the store off when nothing answers, and does not retry', async () => {
    const health = vi.spyOn(api, 'health').mockRejectedValue(new Error('refused'));
    expect(await control.probe()).toBe(false);
    expect(store.started).toBe(false);
    expect(health).toHaveBeenCalledTimes(1);
    expect(control.startError).toBeNull(); // a quiet miss is not an error
  });
});

describe('FleetControl.start', () => {
  it('in the desktop shell: starts the daemon, waits for it to answer, then connects', async () => {
    setShell(true);
    const health = vi
      .spyOn(api, 'health')
      .mockRejectedValueOnce(new Error('not yet'))
      .mockRejectedValueOnce(new Error('not yet'))
      .mockResolvedValue(HEALTH);

    expect(await control.start()).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('fleetd_start', undefined);
    expect(invokeMock.mock.invocationCallOrder[0]).toBeLessThan(health.mock.invocationCallOrder[0]);
    expect(store.started).toBe(true);
    expect(control.startError).toBeNull();
    expect(control.starting).toBe(false);
  });

  it('reports why the daemon could not be started, and does not connect', async () => {
    setShell(true);
    invokeMock.mockRejectedValue('sidecar binary not found');
    const health = vi.spyOn(api, 'health').mockResolvedValue(HEALTH);

    expect(await control.start()).toBe(false);
    expect(control.startError).toBe('The fleet daemon could not be started: sidecar binary not found.');
    expect(health).not.toHaveBeenCalled();
    expect(store.started).toBe(false);
    expect(control.starting).toBe(false);
  });

  it('gives up after a bounded number of tries when a started daemon never answers', async () => {
    setShell(true);
    const health = vi.spyOn(api, 'health').mockRejectedValue(new Error('refused'));

    expect(await control.start()).toBe(false);
    expect(health).toHaveBeenCalledTimes(3); // the configured attempts, not a poll loop
    expect(control.startError).toContain('did not answer');
    expect(store.started).toBe(false);
  });

  it('outside the shell: never calls the backend, looks once, and says to run fleetd', async () => {
    const health = vi.spyOn(api, 'health').mockRejectedValue(new Error('refused'));

    expect(await control.start()).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(health).toHaveBeenCalledTimes(1);
    expect(control.startError).toContain('run fleetd yourself');
  });

  it('outside the shell: connects to a daemon the operator runs by hand', async () => {
    vi.spyOn(api, 'health').mockResolvedValue(HEALTH);
    expect(await control.start()).toBe(true);
    expect(store.started).toBe(true);
  });

  it('can be retried after a failure, and clears the old reason when it works', async () => {
    setShell(true);
    invokeMock.mockRejectedValueOnce('port in use');
    vi.spyOn(api, 'health').mockResolvedValue(HEALTH);

    expect(await control.start()).toBe(false);
    expect(control.startError).toContain('port in use');
    expect(await control.start()).toBe(true);
    expect(control.startError).toBeNull();
  });

  it('records who asked, so the shell knows whether to report a failure itself', async () => {
    vi.spyOn(api, 'health').mockRejectedValue(new Error('refused'));
    await control.start('app');
    expect(control.startOrigin).toBe('app');
    await control.start();
    expect(control.startOrigin).toBe('operator');
  });

  it('does nothing when the fleet is already running', async () => {
    setShell(true);
    store.started = true;
    expect(await control.start()).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('FleetControl.launch', () => {
  it('creates a demo unit at once', async () => {
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('u1');
    await control.launch(REQ);
    expect(create).toHaveBeenCalledWith(REQ);
    expect(store.units['u1']).toBeDefined();
    expect(control.launchError).toBeNull();
    expect(control.launching).toBe(false);
  });

  it('only stages a real unit: nothing reaches the daemon until it is confirmed', async () => {
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('u2');
    const real = { ...REQ, mode: 'real' as const };
    await control.launch(real);
    expect(create).not.toHaveBeenCalled();
    expect(store.pendingLaunch).toEqual(real);

    await control.confirmLaunch();
    expect(create).toHaveBeenCalledWith(real);
    expect(store.pendingLaunch).toBeNull();
    expect(store.units['u2']).toBeDefined();
  });

  it('says what happened when the daemon refuses the unit', async () => {
    vi.spyOn(api, 'createMission').mockRejectedValue(new Error('create mission failed: 429 global cap reached'));
    await control.launch(REQ);
    expect(control.launchError).toBe('The unit was not started: create mission failed: 429 global cap reached.');
    expect(control.launching).toBe(false);
  });

  it('says the daemon did not answer when the request could not be sent', async () => {
    vi.spyOn(api, 'createMission').mockRejectedValue(new TypeError('Failed to fetch'));
    await control.launch(REQ);
    expect(control.launchError).toContain('did not answer');
  });

  it('surfaces a failed confirmation of a real unit the same way, and clears it on the next try', async () => {
    const create = vi.spyOn(api, 'createMission').mockRejectedValueOnce(new Error('boom')).mockResolvedValue('u3');
    await control.launch({ ...REQ, mode: 'real' });
    await control.confirmLaunch();
    expect(control.launchError).toBe('The unit was not started: boom.');

    await control.launch(REQ);
    expect(control.launchError).toBeNull();
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('reason', () => {
  it('reads an Error, a string, or anything else as plain words', () => {
    expect(reason(new Error('no such command'))).toBe('no such command');
    expect(reason('Error: denied')).toBe('denied');
    expect(reason('')).toBe('no reason was given');
  });
});
