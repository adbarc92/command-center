import { describe, expect, it } from 'vitest';
import {
  addSample,
  burnPerHour,
  burnText,
  clockTime,
  crossingAlert,
  crossings,
  highestRow,
  levelOf,
  liveRejections,
  nudgeWindowId,
  resetsIn,
  rowsOf,
  samePeriod,
  WARN_AT_PERCENT,
  windowId,
  windowLabel,
  windowModel,
  type UsageSample,
} from './logic';
import type { PlanWindow } from './types';

// Every figure here is made up: synthetic percentages and reset times.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A local time, so what is read off the clock does not depend on the machine's time zone. */
const NOW = new Date(2030, 0, 1, 12, 0, 0).getTime();

const win = (kind: PlanWindow['kind'], utilization: number, resetsAtMs: number | null = NOW + 2 * HOUR, over: Partial<PlanWindow> = {}): PlanWindow => ({
  kind,
  label: null,
  utilization,
  utilizationPrecise: null,
  resetsAtMs,
  ...over,
});

const rows = (windows: PlanWindow[], rejected: string[] = [], burn: Record<string, number> = {}) =>
  rowsOf(windows, { nowMs: NOW, rejected: new Set(rejected), burn: new Map(Object.entries(burn)) });

describe('the threshold', () => {
  it('is one named constant, 80', () => {
    expect(WARN_AT_PERCENT).toBe(80);
  });

  it('is neutral under 80, a warning from 80, and the limit at 100 or when the window refuses requests', () => {
    expect(levelOf(0, false)).toBe('neutral');
    expect(levelOf(79, false)).toBe('neutral');
    expect(levelOf(79.9, false)).toBe('neutral');
    expect(levelOf(80, false)).toBe('warning');
    expect(levelOf(99, false)).toBe('warning');
    expect(levelOf(100, false)).toBe('limit');
    expect(levelOf(104, false)).toBe('limit');
    expect(levelOf(12, true)).toBe('limit');
  });
});

describe('windows', () => {
  it('have an id and a name each', () => {
    const named = (kind: PlanWindow['kind'], label: string | null = null) => {
      const w = win(kind, 1, null, { label });
      return [windowId(w), windowLabel(w)];
    };
    expect(named('fiveHour')).toEqual(['fiveHour', '5-hour']);
    expect(named('sevenDay')).toEqual(['sevenDay', 'Week']);
    expect(named('sevenDayOpus')).toEqual(['sevenDayOpus', 'Week (Opus)']);
    expect(named('sevenDaySonnet')).toEqual(['sevenDaySonnet', 'Week (Sonnet)']);
    expect(named('model', 'Fable')).toEqual(['model:Fable', 'Week (Fable)']);
  });

  it('are for one model, or for every model', () => {
    const modelOf = (kind: PlanWindow['kind'], label: string | null = null) => windowModel({ kind, label });
    expect([modelOf('fiveHour'), modelOf('sevenDay')]).toEqual([null, null]);
    expect([modelOf('sevenDayOpus'), modelOf('sevenDaySonnet'), modelOf('model', 'Fable'), modelOf('model')]).toEqual(['Opus', 'Sonnet', 'Fable', '']);
    expect(rows([win('sevenDay', 1), win('sevenDayOpus', 1)]).map((r) => r.model)).toEqual([null, 'Opus']);
  });

  it('are named by a rate-limit event as the Agent SDK names them', () => {
    expect(nudgeWindowId('five_hour')).toBe('fiveHour');
    expect(nudgeWindowId('seven_day')).toBe('sevenDay');
    expect(nudgeWindowId('seven_day_opus')).toBe('sevenDayOpus');
    expect(nudgeWindowId('seven_day_sonnet')).toBe('sevenDaySonnet');
    for (const other of ['overage', 'seven_day_overage_included', 'daily', '', null]) expect(nudgeWindowId(other)).toBeNull();
  });
});

