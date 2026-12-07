import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { defaultConfig } from '../../lib/config.svelte';
import type { KeyStatus, ProviderKeysBackend } from '../../lib/providers';
import KeyField from './KeyField.svelte';

afterEach(cleanup);

const FAKE = 'sk-ant-FAKE-ui-canary';

function backend(saved: boolean): ProviderKeysBackend & { state: KeyStatus } {
  const state: KeyStatus = { saved, store: 'Windows Credential Manager' };
  return {
    state,
    status: vi.fn(async () => ({ ...state })),
    set: vi.fn(async () => {
      state.saved = true;
      return defaultConfig();
    }),
    remove: vi.fn(async () => {
      state.saved = false;
      return defaultConfig();
    }),
    setKeyedProfile: vi.fn(async () => defaultConfig()),
  };
}

describe('KeyField.svelte', () => {
  it('sends a typed key once, clears it, and never shows one back', async () => {
    const keys = backend(false);
    const { getByTestId, queryByTestId, container } = render(KeyField, {
      props: { profileId: 'claude', variable: 'ANTHROPIC_AUTH_TOKEN', optional: false, backend: keys },
    });
    const input = (await waitFor(() => getByTestId('provider-key-input'))) as HTMLInputElement;
    expect(input.type).toBe('password');

    await fireEvent.input(input, { target: { value: FAKE } });
    // Nothing can be copied, cut or dragged out of it.
    for (const type of ['copy', 'cut', 'dragstart']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      expect(event.defaultPrevented, type).toBe(true);
    }

    await fireEvent.click(getByTestId('provider-key-save'));
    await waitFor(() => expect(keys.set).toHaveBeenCalledWith('claude', 'ANTHROPIC_AUTH_TOKEN', FAKE));
    expect(input.value).toBe('');

    // Saved: a status, Replace and Remove, and no field holding a value.
    await waitFor(() => expect(getByTestId('provider-key-saved').textContent).toContain('Windows Credential Manager'));
    expect(queryByTestId('provider-key-input')).toBeNull();
    expect(container.innerHTML).not.toContain(FAKE);
    // The backend has no way to give a key back.
    expect(Object.keys(keys)).not.toContain('get');
  });

  it('replaces and removes a saved key', async () => {
    const keys = backend(true);
    const { getByTestId } = render(KeyField, {
      props: { profileId: 'claude', variable: 'ANTHROPIC_API_KEY', optional: false, backend: keys },
    });
    await waitFor(() => getByTestId('provider-key-saved'));
    await fireEvent.click(getByTestId('provider-key-replace'));
    const input = getByTestId('provider-key-input') as HTMLInputElement;
    expect(input.value).toBe('');
    await fireEvent.input(input, { target: { value: 'sk-FAKE-2' } });
    await fireEvent.click(getByTestId('provider-key-save'));
    await waitFor(() => expect(keys.set).toHaveBeenCalledWith('claude', 'ANTHROPIC_API_KEY', 'sk-FAKE-2'));
    await waitFor(() => getByTestId('provider-key-remove'));
    await fireEvent.click(getByTestId('provider-key-remove'));
    await waitFor(() => expect(keys.remove).toHaveBeenCalledWith('claude', 'ANTHROPIC_API_KEY'));
    await waitFor(() => getByTestId('provider-key-input'));
  });

  it('shows why a key was not saved, without the key', async () => {
    const keys = backend(false);
    keys.set = vi.fn(async () => {
      throw new Error('Not saved: the key was not confirmed.');
    });
    const { getByTestId } = render(KeyField, {
      props: { profileId: 'claude', variable: 'ANTHROPIC_AUTH_TOKEN', optional: false, backend: keys },
    });
    const input = (await waitFor(() => getByTestId('provider-key-input'))) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: FAKE } });
    await fireEvent.click(getByTestId('provider-key-save'));
    await waitFor(() => expect(getByTestId('provider-key-error').textContent).toContain('not confirmed'));
    expect(input.value).toBe('');
  });
});
