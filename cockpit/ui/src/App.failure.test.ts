import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));
vi.mock('./views/Settings.svelte', async () => ({
  default: (await import('./lib/shell/testing/FailingStub.svelte')).default,
}));

import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import App from './App.svelte';
import { failing } from './lib/shell/testing/failing';

afterEach(cleanup);

describe('App shell: a Settings view that fails', () => {
  it('says so in its place, leaves Sessions as it is, and can be tried again', async () => {
    const { getByTestId, queryByTestId, getByText } = render(App);
    const sessions = getByTestId('sessions-view');
    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(getByTestId('settings-failed').textContent).toContain('no such thing'));
    expect(getByTestId('settings-failed').getAttribute('role')).toBe('alert');
    expect(getByTestId('sessions-view')).toBe(sessions);
    expect(getByTestId('status-bar')).not.toBeNull();

    failing.now = false;
    await fireEvent.click(getByText('Try again'));
    await waitFor(() => expect(getByTestId('worked')).not.toBeNull());
    expect(queryByTestId('settings-failed')).toBeNull();
    await fireEvent.click(getByTestId('nav-sessions'));
    expect(getByTestId('sessions-view')).toBe(sessions);
  });
});
