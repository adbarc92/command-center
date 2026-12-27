// Locks in O24 (Daily Brief / Work-Day Start Summary viewer, Decision 0015):
// - Opens from TopBar button or Command Palette without unmounting live Sessions.
// - Renders two-category top digest (Overnight Runs + Cross-Project Workspace Status with async
//   remote PR/CI badges and collapsed quiet repos) without blocking on disabled C7b plan usage.
// - Keeps provisional decisions tucked behind a small optional audit strip (Accept + Spin off fix).
// - Supports explicit inline decision answering (never auto-committing Rec defaults) -> Apply & Launch
//   in a background tab, and Launch all ready strictly for disk-ready cards.
// - Gives a parked or failed lane its way on: the brief it left, or a pre-filled retry when it left none.

import { PROJECT_BETA } from '../harness/fixtures';
import { expect, test } from '../harness/tauri-bridge';

test.describe('Daily Brief viewer (O24)', () => {
  test('renders two-category digest, keeps provisional audit collapsed until expanded, and launches answered spinoffs', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    // Open a live session tab first so we can prove Sessions stays mounted while viewing Daily Brief.
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    const tabsBefore = await page.locator('[role="tab"]').count();

    // TopBar Daily Brief button opens the view
    await page.getByTestId('nav-daily-brief').click();
    await expect(page.getByTestId('daily-brief-page')).toBeVisible();

    // C7b is off by default: shows quiet "Plan usage off" without triggering plan_usage_read
    await expect(page.getByTestId('brief-usage-off')).toContainText('Plan usage off');
    expect(vantage.ipcCalls('plan_usage_read')).toHaveLength(0);

    // Category 1: Overnight Runs (completed + parked lanes)
    const overnight = page.getByTestId('brief-overnight-band');
    await expect(overnight).toContainText('Tightened file-watcher debounce');
    await expect(overnight).toContainText('Retry policy needs API key budget ruling');

    // Provisional choices start collapsed as a small optional audit pill
    await expect(page.getByTestId('provisional-audit-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('provisional-audit-list')).toHaveCount(0);

    // Expand optional audit strip and Accept the provisional decision
    await page.getByTestId('provisional-audit-toggle').click();
    await expect(page.getByTestId('provisional-audit-list')).toBeVisible();
    await page.getByTestId('provisional-accept').click();
    expect(vantage.ipcCalls('daily_brief_ack_provisional')).toHaveLength(1);
    await expect(page.getByTestId('provisional-audit-strip')).toHaveCount(0);

    // Category 2: Active repo shows local commits + async remote PR/red CI badge; quiet repo starts collapsed
    const projects = page.getByTestId('brief-projects-band');
    await expect(projects).toContainText('alpha');
    await expect(projects.getByTestId('project-pr-chip')).toContainText('1 PR');
    await expect(projects.getByTestId('project-pr-chip')).toContainText('1 red CI');
    await expect(page.getByTestId('quiet-projects-list')).toHaveCount(0);
    await page.getByTestId('quiet-projects-toggle').click();
    await expect(page.getByTestId('quiet-projects-list')).toContainText('beta');

    // Ready to Loose: card with open question does NOT auto-commit Rec and Launch all ready is disabled
    await expect(page.getByTestId('launch-all-ready')).toBeDisabled();
    const card = page.getByTestId('spinoff-decision-card').first();
    await expect(card.getByTestId('card-launch')).toBeDisabled();

    // Explicitly click "Use rec", then Apply & Launch writes decisions and opens a background tab
    await card.getByTestId('use-recommended').click();
    await expect(card.getByTestId('card-launch')).toBeEnabled();
    await card.getByTestId('card-launch').click();

    await expect.poll(() => vantage.ipcCalls('daily_brief_record_decisions').length).toBe(1);
    await expect.poll(() => vantage.ipcCalls('chat_send').length).toBeGreaterThan(0);

    // Return to Sessions via Escape / StatusBar back button and confirm original tab + new background tab
    await page.getByTestId('nav-sessions').click();
    await expect(page.getByTestId('view-sessions')).toBeVisible();
    await expect(page.locator('[role="tab"]')).toHaveCount(tabsBefore + 1);
  });

  test('Spin off fix on an expanded provisional decision opens pre-filled SpinoffDialog', async ({ page, vantage }) => {
    await vantage.boot();
    await page.getByTestId('nav-daily-brief').click();
    await expect(page.getByTestId('daily-brief-page')).toBeVisible();

    await page.getByTestId('provisional-audit-toggle').click();
    await page.getByTestId('provisional-spinoff').click();

    const dialog = page.getByTestId('spinoff-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('spinoff-goal')).toHaveValue(/PR #205.*debounce toggle/i);
  });

  test('a parked lane leads to the question it waits on, and a failed one that left no brief to a retry', async ({ page, vantage }) => {
    const [run] = vantage.state.dailyBrief.overnightRuns;
    (run.lanes as Array<Record<string, unknown>>).push({
      laneId: 'lane-import',
      repo: 'acme/beta',
      folder: PROJECT_BETA,
      branch: 'feat/importer',
      pr: null,
      prUrl: null,
      outcome: 'failed',
      summary: 'Importer rewrite',
      checks: null,
      blocker: 'cargo test failed twice',
      briefFile: null,
      provisionalDecisions: [],
    });
    // The smallest window there is: the brief starts out below what can be seen.
    await page.setViewportSize({ width: 980, height: 640 });
    await vantage.boot();
    await page.getByTestId('nav-daily-brief').click();

    const overnight = page.getByTestId('brief-overnight-band');
    await expect(overnight).toContainText('1/3 done · 1 parked · 1 failed');
    const sheet = page.getByTestId('daily-brief-page');
    expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

    const question = page.getByTestId('spinoff-decision-card').getByTestId('decision-input');
    await expect(question).not.toBeInViewport({ ratio: 1 });
    await overnight.getByTestId('lane-open-brief').click();
    await expect(question).toBeFocused();
    await expect(question).toBeInViewport({ ratio: 1 });

    await overnight.getByTestId('lane-retry').click();
    const dialog = page.getByTestId('spinoff-dialog');
    await expect(dialog.getByTestId('spinoff-goal')).toHaveValue('Retry overnight lane: Importer rewrite — cargo test failed twice');
    await expect(dialog.getByTestId('spinoff-folder')).toHaveValue(PROJECT_BETA);
  });
});
