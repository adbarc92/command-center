import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import StatusBarView from './StatusBarView.svelte';
import { statusBar } from './statusbar.svelte';
import { fleetControl } from './fleetControl.svelte';
import { fleet } from '../store.svelte';
import { newUnit } from '../fleet';

// The shell renders what views contribute through the `statusBar` store, then its own two
// items: the fleet daemon's state (only once the fleet has been started) and the version.

beforeEach(() => {
  fleet.units = {};
  fleet.order = [];
  fleet.daemon = null;
  fleet.started = false;
  fleetControl.starting = false;
  fleetControl.startError = null;
  fleetControl.startOrigin = 'operator';
});

afterEach(() => {
  cleanup();
  statusBar.clear('sessions');
  statusBar.clear('other');
  fleet.started = false;
});

describe('StatusBarView.svelte', () => {
  it('renders contributed items in their group: left by default, right when asked', () => {
    statusBar.set('sessions', [
      { id: 'waiting', text: '2 waiting' },
      { id: 'cache', text: 'Cache 4:10', side: 'right' },
    ]);
    statusBar.set('other', [{ id: 'x', text: 'From another view', side: 'left' }]);
    const { getByTestId } = render(StatusBarView);

    const left = [...getByTestId('status-left').querySelectorAll('[data-testid="status-item"]')];
    expect(left.map((el) => el.textContent?.trim())).toEqual(['2 waiting', 'From another view']);
    const right = [...getByTestId('status-right').querySelectorAll('[data-testid="status-item"]')];
    expect(right.map((el) => el.textContent?.trim())).toEqual(['Cache 4:10']);
  });

  it('gives an item with a tone a leading dot in that tone, and a plain item none', () => {
    statusBar.set('sessions', [
      { id: 'a', text: 'Working', tone: 'working' },
      { id: 'b', text: 'Plain' },
    ]);
    const { getByTestId } = render(StatusBarView);
    const [toned, plain] = getByTestId('status-left').querySelectorAll('[data-testid="status-item"]');
    const dot = toned.querySelector('.ui-dot');
    expect(dot?.getAttribute('data-tone')).toBe('working');
    expect(toned.firstElementChild).toBe(dot); // the dot leads
    expect(plain.querySelector('.ui-dot')).toBeNull();
  });

  it('tells the shell whose item was clicked before running the item’s own handler', async () => {
    const calls: string[] = [];
    statusBar.set('sessions', [{ id: 'waiting', text: '2 waiting', onclick: () => calls.push('item') }]);
    const { getByTestId } = render(StatusBarView, {
      props: { onactivate: (owner: string) => calls.push(`activate ${owner}`) },
    });

    await fireEvent.click(getByTestId('status-left').querySelector('button')!);
    // The shell brings the owner's view to the front first, so the item's handler (which
    // selects a session) acts on a visible view.
    expect(calls).toEqual(['activate sessions', 'item']);
  });

  it('makes an item with onclick a button that calls it; other items are not buttons', async () => {
    const onclick = vi.fn();
    statusBar.set('sessions', [
      { id: 'go', text: 'Open', title: 'Opens something', onclick },
      { id: 'text', text: 'Just text' },
    ]);
    const { getByTestId } = render(StatusBarView);
    const [button, text] = getByTestId('status-left').querySelectorAll('[data-testid="status-item"]');
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('title')).toBe('Opens something');
    expect(text.tagName).not.toBe('BUTTON');
    await fireEvent.click(button);
    expect(onclick).toHaveBeenCalledOnce();
  });

  it('follows the store: a changed or cleared contribution updates the bar', () => {
    statusBar.set('sessions', [{ id: 'a', text: 'One' }]);
    const { getByTestId } = render(StatusBarView);
    expect(getByTestId('status-left').textContent).toContain('One');
    statusBar.set('sessions', [{ id: 'a', text: 'Two' }]);
    flushSync();
    expect(getByTestId('status-left').textContent).toContain('Two');
    statusBar.clear('sessions');
    flushSync();
    expect(getByTestId('status-left').querySelector('[data-testid="status-item"]')).toBeNull();
  });

  it('shows the app version on the right, after contributed items', () => {
    statusBar.set('sessions', [{ id: 'r', text: 'Right item', side: 'right' }]);
    const { getByTestId } = render(StatusBarView);
    const version = getByTestId('status-version');
    expect(version.textContent).toMatch(/^v\d+\.\d+\.\d+/);
    expect(getByTestId('status-right').lastElementChild).toBe(version);
  });

  it('says nothing about the fleet until it has been started', () => {
    const { queryByTestId } = render(StatusBarView);
    expect(queryByTestId('status-fleet')).toBeNull();
  });

  it('shows the daemon as connected with unit counts once started, and opens the Fleet view', async () => {
    fleet.started = true;
    fleet.daemon = { docker: true, anthropic_key: true, version: '0.1.0' };
    const working = newUnit('u1', 'a', 'T1');
    working.phase = 'building';
    const parked = newUnit('u2', 'b', 'T1');
    parked.phase = 'needs_human';
    fleet.units = { u1: working, u2: parked };
    fleet.order = ['u1', 'u2'];
    const onopenfleet = vi.fn();
    const { getByTestId } = render(StatusBarView, { props: { onopenfleet } });

    const item = getByTestId('status-fleet');
    expect(item.textContent).toContain('Fleet: 1 running, 1 needs you');
    expect(item.querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('waiting');
    await fireEvent.click(item);
    expect(onopenfleet).toHaveBeenCalledOnce();
  });

  it('shows the daemon as unreachable when a started fleet has no health', () => {
    fleet.started = true;
    fleet.daemon = null;
    const { getByTestId } = render(StatusBarView);
    const item = getByTestId('status-fleet');
    expect(item.textContent).toContain('daemon unreachable');
    expect(item.querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('error');
  });

  it('reports an autostart that failed, with the reason as the tooltip', () => {
    fleetControl.startError = 'The fleet daemon could not be started: no sidecar.';
    fleetControl.startOrigin = 'app';
    const { getByTestId } = render(StatusBarView);
    const item = getByTestId('status-fleet');
    expect(item.textContent).toContain('Fleet: not started');
    expect(item.getAttribute('title')).toBe('The fleet daemon could not be started: no sidecar.');
  });

  it('stays quiet about a failed press of the Fleet view’s own button (it is shown there)', () => {
    fleetControl.startError = 'No fleet daemon is answering.';
    fleetControl.startOrigin = 'operator';
    const { queryByTestId } = render(StatusBarView);
    expect(queryByTestId('status-fleet')).toBeNull();
  });

  it('shows that the daemon is starting', () => {
    fleetControl.starting = true;
    const { getByTestId } = render(StatusBarView);
    expect(getByTestId('status-fleet').textContent).toContain('Fleet: starting');
    expect(getByTestId('status-fleet').querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('working');
  });
});
