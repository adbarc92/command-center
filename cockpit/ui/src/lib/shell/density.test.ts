import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { density } from './density.svelte';

// How much room things take: comfortable without anything on the root, so that the first paint is
// that one; compact where it was chosen, and at once when the window opens again.

const root = () => document.documentElement.dataset.density;

beforeEach(() => localStorage.clear());
afterEach(() => {
  density.apply('comfortable');
  vi.unstubAllGlobals();
});

describe('the density', () => {
  it('is comfortable without anything on the root, and compact with', () => {
    expect([density.choice, root()]).toEqual(['comfortable', undefined]);
    density.apply('compact');
    expect([density.choice, root()]).toEqual(['compact', 'compact']);
    density.apply('comfortable');
    expect([density.choice, root()]).toEqual(['comfortable', undefined]);
  });

  it('opens as the one chosen last, and comfortable without one that makes sense', () => {
    density.restore();
    expect(root()).toBeUndefined();
    density.remember('compact');
    density.restore();
    expect(root()).toBe('compact');
    density.apply('comfortable');
    localStorage.setItem('command-center.density', 'tiny');
    density.restore();
    expect(root()).toBeUndefined();
  });

  it('does without storage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => {
      density.remember('compact');
      density.restore();
    }).not.toThrow();
    expect(root()).toBeUndefined();
  });
});