describe('reset times', () => {
  it('reads "resets in" by what is left', () => {
    expect(resetsIn(NOW + 2 * HOUR + 14 * MIN, NOW)).toBe('resets in 2 h 14 m');
    expect(resetsIn(NOW + 2 * HOUR, NOW)).toBe('resets in 2 h');
    expect(resetsIn(NOW + 14 * MIN + 30_000, NOW)).toBe('resets in 14 m');
    expect(resetsIn(NOW + 3 * DAY + 4 * HOUR + 59 * MIN, NOW)).toBe('resets in 3 d 4 h');
    expect(resetsIn(NOW + 3 * DAY, NOW)).toBe('resets in 3 d');
    expect(resetsIn(NOW + 20_000, NOW)).toBe('resets in under a minute');
    expect(resetsIn(NOW, NOW)).toBe('resetting');
    expect(resetsIn(NOW - MIN, NOW)).toBe('resetting');
  });

  it('reads the local clock: the time today, the day too on another day', () => {
    expect(clockTime(new Date(2030, 0, 1, 14, 5).getTime(), NOW)).toBe('14:05');
    expect(clockTime(new Date(2030, 0, 1, 0, 0).getTime(), NOW)).toBe('00:00');
    expect(clockTime(new Date(2030, 0, 5, 9, 0).getTime(), NOW)).toBe('Sat 5 Jan at 09:00');
  });
});

describe('rows', () => {
  it('has one row per window, with its percentage, its bar and when it resets', () => {
    const [five, week] = rows([
      win('fiveHour', 42, NOW + 2 * HOUR + 14 * MIN, { utilizationPrecise: 41.6 }),
      win('sevenDay', 7, new Date(2030, 0, 5, 9, 0).getTime()),
    ]);
    expect(five).toMatchObject({ id: 'fiveHour', label: '5-hour', percentText: '41.6%', fill: 42, level: 'neutral', note: 'resets in 2 h 14 m', title: 'Resets at 14:14' });
    expect(week).toMatchObject({ id: 'sevenDay', label: 'Week', percentText: '7%', fill: 7, level: 'neutral', note: 'resets in 3 d 21 h', title: 'Resets Sat 5 Jan at 09:00' });
  });

  it('is neutral at 79, a warning at 80, and at the limit at 100', () => {
    const [a, b, c] = rows([win('fiveHour', 79), win('sevenDay', 80), win('sevenDayOpus', 100, new Date(2030, 0, 1, 14, 30).getTime())]);
    expect([a.level, a.note]).toEqual(['neutral', 'resets in 2 h']);
    expect([b.level, b.note]).toEqual(['warning', 'resets in 2 h']);
    expect([c.level, c.note]).toEqual(['limit', 'limit reached, resets at 14:30']);
  });

  it('is at the limit when a rate-limit event said the window refuses requests, whatever its figure', () => {
    const [five, week] = rows([win('fiveHour', 64, new Date(2030, 0, 1, 14, 30).getTime()), win('sevenDay', 20)], ['fiveHour']);
    expect(five).toMatchObject({ level: 'limit', rejected: true, note: 'limit reached, resets at 14:30', percentText: '64%' });
    expect(week).toMatchObject({ level: 'neutral', rejected: false });
  });

  it('says what it can of a window with no reset time, and keeps the bar within the track', () => {
    const [over, plain] = rows([win('fiveHour', 104, null), win('sevenDay', 12, null)]);
    expect(over).toMatchObject({ level: 'limit', note: 'limit reached', title: '', fill: 100, percentText: '104%' });
    expect(plain).toMatchObject({ note: '', title: '' });
  });

  it('has no row for windows there are none of, and one for each name', () => {
    expect(rows([])).toEqual([]);
    const twice = rows([win('model', 5, null, { label: 'Fable' }), win('model', 9, null, { label: 'Fable' }), win('model', 3, null, { label: 'Other' })]);
    expect(twice.map((r) => [r.id, r.percent])).toEqual([
      ['model:Fable', 5],
      ['model:Other', 3],
    ]);
  });

  it('picks the highest window for the status bar, a window at its limit first', () => {
    expect(highestRow(rows([]))).toBeNull();
    expect(highestRow(rows([win('fiveHour', 42), win('sevenDay', 81), win('sevenDayOpus', 12)]))!.id).toBe('sevenDay');
    expect(highestRow(rows([win('fiveHour', 30), win('sevenDay', 95)], ['fiveHour']))!.id).toBe('fiveHour');
  });
});

