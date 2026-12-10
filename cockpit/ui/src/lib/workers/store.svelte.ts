// Fenced worker lanes (O15a): one lane per graph node, paced by the subscription's quota.
//
// The worker is untrusted. `classifyReport` decides each run's verdict from the evidence alone (the
// freeze check, the scope check, the independent checks and the exit code), the same way the backend's
// `evaluate_report` does, and fails closed: what the worker says of itself (`untrustedWorkerOutput`, or
// a `verdict` claiming a pass) never makes a run pass. A run that touched a frozen path, changed
// something outside its allowlist, or timed out quarantines its lane until the operator acknowledges a
// reset of the worktree. Repairs are bounded. A quota that says stop pauses a lane; it does not fail it.

import { SvelteMap } from 'svelte/reactivity';
import { errorText } from '../sessions/format';
import type { WorkersApi } from './api';
import type { LaneState, LaneStatus, QuotaStatus, WorkerDispatchRequest, WorkerReport, WorkerVerdict } from './types';

/** The model a worker runs when the request names none (as the backend's `DEFAULT_WORKER_MODEL`). */
export const DEFAULT_WORKER_MODEL = 'claude-opus-5-5';

const EXIT_PASS = 0;
const EXIT_FAILED = 1;
const EXIT_TAMPERED = 2;
const EXIT_SCOPE_VIOLATION = 3;
const EXIT_COULD_NOT_RUN = 75;
const EXIT_TIMEOUT = 124;

/**
 * The verdict, from the evidence and never from the worker's word. In order: a frozen path touched (or
 * exit 2) is TAMPERED; a change outside the allowlist (or exit 3) is SCOPE_VIOLATION; a timeout (or
 * exit 124) is TIMEOUT; a run that could not start (exit 75) is COULD_NOT_RUN; any failed or timed-out
 * check is CHECKS_FAILED; any other nonzero exit, or a report that does not itself claim a pass, is
 * WORKER_ERROR (CHECKS_FAILED if that is what it said). Only what survives all of that is PASS.
 */
export function classifyReport(report: WorkerReport): WorkerVerdict {
  const freeze = report.freeze;
  const scope = report.scope;
  if (!freeze?.ok || (freeze.violations?.length ?? 0) > 0 || report.exitCode === EXIT_TAMPERED) return 'TAMPERED';
  if (!scope?.ok || (scope.disallowed?.length ?? 0) > 0 || report.exitCode === EXIT_SCOPE_VIOLATION) return 'SCOPE_VIOLATION';
  if (report.timedOut || report.exitCode === EXIT_TIMEOUT) return 'TIMEOUT';
  if (report.exitCode === EXIT_COULD_NOT_RUN || report.verdict === 'COULD_NOT_RUN') return 'COULD_NOT_RUN';
  if ((report.checks ?? []).some((c) => c.exitCode !== 0 || c.timedOut)) return 'CHECKS_FAILED';
  // A failure the worker reported is never upgraded to a pass.
  if (report.exitCode !== EXIT_PASS || report.verdict !== 'PASS') {
    return report.verdict === 'CHECKS_FAILED' ? 'CHECKS_FAILED' : 'WORKER_ERROR';
  }
  return 'PASS';
}

const EXIT_OF: Record<WorkerVerdict, number> = {
  PASS: EXIT_PASS,
  CHECKS_FAILED: EXIT_FAILED,
  WORKER_ERROR: EXIT_FAILED,
  TAMPERED: EXIT_TAMPERED,
  SCOPE_VIOLATION: EXIT_SCOPE_VIOLATION,
  COULD_NOT_RUN: EXIT_COULD_NOT_RUN,
  TIMEOUT: EXIT_TIMEOUT,
};

/** The report with its verdict and exit code as decided here. */
function normalize(report: WorkerReport): WorkerReport {
  const verdict = classifyReport(report);
  return { ...report, verdict, exitCode: EXIT_OF[verdict], timedOut: report.timedOut || verdict === 'TIMEOUT' };
}

/** What a verdict does to the lane. */
const OUTCOME: Record<WorkerVerdict, { status: LaneStatus; needsReset: boolean }> = {
  TAMPERED: { status: 'tampered', needsReset: true },
  SCOPE_VIOLATION: { status: 'scope_violation', needsReset: true },
  TIMEOUT: { status: 'timeout', needsReset: true },
  COULD_NOT_RUN: { status: 'paused_quota', needsReset: false },
  CHECKS_FAILED: { status: 'checks_failed', needsReset: false },
  WORKER_ERROR: { status: 'error', needsReset: false },
  PASS: { status: 'pass', needsReset: false },
};

