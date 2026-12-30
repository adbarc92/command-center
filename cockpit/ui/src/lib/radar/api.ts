// Tauri IPC client for Launch Radar. Outside Tauri it returns an unconfigured snapshot.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type { LaunchRadarApi, LaunchRadarSnapshot } from './types';

export function emptySnapshot(): LaunchRadarSnapshot {
  return {
    configured: false,
    pillarsPath: null,
    docsHubDir: null,
    generatedAtMs: Date.now(),
    elapsedMs: 0,
    cacheStats: { hits: 0, misses: 0, gitSkipped: 0, gitRan: 0 },
    weights: {},
    backpressure: {
      maxOpenDeskP1: 10,
      openDeskP1: 0,
      throttled: false,
      quarantinedRepos: 0,
      quarantinedItems: 0,
    },
    prCacheUpdatedAtMs: null,
    projects: [],
    queue: [],
    warnings: [],
  };
}

export function defaultLaunchRadarApi(): LaunchRadarApi {
  return {
    async scan(paths, force) {
      if (!inTauri()) return emptySnapshot();
      return invoke<LaunchRadarSnapshot>('launch_radar_scan', { ...paths, force });
    },
    async refreshPrs(paths) {
      if (!inTauri()) return emptySnapshot();
      return invoke<LaunchRadarSnapshot>('launch_radar_refresh_prs', { ...paths });
    },
  };
}
