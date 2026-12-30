import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { defaultConfig } from '../config.svelte';
import { Preferences } from '../preferences.svelte';
import type { AppConfig } from '../sessions/types';
import PlanUsageSettings from '../../views/settings/PlanUsageSettings.svelte';
import { tellOfCrossing } from './alert';
import { rowsOf, type UsageRow } from './logic';
import PlanUsagePanel from './PlanUsagePanel.svelte';
import type { PlanUsageReading, PlanWindow } from './types';

// Every figure here is made up.

const HOUR = 3_600_000;
const NOW = new Date(2030, 0, 1, 12, 0, 0).getTime();
const AT_1430 = new Date(2030, 0, 1, 14, 30).getTime();

const win = (kind: PlanWindow['kind'], utilization: number, resetsAtMs: number | null, label: string | null = null): PlanWindow => ({
  kind,
  label,
  utilization,
  utilizationPrecise: null,
  resetsAtMs,
});

function usageOf(windows: PlanWindow[] | null, over: { running?: boolean; reading?: PlanUsageReading | null; loading?: boolean; rejected?: string[]; burn?: Record<string, number> } = {}) {
  const rows: UsageRow[] = rowsOf(windows ?? [], { nowMs: NOW, rejected: new Set(over.rejected), burn: new Map(Object.entries(over.burn ?? {})) });
  const reading: PlanUsageReading | null = over.reading !== undefined ? over.reading : windows ? { state: 'windows', windows, readAtMs: NOW } : null;
  return { running: over.running ?? true, reading, loading: over.loading ?? false, rows, refresh: vi.fn(async () => {}) };
}

function show(usage: ReturnType<typeof usageOf>) {
  const onclose = vi.fn();
  const onsettings = vi.fn();
  return { ...render(PlanUsagePanel, { usage, onclose, onsettings }), onclose, onsettings, usage };
}

afterEach(cleanup);

