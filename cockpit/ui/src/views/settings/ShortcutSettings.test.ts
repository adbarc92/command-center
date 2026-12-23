import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import ShortcutSettings from './ShortcutSettings.svelte';

describe('Shortcut intake', () => {
  it('shows the token once, copies setup on request, then revokes without redisplaying it', async () => {
    const setup = { url: 'https://desk.example/api/intake', token: 'test-only', snippet: 'Authorization: Bearer test-only' };
    const api = {
      status: async () => false,
      create: vi.fn(async () => setup),
      revoke: vi.fn(async () => {}),
    };
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      render(ShortcutSettings, { api, listening: true });
      const create = screen.getByText('Create iOS Shortcut Token') as HTMLButtonElement;
      await waitFor(() => expect(create.disabled).toBe(false));
      await fireEvent.click(create);
      expect(await screen.findByRole('dialog')).toBeTruthy();
      expect(api.create).toHaveBeenCalledWith('iOS Shortcut');
      expect(writeText).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByText('Copy setup'));
      expect(writeText).toHaveBeenCalledWith(setup.snippet);
      await fireEvent.click(screen.getByText('Done'));
      expect(screen.queryByText(/test-only/)).toBeNull();
      await fireEvent.click(screen.getByText('Revoke token'));
      expect(api.revoke).toHaveBeenCalledOnce();
      expect(await screen.findByText('Create iOS Shortcut Token')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
