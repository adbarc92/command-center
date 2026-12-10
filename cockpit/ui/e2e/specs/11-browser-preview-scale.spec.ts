// Locks in browser-preview mode (inTauri() === false) and ?mock=big (250 folders / 5,000 sessions)
// zero-error rendering and filtering.

import { expect, test } from '@playwright/test';

test.describe('Standalone Browser Preview & 5,000-Session Scale (PF-2, WB-1)', () => {
  test('renders default browser preview cleanly with zero console or page errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('explorer')).toBeVisible();
    await expect(page.getByTestId('folders')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('renders ?mock=big (250 folders / 5,000 sessions) smoothly and filters without errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto('/?mock=big', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('explorer')).toBeVisible();
    await expect(page.getByTestId('folders')).toBeVisible();

    // Filter down the 5,000 sessions interactively
    const search = page.locator('[data-testid="explorer"] input[type="search"]');
    await search.fill('project-001');
    await expect(page.getByTestId('folders')).toContainText('project-001');
    expect(errors).toEqual([]);
  });
});
