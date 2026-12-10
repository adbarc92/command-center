// Fenced worker lanes (O15a): the wire types of `worker_quota` and `worker_dispatch`, camelCase as
// the backend (src-tauri/src/workers) sends them, and the lane state the UI keeps per graph node.
//
// The worker is untrusted. Nothing here is believed because the worker said it: the lane's verdict is
// recomputed from the freeze check, the scope check, the independent checks and the exit code
// (store.svelte.ts `classifyReport`).

/** What a worker may do: file edits only, a shell inside its sandbox, or reads only. */
export type WorkerMode = 'restricted' | 'sandbox-shell' | 'audit';

/** How a worker run ended. */
export type WorkerVerdict = 'PASS' | 'CHECKS_FAILED' | 'WORKER_ERROR' | 'TAMPERED' | 'SCOPE_VIOLATION' | 'COULD_NOT_RUN' | 'TIMEOUT';

/** What the quota probe advises: dispatch freely, sparingly, not at all, or it could not tell. */
export type QuotaPacing = 'burn' | 'pace' | 'stop' | 'unknown';

/** `worker_dispatch { req }`. */
export interface WorkerDispatchRequest {
  /** The worktree the worker runs in: an absolute path. */
  cwd: string;
  /** The work-graph node the worker is implementing. */
  nodeId: string;
  prompt: string;
  mode: WorkerMode;
  /** Blank or absent: the default worker model. */
  model?: string;
  effort?: string;
  timeoutSec?: number;
  /** Paths the worker must leave exactly as they are. */
  freeze: string[];
  /** The only paths the worker may change. */
  allow: string[];
  /** Commands run independently after the worker, which decide whether it passed. */
  checks: string[];
  /** Where `claude-worker` also writes its report, relative to `cwd`. */
  reportPath?: string;
}

export interface FreezeViolation {
  path: string;
  reason: string;
}

export interface FreezeSummary {
  ok: boolean;
  frozenFileCount: number;
  violations: FreezeViolation[];
}

export interface ScopeSummary {
  ok: boolean;
  disallowed: string[];
}

export interface CheckResult {
  command: string;
  /** -1 when the check had no exit code (killed, never started): a failure. */
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
}

/** `claude-worker.report.v1`. */
export interface WorkerReport {
  schema: string;
  verdict: WorkerVerdict;
  exitCode: number;
  mode: string;
  cwd: string;
  model: string;
  effort: string;
  wallS: number;
  timedOut: boolean;
  changedFiles: string[];
  headMoved: boolean;
  freeze: FreezeSummary;
  scope: ScopeSummary;
  checks: CheckResult[];
  usage: unknown;
  /** The worker's own account of its work. Shown, never believed. */
  untrustedWorkerOutput: string;
  stderrTail: string;
}

/** One rate-limit window of the subscription. */
export interface QuotaWindow {
  /** 0 to 1. */
  utilization: number | null;
  /** Unix seconds. */
  resetsAt: number | null;
  status: string | null;
}

/** `worker_quota { paceAt?, stopAt? }`. */
export interface QuotaStatus {
  ok: boolean;
  fiveHour: QuotaWindow | null;
  sevenDay: QuotaWindow | null;
  maxUtilization: number | null;
  rejected: boolean;
  pacing: QuotaPacing;
  exitCode: number;
  wallS: number;
  stderrTail: string;
}

/** Where a node's worker lane stands. */
export type LaneStatus = 'idle' | 'running' | 'pass' | 'checks_failed' | 'tampered' | 'scope_violation' | 'paused_quota' | 'timeout' | 'error';

/** One graph node's worker lane. */
export interface LaneState {
  nodeId: string;
  status: LaneStatus;
  /** Repair turns taken since the last fresh dispatch. */
  repairTurn: number;
  /** Quarantined: nothing more is dispatched until the operator acknowledges a reset of the worktree. */
  needsReset: boolean;
  /** The last report, with its verdict recomputed here. */
  latestReport: WorkerReport | null;
  /** Why the last dispatch could not run, if it could not. */
  error: string | null;
  /** Best-of-N candidates of the last parallel run, verdicts recomputed. */
  candidates: WorkerReport[];
}
