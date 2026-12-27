// Plan usage (C7b): the readings, while the "Show plan usage" setting is on.
//
// Nothing here runs until `start()`, which App.svelte calls only while the setting is on, and
// `stop()` forgets everything at once. While running, the usage is read:
// - when it starts,
// - every POLL_MS while the window is shown,
// - soon after a reset time that is on show has passed,
// - and after an open chat's rate-limit event (not more often than NUDGE_GAP_MS).
// One reading at a time. What the rows say is in logic.ts.

import { errorText } from '../sessions/format';
import { defaultPlanUsageApi, type PlanUsageApi } from './api';
import {
  addSample,
  burnPerHour,
  crossings,
  dropRolledMarks,
  highestRow,
  liveRejections,
  nudgeWindowId,
  rowsOf,
  settleMarks,
  windowId,
  type Announced,
  type RejectionMark,
  type UsageRow,
  type UsageSample,
} from './logic';
import type { PlanUsageReading, PlanWindow, RateLimitNudge } from './types';

/** How often the usage is read while the window is shown. */
export const POLL_MS = 5 * 60_000;
/** Rate-limit events read the usage again, but not more often than this. */
export const NUDGE_GAP_MS = 60_000;
/** How long after a window's reset time the usage is read again. */
export const RESET_GRACE_MS = 20_000;
/** How often "resets in ..." is brought up to date. */
const TICK_MS = 30_000;

const NO_WINDOWS: readonly PlanWindow[] = [];

export class PlanUsageStore {
  /** The last reading; null before the first, and while stopped. */
  reading = $state.raw<PlanUsageReading | null>(null);
  /** A reading is under way. */
  loading = $state(false);
  /** Started: the setting is on. */
  running = $state(false);
  /** The time the rows are worded for. */
  nowMs = $state(Date.now());

  #marks = $state.raw<ReadonlyMap<string, RejectionMark>>(new Map());
  #burn = $state.raw<ReadonlyMap<string, number>>(new Map());
  /** When the reading on show was asked for. */
  #readAtMs = $state<number | null>(null);

