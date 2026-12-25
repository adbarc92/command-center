import { expect, test } from '../harness/tauri-bridge';

test('reviews a batch screenshot and seals a local HMAC receipt', async ({ page, vantage }) => {
  const updatedMs = Date.now();
  const updatedAt = new Date(updatedMs).toISOString();
  const source = { key: 'fixture', label: 'Fixture', enabled: true, attention: false, path: 'C:/fixture.json' };
  const approval = {
    kind: 'desk_batch_bundle', priority: 'P1', estimatedSpendUsd: 0, killSwitchLevel: 0,
    childIds: ['first', 'second'], promptInjectionFlags: [], dryRunSummary: 'Review draft',
    screenshotPath: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  };
  const item = { id: 'release', title: 'Release review', kind: 'work', status: 'waiting', updatedAt, updatedMs, approval };
  vantage.state.externalSources = [source];
  vantage.state.externalFeeds = [{ ...source, problem: null, feed: {
    sourceId: 'fixture', sourceName: 'Fixture', updatedAt, updatedMs, items: [item], skipped: 0, overLimit: 0,
  } }];
  await vantage.boot();
  const entry = page.getByTestId('external-row').getByRole('button').first();
  await entry.click();
  const queue = page.getByTestId('approval-queue');
  await expect(queue).toContainText('Review draft');
  await queue.getByRole('button', { name: 'Enlarge screenshot' }).click();
  await expect(page.getByRole('button', { name: 'Close screenshot' })).toBeVisible();
  await page.keyboard.press('Escape');
  await queue.getByRole('button', { name: 'Approve batch' }).click();
  await expect(queue).toContainText('Approval sealed locally');
  await expect(queue.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await entry.click();
  await expect(queue).toContainText('0 pending');
  await expect(queue).toContainText('Approval sealed locally');
});
