// Locks in ST-6: plan usage (C7b) is off by default and asks nothing until it is turned on; on, the
// status bar and its panel show the plan windows, warn at 80%, mark a window that refuses requests,
// and raise the attention signal the first time a window reaches 80%. Every figure is made up.

import { expect, test } from '../harness/tauri-bridge';

const HOUR = 3600_000;

function windowsReading(now: number, fiveHour: number, sevenDay: number) {
  return {
    state: 'windows',
    readAtMs: now,
    windows: [
      { kind: 'fiveHour', label: null, utilization: fiveHour, utilizationPrecise: null, resetsAtMs: now + 2 * HOUR },
      { kind: 'sevenDay', label: null, utilization: sevenDay, utilizationPrecise: null, resetsAtMs: now + 72 * HOUR },
    ],
  };
}

test.describe('Plan usage (ST-6, C7b)', () => {
  test('is off by default and asks nothing; turned on in Settings it shows the windows; turned off it forgets them', async ({ page, vantage }) => {
    vantage.state.planUsage = windowsReading(Date.now(), 42, 83);
    await vantage.boot();

    const button = page.getByTestId('status-plan-usage');
    await expect(button).toHaveAttribute('aria-label', 'Plan usage (off)');
    await expect(button).toHaveText('');
    expect(vantage.ipcCalls('plan_usage_read')).toHaveLength(0);

    // The panel says how to turn it on, and still nothing is asked.
    await button.click();
    const panel = page.getByTestId('plan-usage-panel');
    await expect(panel.getByTestId('plan-usage-off')).toContainText('Turn on “Show plan usage” in Settings');
    expect(vantage.ipcCalls('plan_usage_read')).toHaveLength(0);
    await panel.getByTestId('plan-usage-open-settings').click();
    await expect(panel).toHaveCount(0);

    const section = page.getByTestId('settings-plan-usage');
    await expect(section).toBeVisible();
    await expect(section.getByTestId('plan-usage-on')).not.toBeChecked();
    await section.getByTestId('plan-usage-on').check();

    // Saved first, then read: the most used window is in the status bar.
    await expect.poll(() => vantage.ipcCalls('plan_usage_read').length).toBe(1);
    await expect(button).toHaveAttribute('data-level', 'warning');
    await expect(button).toContainText('83%');
    await expect(button).toContainText('80%+');

    await button.click();
    const rows = panel.getByTestId('plan-usage-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-level', 'neutral');
    await expect(rows.nth(0)).toContainText('5-hour');
    await expect(rows.nth(0)).toContainText('42%');
    await expect(rows.nth(0)).toContainText(/resets in 1 h 5\d m|resets in 2 h/);
    await expect(rows.nth(0)).toHaveAttribute('title', /^Resets /);
    await expect(rows.nth(1)).toHaveAttribute('data-level', 'warning');
    await expect(rows.nth(1)).toContainText('Week');
    await expect(rows.nth(1).getByTestId('plan-usage-warning')).toHaveText('80%+');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // Off again: the figure is gone at once, and nothing more is asked.
    await section.getByTestId('plan-usage-on').uncheck();
    await expect(button).toHaveAttribute('aria-label', 'Plan usage (off)');
    await expect(button).toHaveText('');
    const asked = vantage.ipcCalls('plan_usage_read').length;
    await vantage.emit('plan-usage://rate-limit', { window: 'five_hour', rejected: true, resetsAtMs: null });
    await page.waitForTimeout(500);
    expect(vantage.ipcCalls('plan_usage_read')).toHaveLength(asked);
    await expect(button).toHaveAttribute('data-level', 'none');
  });

  test('tells of the first crossing of 80%, marks a window that refuses requests, and never shows numbers it cannot read', async ({ page, vantage }) => {
    const now = Date.now();
    Object.assign(vantage.state.config.ui, { workbench: { planUsage: true, notifyOnlyInBackground: false } });
    vantage.state.planUsage = windowsReading(now, 60, 20);
    await page.addInitScript(() => {
      const sent: Array<{ title: string; body?: string }> = [];
      (window as unknown as { __sentNotifications: typeof sent }).__sentNotifications = sent;
      class FakeNotification {
        static permission = 'granted';
        static requestPermission = async () => 'granted';
        constructor(title: string, options?: { body?: string }) {
          sent.push({ title, body: options?.body });
        }
      }
      Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
    });
    const notices = () =>
      page.evaluate(() => (window as unknown as { __sentNotifications: Array<{ title: string; body?: string }> }).__sentNotifications.length);
    const flashes = () => vantage.ipcCalls('plugin:window|request_user_attention').filter((c) => (c.args.value as { type?: string } | null)?.type === 'Informational').length;

    await vantage.boot();
    const button = page.getByTestId('status-plan-usage');
    await expect(button).toContainText('60%');
    await expect(button).toHaveAttribute('data-level', 'neutral');
    const noticesBefore = await notices();
    const flashesBefore = flashes();

    // The 5-hour window reaches 80% while focused: notifies, and does not flash the taskbar.
    vantage.state.planUsage = windowsReading(now, 81, 20);
    await button.click();
    const panel = page.getByTestId('plan-usage-panel');
    await panel.getByTestId('plan-usage-refresh').click();
    await expect(button).toHaveAttribute('data-level', 'warning');
    await expect(panel.locator('[data-window="fiveHour"]').getByTestId('plan-usage-warning')).toHaveText('80%+');
    await expect.poll(notices).toBe(noticesBefore + 1);
    expect(flashes()).toBe(flashesBefore);

    // An open chat is told the weekly window refuses requests: marked at once, whatever its figure.
    await vantage.emit('plan-usage://rate-limit', { window: 'seven_day', rejected: true, resetsAtMs: now + 72 * HOUR });
    const week = panel.locator('[data-window="sevenDay"]');
    await expect(week).toHaveAttribute('data-level', 'limit');
    await expect(week).toContainText('20%');
    await expect(week).toContainText('limit reached, resets');
    await expect(button).toHaveAttribute('data-level', 'limit');

    // A shape this version does not know: said, with no numbers.
    vantage.state.planUsage = { state: 'unavailable', reason: 'The usage answer has a shape this version does not know (rate_limits).' };
    await panel.getByTestId('plan-usage-refresh').click();
    await expect(panel.getByTestId('plan-usage-unavailable')).toContainText('Usage unavailable');
    await expect(panel.getByTestId('plan-usage-row')).toHaveCount(0);
    await expect(button).toHaveText('');

    vantage.state.planUsage = { state: 'noPlanLimits', readAtMs: now };
    await panel.getByTestId('plan-usage-refresh').click();
    await expect(panel.getByTestId('plan-usage-none')).toHaveText('No plan limits for this login');
  });

  test('flashes the taskbar when crossing 80% while unfocused', async ({ page, vantage }) => {
    const now = Date.now();
    Object.assign(vantage.state.config.ui, { workbench: { planUsage: true, notifyOnlyInBackground: true } });
    vantage.state.planUsage = windowsReading(now, 60, 20);
    await page.addInitScript(() => {
      Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true });
      class FakeNotification {
        static permission = 'granted';
        static requestPermission = async () => 'granted';
        constructor() {}
      }
      Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
    });
    const flashes = () => vantage.ipcCalls('plugin:window|request_user_attention').filter((c) => (c.args.value as { type?: string } | null)?.type === 'Informational').length;

    await vantage.boot();
    const button = page.getByTestId('status-plan-usage');
    await expect(button).toContainText('60%');
    const before = flashes();

    vantage.state.planUsage = windowsReading(now, 81, 20);
    await button.click();
    const panel = page.getByTestId('plan-usage-panel');
    await panel.getByTestId('plan-usage-refresh').click();
    await expect(panel.locator('[data-window="fiveHour"]').getByTestId('plan-usage-warning')).toHaveText('80%+');
    await expect.poll(flashes).toBe(before + 1);
  });
});
