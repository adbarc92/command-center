import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The real Sessions view hosts terminals; the shell's tests use a stub in its place. The
// stub exposes the one prop of the contract (`active`) as `data-active`.
vi.mock('./views/Sessions.svelte', async () => ({
  default: (await import('./lib/shell/testing/SessionsStub.svelte')).default,
}));

import { render, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import App from './App.svelte';
import { appConfig } from './lib/config.svelte';
import { statusBar } from './lib/shell/statusbar.svelte';
import { density } from './lib/shell/density.svelte';
import { theme } from './lib/shell/theme.svelte';
import { workbench } from './lib/shell/workbench.svelte';

// The frame: top bar, the view in front, status bar. Pins which destinations exist,
// that exactly one is in front, and that Sessions is never unmounted.

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  statusBar.clear('test');
  statusBar.clear('sessions');
});

describe('App shell: frame', () => {
  it('opens on Sessions, with a top bar, one view in front and a status bar', async () => {
    const { getByTestId, queryByTestId } = render(App);
    expect(getByTestId('nav-sessions').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('sessions-view').getAttribute('data-active')).toBe('true');
    expect(getByTestId('view-sessions').hidden).toBe(false);
    expect(getByTestId('status-bar')).not.toBeNull();
    expect(getByTestId('sessions-view').closest('main')).not.toBeNull();
    // Nothing else is mounted until it is opened.
    expect(queryByTestId('view-settings')).toBeNull();
  });

  it('lists Sessions, then Settings, and nothing else', async () => {
    const { getByTestId } = render(App);
    const ids = [...getByTestId('nav').querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual(['nav-sessions', 'nav-settings']);
  });

  it('has a top bar with the go-to field, no window buttons of its own, and none of the old HUD wording', async () => {
    const { container, getByTestId } = render(App);
    expect(getByTestId('topbar').contains(getByTestId('goto'))).toBe(true);
    expect(container.querySelector('[aria-label*="inimize"], [aria-label*="aximize"], [aria-label*="lose window"]')).toBeNull();
    expect(container.textContent).not.toMatch(/FLEET\s*COMMAND|NEEDS YOU|BURN|LAUNCH/);
  });

  it('tells whether a mouse or a key brought a view to the front', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('nav-settings'), { detail: 1 });
    expect([workbench.view, workbench.byPointer]).toEqual(['settings', true]);
    await fireEvent.click(getByTestId('nav-sessions')); // as Enter does
    expect([workbench.view, workbench.byPointer]).toEqual(['sessions', false]);
  });

  it('renders status items a view contributes, and they outlive a view switch', async () => {
    const { getByTestId } = render(App);
    statusBar.set('test', [{ id: 'a', text: '2 sessions waiting', glyph: 'turn' }]);
    await waitFor(() => expect(getByTestId('status-left').textContent).toContain('2 sessions waiting'));
    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(getByTestId('view-settings')).not.toBeNull());
    expect(getByTestId('status-left').textContent).toContain('2 sessions waiting');
  });
});

describe('App shell: switching views', () => {
  it('keeps Sessions mounted and tells it when it is not in front', async () => {
    const { getByTestId } = render(App);
    const sessions = getByTestId('sessions-view'); // the very node; it must survive every switch

    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(getByTestId('nav-settings').getAttribute('aria-current')).toBe('page'));
    expect(getByTestId('sessions-view')).toBe(sessions);
    expect(sessions.isConnected).toBe(true);
    expect(sessions.getAttribute('data-active')).toBe('false');
    expect(getByTestId('view-sessions').hidden).toBe(true);
    expect(getByTestId('nav-sessions').hasAttribute('aria-current')).toBe(false);

    await fireEvent.click(getByTestId('nav-sessions'));
    await waitFor(() => expect(sessions.getAttribute('data-active')).toBe('true'));
    expect(getByTestId('sessions-view')).toBe(sessions);
    expect(getByTestId('view-sessions').hidden).toBe(false);
  });

  it('has exactly one destination in front at a time', async () => {
    const { getByTestId, queryByTestId } = render(App);
    const inFront = () =>
      ['view-sessions', 'view-settings']
        .map((id) => queryByTestId(id))
        .filter((el): el is HTMLElement => el !== null && !el.hidden)
        .map((el) => el.getAttribute('data-testid'));
    expect(inFront()).toEqual(['view-sessions']);

    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(inFront()).toEqual(['view-settings']));
    const current = [...getByTestId('nav').querySelectorAll('[aria-current]')];
    expect(current.map((b) => b.getAttribute('data-testid'))).toEqual(['nav-settings']);

    await fireEvent.click(getByTestId('nav-sessions'));
    await waitFor(() => expect(inFront()).toEqual(['view-sessions']));
  });

  it('reads the saved config at start, so Settings opens on the form', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(getByTestId('profiles')).not.toBeNull());
  });

  it('puts Sessions in front when one of its status items is clicked', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('nav-settings'));
    await waitFor(() => expect(getByTestId('view-sessions').hidden).toBe(true));

    const onclick = vi.fn();
    statusBar.set('sessions', [{ id: 'waiting', text: '2 waiting', onclick }]);
    await waitFor(() => expect(getByTestId('status-left').querySelector('button')).not.toBeNull());
    await fireEvent.click(getByTestId('status-left').querySelector('button')!);
    await waitFor(() => expect(getByTestId('view-sessions').hidden).toBe(false));
    expect(onclick).toHaveBeenCalledOnce();
  });
});

