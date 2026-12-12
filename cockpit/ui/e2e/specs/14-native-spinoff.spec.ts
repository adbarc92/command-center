// Locks in SP-1..SP-3 (O17b / O21 provider-agnostic Spinoff Registry, Decision 0010):
// - Ctrl+Shift+O and /spinoff open SpinoffDialog across providers (Claude & Antigravity).
// - Queue for later writes docs/handoffs/spinoff-*.md (with optional queue: overnight), updates
//   Ready to resume immediately with Spinoff / Overnight badges, and supports Dismiss (handoff_close).
// - Start now opens a separate tab beside the current tab in the background without stealing focus,
//   and supports launching with any configured profile (e.g. Antigravity).

import { expect, test } from '../harness/tauri-bridge';

test.describe('Native Spinoff Registry (O17b / O21, SP-1..SP-3)', () => {
  test('queues a spinoff with Overnight tag via Ctrl+Shift+O, inspects it, and dismisses it', async ({ page, vantage }) => {
    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    await page.keyboard.press('Control+Shift+O');
    const dialog = page.getByTestId('spinoff-dialog');
    await expect(dialog).toBeVisible();

    await dialog.getByTestId('spinoff-goal').fill('Audit watcher reconnect edge cases');
    await dialog.getByTestId('spinoff-body').fill('Check reconnect backoff and stale handle cleanup.');
    await dialog.getByTestId('spinoff-overnight').check();
    await dialog.getByTestId('spinoff-submit').click();

    await expect(dialog).toHaveCount(0);
    expect(vantage.ipcCalls('handoff_create')).toHaveLength(1);

    const row = page.locator('[data-testid="handoff-row"]', { hasText: 'Audit watcher reconnect edge cases' });
    await expect(row).toBeVisible();
    await expect(row.getByTestId('handoff-spinoff-tag')).toHaveText('Spinoff');
    await expect(row.getByTestId('handoff-overnight-tag')).toHaveText('Overnight');

    // Open brief dialog, verify badges + body, then Dismiss closes it on disk
    await row.locator('button.main').click();
    await expect(page.getByTestId('handoff-kind')).toHaveText('Spinoff');
    await expect(page.getByTestId('handoff-queue')).toHaveText('Overnight');
    await expect(page.getByTestId('handoff-text')).toContainText('Check reconnect backoff');

    await page.getByTestId('handoff-dismiss').click();
    expect(vantage.ipcCalls('handoff_close')).toHaveLength(1);
    await expect(row).toHaveCount(0);
  });

  test('/spinoff in chat composer starts a provider-agnostic Antigravity tab in the background without stealing focus', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    // Open a pinned chat tab first
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    const activeBefore = await page.locator('[role="tab"][aria-selected="true"]').first().textContent();
    const tabsBefore = await page.locator('[role="tab"]').count();

    // Run /spinoff inline from composer
    const composer = page.getByTestId('composer').locator('textarea');
    await composer.fill('/spinoff Port benchmark harness to Antigravity');
    await composer.press('Enter');

    const dialog = page.getByTestId('spinoff-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('spinoff-goal')).toHaveValue('Port benchmark harness to Antigravity');

    // Choose Start now (background tab) with Antigravity profile
    await dialog.getByTestId('spinoff-mode').getByRole('radio', { name: /Start now/i }).click();
    await dialog.getByTestId('spinoff-profile').selectOption('antigravity');
    await dialog.getByTestId('spinoff-submit').click();
    await expect(dialog).toHaveCount(0);

    // Background tab opened beside parent without stealing focus
    await expect(page.locator('[role="tab"]')).toHaveCount(tabsBefore + 1);
    const activeAfter = await page.locator('[role="tab"][aria-selected="true"]').first().textContent();
    expect(activeAfter).toBe(activeBefore);

    // Chat opened on Antigravity profile and received the spinoff prompt
    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBeGreaterThan(0);
    expect(vantage.ipcCalls('chat_open').at(-1)?.args.profileId).toBe('antigravity');
    await expect.poll(() => vantage.ipcCalls('chat_send').length).toBeGreaterThan(0);
    const sendCall = vantage.ipcCalls('chat_send').at(-1)!;
    expect(String(sendCall.args.text ?? '')).toContain('docs/handoffs/spinoff-port-benchmark-harness-to-antigravity.md');
  });

  test('ranks queued spinoffs by P0-P3 priority, edits priority in HandoffDialog, and sorts by project', async ({ page, vantage }) => {
    await vantage.boot();
    // Create a P0 spinoff in beta-repo (alphabetic after alpha-repo's default untagged handoff)
    await page.keyboard.press('Control+Shift+O');
    const dialog = page.getByTestId('spinoff-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('spinoff-goal').fill('Unblock beta deploy');
    const folderSelect = dialog.getByTestId('spinoff-folder');
    const betaOption = await folderSelect.locator('option', { hasText: /beta/i }).first().getAttribute('value');
    expect(betaOption).toBeTruthy();
    await folderSelect.selectOption(betaOption!);
    await dialog.getByTestId('spinoff-priority').selectOption('P0');
    await dialog.getByTestId('spinoff-submit').click();
    await expect(dialog).toHaveCount(0);

    // Default sort is Priority: P0 beta spinoff ranks above untagged alpha handoff
    const rows = page.getByTestId('handoff-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Unblock beta deploy');
    await expect(rows.nth(0).getByTestId('handoff-priority-tag')).toHaveText('P0');
    await expect(rows.nth(1)).toContainText('Finish token refresh hardening');

    // Switch sort to Project: alpha-repo sorts ahead of beta-repo
    await page.getByTestId('handoff-sort').selectOption('project');
    await expect(rows.nth(0)).toContainText('Finish token refresh hardening');
    await expect(rows.nth(1)).toContainText('Unblock beta deploy');

    // Switch back to Priority and demote beta from P0 -> P3 while promoting alpha to P1 via HandoffDialog
    await page.getByTestId('handoff-sort').selectOption('priority');
    await rows.nth(1).locator('button.main').click();
    await page.getByTestId('handoff-priority').selectOption('P1');
    await expect.poll(() => vantage.ipcCalls('handoff_set_priority').length).toBe(1);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(rows.nth(1).getByTestId('handoff-priority-tag')).toHaveText('P1');

    await rows.nth(0).locator('button.main').click();
    await page.getByTestId('handoff-priority').selectOption('P3');
    await expect.poll(() => vantage.ipcCalls('handoff_set_priority').length).toBe(2);
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    // P1 alpha now ranks ahead of P3 beta
    await expect(rows.nth(0)).toContainText('Finish token refresh hardening');
    await expect(rows.nth(1)).toContainText('Unblock beta deploy');
  });
});
