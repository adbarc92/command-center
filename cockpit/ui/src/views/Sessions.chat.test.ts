import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle, summary } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { mountView, rowButton, setupSessionsTests, tabs, world } from './testing/sessions-world';

// The tab body on Windows: a Claude session that no terminal here runs shows as a chat.

setupSessionsTests();
beforeEach(() => vi.stubGlobal('navigator', { ...navigator, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }));
afterEach(() => vi.unstubAllGlobals());

describe('a chat tab', () => {
  it('shows the composer, starts nothing when opened, and opens the chat with the first message', async () => {
    const { api } = await mountView(world());
    await fireEvent.click(rowButton('past'));
    await settle();
    const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /message/i });
    expect([...api.callsTo('chatOpen'), ...api.callsTo('ptySpawn')]).toEqual([]);

    await fireEvent.input(field, { target: { value: 'carry on' } });
    await fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(api.callsTo('chatSend').map(([, , text]) => text)).toEqual(['carry on']));
    expect(api.callsTo('chatOpen')[0][0]).toMatchObject({ sessionId: 'past', resume: true, permissionMode: 'auto' });
  });

  it('offers no Resume button: writing in it resumes it', async () => {
    await mountView(world());
    await fireEvent.click(rowButton('past'));
    await settle();
    await screen.findByRole('textbox', { name: /message/i });
    expect(screen.getByTestId('context-strip').textContent).not.toContain('Resume');
  });

  it('caps mounted hidden chat views to the 3 most recently shown plus visible split tabs', async () => {
    const sessions = Array.from({ length: 10 }, (_, i) => summary({ id: `c${i}`, title: `Chat ${i}` }));
    await mountView({
      sessions,
      views: {},
      config: { ui: { sessions: { openTabs: sessions.map((s) => `s:${s.id}`), selectedTab: 's:c0' } } },
    });
    for (const tab of tabs()) await fireEvent.click(within(tab).getByRole('tab'));
    await settle();

    const mounted = document.querySelectorAll<HTMLElement>('[data-conversation]');
    const shown = document.querySelectorAll<HTMLElement>('[data-conversation][data-shown="true"]');
    const hidden = document.querySelectorAll<HTMLElement>('[data-conversation][data-shown="false"]');
    expect(shown).toHaveLength(1);
    expect(hidden).toHaveLength(3);
    expect(mounted).toHaveLength(4);

    // Splitting keeps all visible split tabs mounted in addition to up to 3 hidden ones.
    workbench.store!.setStage(2000, 900, 8);
    workbench.store!.openToSide('s:c0', { pointer: true });
    await settle();
    expect(document.querySelectorAll('[data-conversation][data-shown="true"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-conversation][data-shown="false"]').length).toBeLessThanOrEqual(3);
  });

  it.each([
    ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'],
    ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15'],
  ])('opens Claude sessions as chats on %s too (O18)', async (_, userAgent) => {
    vi.stubGlobal('navigator', { ...navigator, userAgent });
    await mountView(world());
    await fireEvent.click(rowButton('past'));
    await settle();
    expect(await screen.findByRole('textbox', { name: /message/i })).toBeTruthy();
    expect(screen.getByTestId('context-strip').textContent).not.toContain('Resume');
  });
});
