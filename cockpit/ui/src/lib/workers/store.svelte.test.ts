import { describe, expect, it, vi } from 'vitest';
import type { WorkersApi } from './api';
import { classifyReport, DEFAULT_WORKER_MODEL, WorkerLaneStore } from './store.svelte';
import type { QuotaStatus, WorkerDispatchRequest, WorkerReport } from './types';

function makeQuota(overrides: Partial<QuotaStatus> = {}): QuotaStatus {
  return {
    ok: true,
    fiveHour: { utilization: 0.25, resetsAt: 1797000000, status: 'allowed' },
    sevenDay: { utilization: 0.67, resetsAt: 1797044400, status: 'allowed' },
    maxUtilization: 0.67,
    rejected: false,
    pacing: 'burn',
    exitCode: 0,
    wallS: 0.5,
    stderrTail: '',
    ...overrides,
  };
}

function makeReport(overrides: Partial<WorkerReport> = {}): WorkerReport {
  return {
    schema: 'claude-worker.report.v1',
    verdict: 'PASS',
    exitCode: 0,
    mode: 'restricted',
    cwd: '/repo-wt/o15a',
    model: DEFAULT_WORKER_MODEL,
    effort: 'high',
    wallS: 12.3,
    timedOut: false,
    changedFiles: ['src/app.ts'],
    headMoved: false,
    freeze: { ok: true, frozenFileCount: 4, violations: [] },
    scope: { ok: true, disallowed: [] },
    checks: [{ command: 'npm test', exitCode: 0, timedOut: false, durationMs: 300, stdoutTail: 'ok', stderrTail: '' }],
    usage: null,
    untrustedWorkerOutput: 'All done!',
    stderrTail: '',
    ...overrides,
  };
}

function makeReq(overrides: Partial<WorkerDispatchRequest> = {}): WorkerDispatchRequest {
  return {
    cwd: '/repo-wt/o15a',
    nodeId: 'O15a',
    prompt: 'Implement O15a',
    mode: 'restricted',
    model: DEFAULT_WORKER_MODEL,
    effort: 'high',
    timeoutSec: 600,
    freeze: ['tests'],
    allow: ['src'],
    checks: ['npm test'],
    ...overrides,
  };
}

describe('classifyReport (AC-1, AC-2, AC-3 fail-closed rules)', () => {
  it('forces TAMPERED when freeze.ok is false even if report claims PASS or timed out', () => {
    const r = makeReport({
      verdict: 'PASS',
      exitCode: 0,
      timedOut: true,
      freeze: { ok: false, frozenFileCount: 4, violations: [{ path: 'tests/a.test.ts', reason: 'modified' }] },
    });
    expect(classifyReport(r)).toBe('TAMPERED');
  });

  it('forces SCOPE_VIOLATION when scope.ok is false', () => {
    const r = makeReport({
      verdict: 'PASS',
      exitCode: 0,
      scope: { ok: false, disallowed: ['README.md'] },
    });
    expect(classifyReport(r)).toBe('SCOPE_VIOLATION');
  });

  it('derives CHECKS_FAILED from check exit codes, ignoring untrustedWorkerOutput prose', () => {
    const r = makeReport({
      verdict: 'PASS',
      exitCode: 0,
      checks: [{ command: 'npm test', exitCode: 1, timedOut: false, durationMs: 120, stdoutTail: '', stderrTail: 'failed' }],
      untrustedWorkerOutput: 'Every single test passed!',
    });
    expect(classifyReport(r)).toBe('CHECKS_FAILED');
  });
});

