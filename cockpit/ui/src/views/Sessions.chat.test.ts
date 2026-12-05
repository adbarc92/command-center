import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../lib/sessions/testkit';
import { mountView, rowButton, setupSessionsTests, world } from './testing/sessions-world';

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
});
