// Plan usage (C7b): telling the operator, outside the window, that a plan window has reached 80%.
// It is the signal a waiting session raises (shell/waiting-alerts.ts): a notification, and the
// taskbar flash while the window is in the background, under the same two settings. The status bar
// says it either way.

import type { AlertPort } from '../shell/waiting-alerts';
import { crossingAlert, type UsageRow } from './logic';

export interface CrossingSettings {
  /** Notifications are on. */
  enabled: boolean;
  /** Only while Vantage is in the background. */
  onlyInBackground: boolean;
}

/**
 * Raises the signal for `rows`, which have just crossed. Says whether it did. The flash is for a
 * window that does not have the focus (as `alertFor` in sessions/alerts.ts has it); give it the
 * `flash` of the app's `WaitingAlerts`, which stops the flashing when the window gets the focus.
 */
export function tellOfCrossing(rows: readonly UsageRow[], port: Pick<AlertPort, 'notify' | 'flash'>, settings: CrossingSettings, focused: boolean): boolean {
  const alert = crossingAlert(rows);
  if (!alert || !settings.enabled || (settings.onlyInBackground && focused)) return false;
  void port.notify(alert.title, alert.body).catch(() => undefined);
  if (!focused) port.flash();
  return true;
}
