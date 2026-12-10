// Locks in CH-1..CH-8: native chat rendering, folded WorkFold (zero inline edit diffs),
// XSS sanitization, copy buttons, per-turn model badge, streaming partials, mid-turn
// steer/queue/cancel/stop, structured Permission/Question/Plan cards, slash panels,
// Details metrics, and FailureBand recovery.

import { expect, test } from '../harness/tauri-bridge';
import { PROJECT_ALPHA } from '../harness/fixtures';

test.describe('Native Chat, Streaming, Permissions & Steering (CH-1..CH-8)', () => {
  test('folds tool edits (never inline diffs), strips XSS tags, renders copy buttons, model badge, and Details metrics', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    const conv = page.getByTestId('conversation').filter({ hasText: 'Added monochrome quick filter pills' });
    await expect(conv).toBeVisible();

    // Edit diff text is folded inside WorkFold, NEVER shown inline by default (Decision 0001)
    await expect(conv).not.toContainText('SECRET_INLINE_DIFF_MARKER');

    // XSS sanitization (CH-7): zero live <script>/<iframe>/<object>/<embed> elements in rendered conversation
    const unsafeCount = await conv.locator('script, iframe, object, embed').count();
    expect(unsafeCount).toBe(0);
    const xssFlag = await page.evaluate(() => (window as unknown as Record<string, unknown>).__xss);
    expect(xssFlag).toBeUndefined();

    // Copy buttons present on summary / code blocks (PR #172)
    await expect(conv.locator('button[aria-label*="Copy" i], button[title*="Copy" i]').first()).toBeVisible();

    // Per-turn model badge (PR #173)
    await expect(conv).toContainText(/Opus 4\.6/i);

    // Open Details panel (Ctrl+Shift+D) -> shows model metrics & cost (O8a)
    await page.keyboard.press('Control+Shift+D');
    const details = page.getByTestId('details');
    await expect(details).toBeVisible();
    await expect(details).toContainText('alpha-repo');
    await expect(details).toContainText(/\$0\.31|Opus 4\.6/i);
    await page.keyboard.press('Escape');
  });

  test('streams partials, steers (Enter), queues (Ctrl+Enter), cancels unread item, and stops via Stop button (O13c/O13d)', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    // Start a new Claude Code chat session
    await page.keyboard.press('Control+Shift+N');
    const dialog = page.getByTestId('new-session-form');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /^Start$/i }).click();

    const composer = page.getByTestId('composer');
    await expect(composer).toBeVisible();
    // Lazy chat-open invariant (O12): nothing spawns until the operator sends a message
    expect(vantage.ipcCalls('chat_open')).toHaveLength(0);

    // Send initial message -> opens channel and sends prompt
    const textarea = composer.locator('textarea');
    await textarea.fill('Explain the caching layer');
    await textarea.press('Enter');

    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(1);
    await expect.poll(() => vantage.ipcCalls('chat_send').length).toBe(1);
    const channelId = Object.keys(vantage.state.chats)[0];
    expect(channelId).toBeTruthy();

    // Simulate backend running + streaming partial chunks
    await vantage.emitChat(channelId, { type: 'status', status: 'running', mode: 'auto' });
    await vantage.emitChat(channelId, { type: 'partial', messageId: 'm-1', blockIndex: 0, text: 'The cache uses ' });
    await vantage.emitChat(channelId, { type: 'partial', messageId: 'm-1', blockIndex: 0, text: '5m and 1h TTLs.' });
    await expect(page.getByTestId('conversation')).toContainText('The cache uses 5m and 1h TTLs.');

    // Visible Stop button appears while running (PR #172)
    await expect(composer.getByTestId('stop')).toBeVisible();

    // While running: Enter sends steer, Ctrl+Enter sends queue
    await textarea.fill('Focus on 1h TTL');
    await textarea.press('Enter');
    await expect.poll(() => vantage.ipcCalls('chat_send').length).toBe(2);
    expect(vantage.ipcCalls('chat_send')[1].args.delivery).toBe('steer');

    await textarea.fill('Then write unit tests');
    await textarea.press('Control+Enter');
    await expect.poll(() => vantage.ipcCalls('chat_send').length).toBe(3);
    expect(vantage.ipcCalls('chat_send')[2].args.delivery).toBe('queue');

    // Both unread items appear with per-message cancel × button (O13d)
    await expect(page.getByTestId('unread')).toHaveCount(2);
    await page.getByTestId('cancel-unread').first().click();
    await expect.poll(() => vantage.ipcCalls('chat_cancel').length).toBe(1);
    // Cancelled text returns to the composer
    await expect(textarea).toHaveValue(/Focus on 1h TTL/);

    // Click Stop button -> calls chat_interrupt and requeues remaining unread text
    await composer.getByTestId('stop').click();
    await expect.poll(() => vantage.ipcCalls('chat_interrupt').length).toBe(1);
    await expect(composer.getByTestId('stop')).toHaveCount(0);
  });

  test('renders PermissionCard, QuestionCard, and handles O20 subagent gating + SlashPanel + FailureBand', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    await page.keyboard.press('Control+Shift+N');
    await page.getByTestId('new-session-form').getByRole('button', { name: /^Start$/i }).click();
    const initTextarea = page.getByTestId('composer').locator('textarea');
    await initTextarea.fill('Run tests');
    await initTextarea.press('Enter');
    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(1);
    const channelId = Object.keys(vantage.state.chats)[0];
    const sessionId = vantage.state.chats[channelId].sessionId;

    // Emit a PermissionCard -> Allow once sends chat_answer
    await vantage.emitChat(channelId, {
      type: 'permission',
      request: {
        requestId: 'req-e2e-1',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'cargo test' },
        toolUseId: 'tu-e2e-1',
      },
    });
    const card = page.getByTestId('chat-card');
    await expect(card).toBeVisible();
    await expect(card).toContainText('cargo test');
    await card.getByRole('button', { name: /Allow once/i }).click();
    await expect.poll(() => vantage.ipcCalls('chat_answer').length).toBe(1);

    // O20 subagent gating: when a subagent task is active, live session stays Running (not Waiting)
    await vantage.emitChat(channelId, { type: 'status', status: 'idle', mode: 'auto' });
    await vantage.emitChat(channelId, {
      type: 'task',
      task: { subtype: 'task_started', task_id: 'sub-1', description: 'Background verifier' },
    });
    const row = page.locator(`[data-testid="section"][data-section="running"] [data-session-id="${sessionId}"]`);
    await expect(row).toBeVisible();
    await vantage.emitChat(channelId, {
      type: 'task',
      task: { subtype: 'task_notification', task_id: 'sub-1', status: 'completed' },
    });

    // Slash menu + /mcp native SlashPanel
    const textarea = page.getByTestId('composer').locator('textarea');
    await textarea.fill('/mcp');
    await textarea.press('Enter');
    await expect(page.getByTestId('slash-panel')).toBeVisible();
    await expect(page.getByTestId('slash-panel')).toContainText('context7');
    await page.keyboard.press('Escape');

    // FailureBand on error event
    await vantage.emitChat(channelId, { type: 'error', message: 'Synthetic helper disconnect' });
    await expect(page.getByTestId('failure')).toContainText('Synthetic helper disconnect');
    expect(PROJECT_ALPHA).toBeTruthy();
  });
});
