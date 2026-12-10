// Locks in HD-2 (#163 read-while-hidden signal) and PF-2 (HIDDEN_TRANSCRIPTS_KEPT = 3 cap).

import { expect, test } from '../harness/tauri-bridge';
import { PROJECT_ALPHA } from '../harness/fixtures';

test.describe('Hidden-Window Signal (#163) & View Mount Cap (HD-2, PF-2)', () => {
  test('window-shown: false prevents unread summary from being marked read until window-shown: true', async ({
    page,
    vantage,
  }) => {
    const now = Date.now();
    const baseEntries = [
      {
        uuid: 'hw-u1',
        timestampMs: now - 60_000,
        role: 'user' as const,
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Run hidden window check' }],
      },
      ...Array.from({ length: 8 }, (_, i) => ({
        uuid: `hw-i-${i}`,
        timestampMs: now - 50_000 + i * 100,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: null,
        blocks: [{ kind: 'text', text: `Opening paragraph ${i}: `.padEnd(180, 'a') }],
      })),
      {
        uuid: 'hw-s1',
        timestampMs: now - 40_000,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'First hidden-check summary.' }],
      },
    ];
    vantage.state.transcripts['sess-past-alpha'] = baseEntries;

    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    const activeConv = page.getByTestId('conversation').filter({ hasText: 'First hidden-check summary.' });
    await expect(activeConv).toBeVisible();

    // Hide window via window-shown: false (document.hidden stays false!)
    await vantage.emitWindowShown(false);

    // Append a tall second summary while window is hidden & bump mtime
    const secondEntries = [
      ...baseEntries,
      ...Array.from({ length: 18 }, (_, i) => ({
        uuid: `hw-f2-${i}`,
        timestampMs: now - 20_000 + i * 100,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: null,
        blocks: [{ kind: 'text', text: `Filler2-${i}: `.padEnd(180, 'b') + '\n\nMore text.\n\nExtra line.' }],
      })),
      {
        uuid: 'hw-s2',
        timestampMs: now - 10_000,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'Second hidden-check summary.' }],
      },
    ];
    vantage.state.transcripts['sess-past-alpha'] = secondEntries;
    const sess = vantage.state.sessions.find((s) => s.id === 'sess-past-alpha')!;
    sess.fileMtimeMs = now + 5000;
    sess.lastActivityMs = now + 5000;

    // Wait for poll to load Second summary -> because window was hidden, NO "Go to the summary" pill appears!
    await expect(activeConv).toContainText('Second hidden-check summary.', { timeout: 10_000 });
    await expect(activeConv.locator('.below button')).toHaveCount(0);

    // Restore window via window-shown: true
    await vantage.emitWindowShown(true);

    // Append Third summary while window IS shown -> stays on Second and shows "Go to the summary" pill!
    vantage.state.transcripts['sess-past-alpha'] = [
      ...secondEntries,
      ...Array.from({ length: 18 }, (_, i) => ({
        uuid: `hw-f3-${i}`,
        timestampMs: now + 6000 + i * 100,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: null,
        blocks: [{ kind: 'text', text: `Filler3-${i}: `.padEnd(180, 'c') + '\n\nMore text.\n\nExtra line.' }],
      })),
      {
        uuid: 'hw-s3',
        timestampMs: now + 9000,
        role: 'assistant' as const,
        model: 'claude-sonnet-4-6',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'Third hidden-check summary.' }],
      },
    ];
    sess.fileMtimeMs = now + 10_000;
    sess.lastActivityMs = now + 10_000;

    await expect(activeConv).toContainText('Third hidden-check summary.', { timeout: 10_000 });
    await expect(activeConv.locator('.below button')).toContainText(/summary/i);
  });

  test('caps mounted hidden conversation views to HIDDEN_TRANSCRIPTS_KEPT (3) + visible tabs (PF-2)', async ({
    page,
    vantage,
  }) => {
    const now = Date.now();
    // Seed 6 distinct past sessions in alpha-repo
    for (let i = 1; i <= 6; i++) {
      const id = `sess-cap-${i}`;
      vantage.state.sessions.push({
        id,
        source: 'claude-code',
        storeKey: 'alpha-repo',
        projectDir: PROJECT_ALPHA,
        title: `Cap Session ${i}`,
        lastPrompt: `Prompt ${i}`,
        gitBranch: 'main',
        model: 'claude-sonnet-4-6',
        permissionMode: 'auto',
        startedAtMs: now - i * 100_000,
        lastActivityMs: now - i * 60_000,
        fileMtimeMs: now - i * 60_000,
        fileSizeBytes: 1000,
        lastEntry: 'assistant_text',
        lastStopReason: 'end_turn',
        cache: null,
        contextTokens: 5000,
        totalCostUsd: 0.01,
      });
      vantage.state.transcripts[id] = [
        {
          uuid: `u-${i}`,
          timestampMs: now - i * 60_000,
          role: 'user',
          userKind: 'operator',
          model: null,
          blocks: [{ kind: 'text', text: `Prompt ${i}` }],
        },
        {
          uuid: `a-${i}`,
          timestampMs: now - i * 59_000,
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stopReason: 'end_turn',
          blocks: [{ kind: 'text', text: `Answer ${i}` }],
        },
      ];
    }

    await vantage.boot();

    // Open all 6 sessions as pinned tabs via Ctrl+K switcher
    for (let i = 1; i <= 6; i++) {
      await page.keyboard.press('Control+k');
      const dialog = page.getByRole('dialog', { name: /Go to|Switch/i });
      await dialog.locator('input').fill(`Cap Session ${i}`);
      await page.keyboard.press('Enter');
      await expect(page.locator(`[data-tab-key="s:sess-cap-${i}"] [role="tab"]`)).toHaveAttribute('aria-selected', 'true');
    }

    // 1 visible + at most 3 hidden mounted conversations = <= 4 total in DOM!
    const mountedCount = await page.getByTestId('conversation').count();
    expect(mountedCount).toBeLessThanOrEqual(4);
    expect(mountedCount).toBeGreaterThanOrEqual(1);
  });
});
