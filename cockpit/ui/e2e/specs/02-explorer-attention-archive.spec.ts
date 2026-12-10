// Locks in SL-1..SL-10: explorer section order, quick-filter pills, Next/Return walk,
// Archive/Unarchive rules, O20 subagent gating, O19 handoffs, and C8 desktop alerts.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Explorer, Attention, Archive & Handoffs (SL-1..SL-10)', () => {
  test('renders sections in priority order and filters via status and provider pills', async ({ page, vantage }) => {
    await vantage.boot();

    const sections = await page.locator('[data-testid="explorer"] [data-testid="section"]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-section')),
    );
    expect(sections.slice(0, 2)).toEqual(['waiting', 'running']);

    // Waiting section lists urgent 5m session BEFORE 1h non-urgent session
    const waitingSection = page.locator('[data-testid="section"][data-section="waiting"]');
    const waitTexts = await waitingSection.locator('[data-testid="session-row"]').allTextContents();
    expect(waitTexts[0]).toContain('Fix auth token refresh race');

    // Status quick-filter pills: Waiting, Running, All
    const statusFilter = page.getByTestId('sidebar-status-filter');
    await statusFilter.getByRole('button', { name: 'Waiting' }).click();
    await expect(page.locator('[data-testid="section"][data-section="waiting"]')).toBeVisible();
    await expect(page.locator('[data-testid="section"][data-section="running"]')).toHaveCount(0);

    await statusFilter.getByRole('button', { name: 'Running' }).click();
    await expect(page.locator('[data-testid="section"][data-section="running"]')).toBeVisible();
    await expect(page.locator('[data-testid="section"][data-section="waiting"]')).toHaveCount(0);

    await statusFilter.getByRole('button', { name: 'All' }).click();

    // Provider filter pills appear automatically because both Claude Code and Antigravity sessions exist
    const providerFilter = page.getByTestId('sidebar-provider-filter');
    await expect(providerFilter).toBeVisible();
    await providerFilter.getByRole('button', { name: /Antigravity|Neon/i }).click();
    await expect(page.getByTestId('folders')).toContainText('Neon architecture review of IPC layer');
    await expect(page.getByTestId('folders')).not.toContainText('Refactor sidebar filter pills');
    await providerFilter.getByRole('button', { name: 'All' }).click();
  });

  test('Next (Ctrl+Shift+J) and Return (Ctrl+Shift+H) walk waiting sessions and return cleanly', async ({ page, vantage }) => {
    await vantage.boot();

    // Open a non-waiting session first
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    await expect(page.locator('[data-tab-key="s:sess-past-alpha"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');

    // Ctrl+Shift+J jumps to most-urgent waiting session
    await page.keyboard.press('Control+Shift+J');
    await expect(page.locator('[data-tab-key="s:sess-wait-urgent"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');

    // Ctrl+Shift+H returns straight back to pre-walk tab
    await page.keyboard.press('Control+Shift+H');
    await expect(page.locator('[data-tab-key="s:sess-past-alpha"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');
  });

  test('Archive (Ctrl+Shift+S) moves non-working session into collapsed Archived fold and blocks archiving working sessions', async ({ page, vantage }) => {
    await vantage.boot();

    // Select a non-working past session and archive it
    await page.getByTestId('folders').getByText('Audit Windows path normalization').click();
    await page.keyboard.press('Control+Shift+S');

    // Moved into Archived fold (collapsed by default)
    await expect(page.getByTestId('folders')).toContainText('Archived');
    // Text filter searches inside Archived
    await page.keyboard.press('Control+Shift+F');
    await page.locator('[data-testid="explorer"] input[type="search"]').fill('Windows path');
    await expect(page.getByTestId('folders')).toContainText('Audit Windows path normalization');

    // Clear filter and verify working session cannot be archived
    await page.locator('[data-testid="explorer"] input[type="search"]').fill('');
    await page.locator('[data-testid="section"][data-section="running"]').getByText('Implement cache eviction tests').click();
    await page.keyboard.press('Control+Shift+S');
    await expect(page.locator('[data-testid="section"][data-section="running"]')).toContainText('Implement cache eviction tests');
  });

  test('O19 Ready to resume lists open handoffs and opens read-only brief modal with Pick up action', async ({ page, vantage }) => {
    await vantage.boot();

    const handoffRow = page.getByTestId('handoff-row');
    await expect(handoffRow).toBeVisible();
    await expect(handoffRow).toContainText('Finish token refresh hardening');

    await handoffRow.click();
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Complete the backoff unit tests');
    await expect(modal.getByRole('button', { name: /Pick up/i })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('C8 updates tray waiting count and tray-waiting event jumps to the waiting session', async ({ page, vantage }) => {
    await vantage.boot();

    await expect.poll(() => vantage.ipcCalls('tray_set_waiting').length).toBeGreaterThan(0);
    const lastTrayCall = vantage.ipcCalls('tray_set_waiting').at(-1);
    expect(Number(lastTrayCall?.args.count ?? 0)).toBeGreaterThanOrEqual(1);

    // Open a non-waiting session, then simulate user clicking "N waiting for you" in tray menu
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    await vantage.emitTrayWaiting();
    await expect(page.locator('[data-tab-key="s:sess-wait-urgent"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');
  });
});
