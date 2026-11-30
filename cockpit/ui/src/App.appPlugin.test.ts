import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// App.appPlugin integration: activating an app-plugin entry must never block the shell on the
// plugin's start sequence, and must never composite the child webview before the plugin is
// actually serving. Found by the Phase-6 interactive smoke (checklist 1.5): `plugin_launch`
// was a *synchronous* Tauri command, so it ran on the main event-loop thread and froze the
// whole UI for the duration of `docker compose build` + the health/ready probe budget.
//
// The fix makes `plugin_launch` return as soon as the sequence is spawned. That changes its
// contract: it is a *dispatch ack*, NOT a completion signal. These tests pin the consequence —
// lifecycle truth arrives only via `plugin://state` events.
//
// The Tauri mocks must be installed before App.svelte is imported (it imports invoke/listen at
// module scope), hence `vi.hoisted` for the state the factories close over.
const { invokeMock, listeners } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listeners: new Map<string, (e: { payload: { id: string; state: string } }) => void>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
// The real Sessions view hosts terminals; the shell's tests use a stub in its place.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, cb: (e: { payload: { id: string; state: string } }) => void) => {
    listeners.set(name, cb);
    return Promise.resolve(() => listeners.delete(name));
  },
}));

import { tick } from 'svelte';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import App from './App.svelte';
import { fleet } from './lib/store.svelte';
import * as api from './lib/api';

const ANNOUNCE = { id: 'announce', name: 'Announce', icon: '', url: 'http://localhost:3000' };
// The app's entry in the activity bar (it was a segment of the old top-bar switcher).
const TAB = 'activity-app:announce';

/** Push a `plugin://state` event the way the Rust `TauriEventSink` does. */
function emitState(id: string, state: string) {
  listeners.get('plugin://state')?.({ payload: { id, state } });
}

/** invoke() calls recorded for one command name. */
const calls = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd);

beforeEach(() => {
  // jsdom has no ResizeObserver; the rect-glue $effect constructs one as soon as an app
  // is in front. A no-op stub keeps that effect from throwing (rect glue is a GUI concern —
  // it is covered by smoke checklist 1.6, not here).
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );

  // Stub the network so a fleet start is inert in jsdom (as in App.overlay.test).
  vi.spyOn(api, 'health').mockRejectedValue(new Error('no daemon in test'));
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  localStorage.clear();
  fleet.units = {};
  fleet.order = [];
  fleet.selectedId = null;
  fleet.pendingLaunch = null;

  listeners.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string) => {
    if (cmd === 'plugins_list') return Promise.resolve([ANNOUNCE]);
    // Every other command (plugin_launch/show/hide/set_rect, scan_local_projects) acks.
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App app-plugin activation', () => {
  it('does not composite the webview until the plugin reports healthy', async () => {
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());

    await fireEvent.click(getByTestId(TAB));
    await waitFor(() => expect(calls('plugin_launch')).toHaveLength(1));

    // `plugin_launch` resolving means "sequence dispatched", not "app is up". Compositing
    // here would point the child webview at a URL that is not serving yet.
    expect(calls('plugin_show')).toHaveLength(0);

    // Intermediate lifecycle states must not composite either.
    emitState('announce', 'building');
    await tick();
    emitState('announce', 'starting');
    await tick();
    expect(calls('plugin_show')).toHaveLength(0);

    // Only `healthy` composites.
    emitState('announce', 'healthy');
    await waitFor(() => expect(calls('plugin_show')).toHaveLength(1));
  });

  it('never composites the webview when the start sequence fails', async () => {
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());

    await fireEvent.click(getByTestId(TAB));
    await waitFor(() => expect(calls('plugin_launch')).toHaveLength(1));

    emitState('announce', 'building');
    await tick();
    emitState('announce', 'error');
    await tick();

    expect(calls('plugin_show')).toHaveLength(0);
  });

  it('keeps the app’s lifecycle visible: a dot and a tooltip on its entry, and words in its place', async () => {
    const { getByTestId, queryByTestId } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());
    expect(getByTestId(TAB).getAttribute('aria-label')).toBe('Announce (app plugin)');
    expect(queryByTestId('activity-state-app:announce')).toBeNull(); // nothing known yet

    await fireEvent.click(getByTestId(TAB));
    await waitFor(() => expect(getByTestId(TAB).getAttribute('aria-current')).toBe('page'));

    emitState('announce', 'building');
    await waitFor(() => expect(getByTestId('activity-state-app:announce').getAttribute('data-tone')).toBe('working'));
    expect(getByTestId(TAB).getAttribute('title')).toBe('Announce (app plugin) (building)');
    expect(getByTestId('app-plugin-state').textContent).toContain('building');

    emitState('announce', 'healthy');
    await waitFor(() => expect(getByTestId('activity-state-app:announce').getAttribute('data-tone')).toBe('ok'));
    // Once it is up the native webview covers the rect, so the rect says nothing.
    expect(queryByTestId('app-plugin-state')).toBeNull();
  });

  it('says a failed app failed, and offers to start it again', async () => {
    const { getByTestId, getByText } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());
    await fireEvent.click(getByTestId(TAB));
    await waitFor(() => expect(calls('plugin_launch')).toHaveLength(1));

    emitState('announce', 'error');
    await waitFor(() => expect(getByTestId('activity-state-app:announce').getAttribute('data-tone')).toBe('error'));
    expect(getByTestId('app-plugin-state').textContent).toContain('failed to start');

    await fireEvent.click(getByText('Try starting it again'));
    await waitFor(() => expect(calls('plugin_launch')).toHaveLength(2));
  });

  it('parks the native webview when another view comes to the front', async () => {
    const { getByTestId, queryByTestId } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());
    await fireEvent.click(getByTestId(TAB));
    emitState('announce', 'healthy');
    await waitFor(() => expect(calls('plugin_show')).toHaveLength(1));
    // Sessions stays mounted behind the app, and is told it is not in front.
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('false');

    await fireEvent.click(getByTestId('activity-sessions'));
    await waitFor(() => expect(calls('plugin_hide')).toEqual([['plugin_hide', { id: 'announce' }]]));
    await waitFor(() => expect(queryByTestId('app-plugin-rect')).toBeNull());
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('true');
  });

  it('parks the native webview while the approval overlay is open, and restores it after', async () => {
    const { getByTestId } = render(App);
    await waitFor(() => expect(getByTestId(TAB)).not.toBeNull());
    await fireEvent.click(getByTestId(TAB));
    emitState('announce', 'healthy');
    await waitFor(() => expect(calls('plugin_show')).toHaveLength(1));
    expect(calls('plugin_hide')).toHaveLength(0);

    // A z-index cannot cover a native webview, so opening the overlay must park it.
    fleet.start();
    fleet.requestRealLaunch({ task: 't', tier: 't1', mode: 'real', min_review_rounds: 2 });
    await waitFor(() => expect(getByTestId('approval-modal')).not.toBeNull());
    await waitFor(() => expect(calls('plugin_hide')).toHaveLength(1));

    await fireEvent.click(getByTestId('approval-reject'));
    await waitFor(() => expect(calls('plugin_show')).toHaveLength(2));
  });
});
