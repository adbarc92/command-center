import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { palette } from './palette.svelte';

// The colours: ink without anything on the root, so that the first paint is that one; another where it
// was chosen, and at once when the window opens again.

const root = () => document.documentElement.dataset.palette;

beforeEach(() => localStorage.clear());
afterEach(() => {
  palette.apply('ink');
  vi.unstubAllGlobals();
});

describe('the palette', () => {
  it('is ink without anything on the root, and another with its name', () => {
    expect([palette.choice, root()]).toEqual(['ink', undefined]);
    palette.apply('plum');
    expect([palette.choice, root()]).toEqual(['plum', 'plum']);
    palette.apply('ink');
    expect([palette.choice, root()]).toEqual(['ink', undefined]);
  });

  it('opens as the one chosen last, and as ink without one that makes sense', () => {
    palette.restore();
    expect(root()).toBeUndefined();
    palette.remember('slate');
    palette.restore();
    expect(root()).toBe('slate');
    palette.apply('ink');
    localStorage.setItem('command-center.palette', 'sepia');
    palette.restore();
    expect(root()).toBeUndefined();
  });

  it('does without storage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => {
      palette.remember('teal');
      palette.restore();
    }).not.toThrow();
    expect(root()).toBeUndefined();
  });
});
