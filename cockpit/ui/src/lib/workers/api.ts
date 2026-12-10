// The worker lanes' only door to the backend: `worker_quota` and `worker_dispatch`
// (src-tauri/src/workers). In a plain browser, a mock that never runs anything.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type { QuotaStatus, WorkerDispatchRequest, WorkerReport } from './types';

export interface WorkersApi {
  /** Probes the subscription's quota. `paceAt`/`stopAt`: utilization thresholds, 0 to 1. */
  workerQuota(paceAt?: number, stopAt?: number): Promise<QuotaStatus>;
  /** Runs one fenced worker to the end and returns its report. Rejects with a sentence. */
  workerDispatch(req: WorkerDispatchRequest): Promise<WorkerReport>;
}

export function createTauriWorkersApi(): WorkersApi {
  return {
    workerQuota: (paceAt, stopAt) =>
      invoke<QuotaStatus>('worker_quota', {
        ...(paceAt === undefined ? {} : { paceAt }),
        ...(stopAt === undefined ? {} : { stopAt }),
      }),
    workerDispatch: (req) => invoke<WorkerReport>('worker_dispatch', { req }),
  };
}

/** For browser preview: a comfortable quota and a clean pass, after a short pause. */
export function createMockWorkersApi(): WorkersApi {
  const now = Math.floor(Date.now() / 1000);
  return {
    workerQuota: async () => ({
      ok: true,
      fiveHour: { utilization: 0.18, resetsAt: now + 3 * 3600, status: 'allowed' },
      sevenDay: { utilization: 0.35, resetsAt: now + 4 * 86400, status: 'allowed' },
      maxUtilization: 0.35,
      rejected: false,
      pacing: 'burn',
      exitCode: 0,
      wallS: 0.4,
      stderrTail: '',
    }),
    workerDispatch: async (req) => {
      await new Promise((r) => setTimeout(r, 600));
      return {
        schema: 'claude-worker.report.v1',
        verdict: 'PASS',
        exitCode: 0,
        mode: req.mode,
        cwd: req.cwd,
        model: req.model || 'claude-opus-5-5',
        effort: req.effort ?? '',
        wallS: 0.6,
        timedOut: false,
        changedFiles: req.allow.length ? [`${req.allow[0]}/example.ts`] : [],
        headMoved: false,
        freeze: { ok: true, frozenFileCount: req.freeze.length, violations: [] },
        scope: { ok: true, disallowed: [] },
        checks: req.checks.map((command) => ({ command, exitCode: 0, timedOut: false, durationMs: 120, stdoutTail: 'ok', stderrTail: '' })),
        usage: null,
        untrustedWorkerOutput: '(browser preview: no worker ran)',
        stderrTail: '',
      };
    },
  };
}

/** The real backend inside the Tauri shell; the mock in a plain browser. */
export function defaultWorkersApi(): WorkersApi {
  return inTauri() ? createTauriWorkersApi() : createMockWorkersApi();
}