  readonly windows: readonly PlanWindow[] = $derived(this.reading?.state === 'windows' ? this.reading.windows : NO_WINDOWS);
  /** One row per window in use. */
  readonly rows: UsageRow[] = $derived.by(() =>
    rowsOf(this.windows, {
      nowMs: this.nowMs,
      rejected: liveRejections(this.#marks, this.nowMs, this.#readAtMs),
      burn: this.#burn,
    }),
  );
  /** The row the status bar shows. */
  readonly highest: UsageRow | null = $derived(highestRow(this.rows));

  #api: PlanUsageApi | null;
  #onCrossing: ((rows: UsageRow[]) => void) | null = null;
  #samples = new Map<string, UsageSample[]>();
  #announced: Announced | null = null;
  #shown = true;
  #run = 0;
  #inFlight: Promise<void> | null = null;
  /** Asked for again while a reading was under way. */
  #again = false;
  #lastStartMs = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #dueMs = 0;
  #tick: ReturnType<typeof setInterval> | null = null;
  #unsubs: (() => void)[] = [];

  constructor(api?: PlanUsageApi) {
    this.#api = api ?? null;
  }

  /**
   * Starts reading. `onCrossing` is called with the rows that have just reached 80% (or refuse
   * requests), each once per reset period.
   */
  start(onCrossing?: (rows: UsageRow[]) => void): void {
    if (this.running) return;
    const api = (this.#api ??= defaultPlanUsageApi());
    this.running = true;
    this.#onCrossing = onCrossing ?? null;
    this.#shown = true;
    this.nowMs = Date.now();
    this.#unsubs.push(api.onRateLimit((nudge) => this.#onNudge(nudge)));
    const offShown = api.onWindowShown?.((shown) => this.#onShown(shown));
    if (offShown) this.#unsubs.push(offShown);
    this.#tick = setInterval(() => (this.nowMs = Date.now()), TICK_MS);
    void this.refresh();
  }

  /** Stops, and forgets every reading. Nothing is asked again until `start()`. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.#run++;
    for (const off of this.#unsubs.splice(0)) off();
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#tick) clearInterval(this.#tick);
    this.#timer = this.#tick = null;
    this.#inFlight = null;
    this.#again = false;
    this.#onCrossing = null;
    this.#samples.clear();
    this.#announced = null;
    this.#marks = new Map();
    this.#burn = new Map();
    this.#readAtMs = null;
    this.reading = null;
    this.loading = false;
  }

  /** Reads the usage now. While a reading is under way, this is that reading. */
  refresh(): Promise<void> {
    if (!this.running) return Promise.resolve();
    if (this.#inFlight) return this.#inFlight;
    const reading: Promise<void> = this.#read().finally(() => {
      if (this.#inFlight === reading) this.#inFlight = null;
    });
    return (this.#inFlight = reading);
  }

  async #read(): Promise<void> {
    const run = this.#run;
    const api = this.#api!;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const startedMs = Date.now();
    this.#lastStartMs = startedMs;
    this.loading = true;
    let reading: PlanUsageReading;
    try {
      reading = await api.read();
    } catch (err) {
      reading = { state: 'unavailable', reason: errorText(err) };
    }
    if (run !== this.#run) return; // stopped meanwhile
    this.loading = false;
    // The page says on and what is saved says off: said, not shown as numbers.
    if (reading.state === 'off') reading = { state: 'unavailable', reason: 'The setting is not saved as on yet.' };
    this.#take(reading, startedMs);
    if (this.#again) {
      this.#again = false;
      this.#arm(NUDGE_GAP_MS);
    } else this.#schedule();
  }

  #take(reading: PlanUsageReading, startedMs: number): void {
    const now = Date.now();
    this.nowMs = now;
    this.#readAtMs = startedMs;
    this.reading = reading;
    if (reading.state !== 'windows') {
      this.#burn = new Map();
      return;
    }
    const burn = new Map<string, number>();
    const seen = new Set<string>();
    for (const w of reading.windows) {
      const id = windowId(w);
      if (seen.has(id)) continue;
      seen.add(id);
      const kept = addSample(this.#samples.get(id) ?? [], { atMs: now, utilization: w.utilizationPrecise ?? w.utilization, resetsAtMs: w.resetsAtMs });
      this.#samples.set(id, kept);
      const rate = burnPerHour(kept);
      if (rate !== null) burn.set(id, rate);
    }
    for (const id of [...this.#samples.keys()]) if (!seen.has(id)) this.#samples.delete(id);
    this.#burn = burn;
    // A mark whose event gave no reset time ends at its window's own, as first read: never at
    // that of a later reset period, which would keep it past the reset. And a reading of a later
    // period ends it at once, or the refusal would be told of again as the new period's.
    const marks = dropRolledMarks(settleMarks(this.#marks, reading.windows, now), reading.windows);
    const rejected = liveRejections(marks, now, startedMs);
    if (marks !== this.#marks || rejected.size !== marks.size) this.#marks = new Map([...marks].filter(([id]) => rejected.has(id)));
    const { announced, told } = crossings(this.#announced, reading.windows, rejected);
    this.#announced = announced;
    if (told.length > 0) this.#onCrossing?.(this.rows.filter((row) => told.includes(row.id)));
  }

  #onNudge(nudge: RateLimitNudge): void {
    if (!this.running) return;
    const now = Date.now();
    const id = nudgeWindowId(nudge.window);
    if (id !== null && (nudge.rejected || this.#marks.has(id))) {
      const marks = new Map(this.#marks);
      if (nudge.rejected) marks.set(id, { untilMs: nudge.resetsAtMs, atMs: now });
      else marks.delete(id);
      this.#marks = dropRolledMarks(settleMarks(marks, this.windows, now), this.windows);
      this.nowMs = now;
    }
    if (this.#inFlight) this.#again = true;
    else this.#arm(Math.max(0, this.#lastStartMs + NUDGE_GAP_MS - now));
  }

  #onShown(shown: boolean): void {
    if (!this.running || shown === this.#shown) return;
    this.#shown = shown;
    if (shown) {
      this.nowMs = Date.now();
      if (!this.#inFlight) this.#schedule();
    } else if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** The next reading by the clock: the poll, or sooner when a reset time on show passes. */
  #schedule(): void {
    if (!this.#shown) return;
    const resets = this.windows
      .map((w) => w.resetsAtMs)
      .filter((at): at is number => at !== null && at > this.#lastStartMs)
      .map((at) => at + RESET_GRACE_MS);
    const due = Math.min(this.#lastStartMs + POLL_MS, ...resets);
    this.#arm(Math.max(0, due - Date.now()));
  }

  /** Reads after `delayMs`, unless a reading is already due sooner. */
  #arm(delayMs: number): void {
    const due = Date.now() + delayMs;
    if (this.#timer) {
      if (this.#dueMs <= due) return;
      clearTimeout(this.#timer);
    }
    this.#dueMs = due;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.refresh();
    }, delayMs);
  }
}

/** The one the app shows. Started and stopped by App.svelte, by the setting. */
export const planUsage = new PlanUsageStore();
