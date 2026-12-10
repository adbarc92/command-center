// Locks in MP-1..MP-3: Antigravity (Gemini 4 Neon) ACP provider, NewSession + inline ModelPicker,
// simultaneous side-by-side Claude + Neon sessions, and zero silent context sharing.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Multi-Provider (Claude + Neon) & Model Picker (MP-1..MP-3)', () => {
  test('launches Claude and Antigravity (Neon) side-by-side with independent streams and model picker', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    // 1. Start a Claude Code chat session and send its first prompt (lazy open)
    await page.keyboard.press('Control+Shift+N');
    const form = page.getByTestId('new-session-form');
    await expect(form).toBeVisible();
    await form.getByRole('button', { name: /^Start$/i }).click();
    const claudeTextarea = page.getByTestId('composer').first().locator('textarea');
    await claudeTextarea.fill('Hello Claude');
    await claudeTextarea.press('Enter');

    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(1);
    const claudeCh = Object.keys(vantage.state.chats)[0];

    // 2. Open New Session again, pick Antigravity (Neon), pick Gemini 4 Neon (XHigh), click "Start to the side"
    await page.keyboard.press('Control+Shift+N');
    await expect(form).toBeVisible();
    await form.getByRole('radio', { name: /Antigravity \(Neon\)/i }).click();
    const modelSelect = form.getByTestId('new-session-model');
    await expect(modelSelect).toBeVisible();
    await modelSelect.selectOption('gemini-4-neon-xhigh');
    await form.getByTestId('start-to-side').click();

    // Two split groups are visible simultaneously; send Neon's first prompt
    await expect(page.getByTestId('group')).toHaveCount(2);
    const claudePanel = page
      .getByRole('tabpanel')
      .filter({ has: page.getByRole('button', { name: /Claude/i }) });
    const neonPanel = page
      .getByRole('tabpanel')
      .filter({ has: page.getByRole('button', { name: /Gemini 4/i }) });
    await expect(claudePanel).toBeVisible();
    await expect(neonPanel).toBeVisible();
    const neonTextarea = neonPanel.getByTestId('composer').locator('textarea');
    await neonTextarea.fill('Hello Neon');
    await neonTextarea.press('Enter');

    await expect.poll(() => vantage.ipcCalls('chat_open').length).toBe(2);
    const neonOpen = vantage.ipcCalls('chat_open')[1];
    expect(neonOpen.args.model).toBe('gemini-4-neon-xhigh');
    const neonCh = String(neonOpen.args.channelId);

    // Stream independent messages into Claude and Neon panes -> zero cross-leakage
    await vantage.emitChat(claudeCh, { type: 'status', status: 'running', mode: 'auto' });
    await vantage.emitChat(claudeCh, { type: 'partial', messageId: 'cm-1', blockIndex: 0, text: 'CLAUDE_ONLY_REPLY' });
    await vantage.emitChat(neonCh, { type: 'status', status: 'running', mode: 'auto' });
    await vantage.emitChat(neonCh, { type: 'partial', messageId: 'nm-1', blockIndex: 0, text: 'NEON_ONLY_REPLY' });

    const claudeConv = claudePanel.getByTestId('conversation');
    const neonConv = neonPanel.getByTestId('conversation');
    await expect(claudeConv).toContainText('CLAUDE_ONLY_REPLY');
    await expect(claudeConv).not.toContainText('NEON_ONLY_REPLY');
    await expect(neonConv).toContainText('NEON_ONLY_REPLY');
    await expect(neonConv).not.toContainText('CLAUDE_ONLY_REPLY');

    // Inline ModelPicker switches model live via chat_set_model
    const neonPicker = neonPanel.getByTestId('model-picker');
    await expect(neonPicker).toBeVisible();
    await neonPicker.click();
    const menu = page.getByTestId('model-picker-menu');
    await expect(menu).toBeVisible();
    await menu.getByText('Gemini 4 Carbon (High)').click();
    await expect.poll(() => vantage.ipcCalls('chat_set_model').length).toBe(1);
    expect(vantage.ipcCalls('chat_set_model')[0].args.model).toBe('gemini-4-carbon-high');
  });

  test('Command Palette > New Antigravity (Neon) session opens New Session pre-selected on Neon', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    await page.keyboard.press('Control+Shift+P');
    const dialog = page.getByRole('dialog', { name: /Go to|Switch/i });
    await expect(dialog).toBeVisible();
    await dialog.getByText('New Antigravity (Neon) session').click();

    const form = page.getByTestId('new-session-form');
    await expect(form).toBeVisible();
    await expect(form.getByTestId('new-session-model')).toBeVisible();
  });
});
