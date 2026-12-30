// Plan usage (C7b): what the panel shows of a reading. Pure, so every threshold, label and
// rollover is tested with made-up figures (logic.test.ts).

import type { PlanWindow } from './types';

/** A window is a warning from this percentage. The one place the threshold is set. */
export const WARN_AT_PERCENT = 80;
/** A window is at its limit from this percentage. */
export const LIMIT_AT_PERCENT = 100;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Two reset times no further apart than this are of one period: the server's time may shift a little. */
const SAME_PERIOD_MS = 30 * MINUTE_MS;
/** Readings kept for the burn: the last hour of one reset period. */
const BURN_KEEP_MS = HOUR_MS;
/** Readings closer together than this say nothing of the rate yet. */
const BURN_MIN_SPAN_MS = 3 * MINUTE_MS;
/** Under this many percent an hour, the window is not rising. */
const BURN_FLAT_PER_HOUR = 0.05;

export type UsageLevel = 'neutral' | 'warning' | 'limit';

/** Neutral under 80%, a warning from 80%, the limit at 100% or when the window refuses requests. */
export function levelOf(percent: number, rejected: boolean): UsageLevel {
  if (rejected || percent >= LIMIT_AT_PERCENT) return 'limit';
  return percent >= WARN_AT_PERCENT ? 'warning' : 'neutral';
}

/** What a window is known by between readings. */
export function windowId(w: Pick<PlanWindow, 'kind' | 'label'>): string {
  return w.kind === 'model' ? `model:${w.label ?? ''}` : w.kind;
}

export function windowLabel(w: Pick<PlanWindow, 'kind' | 'label'>): string {
  switch (w.kind) {
    case 'fiveHour':
      return '5-hour';
    case 'sevenDay':
      return 'Week';
    case 'sevenDayOpus':
      return 'Week (Opus)';
    case 'sevenDaySonnet':
      return 'Week (Sonnet)';
    case 'model':
      return `Week (${w.label ?? 'model'})`;
  }
}

/** The model a window is for, as its label names it; null for a window that every model uses. */
export function windowModel(w: Pick<PlanWindow, 'kind' | 'label'>): string | null {
  switch (w.kind) {
    case 'fiveHour':
    case 'sevenDay':
      return null;
    case 'sevenDayOpus':
      return 'Opus';
    case 'sevenDaySonnet':
      return 'Sonnet';
    case 'model':
      return w.label ?? '';
  }
}

const NUDGE_WINDOWS: Record<string, string> = {
  five_hour: 'fiveHour',
  seven_day: 'sevenDay',
  seven_day_opus: 'sevenDayOpus',
  seven_day_sonnet: 'sevenDaySonnet',
};

/** The window a rate-limit event names, if it is one with a row. */
export function nudgeWindowId(name: string | null): string | null {
  return name !== null && Object.hasOwn(NUDGE_WINDOWS, name) ? NUDGE_WINDOWS[name] : null;
}

