// How long until the provider's prompt cache goes cold, from what the transcript records.
// Everything here is an estimate: the provider does not report the cache's state.

/** Under this much time left the label counts seconds. */
const SECONDS_LABEL_BELOW_S = 600;
/** A past session says "cold" for this long after the cache expired, then nothing. */
export const COLD_READOUT_WINDOW_MS = 3_600_000;

/** "cold", "4:12" under ten minutes, otherwise whole minutes as "42m". */
export function cacheLabel(remainingMs: number): string {
  if (remainingMs <= 0) return 'cold';
  // Round up, so the label never reads 0:00 while there is still time left.
  const secs = Math.ceil(remainingMs / 1000);
  if (secs >= SECONDS_LABEL_BELOW_S) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

/** "5 minutes", "1 hour"; other lifetimes in the unit that fits. */
export function lifetimeLabel(ttlSeconds: number): string {
  if (ttlSeconds === 300) return '5 minutes';
  if (ttlSeconds === 3600) return '1 hour';
  if (ttlSeconds % 3600 === 0) return `${ttlSeconds / 3600} hours`;
  if (ttlSeconds % 60 === 0) return `${ttlSeconds / 60} minutes`;
  return `${ttlSeconds} seconds`;
}
