// How long until the provider's prompt cache goes cold, from what the transcript records.
// Everything here is an estimate: the provider does not report the cache's state.

import type { CacheInfo } from './types';

export type Heat = 'hot' | 'warm' | 'cooling' | 'cold';

export interface CacheState {
  /** Time left before the cache expires; 0 once it has. */
  remainingMs: number;
  /** `remainingMs` as a fraction of the lifetime, 0 to 1. */
  fraction: number;
  heat: Heat;
  /** "cold", "4:12" under ten minutes, otherwise whole minutes as "42m". */
  label: string;
}

/** Above this fraction of the lifetime left, the cache is hot. */
export const HOT_ABOVE = 0.5;
/** Above this fraction (and up to `HOT_ABOVE`), it is warm; below it, cooling until it hits 0. */
export const WARM_ABOVE = 0.15;
/** Under this much time left the label counts seconds. */
export const SECONDS_LABEL_BELOW_S = 600;
/** A row keeps saying "cold" for this long after the cache expired, then says nothing. */
export const COLD_READOUT_WINDOW_MS = 3_600_000;

export function heatOf(fraction: number): Heat {
  if (fraction > HOT_ABOVE) return 'hot';
  if (fraction > WARM_ABOVE) return 'warm';
  if (fraction > 0) return 'cooling';
  return 'cold';
}

export function cacheLabel(remainingMs: number): string {
  if (remainingMs <= 0) return 'cold';
  // Round up, so the label never reads 0:00 while there is still time left.
  const secs = Math.ceil(remainingMs / 1000);
  if (secs >= SECONDS_LABEL_BELOW_S) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

export function cacheState(cache: CacheInfo | null, nowMs: number): CacheState | null {
  if (!cache || !(cache.ttlSeconds > 0)) return null;
  const lifetimeMs = cache.ttlSeconds * 1000;
  // A last touch in the future (clock skew) counts as a full cache, not more than full.
  const remainingMs = Math.min(lifetimeMs, Math.max(0, cache.lastTouchMs + lifetimeMs - nowMs));
  const fraction = remainingMs / lifetimeMs;
  return { remainingMs, fraction, heat: heatOf(fraction), label: cacheLabel(remainingMs) };
}

/**
 * The readout for a sidebar row: the cache state while the cache is live or went cold within
 * the last hour, otherwise null, so hundreds of old sessions do not each say "cold".
 */
export function rowReadout(cache: CacheInfo | null, nowMs: number): CacheState | null {
  const state = cacheState(cache, nowMs);
  if (!state || !cache) return null;
  if (state.remainingMs > 0) return state;
  const wentColdAtMs = cache.lastTouchMs + cache.ttlSeconds * 1000;
  return nowMs - wentColdAtMs <= COLD_READOUT_WINDOW_MS ? state : null;
}

/** "5 minutes", "1 hour"; other lifetimes in the unit that fits. */
export function lifetimeLabel(ttlSeconds: number): string {
  if (ttlSeconds === 300) return '5 minutes';
  if (ttlSeconds === 3600) return '1 hour';
  if (ttlSeconds % 3600 === 0) return `${ttlSeconds / 3600} hours`;
  if (ttlSeconds % 60 === 0) return `${ttlSeconds / 60} minutes`;
  return `${ttlSeconds} seconds`;
}
