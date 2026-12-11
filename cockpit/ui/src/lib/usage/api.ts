// Plan usage's only door to the backend: `plan_usage_read` and the `plan-usage://rate-limit`
// event (src-tauri/src/agent_host/usage.rs). In a plain browser, a mock with made-up figures.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inTauri } from '../config.svelte';
import type { PlanUsageReading, RateLimitNudge } from './types';

export interface PlanUsageApi {
  /**
   * One reading. It starts a short-lived helper that asks the `claude` CLI, so it takes seconds.
   * With the saved setting off the backend starts nothing and answers `off`.
   */
  read(): Promise<PlanUsageReading>;
  /** An open chat was told a plan window changed state. Returns the way to stop listening. */
  onRateLimit(handler: (nudge: RateLimitNudge) => void): () => void;
  /** Whether the app window is shown, now and whenever that changes. Without it, it is. */
  onWindowShown?(handler: (shown: boolean) => void): () => void;
}

function subscribe<T>(event: string, handler: (payload: T) => void): { ready: Promise<unknown>; stop: () => void } {
  let cancelled = false;
  const registration = listen<T>(event, (e) => {
    if (!cancelled) handler(e.payload);
  });
  return {
    ready: registration.catch(() => undefined),
    stop: () => {
      cancelled = true;
      void registration.then((unlisten) => unlisten()).catch(() => undefined);
    },
  };
}

export function createTauriPlanUsageApi(): PlanUsageApi {
  return {
    read: () => invoke<PlanUsageReading>('plan_usage_read'),
    onRateLimit: (handler) => subscribe<RateLimitNudge>('plan-usage://rate-limit', handler).stop,
    onWindowShown: (handler) => {
      let heard = false;
      const { ready, stop } = subscribe<boolean>('window-shown', (shown) => {
        heard = true;
        handler(shown);
      });
      // Asked once the event is listened to, so no change falls between the answer and the event.
      void ready
        .then(() => invoke<boolean>('window_is_shown'))
        .then((shown) => {
          if (!heard) handler(shown);
        })
        .catch(() => undefined);
      return () => {
        heard = true;
        stop();
      };
    },
  };
}

/** For browser preview: made-up windows, one of them past the warning. */
export function createMockPlanUsageApi(): PlanUsageApi {
  return {
    read: async () => {
      const now = Date.now();
      return {
        state: 'windows',
        readAtMs: now,
        windows: [
          { kind: 'fiveHour', label: null, utilization: 42, utilizationPrecise: 41.6, resetsAtMs: now + 134 * 60_000 },
          { kind: 'sevenDay', label: null, utilization: 83, utilizationPrecise: 83.2, resetsAtMs: now + 3 * 86_400_000 },
        ],
      };
    },
    onRateLimit: () => () => {},
  };
}

/** The real backend inside the Tauri shell; the mock in a plain browser. */
export function defaultPlanUsageApi(): PlanUsageApi {
  return inTauri() ? createTauriPlanUsageApi() : createMockPlanUsageApi();
}
