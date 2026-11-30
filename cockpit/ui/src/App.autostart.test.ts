import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: () => Promise.resolve(() => {}),
}));
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));

import { render, cleanup, waitFor } from '@testing-library/svelte';
import App from './App.svelte';
import * as api from './lib/api';
import { fleet } from './lib/store.svelte';
import { fleetControl } from './lib/shell/fleetControl.svelte';

// The other half of "the fleet engine is optional" (see App.shell.test.ts for the default):
// with `fleetAutostart` saved as true, the shell starts the daemon and the fleet store
// after the config has loaded, without the Fleet view ever being opened.
//
// This lives in its own file because the config store reads the saved config once per app
// run: every test here runs against a saved config with autostart on.

const HEALTH = { docker: true, anthropic_key: true, version: '0.1.0' };
const calls = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd);

beforeEach(() => {
  // The config store picked its browser (localStorage) backend at import; the shell flag
  // only makes `fleetControl` behave as it does inside the desktop app.
  localStorage.setItem('command-center.config', JSON.stringify({ fleetAutostart: true }));
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  fleet.units = {};
  fleet.order = [];
  fleet.daemon = null;
  fleetControl.startError = null;
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string) => {
    if (cmd === 'plugins_list') return Promise.resolve([]);
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('App with fleetAutostart on', () => {
  it('starts the daemon and the fleet store after the config loads, with Sessions still in front', async () => {
    vi.spyOn(api, 'health').mockResolvedValue(HEALTH);
    const { getByTestId, queryByTestId } = render(App);

    await waitFor(() => expect(fleet.started).toBe(true));
    expect(calls('fleetd_start')).toHaveLength(1);
    expect(getByTestId('activity-sessions').getAttribute('aria-current')).toBe('page');
    expect(queryByTestId('view-fleet')).toBeNull(); // the Fleet view was not opened to do it
    await waitFor(() => expect(getByTestId('status-fleet').textContent).toContain('Fleet: 0 running'));
  });

  it('reports a failed autostart in the status bar instead of failing silently', async () => {
    vi.spyOn(api, 'health').mockResolvedValue(HEALTH);
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'plugins_list') return Promise.resolve([]);
      if (cmd === 'fleetd_start') return Promise.reject('fleetd sidecar is missing');
      return Promise.resolve(undefined);
    });
    const { getByTestId } = render(App);

    const item = await waitFor(() => getByTestId('status-fleet'));
    expect(item.textContent).toContain('Fleet: not started');
    expect(item.getAttribute('title')).toContain('fleetd sidecar is missing');
    expect(fleet.started).toBe(false);
  });
});
