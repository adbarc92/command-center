import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COALESCE_MS, type AlertSettings, type Waiter } from '../sessions/alerts';
import { T0 } from '../sessions/testkit';
import { RETURN_MS, WaitingAlerts, type AlertPort } from './waiting-alerts';

const ON: AlertSettings = { enabled: true, onlyInBackground: true };

function fakePort() {
  const calls: string[] = [];
  const port: AlertPort & { tray?: () => void } = {
    notify: async (title, body) => {
      calls.push(`notify ${title} / ${body}`);
    },
    flash: () => calls.push('flash'),
    stopFlash: () => calls.push('stop flash'),
    setTrayWaiting: (n) => calls.push(`tray ${n}`),
    onTrayWaiting: (handler) => {
      port.tray = handler;
      return () => (port.tray = undefined);
    },
  };
  return { port, calls };
}

const w = (id: string, sinceMs: number, project = id): Waiter => ({ id, episode: `turn:${sinceMs}`, sinceMs, project, why: 'Finished its turn', sure: true });
const now = (waiting: Waiter[], shown: string[] = []) => ({ waiting, isShown: (id: string) => shown.includes(id) });

let focused = false;
let win: EventTarget;
let made: { alerts: WaitingAlerts; calls: string[]; stop: () => void; tray: () => void } | null = null;

function make() {
  const { port, calls } = fakePort();
  const goTo = (ids: readonly string[], orNext: boolean) => calls.push(`go ${ids.join(',') || '-'}${orNext ? ' or next' : ''}`);
  const alerts = new WaitingAlerts(port, { now: () => Date.now(), hasFocus: () => focused, goTo });
  const stop = alerts.start(win as unknown as Window);
  made = { alerts, calls, stop, tray: () => port.tray?.() };
  return made;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  focused = false;
  win = new EventTarget();
});

afterEach(() => {
  made?.stop();
  made = null;
  vi.useRealTimers();
});

