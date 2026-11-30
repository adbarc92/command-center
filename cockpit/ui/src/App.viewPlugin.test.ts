import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A recording stand-in for the real bridge: these tests are about when the shell builds and
// destroys it and what it hands it, not about the handshake (bridge.test.ts covers that).
const { bridges } = vi.hoisted(() => ({
  bridges: [] as Array<{
    frame: unknown;
    opts: { capabilities?: string[]; onKill?: (reason: string) => void };
    destroyed: number;
  }>,
}));
vi.mock('./lib/bridge', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/bridge')>();
  class FakeBridge {
    record: (typeof bridges)[number];
    constructor(frame: unknown, _host: unknown, opts: (typeof bridges)[number]['opts'] = {}) {
      this.record = { frame, opts, destroyed: 0 };
      bridges.push(this.record);
    }
    destroy() {
      this.record.destroyed++;
      // The real bridge's teardown kills its session, which reports `destroy` to the host.
      this.record.opts.onKill?.('destroy');
    }
  }
  return { ...real, PluginBridge: FakeBridge };
});
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));

import { render, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import App from './App.svelte';
import * as api from './lib/api';
import { HOST_CAPABILITIES } from './lib/bridge';

const ENTRY = 'activity-view:reference';

beforeEach(() => {
  bridges.length = 0;
  localStorage.clear();
  vi.spyOn(api, 'health').mockRejectedValue(new Error('no daemon in test'));
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('App view-plugin', () => {
  it('mounts the plugin in a sandboxed iframe only while it is in front', async () => {
    const { getByTestId, queryByTestId } = render(App);
    expect(queryByTestId('view-plugin-frame')).toBeNull();
    expect(bridges).toHaveLength(0);

    await fireEvent.click(getByTestId(ENTRY));
    const frame = await waitFor(() => getByTestId('view-plugin-frame'));
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts'); // never allow-same-origin
    expect(frame.getAttribute('src')).toMatch(/ccplugin.*\/reference\/index\.html$/);
    expect(frame.getAttribute('title')).toBe('Reference (view plugin)');
    // Inside the workbench, so an open approval overlay makes it inert with everything else.
    expect(getByTestId('workbench').contains(frame)).toBe(true);
  });

  it('builds the bridge with the iframe and gives it only the manifest’s granted capabilities', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId(ENTRY));
    await waitFor(() => expect(bridges).toHaveLength(1));

    expect(bridges[0].frame).toBe(getByTestId('view-plugin-frame'));
    // The reference manifest asks for `log-append` only; the host offers more than that.
    expect(bridges[0].opts.capabilities).toEqual(['log-append']);
    expect(HOST_CAPABILITIES.length).toBeGreaterThan(1);
  });

  it('destroys the bridge with its iframe, and lands on the view the operator chose', async () => {
    const { getByTestId, queryByTestId } = render(App);
    await fireEvent.click(getByTestId(ENTRY));
    await waitFor(() => expect(bridges).toHaveLength(1));

    await fireEvent.click(getByTestId('activity-projects'));
    await waitFor(() => expect(queryByTestId('view-plugin-frame')).toBeNull());
    expect(bridges[0].destroyed).toBe(1);
    expect(bridges).toHaveLength(1); // not rebuilt
    // The bridge's own teardown reports `destroy`; that must not override the destination.
    expect(getByTestId('activity-projects').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('false');
  });

  it('takes a plugin the bridge killed off screen and returns to Sessions', async () => {
    const { getByTestId, queryByTestId } = render(App);
    await fireEvent.click(getByTestId(ENTRY));
    await waitFor(() => expect(bridges).toHaveLength(1));

    bridges[0].opts.onKill?.('flood');
    flushSync();
    await waitFor(() => expect(queryByTestId('view-plugin-frame')).toBeNull());
    expect(getByTestId('activity-sessions').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('true');
  });

  it('builds a fresh bridge each time the plugin is opened', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId(ENTRY));
    await waitFor(() => expect(bridges).toHaveLength(1));
    await fireEvent.click(getByTestId('activity-sessions'));
    await waitFor(() => expect(bridges[0].destroyed).toBe(1));
    await fireEvent.click(getByTestId(ENTRY));
    await waitFor(() => expect(bridges).toHaveLength(2));
    expect(bridges[1].frame).not.toBe(bridges[0].frame);
  });
});
