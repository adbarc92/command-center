// The benchmark runner's only door to the backend: the `benchmark_*` commands
// (src-tauri/src/benchmark.rs). In a plain browser, a mock that starts nothing.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type { BenchmarkPlan, BenchmarkRun } from './types';

export interface BenchmarkApi {
  /** What a benchmark of this profile and model would run. Starts nothing. */
  benchmarkPlan(profileId: string, model?: string): Promise<BenchmarkPlan>;
  /**
   * Has the backend ask the operator, in a system dialog the page cannot answer, whether to run
   * `plan`. Resolves with a confirmation for that plan, good once; rejects with a sentence when
   * they did not agree.
   */
  benchmarkConfirm(plan: BenchmarkPlan): Promise<string>;
  /** Starts `plan`. Rejects, and starts nothing, unless `confirmation` is the unused yes to exactly it. */
  benchmarkStart(plan: BenchmarkPlan, confirmation: string): Promise<BenchmarkRun>;
  /** Stops a running benchmark: its agent is ended. */
  benchmarkStop(runId: string): Promise<BenchmarkRun>;
  /** The runs since the app started, newest first. */
  benchmarkRuns(): Promise<BenchmarkRun[]>;
}

export function createTauriBenchmarkApi(): BenchmarkApi {
  return {
    benchmarkPlan: (profileId, model) => invoke<BenchmarkPlan>('benchmark_plan', { profileId, ...(model ? { model } : {}) }),
    benchmarkConfirm: (plan) => invoke<string>('benchmark_confirm', { plan }),
    benchmarkStart: (plan, confirmation) => invoke<BenchmarkRun>('benchmark_start', { plan, confirmation }),
    benchmarkStop: (runId) => invoke<BenchmarkRun>('benchmark_stop', { runId }),
    benchmarkRuns: () => invoke<BenchmarkRun[]>('benchmark_runs'),
  };
}

/** For browser preview: the plan can be looked at, and nothing can be confirmed or started. */
export function createMockBenchmarkApi(): BenchmarkApi {
  const refused = 'Not started: a benchmark runs only in the desktop app, which asks in a system dialog first.';
  return {
    benchmarkPlan: async (profileId, model) => ({
      profileId,
      profileLabel: profileId,
      program: '(browser preview: no program)',
      model: model ?? null,
      keyed: false,
      sendsTo: "the provider's own address (no base URL set)",
      suite: 'vantage-basic-v1',
      prompts: ['Reply with exactly one word: ready'],
      cwd: '(browser preview: no folder)',
      costNote: 'Cost unknown.',
    }),
    benchmarkConfirm: () => Promise.reject(refused),
    benchmarkStart: () => Promise.reject(refused),
    benchmarkStop: () => Promise.reject('There is no such benchmark run.'),
    benchmarkRuns: async () => [],
  };
}

/** The real backend inside the Tauri shell; the mock in a plain browser. */
export function defaultBenchmarkApi(): BenchmarkApi {
  return inTauri() ? createTauriBenchmarkApi() : createMockBenchmarkApi();
}
