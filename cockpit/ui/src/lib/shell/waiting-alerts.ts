// Gets the operator's attention from outside the window when a session starts waiting: an OS
// notification, and a flashing taskbar button while the window is in the background. What to say,
// and when, is decided in sessions/alerts.ts; this keeps its state, runs its clock and makes the
// calls, through a port so tests need no desktop.
//
// It also keeps the tray's count of waiting sessions up to date, and stops the flashing once the
// window has the focus.
//
// An alert brings the operator back to what it told of: coming back to the window soon after one
// opens the session it named, and the tray's "waiting for you" opens it too, or else the next one.

import {
  COALESCE_MS,
  flush,
  initialAlerts,
  observe,
  type AlertScreen,
  type AlertSettings,
  type AlertState,
  type Waiter,
} from '../sessions/alerts';

/** What the desktop does for an alert. Every call may fail; none of them may throw. */
export interface AlertPort {
  /** Shows an OS notification, asking for permission the first time. */
  notify(title: string, body: string): Promise<void>;
  /** Flashes the taskbar button, or bounces the dock icon. */
  flash(): void;
  /** Stops that. */
  stopFlash(): void;
  /** How many sessions the tray says are waiting. */
  setTrayWaiting(count: number): void;
  /** Calls `handler` when the tray's "waiting for you" is chosen. Returns the way to stop. */
  onTrayWaiting?(handler: () => void): () => void;
}

/** Coming back to the window this soon after an alert goes to what it told of. */
export const RETURN_MS = 60_000;
/** One way back is taken per return: the focus and the tray may both say so. */
const ONE_RETURN_MS = 2000;

/** What waits now, once the sessions are known; null before then. */
export interface WaitingNow {
  waiting: readonly Waiter[];
  isShown: (id: string) => boolean;
}

export interface WaitingAlertsOptions {
  now?: () => number;
  /** Whether the window has the focus. */
  hasFocus?: () => boolean;
  /**
   * Takes the operator to the first of `ids` that still waits. With none of them, `orNext` says
   * whether to go to the next session that waits instead.
   */
  goTo?: (ids: readonly string[], orNext: boolean) => void;
}

export class WaitingAlerts {
  #port: AlertPort;
  #now: () => number;
  #hasFocus: () => boolean;
  #state: AlertState = initialAlerts;
  #last: WaitingNow | null = null;
  #settings: AlertSettings = { enabled: true, onlyInBackground: true };
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** When the batch the timer is set for is due. */
  #armedFor: number | null = null;
  #trayCount: number | null = null;
  #flashing = false;
  #goTo: (ids: readonly string[], orNext: boolean) => void;
  /** The last alert told outside the window, until the operator comes back. */
  #told: { ids: readonly string[]; atMs: number } | null = null;
  #wentAtMs = -Infinity;

  constructor(port: AlertPort, options: WaitingAlertsOptions = {}) {
    this.#port = port;
    this.#now = options.now ?? (() => Date.now());
    this.#hasFocus = options.hasFocus ?? (() => typeof document === 'undefined' || document.hasFocus());
    this.#goTo = options.goTo ?? (() => {});
  }

  /** Listens for the window getting the focus. Returns the function that stops it all. */
  start(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
    const onFocus = () => this.#focused();
    target.addEventListener('focus', onFocus);
    const stopTray = this.#port.onTrayWaiting?.(() => this.#goBack(true)) ?? (() => {});
    return () => {
      target.removeEventListener('focus', onFocus);
      stopTray();
      this.#clearTimer();
    };
  }

  /** A look at what waits now. Call it whenever that, or the settings, may have changed. */
  update(now: WaitingNow | null, settings: AlertSettings): void {
    this.#settings = settings;
    this.#last = now;
    if (!now) return;
    if (this.#trayCount !== now.waiting.length) {
      this.#trayCount = now.waiting.length;
      this.#port.setTrayWaiting(now.waiting.length);
    }
    this.#state = observe(this.#state, now.waiting, this.#screen(now), settings, this.#now());
    const batch = this.#state.batch;
    if (!batch) this.#clearTimer();
    else if (this.#armedFor !== batch.dueAtMs) this.#arm(batch.dueAtMs);
  }

  #screen(now: WaitingNow): AlertScreen {
    return { focused: this.#hasFocus(), isShown: now.isShown };
  }

  #arm(dueAtMs: number): void {
    this.#clearTimer();
    this.#armedFor = dueAtMs;
    this.#timer = setTimeout(() => this.#due(), Math.max(0, Math.min(COALESCE_MS, dueAtMs - this.#now())));
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#armedFor = null;
  }

  #due(): void {
    this.#timer = null;
    this.#armedFor = null;
    if (!this.#last) return;
    const { state, alert } = flush(this.#state, this.#screen(this.#last), this.#settings, this.#now());
    this.#state = state;
    if (!alert) {
      if (state.batch) this.#arm(state.batch.dueAtMs);
      return;
    }
    if (alert.flash) {
      this.#flashing = true;
      this.#port.flash();
      this.#told = { ids: alert.ids, atMs: this.#now() };
    }
    void this.#port.notify(alert.title, alert.body).catch(() => undefined);
  }

  /** The operator is back. `asked`: they chose the tray's "waiting for you", and go somewhere in any case. */
  #goBack(asked: boolean): void {
    const at = this.#now();
    const told = this.#told && at - this.#told.atMs <= RETURN_MS ? this.#told.ids : null;
    this.#told = null;
    if ((!told && !asked) || at - this.#wentAtMs < ONE_RETURN_MS) return;
    this.#wentAtMs = at;
    this.#goTo(told ?? [], asked);
  }

  #focused(): void {
    this.#goBack(false);
    if (!this.#flashing) return;
    this.#flashing = false;
    this.#port.stopFlash();
  }
}