/** "3 d 4 h", "2 h 14 m", "14 m", "under a minute". */
function span(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor(minutes / 60) % 24;
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} m` : `${hours} h`;
  return mins > 0 ? `${mins} m` : 'under a minute';
}

/** "resets in 2 h 14 m"; "resetting" once the time has come. */
export function resetsIn(atMs: number, nowMs: number): string {
  return atMs <= nowMs ? 'resetting' : `resets in ${span(atMs - nowMs)}`;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** The local clock: "14:05" today, "Sat 5 Jan at 09:00" on another day. */
export function clockTime(atMs: number, nowMs: number): string {
  const at = new Date(atMs);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  return sameDay(at, new Date(nowMs)) ? time : `${DAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]} at ${time}`;
}

/** "resets at 14:05", "resets Sat 5 Jan at 09:00". */
function resetsAt(atMs: number, nowMs: number): string {
  const clock = clockTime(atMs, nowMs);
  return sameDay(new Date(atMs), new Date(nowMs)) ? `resets at ${clock}` : `resets ${clock}`;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** 41.6 -> "41.6", 7 -> "7", 12.04 -> "12". */
function figure(n: number): string {
  return n.toFixed(1).replace(/\.0$/, '');
}

// ---------------------------------------------------------------------------------------------
// Burn: how fast a window is being used, from successive readings.

/** One reading of one window. */
export interface UsageSample {
  atMs: number;
  /** Percent used; the precise figure when there is one. */
  utilization: number;
  resetsAtMs: number | null;
}

/** Whether two reset times are of the same reset period. The one place that is decided. */
export function samePeriod(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= SAME_PERIOD_MS;
}

/**
 * The readings kept after one more: the last hour of the same reset period. A new reset time, or
 * a figure that went down, means the window reset, and the readings start again.
 */
export function addSample(kept: readonly UsageSample[], sample: UsageSample): UsageSample[] {
  const last = kept.at(-1);
  if (last && (!samePeriod(last.resetsAtMs, sample.resetsAtMs) || sample.utilization < last.utilization)) return [sample];
  return [...kept, sample].filter((s) => s.atMs >= sample.atMs - BURN_KEEP_MS);
}

/** Percent gained per hour over the readings kept; null until they are a few minutes apart. */
export function burnPerHour(samples: readonly UsageSample[]): number | null {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last.atMs - first.atMs < BURN_MIN_SPAN_MS) return null;
  return Math.max(0, ((last.utilization - first.utilization) * HOUR_MS) / (last.atMs - first.atMs));
}

/**
 * "using 12% an hour, full in 2 h 30 m". The second half only when it fills before it resets, and
 * not for a window already at its limit, by its figure or because it refuses requests (`atLimit`).
 */
export function burnText(rate: number | null, at: { utilization: number; resetsAtMs: number | null; nowMs: number; atLimit?: boolean }): string {
  if (rate === null) return '';
  if (rate < BURN_FLAT_PER_HOUR) return 'not rising';
  const said = `using ${rate >= 10 ? Math.round(rate) : figure(rate)}% an hour`;
  if (at.atLimit || at.utilization >= LIMIT_AT_PERCENT || at.resetsAtMs === null) return said;
  const untilFullMs = Math.round(((LIMIT_AT_PERCENT - at.utilization) / rate) * 60) * MINUTE_MS;
  return at.nowMs + untilFullMs < at.resetsAtMs ? `${said}, full in ${span(untilFullMs)}` : said;
}

// ---------------------------------------------------------------------------------------------
// Rows.

/** One row of the panel. */
export interface UsageRow {
  id: string;
  label: string;
  /** The model it is for ("Opus"); null when every model uses it, '' when the server did not say. */
  model: string | null;
  /** Percent used, as thresholds see it. */
  percent: number;
  /** "41.6%". */
  percentText: string;
  /** How much of the bar is filled, 0 to 100. */
  fill: number;
  level: UsageLevel;
  /** A rate-limit event said the window refuses requests. */
  rejected: boolean;
  /** "resets in 2 h 14 m", or "limit reached, resets at 14:30". */
  note: string;
  /** The reset time on the local clock, for the hover: "Resets at 14:14". */
  title: string;
  /** "using 12% an hour", or '' when it is not known. */
  burn: string;
}

export interface RowContext {
  nowMs: number;
  /** Ids of the windows a rate-limit event said refuse requests. */
  rejected: ReadonlySet<string>;
  /** Percent per hour, by window id. */
  burn: ReadonlyMap<string, number>;
}

/** One row per window, in the order read. Two windows of one name are one row: the first. */
export function rowsOf(windows: readonly PlanWindow[], ctx: RowContext): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const w of windows) {
    const id = windowId(w);
    if (rows.has(id)) continue;
    const rejected = ctx.rejected.has(id);
    const level = levelOf(w.utilization, rejected);
    const at = w.resetsAtMs;
    let note = at === null ? '' : resetsIn(at, ctx.nowMs);
    if (level === 'limit') note = at === null ? 'limit reached' : `limit reached, ${resetsAt(at, ctx.nowMs)}`;
    rows.set(id, {
      id,
      label: windowLabel(w),
      model: windowModel(w),
      percent: w.utilization,
      percentText: `${figure(w.utilizationPrecise ?? w.utilization)}%`,
      fill: Math.min(100, Math.max(0, w.utilization)),
      level,
      rejected,
      note,
      title: at === null ? '' : capital(resetsAt(at, ctx.nowMs)),
      burn: burnText(ctx.burn.get(id) ?? null, { utilization: w.utilization, resetsAtMs: at, nowMs: ctx.nowMs, atLimit: level === 'limit' }),
    });
  }
  return [...rows.values()];
}

/** The row the status bar shows: a window at its limit first, then the most used. */
export function highestRow(rows: readonly UsageRow[]): UsageRow | null {
  const rank = (row: UsageRow) => (row.level === 'limit' ? 1 : 0);
  return rows.reduce<UsageRow | null>(
    (top, row) => (top === null || rank(row) > rank(top) || (rank(row) === rank(top) && row.percent > top.percent) ? row : top),
    null,
  );
}

// ---------------------------------------------------------------------------------------------
// Windows that refuse requests.

/** A rate-limit event said a window refuses requests. */
export interface RejectionMark {
  /**
   * When the mark ends: the reset time its event gave, else the window's own at the time (see
   * `settleMarks`). Null while neither is known.
   */
  untilMs: number | null;
  /** When the event came. */
  atMs: number;
}

/**
 * Gives each mark that has no end the reset time of its window in `windows`, if that is still to
 * come. An end, once given, is never moved: the window's next reading may be of its next reset
 * period, whose reset time is not when this refusal ends. Returns `marks` itself when nothing
 * changed.
 */
export function settleMarks(
  marks: ReadonlyMap<string, RejectionMark>,
  windows: readonly PlanWindow[],
  nowMs: number,
): ReadonlyMap<string, RejectionMark> {
  let settled: Map<string, RejectionMark> | null = null;
  for (const [id, mark] of marks) {
    if (mark.untilMs !== null) continue;
    const own = windows.find((w) => windowId(w) === id)?.resetsAtMs ?? null;
    if (own === null || own <= nowMs) continue;
    (settled ??= new Map(marks)).set(id, { ...mark, untilMs: own });
  }
  return settled ?? marks;
}

/**
 * Drops each mark whose window in `windows` is already in a later reset period than the one the
 * mark ends with: the refusal was of a period that is over, even if its end is still to come by
 * this clock. Returns `marks` itself when nothing changed.
 */
export function dropRolledMarks(
  marks: ReadonlyMap<string, RejectionMark>,
  windows: readonly PlanWindow[],
): ReadonlyMap<string, RejectionMark> {
  let kept: Map<string, RejectionMark> | null = null;
  for (const [id, mark] of marks) {
    if (mark.untilMs === null) continue;
    const own = windows.find((w) => windowId(w) === id)?.resetsAtMs ?? null;
    if (own !== null && own > mark.untilMs && !samePeriod(own, mark.untilMs)) (kept ??= new Map(marks)).delete(id);
  }
  return kept ?? marks;
}

/**
 * The windows still marked. A mark lasts until its end (the reset time its event gave, else the
 * window's own when it was marked); with neither known, until the next reading (taken at
 * `readAtMs`).
 */
export function liveRejections(marks: ReadonlyMap<string, RejectionMark>, nowMs: number, readAtMs: number | null): Set<string> {
  const live = new Set<string>();
  for (const [id, mark] of marks) {
    if (mark.untilMs !== null ? nowMs < mark.untilMs : readAtMs === null || readAtMs <= mark.atMs) live.add(id);
  }
  return live;
}

// ---------------------------------------------------------------------------------------------
// Crossing 80%.

/** The windows already told of, each with the reset time of the period it was told in. */
export type Announced = ReadonlyMap<string, number | null>;

/**
 * Which windows to tell of after a reading: each the first time it is at 80% or more (or refuses
 * requests) in a reset period. The first look only learns, so starting the app with a window
 * already over is not news.
 */
export function crossings(
  announced: Announced | null,
  windows: readonly PlanWindow[],
  rejected: ReadonlySet<string>,
): { announced: Announced; told: string[] } {
  const next = new Map<string, number | null>();
  const told: string[] = [];
  for (const w of windows) {
    const id = windowId(w);
    if (next.has(id)) continue;
    const before = announced?.get(id);
    const known = before !== undefined && samePeriod(before, w.resetsAtMs);
    if (known) next.set(id, w.resetsAtMs);
    else if (levelOf(w.utilization, rejected.has(id)) !== 'neutral') {
      next.set(id, w.resetsAtMs);
      if (announced !== null) told.push(id);
    }
  }
  // A window with no row is not in use: it has reset, and is told of anew when it is back.
  return { announced: next, told };
}

/** The crossing in a few words, for the notification. */
export function crossingAlert(rows: readonly UsageRow[]): { title: string; body: string } | null {
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    return {
      title: `${rows.length} plan windows are ${WARN_AT_PERCENT}%+ used`,
      body: rows.map((row) => `${row.label} ${row.percentText}`).join(', '),
    };
  }
  const [row] = rows;
  if (row.level === 'limit') return { title: `${row.label} plan limit reached`, body: row.title };
  return { title: `${row.label} plan window is ${WARN_AT_PERCENT}%+ used`, body: [`${row.percentText} used`, row.note].filter(Boolean).join(', ') };
}