describe('waiting alerts', () => {
  it('do nothing until the sessions are known', () => {
    const { alerts, calls } = make();
    alerts.update(null, ON);
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual([]);
  });

  it('tell of a session that starts waiting a moment later, flashing while in the background', () => {
    const { alerts, calls } = make();
    alerts.update(now([w('old', T0 - 60_000)]), ON);
    expect(calls).toEqual(['tray 1']);
    vi.advanceTimersByTime(3000);
    alerts.update(now([w('old', T0 - 60_000), w('a', T0 + 2500, 'alpha')]), ON);
    expect(calls).toEqual(['tray 1', 'tray 2']);
    vi.advanceTimersByTime(COALESCE_MS - 1);
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['tray 1', 'tray 2', 'flash', 'notify alpha is waiting for you / Finished its turn']);
  });

  it('tell of a burst in one, and of each wait once', () => {
    const { alerts, calls } = make();
    alerts.update(now([]), ON);
    vi.advanceTimersByTime(1000);
    alerts.update(now([w('a', T0 + 1000, 'alpha')]), ON);
    vi.advanceTimersByTime(1000);
    alerts.update(now([w('a', T0 + 1000, 'alpha'), w('b', T0 + 2000, 'beta')]), ON);
    vi.advanceTimersByTime(5000);
    alerts.update(now([w('a', T0 + 1000, 'alpha'), w('b', T0 + 2000, 'beta')]), ON);
    vi.advanceTimersByTime(5000);
    expect(calls.filter((c) => c.startsWith('notify'))).toEqual(['notify 2 sessions are waiting for you / In alpha and beta']);
    expect(calls.filter((c) => c === 'flash')).toHaveLength(1);
  });

  it('say nothing of a wait that is over before it is told of', () => {
    const { alerts, calls } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(500);
    alerts.update(now([]), ON);
    vi.advanceTimersByTime(5000);
    expect(calls).toEqual(['tray 0', 'tray 1', 'tray 0']);
  });

  it('say nothing while the window has the focus, unless asked to for a session out of sight, and then do not flash', () => {
    focused = true;
    const { alerts, calls } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)], ['x']), ON);
    vi.advanceTimersByTime(5000);
    expect(calls.some((c) => c.startsWith('notify'))).toBe(false);
    const everywhere = { enabled: true, onlyInBackground: false };
    alerts.update(now([w('a', T0), w('b', T0 + 5000)], ['a']), everywhere);
    vi.advanceTimersByTime(5000);
    expect(calls.filter((c) => c.startsWith('notify') || c === 'flash')).toEqual(['notify b is waiting for you / Finished its turn']);
  });

  it('say nothing with notifications off, and still count in the tray', () => {
    const { alerts, calls } = make();
    const off = { enabled: false, onlyInBackground: true };
    alerts.update(now([]), off);
    alerts.update(now([w('a', T0)]), off);
    vi.advanceTimersByTime(5000);
    expect(calls).toEqual(['tray 0', 'tray 1']);
  });

  it('stop flashing once the window has the focus', () => {
    const { alerts, calls } = make();
    win.dispatchEvent(new Event('focus'));
    expect(calls).toEqual([]);
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS);
    expect(calls).toContain('flash');
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('focus'));
    expect(calls.filter((c) => c === 'stop flash')).toHaveLength(1);
  });

  it('stop a flash raised for something other than a session, too, once the window has the focus', () => {
    const { alerts, calls } = make();
    alerts.flash();
    expect(calls).toEqual(['flash']);
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('focus'));
    expect(calls).toEqual(['flash', 'stop flash']);
  });

  it('stop listening and timing once stopped', () => {
    const { alerts, calls, stop } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    stop();
    vi.advanceTimersByTime(5000);
    win.dispatchEvent(new Event('focus'));
    expect(calls).toEqual(['tray 0', 'tray 1']);
  });

  it('leave the selection alone when the operator comes back to the window soon after, and only stop flashing', () => {
    const { alerts, calls } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS + 1000);
    expect(calls).toContain('flash');
    focused = true;
    win.dispatchEvent(new Event('focus'));
    expect(calls.filter((c) => c.startsWith('go'))).toEqual([]);
    expect(calls.filter((c) => c === 'stop flash')).toHaveLength(1);
  });

  it('go to what they told of when the tray is chosen after the window has had the focus back', () => {
    const { alerts, calls, tray } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS);
    win.dispatchEvent(new Event('focus'));
    tray();
    expect(calls.filter((c) => c.startsWith('go'))).toEqual(['go a or next']);
  });

  it('go from the tray soon after to what they told of, once', () => {
    const { alerts, calls, tray } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS + RETURN_MS);
    tray();
    expect(calls.filter((c) => c.startsWith('go'))).toEqual(['go a or next']);
    vi.advanceTimersByTime(5000);
    tray();
    expect(calls.filter((c) => c.startsWith('go'))).toEqual(['go a or next', 'go - or next']);
  });

  it('go from the tray long after to the next that waits, not to what they told of', () => {
    const { alerts, calls, tray } = make();
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS + RETURN_MS + 1);
    tray();
    expect(calls.filter((c) => c.startsWith('go'))).toEqual(['go - or next']);
  });

  it('go from the tray to what they told of, or else to the next that waits', () => {
    const { alerts, calls, tray } = make();
    tray();
    expect(calls).toEqual(['go - or next']);
    vi.advanceTimersByTime(5000);
    alerts.update(now([]), ON);
    alerts.update(now([w('a', Date.now())]), ON);
    vi.advanceTimersByTime(COALESCE_MS);
    // The tray brings the window back, which gets the focus too.
    tray();
    win.dispatchEvent(new Event('focus'));
    expect(calls.filter((c) => c.startsWith('go'))).toEqual(['go - or next', 'go a or next']);
    // The focus first, then the tray: only the tray goes anywhere.
    vi.advanceTimersByTime(5000);
    alerts.update(now([]), ON);
    alerts.update(now([w('b', Date.now())]), ON);
    vi.advanceTimersByTime(COALESCE_MS);
    win.dispatchEvent(new Event('focus'));
    tray();
    expect(calls.filter((c) => c.startsWith('go')).slice(2)).toEqual(['go b or next']);
  });

  it('use explicit trayCount when provided without suppressing alerts for waiters', () => {
    const { alerts, calls } = make();
    alerts.update({ waiting: [], isShown: () => false, trayCount: 0 }, ON);
    vi.advanceTimersByTime(1000);
    alerts.update(
      {
        waiting: [w('x:k1/a', T0 + 1000, 'Runs'), w('x:k1/b', T0 + 1000, 'Runs')],
        isShown: () => false,
        trayCount: 1,
      },
      ON,
    );
    vi.advanceTimersByTime(COALESCE_MS);
    expect(calls).toEqual(['tray 0', 'tray 1', 'flash', 'notify 2 sessions are waiting for you / In Runs']);
  });

  it('survive a notification that fails', async () => {
    const { port, calls } = fakePort();
    port.notify = () => Promise.reject(new Error('no'));
    const alerts = new WaitingAlerts(port, { hasFocus: () => false });
    alerts.update(now([]), ON);
    alerts.update(now([w('a', T0)]), ON);
    vi.advanceTimersByTime(COALESCE_MS);
    await Promise.resolve();
    expect(calls).toContain('flash');
  });
});
