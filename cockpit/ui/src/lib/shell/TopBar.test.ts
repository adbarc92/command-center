import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import { defaultConfig } from '../config.svelte';
import { Preferences } from '../preferences.svelte';
import type { SessionsStore } from '../sessions/store.svelte';
import TopBar from './TopBar.svelte';
import { workbench } from './workbench.svelte';

afterEach(() => {
  cleanup();
  workbench.reset();
});

describe('TopBar.svelte', () => {
  // Settings is at the bottom left (StatusBarView.test.ts), and Sessions is what it goes back to.
  it('has the explorer, back and forward, and the go-to field, and no list of views', () => {
    const { getByTestId, queryByTestId } = render(TopBar);
    const names = [...getByTestId('topbar').querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.dataset.testid);
    expect(names).toEqual(['Explorer', 'Back', 'Forward', 'goto', 'nav-launch-radar', 'nav-intel-view', 'nav-daily-brief']);
    expect(queryByTestId('nav')).toBeNull();
  });

  it('shows the go-to field with its key, and runs commands only while there is one to run', async () => {
    const { getByTestId, getByLabelText } = render(TopBar);
    const goto = getByTestId('goto') as HTMLButtonElement;
    expect(goto.getAttribute('aria-haspopup')).toBe('dialog');
    expect(goto.disabled).toBe(true); // nothing is registered
    expect(goto.querySelector('kbd')).toBeNull(); // nor is the key known

    const config = { value: defaultConfig(), update: () => {} };
    workbench.store = { prefs: new Preferences(config, 'other'), explorerOpen: true, cycling: null } as unknown as SessionsStore;
    const run = vi.fn();
    let can = false;
    workbench.register({ switcher: { run }, back: { run, can: () => can } });
    await tick();
    expect(goto.querySelector('kbd')!.textContent).toBe('Ctrl+K');
    expect(goto.getAttribute('aria-keyshortcuts')).toBe('Control+K');
    expect(getByLabelText('Back').title).toBe('Back (Ctrl+Shift+[)');
    expect((getByLabelText('Back') as HTMLButtonElement).disabled).toBe(true);
    expect(getByLabelText('Explorer').getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(goto, { detail: 1 });
    expect(run).toHaveBeenLastCalledWith({ pointer: true });
    await fireEvent.click(goto); // by key
    expect(run).toHaveBeenLastCalledWith({ pointer: false });

    can = true;
    workbench.register({ back: { run, can: () => can } });
    await tick();
    expect((getByLabelText('Back') as HTMLButtonElement).disabled).toBe(false);
  });

  it('does not offer the explorer while another view is in front', async () => {
    const { getByLabelText } = render(TopBar);
    workbench.show('settings');
    workbench.register({ toggleExplorer: { run: () => {} } });
    await tick();
    expect((getByLabelText('Explorer') as HTMLButtonElement).disabled).toBe(true);
    expect(getByLabelText('Explorer').getAttribute('aria-expanded')).toBe('false');
  });
});
