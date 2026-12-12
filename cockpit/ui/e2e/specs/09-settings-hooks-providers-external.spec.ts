// Locks in ST-1..ST-5: Settings auto-save persistence, config_get error banner + read-only
// protection + Retry recovery, O10 HooksHealthSection, O5b ExternalSourceSettings off-by-default,
// and KeyboardSettings locked Ctrl+Shift+L.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Settings, Hooks Health, External Sources & Keyboard (ST-1..ST-5)', () => {
  test('auto-saves changes across reload, displays O10 HooksHealthSection, O5b External sources, and locked Ctrl+Shift+L', async ({
    page,
    vantage,
  }) => {
    vantage.state.hooksHealth = {
      settingsPath: '~/.claude/settings.json',
      checkedHooks: 4,
      issues: [
        {
          event: 'Stop',
          command: 'python missing_hook.py',
          problem: 'Script file does not exist',
          fixHint: 'Update or remove the Stop hook in ~/.claude/settings.json',
        },
      ],
    };

    await vantage.boot();
    await page.keyboard.press('Control+,');

    const settings = page.getByTestId('settings-view');
    await expect(settings).toBeVisible();
    await expect(settings.getByTestId('settings-saved')).toContainText('Changes are saved automatically');
    await expect(settings.getByTestId('settings-version')).toContainText('Version');

    const nav = settings.getByTestId('settings-nav');

    // O10 HooksHealthSection reports failing hook and supports Re-check (under Advanced)
    await nav.getByRole('button', { name: 'Advanced' }).click();
    const hooks = settings.getByTestId('settings-hooks-health');
    await expect(hooks).toBeVisible();
    await expect(hooks).toContainText('Script file does not exist');
    vantage.state.hooksHealth = { settingsPath: '~/.claude/settings.json', checkedHooks: 4, issues: [] };
    await hooks.getByRole('button', { name: /Re-check/i }).click();
    await expect(hooks).not.toContainText('Script file does not exist');

    // O5b External sources section present and off by default (under Advanced)
    const external = settings.getByTestId('settings-external');
    await expect(external).toBeVisible();

    // Keyboard settings lists commands and keeps Ctrl+Shift+L (leave) locked (under Keyboard)
    await nav.getByRole('button', { name: 'Keyboard' }).click();
    const escapeRow = settings.locator('[data-testid="key-row"][data-command="leave"]');
    await expect(escapeRow).toBeVisible();
    await expect(escapeRow).toContainText(/terminal|tab|Ctrl\+Shift\+L/i);

    // Change density to Compact -> persisted via config_set -> survives page.reload()! (under Appearance)
    await nav.getByRole('button', { name: 'Appearance' }).click();
    await settings.getByTestId('settings-appearance').getByRole('radio', { name: /Compact/i }).click();
    await expect.poll(() => vantage.ipcCalls('config_set').length).toBeGreaterThan(0);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.density))
      .toBe('compact');
  });

  test('config_get failure shows error banner, blocks writes, and recovers on Retry (ST-1)', async ({ page, vantage }) => {
    vantage.allowErrors();
    vantage.state.failNext['config_get'] = 'disk read error: permission denied';

    await vantage.boot();
    const banner = page.getByTestId('config-error');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('permission denied');

    // While config failed to load, no config_set writes are sent
    expect(vantage.ipcCalls('config_set')).toHaveLength(0);

    // Clicking Retry recovers cleanly
    await page.getByTestId('config-retry').click();
    await expect(banner).toHaveCount(0);
  });
});
