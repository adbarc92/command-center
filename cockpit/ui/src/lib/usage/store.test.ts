import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import type { PlanUsageApi } from './api';
import type { UsageRow } from './logic';
import { NUDGE_GAP_MS, PlanUsageStore, POLL_MS, RESET_GRACE_MS } from './store.svelte';
import type { PlanUsageReading, PlanWindow, RateLimitNudge } from './types';

// Every figure here is made up.

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2030, 0, 1, 12, 0, 0).getTime();

const win = (kind: PlanWindow['kind'], utilization: number, resetsAtMs: number | null = NOW + 4 * HOUR): PlanWindow => ({
  kind,
  label: null,
  utilization,
  utilizationPrecise: null,
  resetsAtMs,
});
const reading = (...windows: PlanWindow[]): PlanUsageReading => ({ state: 'windows', windows, readAtMs: Date.now() });

/** A backend that answers with `next`, and counts what it was asked. */
function fakeApi(first: PlanUsageReading = reading(win('fiveHour', 42))) {
  const nudges = new Set<(nudge: RateLimitNudge) => void>();
  const shown = new Set<(shown: boolean) => void>();
  const api = {
    next: first as PlanUsageReading | Error,
    reads: 0,
    /** Set to hold the next answer back until `release()`. */
    held: null as (() => void) | null,
    hold() {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      api.held = release;
      return gate;
    },
    gate: null as Promise<void> | null,
    async read() {
      api.reads++;
      const answer = api.next;
      if (api.gate) await api.gate;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onRateLimit(handler: (nudge: RateLimitNudge) => void) {
      nudges.add(handler);
      return () => nudges.delete(handler);
    },
    onWindowShown(handler: (shown: boolean) => void) {
      shown.add(handler);
      return () => shown.delete(handler);
    },
    nudge(nudge: Partial<RateLimitNudge> = {}) {
      for (const handler of nudges) handler({ window: null, rejected: false, resetsAtMs: null, ...nudge });
    },
    show(is: boolean) {
      for (const handler of shown) handler(is);
    },
    listeners: () => nudges.size + shown.size,
  };
  return api satisfies PlanUsageApi & Record<string, unknown>;
}

/** Lets the answer of a reading that was asked for arrive. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('PlanUsageStore', () => {
  it('asks nothing, and listens to nothing, until it is started: the setting is off', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    api.nudge({ window: 'five_hour', rejected: true });
    await store.refresh();
    expect(api.reads).toBe(0);
    expect(api.listeners()).toBe(0);
    expect([store.running, store.reading, store.rows]).toEqual([false, null, []]);
  });

  it('reads when it starts, then every five minutes', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    store.start();
    expect([store.running, store.loading]).toEqual([true, true]);
    await settle();
    expect(api.reads).toBe(1);
    expect(store.loading).toBe(false);
    expect(store.rows.map((r) => [r.id, r.percentText, r.level])).toEqual([['fiveHour', '42%', 'neutral']]);
    expect(store.highest?.id).toBe('fiveHour');
    await vi.advanceTimersByTimeAsync(POLL_MS - 1000);
    expect(api.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.reads).toBe(2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(api.reads).toBe(3);
    store.stop();
  });

  it('stops at once: nothing more is asked and every reading is forgotten', async () => {
    const api = fakeApi(reading(win('fiveHour', 91)));
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    expect(store.rows).toHaveLength(1);
    store.stop();
    expect([store.running, store.reading, store.rows, store.highest, store.loading]).toEqual([false, null, [], null, false]);
    expect(api.listeners()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    api.nudge();
    expect(api.reads).toBe(1);
  });

  it('drops the answer of a reading that was under way when it stopped', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    api.gate = api.hold();
    store.start();
    await settle();
    store.stop();
    api.held!();
    await settle();
    expect([store.reading, store.loading]).toEqual([null, false]);
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(api.reads).toBe(1);
  });

  it('does not read by the clock while the window is hidden, and catches up when it is shown', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    api.show(false);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(api.reads).toBe(1);
    api.show(true);
    await settle();
    expect(api.reads).toBe(2);
    // Shown again soon after a reading: the next is at its usual time.
    api.show(false);
    await vi.advanceTimersByTimeAsync(MIN);
    api.show(true);
    await settle();
    expect(api.reads).toBe(2);
    await vi.advanceTimersByTimeAsync(POLL_MS - MIN);
    expect(api.reads).toBe(3);
    store.stop();
  });

  it('reads again soon after a reset time on show has passed', async () => {
    const api = fakeApi(reading(win('fiveHour', 96, NOW + 2 * MIN)));
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    api.next = reading(win('fiveHour', 1, NOW + 5 * HOUR));
    await vi.advanceTimersByTimeAsync(2 * MIN + RESET_GRACE_MS - 1000);
    expect(api.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.reads).toBe(2);
    expect(store.rows.map((r) => [r.percentText, r.level, r.burn])).toEqual([['1%', 'neutral', '']]);
    store.stop();
  });

  it('reads again after a rate-limit event, once however many come, and not more than once a minute', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    for (let i = 0; i < 5; i++) api.nudge({ window: 'five_hour' });
    await settle();
    expect(api.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(NUDGE_GAP_MS - 10_000);
    expect(api.reads).toBe(2);
    // Long after the last reading, at once. Even with the window hidden: an agent is at work.
    api.show(false);
    await vi.advanceTimersByTimeAsync(2 * NUDGE_GAP_MS);
    api.nudge();
    await settle();
    expect(api.reads).toBe(3);
    store.stop();
  });

  it('reads once more for an event that came while a reading was under way', async () => {
    const api = fakeApi();
    const store = new PlanUsageStore(api);
    api.gate = api.hold();
    store.start();
    await settle();
    api.nudge();
    void store.refresh();
    expect(api.reads).toBe(1);
    api.held!();
    api.gate = null;
    await settle();
    expect(api.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(NUDGE_GAP_MS);
    expect(api.reads).toBe(2);
    store.stop();
  });

  it('marks a window that refuses requests at once, until an event says it is allowed again', async () => {
    const api = fakeApi(reading(win('fiveHour', 64, new Date(2030, 0, 1, 14, 30).getTime()), win('sevenDay', 20)));
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    api.nudge({ window: 'five_hour', rejected: true, resetsAtMs: new Date(2030, 0, 1, 14, 30).getTime() });
    flushSync();
    expect(store.rows.map((r) => [r.id, r.level, r.note])).toEqual([
      ['fiveHour', 'limit', 'limit reached, resets at 14:30'],
      ['sevenDay', 'neutral', 'resets in 4 h'],
    ]);
    expect(store.highest?.id).toBe('fiveHour');
    // The reading that follows does not unmark it.
    await vi.advanceTimersByTimeAsync(NUDGE_GAP_MS);
    expect(api.reads).toBe(2);
    expect(store.rows[0].level).toBe('limit');
    api.nudge({ window: 'five_hour', rejected: false });
    expect(store.rows[0].level).toBe('neutral');
    // A window the panel has no row for is not marked.
    api.nudge({ window: 'overage', rejected: true });
    expect(store.rows.map((r) => r.level)).toEqual(['neutral', 'neutral']);
    store.stop();
  });

  it('unmarks a window at its reset when the event that marked it gave no reset time', async () => {
    const resetAt = NOW + 2 * HOUR;
    const api = fakeApi(reading(win('fiveHour', 60, resetAt), win('sevenDay', 20, NOW + 72 * HOUR)));
    const store = new PlanUsageStore(api);
    const told: UsageRow[][] = [];
    store.start((rows) => told.push(rows));
    await settle();
    // An open chat is told the window refuses requests, and not when it resets.
    api.nudge({ window: 'five_hour', rejected: true, resetsAtMs: null });
    flushSync();
    expect(store.rows[0]).toMatchObject({ id: 'fiveHour', level: 'limit', rejected: true });
    await vi.advanceTimersByTimeAsync(NUDGE_GAP_MS);
    expect(told.map((rows) => rows.map((r) => [r.id, r.level]))).toEqual([[['fiveHour', 'limit']]]);
    // Still marked through the readings of this period.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.rows[0].level).toBe('limit');
    // The window resets. Its readings are now of the next period, with the next reset time.
    api.next = reading(win('fiveHour', 1, resetAt + 5 * HOUR), win('sevenDay', 20, NOW + 72 * HOUR));
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(api.reads).toBeGreaterThan(3);
    expect(store.rows.map((r) => [r.id, r.percentText, r.level, r.rejected])).toEqual([
      ['fiveHour', '1%', 'neutral', false],
      ['sevenDay', '20%', 'neutral', false],
    ]);
    expect(store.highest?.id).toBe('sevenDay');
    // And the new period at 1% is nothing to tell of.
    expect(told).toHaveLength(1);
    store.stop();
  });

  it('says a window reached 80% once per reset period, and not for what was over at the start', async () => {
    const api = fakeApi(reading(win('fiveHour', 60), win('sevenDay', 91)));
    const store = new PlanUsageStore(api);
    const told: UsageRow[][] = [];
    store.start((rows) => told.push(rows));
    await settle();
    expect(told).toEqual([]);
    api.next = reading(win('fiveHour', 79), win('sevenDay', 92));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(told).toEqual([]);
    api.next = reading(win('fiveHour', 80), win('sevenDay', 93));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(told.map((rows) => rows.map((r) => [r.id, r.level]))).toEqual([[['fiveHour', 'warning']]]);
    api.next = reading(win('fiveHour', 100), win('sevenDay', 93));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(told).toHaveLength(1);
    // The 5-hour window resets, and fills again.
    api.next = reading(win('fiveHour', 2, NOW + 9 * HOUR), win('sevenDay', 93));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    api.next = reading(win('fiveHour', 85, NOW + 9 * HOUR), win('sevenDay', 93));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(told.map((rows) => rows.map((r) => r.id))).toEqual([['fiveHour'], ['fiveHour']]);
    store.stop();
  });

  it('works out the burn from successive readings', async () => {
    const api = fakeApi(reading(win('fiveHour', 40)));
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    expect(store.rows[0].burn).toBe('');
    api.next = reading(win('fiveHour', 41));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.rows[0].burn).toBe('using 12% an hour');
    api.next = reading({ ...win('fiveHour', 43), utilizationPrecise: 43.5 });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.rows[0].burn).toBe('using 21% an hour, full in 2 h 43 m');
    store.stop();
  });

  it('shows no numbers when the usage cannot be read, and reads again later', async () => {
    const api = fakeApi({ state: 'unavailable', reason: 'The usage answer has a shape this version does not know.' });
    const store = new PlanUsageStore(api);
    store.start();
    await settle();
    expect(store.reading).toEqual({ state: 'unavailable', reason: 'The usage answer has a shape this version does not know.' });
    expect([store.rows, store.highest]).toEqual([[], null]);
    api.next = new Error('The saved settings could not be read.');
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.reading).toEqual({ state: 'unavailable', reason: 'The saved settings could not be read.' });
    api.next = { state: 'noPlanLimits', readAtMs: NOW };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.reading?.state).toBe('noPlanLimits');
    // The backend's own setting says off while the page says on: no numbers either.
    api.next = { state: 'off' };
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(store.reading?.state).toBe('unavailable');
    store.stop();
  });
});
