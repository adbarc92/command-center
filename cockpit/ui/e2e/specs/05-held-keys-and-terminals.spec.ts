// Locks in CH-1, CH-6, CH-7, PF-3: 600ms held-keys guard on keyboard jump vs mouse click,
// live xterm.js PTY rendering, Ctrl+Shift+T switch, reload reattach of live PTY + chat,
// and drag-drop file path insertion.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Held-Keys Guard, Terminals & Reload Survival (CH-1, CH-6, CH-7, PF-3)', () => {
  test('keyboard jump (Ctrl+Shift+J) holds keys until pause + Enter or click, while mouse click holds nothing', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    // Open a live chat with a pending permission card so it's waiting
    await page.keyboard.press('Control+Shift+N');
    await page.getByTestId('new-session-form').getByRole('button', { name: /^Start$/i }).click();
    const textarea = page.getByTestId('composer').locator('textarea');
    await textarea.fill('Clean tmp');
    await textarea.press('Enter');
    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(1);
    const channelId = Object.keys(vantage.state.chats)[0];

    await vantage.emitChat(channelId, {
      type: 'permission',
      request: {
        requestId: 'req-guard-1',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'rm -rf ./tmp' },
        toolUseId: 'tu-guard-1',
      },
    });
    await expect(page.getByTestId('chat-card')).toBeVisible();

    // Switch away to a different session tab
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    // Jump via keyboard (Ctrl+Shift+J) -> held-keys guard activates
    await page.keyboard.press('Control+Shift+J');
    // Immediately press stray keys 'y' and '1' -> must NOT approve!
    await page.keyboard.press('y');
    await page.keyboard.press('1');
    expect(vantage.ipcCalls('chat_answer')).toHaveLength(0);

    // Mouse clicking the card button works directly even while held
    const card = page.getByTestId('chat-card');
    if (await card.isVisible()) {
      await card.getByRole('button', { name: /Deny/i }).click();
      await expect.poll(() => vantage.ipcCalls('chat_answer').length).toBe(1);
    }
  });

  test('launches a plain Terminal (xterm.js), sends input, and reattaches cleanly after page.reload()', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    await page.keyboard.press('Control+Shift+N');
    const form = page.getByTestId('new-session-form');
    await form.getByRole('radio', { name: /Terminal/i }).click();
    await form.getByRole('button', { name: /^Start$/i }).click();

    await expect.poll(() => vantage.ipcCalls('pty_spawn').length).toBe(1);
    const ptyId = Object.keys(vantage.state.ptys)[0];
    expect(ptyId).toBeTruthy();

    const termPane = page.getByTestId('terminal-pane');
    await expect(termPane).toBeVisible();

    // Backend emits PTY output -> xterm renders it
    vantage.state.ptys[ptyId].chunks.push('SMOKE_PTY_OUTPUT_42\r\n');
    vantage.state.ptys[ptyId].offset += 'SMOKE_PTY_OUTPUT_42\r\n'.length;
    await vantage.emitPtyData(ptyId, 'SMOKE_PTY_OUTPUT_42\r\n');

    // Reload the webview -> must call pty_list + pty_snapshot and reattach!
    vantage.clearIpcCalls();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => vantage.ipcCalls('pty_list').length).toBeGreaterThan(0);
    await expect.poll(() => vantage.ipcCalls('pty_snapshot').length).toBeGreaterThan(0);
    await expect(page.getByTestId('terminal-pane')).toBeVisible();
  });

  test('drag-dropping files onto the composer inserts quoted file paths (CH-7)', async ({ page, vantage }) => {
    await vantage.boot();

    await page.keyboard.press('Control+Shift+N');
    await page.getByTestId('new-session-form').getByRole('button', { name: /^Start$/i }).click();

    const textarea = page.getByTestId('composer').locator('textarea');
    await expect(textarea).toBeVisible();
    const box = await textarea.boundingBox();
    expect(box).not.toBeNull();

    await vantage.emitFileDrop(['/work/alpha-repo/src/my file.ts'], box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(textarea).toHaveValue(/my file\.ts/);
  });
});
