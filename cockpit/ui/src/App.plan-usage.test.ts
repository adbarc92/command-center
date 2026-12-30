import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Plan usage (C7b) is started and stopped by the shell, by its setting alone. The shell's tests
// stand a stub in for the Sessions view and a counting fake for plan usage's backend. Every figure
// is made up.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));
const backend = vi.hoisted(() => ({ reads: 0, listeners: 0, hold: null as Promise<void> | null }));
vi.mock('./lib/usage/api', () => ({
  defaultPlanUsageApi: () => ({
    read: async () => {
      backend.reads++;
      if (backend.hold) await backend.hold;
      const now = Date.now();
      return {
        state: 'windows',
        readAtMs: now,
        windows: [{ kind: 'fiveHour', label: null, utilization: 42, utilizationPrecise: null, resetsAtMs: now + 2 * 3_600_000 }],
      };
    },
    onRateLimit: () => {
      backend.listeners++;
      return () => void backend.listeners--;
    },
  }),
}));

import { cleanup, render } from '@testing-library/svelte';
import App from './App.svelte';
import { appConfig, defaultConfig } from './lib/config.svelte';
import { sharedPreferences } from './lib/preferences.svelte';
import { workbench } from './lib/shell/workbench.svelte';
import { planUsage } from './lib/usage/store.svelte';

const prefs = sharedPreferences(appConfig);
const settle = () => vi.advanceTimersByTimeAsync(0);
const savedSetting = () => (JSON.parse(localStorage.getItem('command-center.config') ?? '{}').ui?.workbench ?? {}) as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  sessionStorage.clear();
  localStorage.clear();
  backend.reads = 0;
  backend.hold = null;
  appConfig.value = defaultConfig();
  appConfig.error = null;
});

afterEach(async () => {
  cleanup();
  planUsage.stop();
  workbench.reset();
  vi.useRealTimers();
  await appConfig.flush();
});

describe('App: plan usage follows its setting', () => {
  it('asks nothing while the setting is off', async () => {
    render(App);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([planUsage.running, backend.reads, backend.listeners]).toEqual([false, 0, 0]);
  });

  it('reads once the setting is saved as on, and forgets at once when it goes off', async () => {
    render(App);
    await settle();
    prefs.setPlanUsage(true);
    await settle();
    // Saved first: the backend goes by what is saved.
    expect(savedSetting().planUsage).toBe(true);
    expect([planUsage.running, backend.reads]).toEqual([true, 1]);
    expect(planUsage.rows.map((row) => row.percentText)).toEqual(['42%']);
    prefs.setPlanUsage(false);
    await settle();
    expect([planUsage.running, planUsage.reading, backend.listeners]).toEqual([false, null, 0]);
  });

  it('is not restarted by a change to another setting, made just after it is turned on or later', async () => {
    render(App);
    await settle();
    prefs.setPlanUsage(true);
    await settle();
    expect(backend.reads).toBe(1);
    const reading = planUsage.reading;
    expect(reading?.state).toBe('windows');

    // Other settings change: the readings, and what they have learnt, stay as they are.
    prefs.setNotifications(false);
    await settle();
    prefs.setDensity('compact');
    await vi.advanceTimersByTimeAsync(1000);
    prefs.setNotifyOnlyInBackground(false);
    await settle();
    expect(backend.reads).toBe(1);
    expect(planUsage.running).toBe(true);
    expect(planUsage.reading).toBe(reading);
    expect(backend.listeners).toBe(1);
  });

  it('is not restarted by a change to another setting while its first reading is under way', async () => {
    let release!: () => void;
    backend.hold = new Promise<void>((resolve) => (release = resolve));
    render(App);
    await settle();
    prefs.setPlanUsage(true);
    await settle();
    expect([backend.reads, planUsage.loading]).toEqual([1, true]);
    prefs.setNotifications(false);
    await settle();
    // Not asked a second time, over the first.
    expect(backend.reads).toBe(1);
    release();
    await settle();
    expect(planUsage.rows.map((row) => row.percentText)).toEqual(['42%']);
  });
});