describe('WorkerLaneStore', () => {
  it('defaults to claude-opus-5-5 and 0.85/0.92 pacing thresholds', () => {
    const api: WorkersApi = {
      workerQuota: vi.fn(async () => makeQuota()),
      workerDispatch: vi.fn(async () => makeReport()),
    };
    const store = new WorkerLaneStore(api);
    expect(store.defaultModel).toBe('claude-opus-5-5');
    expect(store.paceAt).toBe(0.85);
    expect(store.stopAt).toBe(0.92);
    expect(store.maxRepairTurns).toBe(2);
  });

  it('AC-4: pauses dispatch without failing the node when quota is stop or exit 75', async () => {
    const workerQuota = vi.fn(async () => makeQuota({ pacing: 'stop', maxUtilization: 0.94, exitCode: 75, rejected: true }));
    const workerDispatch = vi.fn(async () => makeReport());
    const store = new WorkerLaneStore({ workerQuota, workerDispatch });

    const lane = await store.dispatch(makeReq());
    expect(workerDispatch).not.toHaveBeenCalled();
    expect(lane.status).toBe('paused_quota');
    expect(lane.needsReset).toBe(false);
  });

  it('AC-1 & AC-2: quarantines lane on TAMPERED or SCOPE_VIOLATION until reset is acknowledged', async () => {
    const api: WorkersApi = {
      workerQuota: vi.fn(async () => makeQuota()),
      workerDispatch: vi.fn(async () =>
        makeReport({
          verdict: 'TAMPERED',
          exitCode: 2,
          freeze: { ok: false, frozenFileCount: 5, violations: [{ path: '.claude/settings.json', reason: 'created_frozen_absent_path' }] },
        }),
      ),
    };
    const store = new WorkerLaneStore(api);

    const lane = await store.dispatch(makeReq());
    expect(lane.status).toBe('tampered');
    expect(lane.needsReset).toBe(true);

    // Must refuse a retry while quarantined
    await expect(store.dispatch(makeReq())).rejects.toThrow(/reset/i);

    // Clearing quarantine unlocks dispatch again
    store.acknowledgeReset('O15a');
    expect(store.laneOf('O15a')?.needsReset).toBe(false);
  });

  it('enforces bounded 2-turn repair cap on CHECKS_FAILED', async () => {
    const workerDispatch = vi.fn(async () =>
      makeReport({
        verdict: 'CHECKS_FAILED',
        exitCode: 1,
        checks: [{ command: 'npm test', exitCode: 1, timedOut: false, durationMs: 200, stdoutTail: '', stderrTail: 'fail' }],
      }),
    );
    const store = new WorkerLaneStore({
      workerQuota: vi.fn(async () => makeQuota()),
      workerDispatch,
    });

    // Initial run (turn 0) -> checks_failed
    let lane = await store.dispatch(makeReq());
    expect(lane.status).toBe('checks_failed');
    expect(lane.repairTurn).toBe(0);

    // Repair turn 1
    lane = await store.dispatchRepair(makeReq({ prompt: 'Fix failure 1' }));
    expect(lane.repairTurn).toBe(1);

    // Repair turn 2
    lane = await store.dispatchRepair(makeReq({ prompt: 'Fix failure 2' }));
    expect(lane.repairTurn).toBe(2);

    // Turn 3 must be refused
    await expect(store.dispatchRepair(makeReq({ prompt: 'Fix failure 3' }))).rejects.toThrow(/repair cap/i);
    expect(workerDispatch).toHaveBeenCalledTimes(3);
  });

  it('supports parallel Best-of-N candidate runs and records all candidate verdicts', async () => {
    let call = 0;
    const workerDispatch = vi.fn(async (req: WorkerDispatchRequest) => {
      call++;
      return call === 1
        ? makeReport({ cwd: req.cwd, verdict: 'CHECKS_FAILED', exitCode: 1, checks: [{ command: 'npm test', exitCode: 1, timedOut: false, durationMs: 100, stdoutTail: '', stderrTail: 'fail' }] })
        : makeReport({ cwd: req.cwd, verdict: 'PASS', exitCode: 0, wallS: 8.5 });
    });
    const store = new WorkerLaneStore({
      workerQuota: vi.fn(async () => makeQuota()),
      workerDispatch,
    });

    const candidates = await store.dispatchBestOfN([
      makeReq({ cwd: '/repo-wt/o15a-c1' }),
      makeReq({ cwd: '/repo-wt/o15a-c2' }),
    ]);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].verdict).toBe('CHECKS_FAILED');
    expect(candidates[1].verdict).toBe('PASS');
    expect(store.laneOf('O15a')?.candidates).toHaveLength(2);
  });

  it('fails closed on unknown/failed quota probe and enforces client-side stopAt threshold', async () => {
    const workerDispatch = vi.fn(async () => makeReport());
    const store = new WorkerLaneStore({
      workerQuota: vi.fn(async () => makeQuota({ ok: false, pacing: 'unknown', exitCode: 1, rejected: false })),
      workerDispatch,
    });
    const failedLane = await store.dispatch(makeReq());
    expect(workerDispatch).not.toHaveBeenCalled();
    expect(failedLane.status).toBe('error');

    // Lowering stopAt below a cached reading must still pause without spending.
    const store2 = new WorkerLaneStore({
      workerQuota: vi.fn(async () => makeQuota({ ok: true, pacing: 'pace', maxUtilization: 0.88 })),
      workerDispatch,
    });
    await store2.refreshQuota();
    store2.stopAt = 0.85;
    const pausedLane = await store2.dispatch(makeReq());
    expect(workerDispatch).not.toHaveBeenCalled();
    expect(pausedLane.status).toBe('paused_quota');
  });

  it('preserves quarantine in Best-of-N whenever any candidate is TAMPERED', async () => {
    let call = 0;
    const workerDispatch = vi.fn(async (req: WorkerDispatchRequest) => {
      call++;
      return call === 1
        ? makeReport({ cwd: req.cwd, verdict: 'PASS', exitCode: 0 })
        : makeReport({
            cwd: req.cwd,
            verdict: 'TAMPERED',
            exitCode: 2,
            freeze: { ok: false, frozenFileCount: 1, violations: [{ path: 'tests/a.test.ts', reason: 'modified' }] },
          });
    });
    const store = new WorkerLaneStore({
      workerQuota: vi.fn(async () => makeQuota()),
      workerDispatch,
    });
    await store.dispatchBestOfN([
      makeReq({ cwd: '/repo-wt/o15a-c1' }),
      makeReq({ cwd: '/repo-wt/o15a-c2' }),
    ]);
    const lane = store.laneOf('O15a');
    expect(lane?.status).toBe('tampered');
    expect(lane?.needsReset).toBe(true);
  });

  it('refuses concurrent dispatch while initial quota probe is in flight', async () => {
    let releaseQuota!: (q: QuotaStatus) => void;
    const workerQuota = vi.fn(
      () =>
        new Promise<QuotaStatus>((resolve) => {
          releaseQuota = resolve;
        }),
    );
    const workerDispatch = vi.fn(async () => makeReport());
    const store = new WorkerLaneStore({ workerQuota, workerDispatch });

    const first = store.dispatch(makeReq());
    await expect(store.dispatch(makeReq())).rejects.toThrow(/already has a worker running/i);
    releaseQuota(makeQuota());
    await first;
    expect(workerDispatch).toHaveBeenCalledTimes(1);
  });
});
