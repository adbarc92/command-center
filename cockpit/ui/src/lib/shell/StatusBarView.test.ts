import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { defaultConfig } from '../config.svelte';
import { Preferences } from '../preferences.svelte';
import type { SessionsStore } from '../sessions/store.svelte';
import StatusBarView from './StatusBarView.svelte';
import { workbench } from './workbench.svelte';

// The bottom bar: Settings at its left, where the explorer's foot is, and Next and Return, which are
// Sessions' own (NextReturn.test.ts). The counts, the folder and the version it used to have are in
// the explorer, over the session and in Settings.

afterEach(() => {
  cleanup();
  workbench.reset();
});

describe('StatusBarView.svelte', () => {
  it('has Settings at its left, with its name and key, whether the explorer is there or not', async () => {
    const config = { value: defaultConfig(), update: () => {} };
    const prefs = new Preferences(config, 'other');
    for (const explorerOpen of [true, false]) {
      workbench.store = { prefs, explorerOpen, sidebarWidth: 300, next: null, returnPlace: null, solid: null } as unknown as SessionsStore;
      const run = vi.fn();
      workbench.register({ settings: { run } });
      const { getByTestId, queryByTestId, unmount } = render(StatusBarView);
      const gear = getByTestId('nav-settings');
      expect(getByTestId('status-bar').querySelector('button')).toBe(gear);
      expect([gear.getAttribute('aria-label'), gear.title, gear.getAttribute('aria-keyshortcuts')]).toEqual(['Settings', 'Settings (Ctrl+,)', 'Control+,']);
      expect(queryByTestId('nav-sessions')).toBeNull();
      await fireEvent.click(gear, { detail: 1 });
      expect(run).toHaveBeenLastCalledWith({ pointer: true });
      await fireEvent.click(gear); // as Enter does
      expect(run).toHaveBeenLastCalledWith({ pointer: false });
      unmount();
    }
  });

  it('goes back to Sessions from the same place', async () => {
    const { getByTestId, queryByTestId } = render(StatusBarView);
    workbench.show('settings');
    flushSync();
    expect(queryByTestId('nav-settings')).toBeNull();
    const back = getByTestId('nav-sessions');
    expect(getByTestId('status-bar').querySelector('button')).toBe(back);
    expect(back.getAttribute('aria-label')).toBe('Back to sessions');
    expect(back.title).toBe('Back to sessions (Escape)');
    await fireEvent.click(back, { detail: 1 });
    expect([workbench.view, workbench.byPointer]).toEqual(['sessions', true]);
  });

  it('keeps the keyboard on that button when it is what was pressed', async () => {
    const { getByTestId } = render(StatusBarView);
    workbench.register({ settings: { run: () => workbench.show('settings') } });
    flushSync();
    getByTestId('nav-settings').focus();
    await fireEvent.click(getByTestId('nav-settings'));
    flushSync();
    expect(document.activeElement).toBe(getByTestId('nav-sessions'));
  });

  it('has nothing else of its own', () => {
    const { getByTestId } = render(StatusBarView);
    expect(getByTestId('status-bar').textContent!.trim()).toBe('');
  });
});
