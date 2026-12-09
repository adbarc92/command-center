import { afterEach, describe, expect, it, vi } from 'vitest';
import { Preferences, sharedPreferences } from './preferences.svelte';
import { readTerminalTheme } from './sessions/terminal';
import { memoryConfig } from './sessions/testkit';
import { theme } from './shell/theme.svelte';

afterEach(() => {
  theme.apply('system');
  vi.unstubAllGlobals();
});

async function prefsOver(ui: Record<string, unknown> = {}) {
  const config = memoryConfig({ ui });
  await config.store.load();
  return { ...config, prefs: new Preferences(config.store, 'other') };
}

describe('preferences', () => {
  it('have defaults, also where what was saved is not one', async () => {
    for (const workbench of [
      undefined,
      null,
      'x',
      [],
      { theme: 'pink', density: 'tiny', palette: 'sepia', guard: 1, keys: 'x', showAs: 'both', startMode: 'yolo', notifications: 'no', notifyOnlyInBackground: 0, steering: 'yes' },
    ]) {
      const { prefs } = await prefsOver({ workbench });
      expect([prefs.theme, prefs.palette, prefs.density, prefs.guard, prefs.keyPrefs, prefs.showAs, prefs.startMode]).toEqual([
        'system',
        'ink',
        'comfortable',
        'approval',
        {},
        'chat',
        'auto',
      ]);
      expect([prefs.notifications, prefs.notifyOnlyInBackground, prefs.steering]).toEqual([true, true, true]);
    }
  });

  it('are saved under config.ui.workbench, each without the others, and leave the rest of the config alone', async () => {
    const { prefs, store, saved } = await prefsOver({ other: 1, workbench: { later: true } });
    prefs.setTheme('light');
    prefs.setPalette('plum');
    prefs.setDensity('compact');
    prefs.setGuard('every');
    prefs.setShowAs('terminal');
    prefs.setStartMode('plan');
    prefs.setKey('switcher', { terminal: true });
    prefs.setKey('switcher', { chord: 'Ctrl+Shift+K' });
    prefs.setNotifications(false);
    prefs.setNotifyOnlyInBackground(false);
    prefs.setSteering(false);
    await store.flush();
    expect(saved().ui).toEqual({
      other: 1,
      workbench: {
        later: true,
        theme: 'light',
        palette: 'plum',
        density: 'compact',
        guard: 'every',
        showAs: 'terminal',
        startMode: 'plan',
        keys: { switcher: { terminal: true, chord: 'Ctrl+Shift+K' } },
        notifications: false,
        notifyOnlyInBackground: false,
        steering: false,
      },
    });
    expect([prefs.theme, prefs.palette, prefs.density, prefs.guard, prefs.showAs, prefs.startMode, prefs.chord('switcher'), prefs.binding('switcher').terminal]).toEqual([
      'light',
      'plum',
      'compact',
      'every',
      'terminal',
      'plan',
      'Ctrl+Shift+K',
      true,
    ]);
    expect([prefs.notifications, prefs.notifyOnlyInBackground, prefs.steering]).toEqual([false, false, false]);
  });

  it('openIn conversation migrates to showAs chat', async () => {
    for (const [openIn, showAs] of [
      ['conversation', 'chat'],
      ['terminal', 'terminal'],
      ['both', 'chat'],
    ]) {
      const { prefs } = await prefsOver({ workbench: { openIn } });
      expect(prefs.showAs, openIn).toBe(showAs);
    }
    // A choice made since wins over the old one.
    const { prefs } = await prefsOver({ workbench: { openIn: 'terminal', showAs: 'chat' } });
    expect(prefs.showAs).toBe('chat');
  });

  it('keep the terminal font size the operator zoomed to, between 9 and 24 pixels', async () => {
    const { prefs, store, saved } = await prefsOver();
    expect(prefs.terminalFontSize).toBeNull(); // the look's own
    prefs.zoomTerminal(1, 13);
    expect(prefs.terminalFontSize).toBe(14);
    prefs.zoomTerminal(-1, 13);
    prefs.zoomTerminal(-1, 13);
    expect(prefs.terminalFontSize).toBe(12);
    for (let i = 0; i < 30; i++) prefs.zoomTerminal(1, 13);
    expect(prefs.terminalFontSize).toBe(24);
    for (let i = 0; i < 30; i++) prefs.zoomTerminal(-1, 13);
    expect(prefs.terminalFontSize).toBe(9);
    await store.flush();
    expect((saved().ui.workbench as Record<string, unknown>).terminalFontSize).toBe(9);
    prefs.zoomTerminal(0, 13);
    expect(prefs.terminalFontSize).toBeNull();
    for (const terminalFontSize of ['big', 100, 2, Number.NaN, 13.6]) {
      const { prefs: other } = await prefsOver({ workbench: { terminalFontSize } });
      expect(other.terminalFontSize, String(terminalFontSize)).toBe(typeof terminalFontSize === 'number' && Number.isFinite(terminalFontSize) ? Math.min(24, Math.max(9, Math.round(terminalFontSize))) : null);
    }
  });

  it('are the same however many look at one config', async () => {
    const { prefs, store } = await prefsOver();
    const other = new Preferences(store, 'mac');
    prefs.setTheme('dark');
    expect(other.theme).toBe('dark');
    expect([prefs.chord('next'), other.chord('next')]).toEqual(['Ctrl+Shift+J', 'Cmd+J']);
  });

  it('sharedPreferences returns one instance per config store and stays reactive after a caller effect tears down', async () => {
    const first = await prefsOver();
    const second = await prefsOver();
    let a!: Preferences;
    const stop = $effect.root(() => {
      a = sharedPreferences(first.store);
    });
    const b = sharedPreferences(first.store);
    const c = sharedPreferences(second.store);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    stop();
    first.store.update((draft) => {
      draft.ui = { ...draft.ui, workbench: { theme: 'dark' } };
    });
    expect(a.theme).toBe('dark');
  });
});

describe('the theme in effect', () => {
  it('is the system’s unless one is chosen, which is put on the root', () => {
    let light = true;
    let listener = () => {};
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return light;
      },
      addEventListener: (_type: string, fn: () => void) => (listener = fn),
      removeEventListener: () => {},
    }));
    const stop = theme.watch();
    theme.apply('system');
    expect([theme.resolved, document.documentElement.dataset.theme]).toEqual(['light', undefined]);
    light = false;
    listener();
    expect(theme.resolved).toBe('dark');
    theme.apply('light');
    expect([theme.resolved, document.documentElement.dataset.theme]).toEqual(['light', 'light']);
    stop();
  });
});

describe('the look of a terminal', () => {
  it('takes the sixteen colours and the contrast from the tokens in effect', () => {
    const el = document.createElement('div');
    document.body.append(el);
    el.style.setProperty('--ansi-bright-red', '#aa0000');
    el.style.setProperty('--terminal-min-contrast', '4.5');
    expect(readTerminalTheme(el)).toMatchObject({ ansi: { brightRed: '#aa0000' }, minContrast: 4.5 });
    el.remove();
  });

  it('has a text size of its own, whatever that of the interface is', () => {
    const el = document.createElement('div');
    document.body.append(el);
    el.style.setProperty('--fs-md', '15px');
    el.style.setProperty('--fs-terminal', '12px');
    expect(readTerminalTheme(el).fontSize).toBe(12);
    el.style.removeProperty('--fs-terminal');
    expect(readTerminalTheme(el).fontSize).toBe(13);
    el.remove();
  });
});
