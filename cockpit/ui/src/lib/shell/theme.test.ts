import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import { theme } from './theme.svelte';

// The theme in effect: the system's, until one is chosen; and the one the window opens in.

const root = () => document.documentElement.dataset.theme;

beforeEach(() => localStorage.clear());
afterEach(() => {
  theme.apply('system');
  vi.unstubAllGlobals();
});

describe('the theme', () => {
  it('follows the system while it is told to, as that changes', () => {
    let changed = () => {};
    const query = { matches: true, addEventListener: (_: string, fn: () => void) => (changed = fn), removeEventListener: vi.fn() };
    vi.stubGlobal('matchMedia', () => query);
    const stop = theme.watch();
    expect([theme.resolved, root()]).toEqual(['light', undefined]);
    query.matches = false;
    changed();
    flushSync();
    expect(theme.resolved).toBe('dark');

    theme.apply('light');
    expect([theme.resolved, theme.system, root()]).toEqual(['light', 'dark', 'light']);
    theme.apply('system');
    expect([theme.resolved, root()]).toEqual(['dark', undefined]);
    stop();
    expect(query.removeEventListener).toHaveBeenCalledOnce();
  });

  it('opens in the one chosen last, and in the system’s without one that makes sense', () => {
    theme.restore();
    expect(root()).toBeUndefined();
    theme.remember('light');
    theme.restore();
    expect(root()).toBe('light');
    theme.apply('system');
    localStorage.setItem('command-center.theme', 'sepia');
    theme.restore();
    expect(root()).toBeUndefined();
  });

  it('does without storage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => {
      theme.remember('dark');
      theme.restore();
    }).not.toThrow();
    expect(root()).toBeUndefined();
  });
});