describe('PlanUsagePanel.svelte', () => {
  it('has a row per window in use: neutral under 80%, "80%+" from 80%, the limit at 100%', () => {
    const { getAllByTestId, queryByTestId } = show(
      usageOf(
        [win('fiveHour', 79, NOW + 2 * HOUR + 14 * 60_000), win('sevenDay', 80, NOW + 3 * 24 * HOUR), win('sevenDayOpus', 100, AT_1430), win('model', 12, null, 'Fable')],
        { burn: { fiveHour: 12 } },
      ),
    );
    const rows = getAllByTestId('plan-usage-row');
    expect(rows.map((row) => [row.dataset.window, row.dataset.level])).toEqual([
      ['fiveHour', 'neutral'],
      ['sevenDay', 'warning'],
      ['sevenDayOpus', 'limit'],
      ['model:Fable', 'neutral'],
    ]);
    const [five, week, opus, model] = rows;
    expect(five.textContent).toContain('5-hour');
    expect(five.textContent).toContain('79%');
    expect(five.textContent).toContain('resets in 2 h 14 m');
    expect(five.textContent).toContain('using 12% an hour, full in 1 h 45 m');
    expect(five.querySelector('[data-testid="plan-usage-warning"]')).toBeNull();
    // The local clock time is on the hover.
    expect(five.title).toBe('Resets at 14:14');
    expect(week.textContent).toContain('Week');
    expect(week.querySelector('[data-testid="plan-usage-warning"]')!.textContent).toBe('80%+');
    expect(week.textContent).toContain('resets in 3 d');
    expect(opus.textContent).toContain('Week (Opus)');
    expect(opus.textContent).toContain('limit reached, resets at 14:30');
    expect(opus.querySelector('[data-testid="plan-usage-warning"]')).toBeNull();
    expect(model.textContent).toContain('Week (Fable)');
    expect(model.textContent).toContain('12%');
    // The bar says the same to a screen reader, and never runs past its track.
    const bars = rows.map((row) => row.querySelector('[role="progressbar"]')!);
    expect(bars.map((bar) => [bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuetext')])).toEqual([
      ['79', '79% used'],
      ['80', '80% used'],
      ['100', '100% used'],
      ['12', '12% used'],
    ]);
    expect(bars.map((bar) => (bar.firstElementChild as HTMLElement).style.width)).toEqual(['79%', '80%', '100%', '12%']);
    for (const id of ['plan-usage-off', 'plan-usage-none', 'plan-usage-unavailable', 'plan-usage-reading']) expect(queryByTestId(id)).toBeNull();
  });

  it('shows a window that refuses requests as at its limit, whatever its figure', () => {
    const { getByTestId } = show(usageOf([win('fiveHour', 64, AT_1430)], { rejected: ['fiveHour'] }));
    const row = getByTestId('plan-usage-row');
    expect(row.dataset.level).toBe('limit');
    expect(row.textContent).toContain('64%');
    expect(row.textContent).toContain('limit reached, resets at 14:30');
  });

  it('says so when the login has no plan limits, and shows no rows', () => {
    const { getByTestId, queryAllByTestId } = show(usageOf(null, { reading: { state: 'noPlanLimits', readAtMs: NOW } }));
    expect(getByTestId('plan-usage-none').textContent).toBe('No plan limits for this login');
    expect(queryAllByTestId('plan-usage-row')).toEqual([]);
  });

  it('says "Usage unavailable" and why, and shows no numbers', () => {
    const { getByTestId, queryAllByTestId } = show(usageOf(null, { reading: { state: 'unavailable', reason: 'The usage answer has a shape this version does not know.' } }));
    const said = getByTestId('plan-usage-unavailable').textContent!;
    expect(said).toContain('Usage unavailable');
    expect(said).toContain('The usage answer has a shape this version does not know.');
    expect(queryAllByTestId('plan-usage-row')).toEqual([]);
    expect(getByTestId('plan-usage-panel').textContent).not.toMatch(/\d%/);
  });

  it('says it is reading before the first answer, and that nothing is in use when no window is', () => {
    expect(show(usageOf(null)).getByTestId('plan-usage-reading').textContent).toBe('Reading plan usage…');
    cleanup();
    expect(show(usageOf([])).getByTestId('plan-usage-idle').textContent).toBe('No plan window is in use right now.');
  });

  it('while the setting is off, says how to turn it on, and offers nothing to read', async () => {
    const { getByTestId, queryByTestId, onsettings, usage } = show(usageOf(null, { running: false }));
    expect(getByTestId('plan-usage-off').textContent).toContain('Turn on “Show plan usage” in Settings');
    expect(queryByTestId('plan-usage-refresh')).toBeNull();
    await fireEvent.click(getByTestId('plan-usage-open-settings'));
    expect(onsettings).toHaveBeenCalledOnce();
    expect(usage.refresh).not.toHaveBeenCalled();
  });

  it('reads again when asked, and not while a reading is under way', async () => {
    const { getByTestId, usage } = show(usageOf([win('fiveHour', 10, null)]));
    await fireEvent.click(getByTestId('plan-usage-refresh'));
    expect(usage.refresh).toHaveBeenCalledOnce();
    cleanup();
    const busy = show(usageOf([win('fiveHour', 10, null)], { loading: true }));
    expect((busy.getByTestId('plan-usage-refresh') as HTMLButtonElement).disabled).toBe(true);
  });

  it('takes the keyboard, and closes on Escape and on a press elsewhere', async () => {
    const { getByTestId, onclose } = show(usageOf([win('fiveHour', 10, null)]));
    const panel = getByTestId('plan-usage-panel');
    expect(document.activeElement).toBe(panel);
    expect([panel.getAttribute('role'), panel.getAttribute('aria-label')]).toEqual(['dialog', 'Plan usage']);
    await fireEvent.pointerDown(panel);
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(panel, { key: 'Escape' });
    expect(onclose).toHaveBeenCalledTimes(1);
    await fireEvent.pointerDown(document.body);
    expect(onclose).toHaveBeenCalledTimes(2);
  });

  it('closes on Escape from wherever the focus has gone, and keeps that Escape to itself', async () => {
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    // What Settings does with an Escape nobody took: back to Sessions.
    const outer = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
    document.body.addEventListener('keydown', outer);
    try {
      const { onclose } = show(usageOf([win('fiveHour', 10, null)]));
      // Tabbed out of the panel, which holds no focus trap.
      elsewhere.focus();
      await fireEvent.keyDown(elsewhere, { key: 'a' });
      expect(onclose).not.toHaveBeenCalled();
      await fireEvent.keyDown(elsewhere, { key: 'Escape', isComposing: true });
      expect(onclose).not.toHaveBeenCalled();
      const before = outer.mock.calls.length;
      await fireEvent.keyDown(elsewhere, { key: 'Escape' });
      expect(onclose).toHaveBeenCalledTimes(1);
      // The view under it does not act on the same key.
      expect(outer.mock.calls.length).toBe(before);
      cleanup();
      // Closed, it takes no more keys.
      await fireEvent.keyDown(elsewhere, { key: 'Escape' });
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(outer.mock.calls.length).toBe(before + 1);
    } finally {
      document.body.removeEventListener('keydown', outer);
      elsewhere.remove();
    }
  });
});

describe('the setting', () => {
  function prefsOver(ui: AppConfig['ui'] = {}) {
    const config = { value: { ...defaultConfig(), ui } as AppConfig, update: (change: (draft: AppConfig) => void) => change(config.value) };
    return { config, prefs: new Preferences(config, 'other') };
  }

  it('is off unless the operator turned it on', () => {
    expect(prefsOver().prefs.planUsage).toBe(false);
    expect(prefsOver({ workbench: { planUsage: 'yes' } }).prefs.planUsage).toBe(false);
    expect(prefsOver({ workbench: { planUsage: true } }).prefs.planUsage).toBe(true);
  });

  it('is saved where the backend reads it, and says what turning it on does', async () => {
    const { config, prefs } = prefsOver();
    const { getByTestId } = render(PlanUsageSettings, { prefs });
    const box = getByTestId('plan-usage-on') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(getByTestId('settings-plan-usage').textContent!.replace(/\s+/g, ' ')).toContain('claude asks claude.ai on your account');
    await fireEvent.click(box);
    expect((config.value.ui.workbench as Record<string, unknown>).planUsage).toBe(true);
    await fireEvent.click(box);
    expect((config.value.ui.workbench as Record<string, unknown>).planUsage).toBe(false);
  });
});

describe('telling of a crossing', () => {
  const rows = rowsOf([win('fiveHour', 84, NOW + 70 * 60_000)], { nowMs: NOW, rejected: new Set(), burn: new Map() });
  const port = () => ({ notify: vi.fn(async () => {}), flash: vi.fn() });

  it('raises the notification and the flash a waiting session raises', () => {
    const p = port();
    expect(tellOfCrossing(rows, p, { enabled: true, onlyInBackground: true }, false)).toBe(true);
    expect(p.notify).toHaveBeenCalledExactlyOnceWith('5-hour plan window is 80%+ used', '84% used, resets in 1 h 10 m');
    expect(p.flash).toHaveBeenCalledOnce();
  });

  it('does not flash a window that has the focus, as a waiting session does not', () => {
    const p = port();
    expect(tellOfCrossing(rows, p, { enabled: true, onlyInBackground: false }, true)).toBe(true);
    expect(p.notify).toHaveBeenCalledOnce();
    expect(p.flash).not.toHaveBeenCalled();
  });

  it('keeps to the notification settings', () => {
    const p = port();
    expect(tellOfCrossing(rows, p, { enabled: false, onlyInBackground: false }, false)).toBe(false);
    expect(tellOfCrossing(rows, p, { enabled: true, onlyInBackground: true }, true)).toBe(false);
    expect(tellOfCrossing([], p, { enabled: true, onlyInBackground: false }, false)).toBe(false);
    expect(p.notify).not.toHaveBeenCalled();
    expect(p.flash).not.toHaveBeenCalled();
    expect(tellOfCrossing(rows, p, { enabled: true, onlyInBackground: false }, true)).toBe(true);
  });
});
