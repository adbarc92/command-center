// Tauri IPC client for Strategy & Intel. Outside Tauri it returns an unconfigured snapshot.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type { IntelViewApi, IntelViewSnapshot } from './types';

export function emptyIntelSnapshot(): IntelViewSnapshot {
  return {
    configured: false,
    generatedAtMs: Date.now(),
    elapsedMs: 0,
    cacheStats: { hits: 0, misses: 0 },
    charter: null,
    drift: null,
    cards: [],
    digests: [],
    warnings: [],
  };
}

export function defaultIntelViewApi(): IntelViewApi {
  return {
    async scan(config) {
      if (!inTauri()) return emptyIntelSnapshot();
      return invoke<IntelViewSnapshot>('intel_view_scan', { config });
    },
  };
}
