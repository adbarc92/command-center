// Tauri IPC client for Daily Brief (O24), with a clean browser-preview mock fallback.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type {
  DailyBriefApi,
  DailyBriefLocal,
  DailyBriefRemote,
  RecordDecisionsRequest,
  RecordDecisionsResult,
} from './types';

function mockApi(): DailyBriefApi {
  let lastViewedMs: number | null = null;
  const acked = new Set<string>();
  return {
    async local(_projectFolders, _handoffFolders, sinceMs) {
      const now = Date.now();
      return {
        generatedAtMs: now,
        windowStartMs: sinceMs ?? lastViewedMs ?? now - 24 * 60 * 60 * 1000,
        lastViewedMs,
        overnightRuns: [],
        projects: [],
        spinoffs: [],
      };
    },
    async remote() {
      return { status: 'gh_unavailable', repos: [] };
    },
    async recordDecisions(req) {
      return {
        updated: new Date().toISOString().slice(0, 10),
        recordedCount: req.answers.length,
        unansweredCount: 0,
      };
    },
    async ackProvisional(runId, decisionId) {
      acked.add(`${runId}:${decisionId}`);
    },
    async markViewed(viewedAtMs) {
      lastViewedMs = viewedAtMs;
    },
  };
}

export function defaultDailyBriefApi(): DailyBriefApi {
  if (!inTauri()) return mockApi();
  return {
    local: (projectFolders, handoffFolders, sinceMs) =>
      invoke<DailyBriefLocal>('daily_brief_local', { projectFolders, handoffFolders, sinceMs }),
    remote: (projectFolders) => invoke<DailyBriefRemote>('daily_brief_remote', { projectFolders }),
    recordDecisions: (req: RecordDecisionsRequest) =>
      invoke<RecordDecisionsResult>('daily_brief_record_decisions', { req }),
    ackProvisional: (runId, decisionId) =>
      invoke<void>('daily_brief_ack_provisional', { runId, decisionId }),
    markViewed: (viewedAtMs) => invoke<void>('daily_brief_mark_viewed', { viewedAtMs }),
  };
}
