import { describe, expect, it } from 'vitest';
import { cacheLabel, cacheState, heatOf, lifetimeLabel, rowReadout } from './cache';
import type { CacheInfo } from './types';

const NOW = 1_800_000_000_000;
/** A cache with `leftMs` remaining of a `ttlSeconds` lifetime. */
const withLeft = (leftMs: number, ttlSeconds = 3600): CacheInfo => ({
  lastTouchMs: NOW - (ttlSeconds * 1000 - leftMs),
  ttlSeconds,
  cachedTokens: 1000,
});

describe('cacheState', () => {
  it('is null without cache information', () => {
    expect(cacheState(null, NOW)).toBeNull();
    expect(cacheState({ lastTouchMs: NOW, ttlSeconds: 0, cachedTokens: 0 }, NOW)).toBeNull();
  });

  it('counts down from the last touch plus the lifetime', () => {
    const state = cacheState({ lastTouchMs: NOW - 60_000, ttlSeconds: 300, cachedTokens: 1 }, NOW)!;
    expect(state.remainingMs).toBe(240_000);
    expect(state.fraction).toBeCloseTo(0.8);
    expect(state.heat).toBe('hot');
    expect(state.label).toBe('4:00');
  });

  it('floors at zero once the lifetime has passed', () => {
    const state = cacheState({ lastTouchMs: NOW - 10 * 3_600_000, ttlSeconds: 3600, cachedTokens: 1 }, NOW)!;
    expect(state).toEqual({ remainingMs: 0, fraction: 0, heat: 'cold', label: 'cold' });
  });

  it('treats a last touch in the future as a full cache, not more than full', () => {
    const state = cacheState({ lastTouchMs: NOW + 5000, ttlSeconds: 300, cachedTokens: 1 }, NOW)!;
    expect(state.remainingMs).toBe(300_000);
    expect(state.fraction).toBe(1);
  });

  it('works the same for a 5 minute and a 1 hour lifetime', () => {
    expect(cacheState(withLeft(150_000, 300), NOW)!.fraction).toBeCloseTo(0.5);
    expect(cacheState(withLeft(1_800_000, 3600), NOW)!.fraction).toBeCloseTo(0.5);
  });
});

describe('heat', () => {
  it.each([
    [1, 'hot'],
    [0.51, 'hot'],
    [0.5, 'warm'], // hot is strictly above half
    [0.16, 'warm'],
    [0.15, 'cooling'], // warm is strictly above 15%
    [0.0001, 'cooling'],
    [0, 'cold'],
  ] as const)('fraction %s is %s', (fraction, heat) => {
    expect(heatOf(fraction)).toBe(heat);
  });

  it('follows the fraction through a whole 5 minute lifetime', () => {
    const at = (leftMs: number) => cacheState(withLeft(leftMs, 300), NOW)!.heat;
    expect(at(300_000)).toBe('hot');
    expect(at(150_001)).toBe('hot');
    expect(at(150_000)).toBe('warm');
    expect(at(45_001)).toBe('warm');
    expect(at(45_000)).toBe('cooling');
    expect(at(1)).toBe('cooling');
    expect(at(0)).toBe('cold');
  });
});

describe('cacheLabel', () => {
  it.each([
    [0, 'cold'],
    [-5, 'cold'],
    [1, '0:01'], // never 0:00 while time is left
    [999, '0:01'],
    [1000, '0:01'],
    [1001, '0:02'],
    [59_000, '0:59'],
    [60_000, '1:00'],
    [61_000, '1:01'],
    [252_000, '4:12'],
    [599_000, '9:59'],
    [599_001, '10m'], // from ten minutes up, whole minutes
    [600_000, '10m'],
    [659_000, '10m'],
    [660_000, '11m'],
    [2_520_000, '42m'],
    [3_600_000, '60m'],
  ])('%d ms left reads %s', (ms, label) => {
    expect(cacheLabel(ms)).toBe(label);
  });
});

describe('rowReadout', () => {
  it('shows a live cache', () => {
    expect(rowReadout(withLeft(120_000, 300), NOW)?.label).toBe('2:00');
  });

  it('says cold for an hour after the cache expired, then says nothing', () => {
    const expiredAgo = (ms: number): CacheInfo => ({ lastTouchMs: NOW - 300_000 - ms, ttlSeconds: 300, cachedTokens: 1 });
    expect(rowReadout(expiredAgo(0), NOW)?.label).toBe('cold');
    expect(rowReadout(expiredAgo(3_600_000), NOW)?.label).toBe('cold');
    expect(rowReadout(expiredAgo(3_600_001), NOW)).toBeNull();
    expect(rowReadout(expiredAgo(3 * 86_400_000), NOW)).toBeNull();
  });

  it('is null without cache information', () => {
    expect(rowReadout(null, NOW)).toBeNull();
  });
});

describe('lifetimeLabel', () => {
  it('names the two lifetimes in use and copes with others', () => {
    expect(lifetimeLabel(300)).toBe('5 minutes');
    expect(lifetimeLabel(3600)).toBe('1 hour');
    expect(lifetimeLabel(7200)).toBe('2 hours');
    expect(lifetimeLabel(600)).toBe('10 minutes');
    expect(lifetimeLabel(45)).toBe('45 seconds');
  });
});
