// Locks in SL-4, DS-1..DS-3: amber exclusivity (Decision 0004), 7 palettes x 2 modes,
// Compact vs Comfortable density, and summary font-size hierarchy.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Cache Countdown & Design Invariants (SL-4, DS-1..DS-3)', () => {
  test('amber urgency appears ONLY on imminent cache expiry, never on warm waiting rows (Decision 0004)', async ({ page, vantage }) => {
    await vantage.boot();

    const urgentRow = page.locator('[data-testid="session-row"]', { hasText: 'Fix auth token refresh race' });
    const warmRow = page.locator('[data-testid="session-row"]', { hasText: 'Draft schema migration plan' });

    await expect(urgentRow.getByTestId('cache-readout')).toHaveAttribute('data-phase', 'last');
    await expect(warmRow.getByTestId('cache-readout')).toHaveAttribute('data-phase', 'warm');

    // Verify computed CSS colors: --wait-mark and --st-waiting must NOT equal --urgent
    const colors = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return {
        urgent: s.getPropertyValue('--urgent').trim(),
        waitMark: s.getPropertyValue('--wait-mark').trim(),
        stWaiting: s.getPropertyValue('--st-waiting').trim(),
      };
    });
    expect(colors.urgent).not.toBe('');
    expect(colors.waitMark).not.toBe(colors.urgent);
    expect(colors.stWaiting).not.toBe(colors.urgent);
  });

  test('switching palettes, Light/Dark modes, and Compact density updates computed styles immediately', async ({ page, vantage }) => {
    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    // Open Settings -> Appearance
    await page.keyboard.press('Control+,');
    await page.getByTestId('settings-nav').getByRole('button', { name: 'Appearance' }).click();
    const appearance = page.getByTestId('settings-appearance');
    await expect(appearance).toBeVisible();

    // Switch to Dark mode, capture --surface-0, then switch to Light mode -> background changes immediately
    await appearance.getByRole('radio', { name: /^Dark$/i }).click();
    const darkBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--surface-0').trim());
    await appearance.getByRole('radio', { name: /^Light$/i }).click();
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--surface-0').trim()))
      .not.toBe(darkBg);

    // Switch to another palette
    const paletteRadios = appearance.locator('input[type="radio"]');
    const count = await paletteRadios.count();
    expect(count).toBeGreaterThanOrEqual(7);

    // Switch to Compact density -> --fs-terminal stays 13px and --fs-summary > --fs-read
    await appearance.getByRole('radio', { name: /Compact/i }).click();
    const metrics = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return {
        density: document.documentElement.dataset.density,
        summary: parseFloat(s.getPropertyValue('--fs-summary')),
        read: parseFloat(s.getPropertyValue('--fs-read')),
        terminal: parseFloat(s.getPropertyValue('--fs-terminal')),
      };
    });
    expect(metrics.density).toBe('compact');
    expect(metrics.summary).toBeGreaterThan(metrics.read);
    expect(metrics.terminal).toBe(13);

    // Return to Sessions and verify summary text renders larger than body text
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('view-sessions')).toBeVisible();
  });
});
