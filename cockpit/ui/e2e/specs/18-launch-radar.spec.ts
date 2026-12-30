// Locks in Launch Radar: zero-token portfolio readiness, distance-to-launch, blockers,
// ADR 0040 backpressure & POST-10K quarantine toggle, and 1-click Jump/Spinoff actions.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Launch Radar (zero-token portfolio dashboard)', () => {
  test('opens via TopBar, shows readiness/distance/blockers, throttled backpressure, quarantine toggle, and zero LLM calls', async ({ page, vantage }) => {
    await vantage.boot();
    await page.getByTestId('nav-launch-radar').click();

    const view = page.getByTestId('launch-radar');
    await expect(view).toBeVisible();
    await expect(view.getByTestId('radar-elapsed')).toContainText('12 ms');
    await expect(view.getByTestId('radar-elapsed')).toContainText('2 skipped');
    await expect(view.getByTestId('radar-throttled')).toHaveText('THROTTLED');
    await expect(view.getByTestId('radar-backpressure')).toContainText('Desk P1: 12 / 10');

    // Quarantined repo and item hidden by default (ADR 0040).
    await expect(view.getByTestId('radar-project-row')).toHaveCount(1);
    await expect(view.getByTestId('radar-project-row').first()).toContainText('alpha');
    await expect(view.getByTestId('radar-project-row').first().getByTestId('radar-readiness')).toHaveText('75%');
    await expect(view.getByTestId('radar-project-row').first()).toContainText('5 to launch');
    await expect(view.getByTestId('radar-project-row').first().getByTestId('radar-blocker')).toContainText('pr ci');
    await expect(view.getByTestId('radar-queue-row')).toHaveCount(1);
    await expect(view.getByTestId('radar-queue-row').first()).toContainText('Verify live checkout webhook');

    // Toggle POST-10K quarantine reveals beta repo and item.
    await view.getByTestId('radar-quarantine-toggle').click();
    await expect(view.getByTestId('radar-project-row')).toHaveCount(2);
    await expect(view.getByTestId('radar-queue-row')).toHaveCount(2);

    // Local Refresh calls launch_radar_scan only; Refresh PRs is explicit opt-in.
    await view.getByTestId('radar-refresh').click();
    await expect.poll(() => vantage.ipcCalls('launch_radar_scan').length).toBe(2);
    expect(vantage.ipcCalls('launch_radar_refresh_prs')).toHaveLength(0);

    await view.getByTestId('radar-refresh-prs').click();
    await expect.poll(() => vantage.ipcCalls('launch_radar_refresh_prs').length).toBe(1);

    // Verify ZERO LLM/agent/worker calls.
    for (const forbidden of ['chat_open', 'chat_send', 'worker_dispatch', 'worker_quota', 'benchmark_start']) {
      expect(vantage.ipcCalls(forbidden)).toHaveLength(0);
    }

    // 1-click Spinoff switches back to Sessions and opens prefilled SpinoffDialog.
    await view.getByTestId('radar-project-row').first().getByTestId('radar-spinoff-btn').click();
    await expect(page.getByTestId('spinoff-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('spinoff-dialog')).toHaveCount(0);
  });

  test('Jump switches to Sessions for the project folder', async ({ page, vantage }) => {
    await vantage.boot();
    await page.getByTestId('nav-launch-radar').click();
    await page.getByTestId('radar-project-row').first().getByTestId('radar-jump-btn').click();
    await expect(page.getByTestId('view-sessions')).toBeVisible();
    await expect(page.getByTestId('launch-radar')).toHaveCount(0);
  });
});