describe('rejected windows', () => {
  const windows = [win('fiveHour', 64, NOW + HOUR), win('sevenDay', 20, null)];

  it('stay marked until the reset time the event gave, or else the window\'s own', () => {
    const marks = new Map([['fiveHour', { untilMs: NOW + 30 * MIN, atMs: NOW - MIN }]]);
    expect([...liveRejections(marks, windows, NOW, NOW)]).toEqual(['fiveHour']);
    expect([...liveRejections(marks, windows, NOW + 31 * MIN, NOW)]).toEqual([]);
    const noTime = new Map([['fiveHour', { untilMs: null, atMs: NOW - MIN }]]);
    expect([...liveRejections(noTime, windows, NOW + 59 * MIN, NOW)]).toEqual(['fiveHour']);
    expect([...liveRejections(noTime, windows, NOW + 61 * MIN, NOW)]).toEqual([]);
  });

  it('with no reset time known anywhere, stay marked only until the next reading', () => {
    const marks = new Map([['sevenDay', { untilMs: null, atMs: NOW }]]);
    expect([...liveRejections(marks, windows, NOW + MIN, NOW - MIN)]).toEqual(['sevenDay']);
    expect([...liveRejections(marks, windows, NOW + MIN, NOW + 1)]).toEqual([]);
  });
});

describe('burn: how fast a window is being used', () => {
  const sample = (atMs: number, utilization: number, resetsAtMs: number | null = NOW + 4 * HOUR): UsageSample => ({ atMs, utilization, resetsAtMs });

  it('is unknown until two readings are a few minutes apart', () => {
    expect(burnPerHour([])).toBeNull();
    expect(burnPerHour([sample(NOW, 10)])).toBeNull();
    expect(burnPerHour([sample(NOW, 10), sample(NOW + MIN, 11)])).toBeNull();
  });

  it('is the percentage gained per hour between the oldest and the newest reading kept', () => {
    expect(burnPerHour([sample(NOW, 10), sample(NOW + 5 * MIN, 11), sample(NOW + 10 * MIN, 12)])).toBeCloseTo(12);
    expect(burnPerHour([sample(NOW, 40), sample(NOW + 30 * MIN, 40)])).toBe(0);
  });

  it('keeps an hour of readings of one reset period', () => {
    let kept: UsageSample[] = [];
    for (let i = 0; i <= 14; i++) kept = addSample(kept, sample(NOW + i * 5 * MIN, 10 + i));
    // 70 minutes of readings: those of the last hour are kept.
    expect(kept).toHaveLength(13);
    expect(kept[0].atMs).toBe(NOW + 10 * MIN);
    expect(burnPerHour(kept)).toBeCloseTo(12);
  });

  it('starts again when the window resets, or its figure goes down', () => {
    const before = [sample(NOW, 88), sample(NOW + 5 * MIN, 90)];
    // The window reset: a new reset time, hours later, and a low figure.
    const rolled = addSample(before, sample(NOW + 10 * MIN, 2, NOW + 5 * HOUR + 10 * MIN));
    expect(rolled).toEqual([sample(NOW + 10 * MIN, 2, NOW + 5 * HOUR + 10 * MIN)]);
    expect(burnPerHour(rolled)).toBeNull();
    // The same reset time, give or take a little, is the same period.
    expect(addSample(before, sample(NOW + 10 * MIN, 91, NOW + 4 * HOUR + 20_000))).toHaveLength(3);
    expect(addSample(before, sample(NOW + 10 * MIN, 50))).toHaveLength(1);
    expect(samePeriod(null, null)).toBe(true);
    expect(samePeriod(NOW, null)).toBe(false);
  });

  it('is said in words, with when the window would be full if that is before it resets', () => {
    const opts = { utilization: 70, resetsAtMs: NOW + 4 * HOUR, nowMs: NOW };
    expect(burnText(null, opts)).toBe('');
    expect(burnText(0, opts)).toBe('not rising');
    expect(burnText(0.04, opts)).toBe('not rising');
    expect(burnText(0.6, { ...opts, resetsAtMs: NOW + 5 * DAY })).toBe('using 0.6% an hour, full in 2 d 2 h');
    expect(burnText(12, opts)).toBe('using 12% an hour, full in 2 h 30 m');
    // It resets before it fills: nothing to add.
    expect(burnText(5, opts)).toBe('using 5% an hour');
    expect(burnText(12, { ...opts, utilization: 100 })).toBe('using 12% an hour');
    expect(burnText(12, { ...opts, resetsAtMs: null })).toBe('using 12% an hour');
  });

  it('is on the row', () => {
    const [five, week] = rows([win('fiveHour', 70, NOW + 4 * HOUR), win('sevenDay', 20)], [], { fiveHour: 12 });
    expect(five.burn).toBe('using 12% an hour, full in 2 h 30 m');
    expect(week.burn).toBe('');
  });
});