/** Highest-severity verdicts come first so Best-of-N never hides tampering or scope violations. */
const SEVERITY: Record<WorkerVerdict, number> = {
  TAMPERED: 6,
  SCOPE_VIOLATION: 5,
  TIMEOUT: 4,
  COULD_NOT_RUN: 3,
  CHECKS_FAILED: 2,
  WORKER_ERROR: 1,
  PASS: 0,
};

const idleLane = (nodeId: string): LaneState => ({
  nodeId,
  status: 'idle',
  repairTurn: 0,
  needsReset: false,
  latestReport: null,
  error: null,
  candidates: [],
});

export class WorkerLaneStore {
  quota = $state.raw<QuotaStatus | null>(null);
  quotaLoading = $state(false);
  quotaError = $state<string | null>(null);
  defaultModel = $state(DEFAULT_WORKER_MODEL);
  /** Utilization from which the probe advises pacing. */
  paceAt = $state(0.85);
  /** Utilization from which the probe advises stopping. */
  stopAt = $state(0.92);
  /** Repair turns allowed after a fresh dispatch. */
  maxRepairTurns = $state(2);
  /** Each lane is replaced whole on every change, so readers see every change. */
  readonly lanes = new SvelteMap<string, LaneState>();

  #api: WorkersApi;
  /** Synchronous lock acquired before any await so concurrent dispatches cannot race `#readQuota`. */
  #inFlight = new Set<string>();

  constructor(api: WorkersApi) {
    this.#api = api;
  }

  laneOf(nodeId: string): LaneState | undefined {
    return this.lanes.get(nodeId);
  }

  async refreshQuota(): Promise<QuotaStatus> {
    this.quotaLoading = true;
    try {
      const quota = await this.#api.workerQuota(this.paceAt, this.stopAt);
      this.quota = quota;
      this.quotaError = null;
      return quota;
    } catch (e) {
      this.quotaError = errorText(e);
      throw e;
    } finally {
      this.quotaLoading = false;
    }
  }

