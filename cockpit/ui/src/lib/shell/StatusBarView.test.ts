import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { defaultConfig } from '../config.svelte';
import { Preferences } from '../preferences.svelte';
import type { SessionsStore } from '../sessions/store.svelte';
import { highestRow, rowsOf } from '../usage/logic';
import type { PlanUsageReading, PlanWindow } from '../usage/types';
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

  // Plan usage (C7b). The figures are made up.
  describe('plan usage', () => {
    const NOW = new Date(2030, 0, 1, 12, 0, 0).getTime();
    const window = (kind: PlanWindow['kind'], utilization: number): PlanWindow => ({ kind, label: null, utilization, utilizationPrecise: null, resetsAtMs: NOW + 2 * 3_600_000 });
    function usageOf(windows: PlanWindow[] | null, rejected: string[] = []) {
      const rows = rowsOf(windows ?? [], { nowMs: NOW, rejected: new Set(rejected), burn: new Map() });
      const reading: PlanUsageReading | null = windows ? { state: 'windows', windows, readAtMs: NOW } : null;
      return { running: windows !== null, reading, loading: false, rows, highest: highestRow(rows), refresh: async () => {} };
    }

    it('while the setting is off, is only the way to the panel, which says how to turn it on', async () => {
      const { getByTestId, queryByTestId } = render(StatusBarView, { usage: usageOf(null) });
      const button = getByTestId('status-plan-usage');
      expect([button.textContent!.trim(), button.getAttribute('aria-label'), button.getAttribute('aria-expanded'), button.dataset.level]).toEqual(['', 'Plan usage (off)', 'false', 'none']);
      expect(queryByTestId('plan-usage-panel')).toBeNull();
      await fireEvent.click(button);
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(getByTestId('plan-usage-off')).toBeTruthy();
      // Outside the bar, which clips what is in it.
      expect(getByTestId('status-bar').contains(getByTestId('plan-usage-panel'))).toBe(false);
      workbench.settingsTab = 'advanced';
      await fireEvent.click(getByTestId('plan-usage-open-settings'));
      expect(queryByTestId('plan-usage-panel')).toBeNull();
      expect(workbench.view).toBe('settings');
      expect(workbench.settingsTab).toBe('providers');
    });

    it('shows the most used window, plainly under 80%', async () => {
      const { getByTestId, getAllByTestId, queryByTestId } = render(StatusBarView, { usage: usageOf([window('fiveHour', 42), window('sevenDay', 79)]) });
      const button = getByTestId('status-plan-usage');
      expect([button.textContent!.trim(), button.dataset.level]).toEqual(['79%', 'neutral']);
      expect(button.getAttribute('aria-label')).toBe('Plan usage: Week 79% used, resets in 2 h');
      await fireEvent.click(button);
      expect(getAllByTestId('plan-usage-row')).toHaveLength(2);
      await fireEvent.click(button);
      expect(queryByTestId('plan-usage-panel')).toBeNull();
    });

    it('says "80%+" from 80%, and "limit" at the limit or when the window refuses requests', () => {
      const said = (usage: ReturnType<typeof usageOf>) => {
        const { getByTestId, unmount } = render(StatusBarView, { usage });
        const button = getByTestId('status-plan-usage');
        const told = [button.textContent!.replace(/\s+/g, ' ').trim(), button.dataset.level];
        unmount();
        return told;
      };
      expect(said(usageOf([window('fiveHour', 80), window('sevenDay', 12)]))).toEqual(['80% 80%+', 'warning']);
      expect(said(usageOf([window('fiveHour', 100), window('sevenDay', 12)]))).toEqual(['100% limit', 'limit']);
      expect(said(usageOf([window('fiveHour', 30), window('sevenDay', 95)], ['fiveHour']))).toEqual(['30% limit', 'limit']);
    });
  });
});
