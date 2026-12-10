// Locks in CG-1..CG-3: read-only Changes modal, docking beside live chat, binary/diff
// handling, Quote to composer, Open in editor, and opt-in sibling Git worktree creation.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Changes Pane & Sibling Worktrees (CG-1..CG-3)', () => {
  test('opens Changes modal, docks beside chat, inspects diff & binary note, quotes to composer, and opens in editor', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    // Start a live chat in alpha-repo so we have an active composer to quote into
    await page.keyboard.press('Control+Shift+N');
    await page.getByTestId('new-session-form').getByRole('button', { name: /^Start$/i }).click();
    await expect(page.getByTestId('composer')).toBeVisible();

    // Open Changes (Ctrl+Shift+A)
    await page.keyboard.press('Control+Shift+A');
    const filesList = page.getByTestId('changes-files');
    await expect(filesList).toBeVisible();
    await expect(filesList.locator('button[data-path="src/auth.ts"]')).toBeVisible();
    await expect(filesList.locator('button[data-path="assets/logo.png"]')).toBeVisible();

    // Diff shows real hunk lines
    await expect(page.getByTestId('changes-diff')).toContainText('trackInflight');

    // Selecting binary file shows binary notice
    await filesList.locator('button[data-path="assets/logo.png"]').click();
    await expect(page.getByTestId('changes-note')).toContainText(/binary file/i);

    // Back to src/auth.ts and click Open -> invokes open_in_editor (never system default)
    await filesList.locator('button[data-path="src/auth.ts"]').click();
    await expect(page.getByTestId('changes-diff')).toContainText('trackInflight');
    await page.getByRole('button', { name: 'Open src/auth.ts in your editor' }).click();
    await expect.poll(() => vantage.ipcCalls('open_in_editor').length).toBe(1);
    expect(String(vantage.ipcCalls('open_in_editor')[0].args.path)).toContain('auth.ts');

    // Dock Changes beside chat -> docked aside appears and composer remains interactive
    await page.getByTestId('changes-bar').getByRole('button', { name: /Dock/i }).click();
    await expect(page.getByTestId('changes-dock-pane')).toBeVisible();

    // Click Quote to composer -> inserts diff fence into active composer
    await page.getByTestId('changes-dock-pane').getByRole('button', { name: /Quote/i }).click();
    const textarea = page.getByTestId('composer').locator('textarea');
    await expect(textarea).toHaveValue(/```diff/);
    await expect(textarea).toHaveValue(/src\/auth\.ts/);
  });

  test('New Session sibling Git worktree checkbox is OFF by default and creates <repo>-wt/<slug> when opted in', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    await page.keyboard.press('Control+Shift+N');
    const form = page.getByTestId('new-session-form');
    await expect(form).toBeVisible();

    const wtCheckbox = form.getByTestId('new-session-worktree');
    await expect(wtCheckbox).not.toBeChecked();

    await wtCheckbox.check();
    const nameInput = form.getByTestId('new-session-worktree-name');
    await expect(nameInput).toBeVisible();
    await nameInput.fill('e2e-lane');
    await form.getByRole('button', { name: /^Start$/i }).click();

    await expect.poll(() => vantage.ipcCalls('git_worktree_create').length).toBe(1);
    expect(vantage.ipcCalls('git_worktree_create')[0].args.name).toBe('e2e-lane');
    // Send first prompt to trigger lazy chat_open inside the new sibling worktree
    const textarea = page.getByTestId('composer').locator('textarea');
    await textarea.fill('Work in the new worktree');
    await textarea.press('Enter');
    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(1);
    expect(String(vantage.ipcCalls('chat_open')[0].args.cwd)).toContain('alpha-repo-wt/e2e-lane');
  });
});
