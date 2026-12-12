// The benchmark runner (O8b): the wire types of the `benchmark_*` commands, camelCase as
// `src-tauri/src/benchmark.rs` writes them.

/** Exactly what a benchmark would run. The operator reviews it, confirms it, and it is what starts. */
export interface BenchmarkPlan {
  profileId: string;
  profileLabel: string;
  /** The program the profile runs, as the backend found it: its full path. */
  program: string;
  /** null: whatever model the profile's agent uses by default. */
  model: string | null;
  /** The profile holds a provider key, which the run is billed to. */
  keyed: boolean;
  /** Where the profile sends requests: its base URL variables, or the provider's own address. */
  sendsTo: string;
  /** The built-in prompt set's name. */
  suite: string;
  /** The prompts, in the order sent. */
  prompts: string[];
  /** The app's own folder the agent works in. */
  cwd: string;
  /** What it may cost, as far as anyone can say before it runs. */
  costNote: string;
}

export type BenchmarkStatus = 'running' | 'finished' | 'stopped' | 'failed';

/** One benchmark run. Its figures are its session's, read like any session's (`session_metrics`). */
export interface BenchmarkRun {
  id: string;
  plan: BenchmarkPlan;
  status: BenchmarkStatus;
  /** Prompts answered so far. */
  promptsDone: number;
  /** The agent's session, whose saved transcript holds what the run used. */
  sessionId: string;
  /** The transcript store the session was found in once the run ended; null when none was. */
  storeKey: string | null;
  /** Why it failed. */
  error: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
}