describe('crossing 80%', () => {
  const told = (announced: ReturnType<typeof crossings>['announced'] | null, windows: PlanWindow[], rejected: string[] = []) =>
    crossings(announced, windows, new Set(rejected));

  it('only learns on the first look: what is already over is not news', () => {
    const first = told(null, [win('fiveHour', 85), win('sevenDay', 20)]);
    expect(first.told).toEqual([]);
    expect(told(first.announced, [win('fiveHour', 86), win('sevenDay', 20)]).told).toEqual([]);
  });

  it('tells of a window the first time it is at 80% or more, once per reset period', () => {
    let state = told(null, [win('fiveHour', 60), win('sevenDay', 79)]);
    state = told(state.announced, [win('fiveHour', 79), win('sevenDay', 79)]);
    expect(state.told).toEqual([]);
    state = told(state.announced, [win('fiveHour', 80), win('sevenDay', 79)]);
    expect(state.told).toEqual(['fiveHour']);
    // Still over, over again after a dip, and at the limit: the same period, nothing more to tell.
    for (const used of [91, 70, 85, 100]) {
      state = told(state.announced, [win('fiveHour', used), win('sevenDay', 79)]);
      expect(state.told).toEqual([]);
    }
    // The other window crosses on its own account.
    state = told(state.announced, [win('fiveHour', 85), win('sevenDay', 82)]);
    expect(state.told).toEqual(['sevenDay']);
  });

  it('tells again after the window has reset', () => {
    let state = told(null, [win('fiveHour', 10, NOW + 2 * HOUR)]);
    state = told(state.announced, [win('fiveHour', 90, NOW + 2 * HOUR)]);
    expect(state.told).toEqual(['fiveHour']);
    // The window is gone while nothing is used, then back in a new period.
    state = told(state.announced, []);
    state = told(state.announced, [win('fiveHour', 3, NOW + 7 * HOUR)]);
    expect(state.told).toEqual([]);
    state = told(state.announced, [win('fiveHour', 81, NOW + 7 * HOUR)]);
    expect(state.told).toEqual(['fiveHour']);
  });

  it('tells of a window that refuses requests', () => {
    const state = told(told(null, [win('fiveHour', 40)]).announced, [win('fiveHour', 40)], ['fiveHour']);
    expect(state.told).toEqual(['fiveHour']);
  });

  it('is put in a few words for the alert', () => {
    const [five, week, opus] = rows([win('fiveHour', 84, NOW + 70 * MIN), win('sevenDay', 91), win('sevenDayOpus', 100, new Date(2030, 0, 1, 14, 30).getTime())]);
    expect(crossingAlert([five])).toEqual({ title: '5-hour plan window is 80%+ used', body: '84% used, resets in 1 h 10 m' });
    expect(crossingAlert([opus])).toEqual({ title: 'Week (Opus) plan limit reached', body: 'Resets at 14:30' });
    expect(crossingAlert([five, week])).toEqual({ title: '2 plan windows are 80%+ used', body: '5-hour 84%, Week 91%' });
    expect(crossingAlert([])).toBeNull();
  });
});