describe('App shell: the theme', () => {
  const chosen = () => document.documentElement.dataset.theme;
  const choose = (theme: string) => {
    appConfig.value = { ...appConfig.value, ui: { workbench: { theme } } };
  };
  afterEach(() => {
    choose('system');
    appConfig.loaded = true;
    appConfig.readFailed = false;
    theme.apply('system');
  });

  it('is the one in Settings, and is remembered for the next time the window opens', async () => {
    render(App);
    await appConfig.load();
    choose('light');
    await waitFor(() => expect(chosen()).toBe('light'));
    expect(localStorage.getItem('command-center.theme')).toBe('light');
    choose('system');
    await waitFor(() => expect(chosen()).toBeUndefined());
  });

  it('stays the remembered one until the settings have been read', async () => {
    theme.remember('light');
    theme.restore();
    appConfig.loaded = false;
    render(App);
    await tick();
    expect(chosen()).toBe('light');
  });

  it('stays that also while they cannot be read; one chosen then is not remembered', async () => {
    theme.remember('light');
    theme.restore();
    appConfig.value = { ...appConfig.value, ui: {} };
    appConfig.readFailed = true;
    render(App);
    await tick();
    expect(chosen()).toBe('light');
    choose('dark');
    await waitFor(() => expect(chosen()).toBe('dark'));
    expect(localStorage.getItem('command-center.theme')).toBe('light');
  });
});

describe('App shell: the density', () => {
  const chosen = () => document.documentElement.dataset.density;
  const choose = (value: string) => {
    appConfig.value = { ...appConfig.value, ui: { workbench: { density: value } } };
  };
  afterEach(() => {
    choose('comfortable');
    appConfig.loaded = true;
    appConfig.readFailed = false;
    density.apply('comfortable');
    theme.apply('system');
  });

  it('is the one in Settings, and is remembered for the next time the window opens', async () => {
    render(App);
    await appConfig.load();
    choose('compact');
    await waitFor(() => expect(chosen()).toBe('compact'));
    expect(localStorage.getItem('command-center.density')).toBe('compact');
    choose('comfortable');
    await waitFor(() => expect(chosen()).toBeUndefined());
    expect(localStorage.getItem('command-center.density')).toBe('comfortable');
  });

  it('stays the remembered one until the settings have been read, and while they cannot be', async () => {
    density.remember('compact');
    density.restore();
    appConfig.value = { ...appConfig.value, ui: {} };
    appConfig.loaded = false;
    render(App);
    await tick();
    expect(chosen()).toBe('compact');
    appConfig.readFailed = true;
    appConfig.loaded = true;
    await tick();
    expect(chosen()).toBe('compact');
    choose('comfortable');
    await waitFor(() => expect(chosen()).toBeUndefined());
    expect(localStorage.getItem('command-center.density')).toBe('compact'); // not what was saved
  });

  it('follows its own setting only: a theme chosen meanwhile leaves it', async () => {
    density.remember('compact');
    density.restore();
    appConfig.value = { ...appConfig.value, ui: { workbench: { theme: 'dark' } } };
    appConfig.readFailed = true;
    render(App);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'));
    expect(chosen()).toBe('compact');
  });
});

describe('App shell: settings that could not be read or saved', () => {
  afterEach(() => {
    appConfig.error = null;
    vi.restoreAllMocks();
  });

  it('says so in front of every view, until Retry works', async () => {
    const { getByTestId, queryByTestId } = render(App);
    await appConfig.load();
    expect(queryByTestId('config-error')).toBeNull();

    appConfig.error = 'Could not read the saved settings, so changes will not be saved: locked';
    await waitFor(() => expect(getByTestId('config-error').textContent).toContain('locked'));
    expect(getByTestId('config-error').getAttribute('role')).toBe('alert');
    appConfig.readFailed = true;
    await waitFor(() => expect(getByTestId('config-error').textContent).toMatch(/locked\.\s+Until they can be read/));
    appConfig.readFailed = false;
    await fireEvent.click(getByTestId('nav-settings'));
    expect(queryByTestId('config-error')).not.toBeNull();
    await fireEvent.click(getByTestId('nav-sessions'));

    const retry = vi.spyOn(appConfig, 'retry').mockImplementation(async () => {
      appConfig.error = null;
    });
    await fireEvent.click(getByTestId('config-retry'));
    expect(retry).toHaveBeenCalledOnce();
    await waitFor(() => expect(queryByTestId('config-error')).toBeNull());
  });
});
