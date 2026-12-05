// The desktop side of waiting alerts (waiting-alerts.ts): the notification plugin, the window's
// attention request and the tray's count. Thin on purpose; outside the desktop app it does nothing.

import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { inTauri } from '../config.svelte';
import { setTrayWaiting } from '../sessions/api';
import type { AlertPort } from './waiting-alerts';

/** The calls the port makes, so a test can stand in for them. */
export interface NotificationCalls {
  isPermissionGranted: () => Promise<boolean>;
  requestPermission: () => Promise<NotificationPermission | string>;
  sendNotification: (options: { title: string; body: string }) => void;
}

/**
 * Notifications that ask for permission the first time one is to be shown, and only then. Once it
 * is refused nothing is asked again while the app runs, and nothing is shown.
 */
export function lazyNotifier(calls: NotificationCalls): (title: string, body: string) => Promise<void> {
  let allowed: Promise<boolean> | null = null;
  const ask = async () => (await calls.isPermissionGranted()) || (await calls.requestPermission()) === 'granted';
  return async (title, body) => {
    allowed ??= ask().catch(() => false);
    if (await allowed) calls.sendNotification({ title, body });
  };
}

const quietly = (call: () => Promise<unknown>) => {
  void call().catch(() => undefined);
};

export function tauriAlertPort(): AlertPort {
  const notify = lazyNotifier({ isPermissionGranted, requestPermission, sendNotification });
  return {
    notify: (title, body) => notify(title, body).catch(() => undefined),
    flash: () => quietly(() => getCurrentWindow().requestUserAttention(UserAttentionType.Informational)),
    stopFlash: () => quietly(() => getCurrentWindow().requestUserAttention(null)),
    setTrayWaiting: (count) => quietly(() => setTrayWaiting(count)),
    onTrayWaiting: (handler) => {
      // Sent by tray.rs.
      const registration = listen('tray-waiting', () => handler()).catch(() => null);
      return () => void registration.then((unlisten) => unlisten?.());
    },
  };
}

const nothing: AlertPort = {
  notify: async () => {},
  flash: () => {},
  stopFlash: () => {},
  setTrayWaiting: () => {},
};

/** The desktop's port inside the app; one that does nothing in a plain browser and in tests. */
export function defaultAlertPort(): AlertPort {
  return inTauri() ? tauriAlertPort() : nothing;
}