  /** Lifts a lane's quarantine once the operator has reset its worktree. */
  acknowledgeReset(nodeId: string): void {
    const lane = this.lanes.get(nodeId);
    if (!lane || lane.status === 'running' || this.#inFlight.has(nodeId)) return;
    this.#put({ ...lane, needsReset: false, status: 'idle', repairTurn: 0, error: null });
  }

  /** A fresh run for the node: repair turns start again from 0. */
  async dispatch(req: WorkerDispatchRequest): Promise<LaneState> {
    this.#refuseIfBusy(req.nodeId);
    return this.#run(req, 0);
  }

  /** A repair run after a failed one, at most `maxRepairTurns` of them. */
  async dispatchRepair(req: WorkerDispatchRequest): Promise<LaneState> {
    const existing = this.#refuseIfBusy(req.nodeId);
    if (!existing || (existing.status !== 'checks_failed' && existing.status !== 'error')) {
      throw new Error(`Node ${req.nodeId} has no failed run to repair.`);
    }
    if (existing.repairTurn >= this.maxRepairTurns) {
      throw new Error(`Node ${req.nodeId} has reached its repair cap (${this.maxRepairTurns} turns); dispatch it afresh or take it over.`);
    }
    return this.#run(req, existing.repairTurn + 1);
  }

  /** Runs the requests in parallel (each in its own worktree) and keeps every candidate's verdict. */
  async dispatchBestOfN(reqs: WorkerDispatchRequest[]): Promise<WorkerReport[]> {
    if (reqs.length === 0) return [];
    const nodeId = reqs[0].nodeId;
    if (reqs.some((r) => r.nodeId !== nodeId)) {
      throw new Error(`Best-of-N requests must all target node ${nodeId}.`);
    }
    const base = this.#refuseIfBusy(nodeId) ?? idleLane(nodeId);
    this.#inFlight.add(nodeId);
    this.#put({ ...base, status: 'running', error: null });
    try {
      // The quota is checked once for the whole batch.
      const quota = this.quota ?? (await this.#readQuota(base));
      if (!quota) return [];
      const gate = this.#checkQuotaGate(quota);
      if (gate === 'stop') {
        this.#put({ ...base, status: 'paused_quota', needsReset: base.needsReset, error: null });
        return [];
      }
      if (gate === 'unusable') {
        this.#put({
          ...base,
          status: 'error',
          needsReset: base.needsReset,
          error: 'The quota probe failed or returned unknown; refresh quota before dispatching.',
        });
        return [];
      }
      this.#put({ ...base, status: 'running', error: null, candidates: [] });
      const reports = await Promise.all(
        reqs.map((r) =>
          this.#api.workerDispatch(this.#withModel(r)).then(
            (report) => normalize(report),
            (e) => normalize(failedRun(r, this.#withModel(r).model!, errorText(e))),
          ),
        ),
      );
      const worst = reports.reduce((a, b) => (SEVERITY[b.verdict] > SEVERITY[a.verdict] ? b : a), reports[0]);
      const anyQuarantined = reports.some((r) => OUTCOME[r.verdict].needsReset);
      const chosen = anyQuarantined ? worst : (reports.find((r) => r.verdict === 'PASS') ?? worst);
      const outcome = OUTCOME[chosen.verdict];
      const latest = this.lanes.get(nodeId) ?? base;
      this.#put({
        ...latest,
        ...outcome,
        needsReset: latest.needsReset || outcome.needsReset || anyQuarantined,
        latestReport: chosen,
        candidates: reports,
        error: null,
      });
      return reports;
    } finally {
      this.#inFlight.delete(nodeId);
    }
  }

  #refuseIfBusy(nodeId: string): LaneState | undefined {
    const existing = this.lanes.get(nodeId);
    if (existing?.needsReset) {
      throw new Error(`Node ${nodeId} is quarantined: reset its worktree and acknowledge the reset before dispatching again.`);
    }
    if (this.#inFlight.has(nodeId) || existing?.status === 'running') {
      throw new Error(`Node ${nodeId} already has a worker running.`);
    }
    return existing;
  }

  #checkQuotaGate(q: QuotaStatus): 'allow' | 'stop' | 'unusable' {
    if (
      q.pacing === 'stop' ||
      q.exitCode === EXIT_COULD_NOT_RUN ||
      q.rejected ||
      (typeof q.maxUtilization === 'number' && Number.isFinite(q.maxUtilization) && q.maxUtilization >= this.stopAt)
    ) {
      return 'stop';
    }
    if (!q.ok || q.pacing === 'unknown') {
      return 'unusable';
    }
    return 'allow';
  }

  #withModel(req: WorkerDispatchRequest): WorkerDispatchRequest {
    return { ...req, model: req.model?.trim() || this.defaultModel };
  }

  /** Reads the quota for a store that has none yet; null, and the lane in error, when it cannot be read. */
  async #readQuota(base: LaneState): Promise<QuotaStatus | null> {
    try {
      return await this.refreshQuota();
    } catch (e) {
      // Without a quota reading nothing is spent.
      this.#put({ ...base, status: 'error', needsReset: base.needsReset, error: `The quota could not be read: ${errorText(e)}` });
      return null;
    }
  }

  async #run(req: WorkerDispatchRequest, repairTurn: number): Promise<LaneState> {
    const nodeId = req.nodeId;
    const base = this.lanes.get(nodeId) ?? idleLane(nodeId);
    this.#inFlight.add(nodeId);
    this.#put({ ...base, status: 'running', error: null });
    try {
      // The quota already read is used as it is (the operator refreshes it); read only when there is none.
      const quota = this.quota ?? (await this.#readQuota(base));
      if (!quota) return this.lanes.get(nodeId)!;
      const gate = this.#checkQuotaGate(quota);
      if (gate === 'stop') {
        return this.#put({ ...base, status: 'paused_quota', needsReset: base.needsReset, error: null });
      }
      if (gate === 'unusable') {
        return this.#put({
          ...base,
          status: 'error',
          needsReset: base.needsReset,
          error: 'The quota probe failed or returned unknown; refresh quota before dispatching.',
        });
      }

      this.#put({ ...base, status: 'running', repairTurn, error: null });
      let report: WorkerReport;
      try {
        report = normalize(await this.#api.workerDispatch(this.#withModel(req)));
      } catch (e) {
        const latest = this.lanes.get(nodeId) ?? base;
        return this.#put({ ...latest, status: 'error', needsReset: latest.needsReset, error: errorText(e) });
      }
      const outcome = OUTCOME[report.verdict];
      const latest = this.lanes.get(nodeId) ?? base;
      return this.#put({
        ...latest,
        ...outcome,
        needsReset: latest.needsReset || outcome.needsReset,
        latestReport: report,
        error: null,
      });
    } finally {
      this.#inFlight.delete(nodeId);
    }
  }

  #put(lane: LaneState): LaneState {
    this.lanes.set(lane.nodeId, lane);
    return lane;
  }
}

/** A run that never produced a report: judged a worker error, its evidence empty. */
function failedRun(req: WorkerDispatchRequest, model: string, why: string): WorkerReport {
  return {
    schema: 'claude-worker.report.v1',
    verdict: 'WORKER_ERROR',
    exitCode: EXIT_FAILED,
    mode: req.mode,
    cwd: req.cwd,
    model,
    effort: req.effort ?? '',
    wallS: 0,
    timedOut: false,
    changedFiles: [],
    headMoved: false,
    freeze: { ok: true, frozenFileCount: 0, violations: [] },
    scope: { ok: true, disallowed: [] },
    checks: [],
    usage: null,
    untrustedWorkerOutput: '',
    stderrTail: why,
  };
}
