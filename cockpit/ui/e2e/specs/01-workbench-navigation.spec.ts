// Locks in WB-1..WB-7, DS-4: workbench shell, zero overflow, preview vs pinned tabs,
// split groups, Switcher (Ctrl+K), Command Palette (Ctrl+Shift+P), History (Ctrl+Shift+Y),
// and Settings view isolation.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Workbench & Navigation (WB-1..WB-7)', () => {
  test('boots cleanly to Sessions view with zero horizontal overflow at 1440x900 and 980x640', async ({ page, vantage }) => {
    await vantage.boot();
    await expect(page.getByTestId('view-sessions')).toBeVisible();
    await expect(page.getByTestId('explorer')).toBeVisible();
    await expect(page.getByTestId('graph-pane')).toBeVisible();

    for (const vp of [
      { width: 1440, height: 900 },
      { width: 980, height: 640 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `horizontal overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(1);
    }
  });

  test('single-click opens an italic preview tab replaced by next click; double-click pins; no duplicates', async ({ page, vantage }) => {
    await vantage.boot();

    // Single-click first past session -> preview tab
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').click();
    const firstTab = page.locator('[data-tab-key="s:sess-past-alpha"] [role="tab"]');
    await expect(firstTab).toBeVisible();
    await expect(page.getByTestId('conversation').filter({ hasText: 'Added monochrome quick filter pills' })).toBeVisible();

    // Single-click another past session -> replaces preview tab rather than duplicating
    await page.getByTestId('folders').getByText('Neon architecture review of IPC layer').click();
    await expect(page.locator('[data-tab-key="s:sess-neon-past"] [role="tab"]')).toBeVisible();
    await expect(firstTab).toHaveCount(0);

    // Double-click pins it, so next single-click opens a separate preview tab
    await page.getByTestId('folders').getByText('Neon architecture review of IPC layer').dblclick();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').click();
    await expect(page.locator('[data-tab-key="s:sess-neon-past"] [role="tab"]')).toHaveCount(1);
    await expect(page.locator('[data-tab-key="s:sess-past-alpha"] [role="tab"]')).toHaveCount(1);

    // Clicking an already-open session selects it without duplicating
    await page.getByTestId('folders').getByText('Neon architecture review of IPC layer').click();
    await expect(page.locator('[data-tab-key="s:sess-neon-past"] [role="tab"]')).toHaveCount(1);
  });

  test('Switcher (Ctrl+K), Command Palette (Ctrl+Shift+P), and History (Ctrl+Shift+Y) navigate and close cleanly', async ({ page, vantage }) => {
    await vantage.boot();

    // Ctrl+K Switcher
    await page.keyboard.press('Control+k');
    const switcherDialog = page.getByRole('dialog', { name: /Go to|Switch/i });
    await expect(switcherDialog).toBeVisible();
    await page.keyboard.type('Refactor sidebar');
    await page.keyboard.press('Enter');
    await expect(switcherDialog).toHaveCount(0);
    await expect(page.locator('[data-tab-key="s:sess-past-alpha"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');

    // Ctrl+Shift+P Command Palette opens with `>` listing commands including Neon & Work Graph
    await page.keyboard.press('Control+Shift+P');
    await expect(switcherDialog).toBeVisible();
    const input = switcherDialog.locator('input');
    await expect(input).toHaveValue(/^>/);
    await expect(switcherDialog).toContainText('New Antigravity (Neon) session');
    await expect(switcherDialog).toContainText('Show or hide the work graph');
    await page.keyboard.press('Escape');
    await expect(switcherDialog).toHaveCount(0);

    // Ctrl+Shift+Y History search
    await page.keyboard.press('Control+Shift+Y');
    const historyView = page.getByTestId('history');
    await expect(historyView).toBeVisible();
    await historyView.locator('input[type="search"], input[type="text"]').first().fill('Windows path');
    await expect(historyView).toContainText('Audit Windows path normalization');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(historyView).toHaveCount(0);
  });

  test('splits into side-by-side tab groups and toggles Settings view without losing open Sessions', async ({ page, vantage }) => {
    await vantage.boot();

    // Open two pinned sessions
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    await page.getByTestId('folders').getByText('Neon architecture review of IPC layer').dblclick();
    await expect(page.getByTestId('group')).toHaveCount(1);

    // Split with Ctrl+Shift+\
    await page.keyboard.press('Control+Shift+Backslash');
    await expect(page.getByTestId('group')).toHaveCount(2);

    // Switch to Settings via Ctrl+, -> Sessions stays mounted (hidden), Escape returns
    await page.keyboard.press('Control+,');
    await expect(page.getByTestId('settings-view')).toBeVisible();
    await expect(page.getByTestId('view-sessions')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('view-sessions')).toBeVisible();
    await expect(page.getByTestId('group')).toHaveCount(2);
  });
});
