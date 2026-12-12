import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionsStore } from '../sessions/store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, settle } from '../sessions/testkit';
import type { SessionMetrics } from '../sessions/types';
import { forgetUsage } from '../sessions/UsageSection.svelte';
import type { BenchmarkApi } from './api';
import BenchmarkSection from './BenchmarkSection.svelte';
import type { BenchmarkPlan, BenchmarkRun } from './types';

afterEach(() => {
  cleanup();
  forgetUsage();
});

const NOT_CONFIRMED = 'Not started: the benchmark was not confirmed.';

// Synthetic: no real profile, path, session or usage.
const PLAN: BenchmarkPlan = {
  profileId: 'claude',
  profileLabel: 'Claude Code',
  program: 'C:/tools/claude.exe',
  model: null,
  keyed: false,
  sendsTo: "the provider's own address (no base URL set)",
  suite: 'vantage-basic-v1',
  prompts: ['Reply with exactly one word: ready', 'What is 17 multiplied by 23?', 'Say what a prompt cache is.'],
  cwd: 'C:/app-data/benchmarks',
  costNote: 'Cost unknown. Each prompt starts a full agent turn.',
};

const RUN: BenchmarkRun = {
  id: 'run-1',
  plan: PLAN,
  status: 'running',
  promptsDone: 0,
  sessionId: 'bench-session',
  storeKey: null,
  error: null,
  startedAtMs: 1,
  endedAtMs: null,
};

// The fixture of `metrics.rs` and `UsageSection.test.ts`: $0.04865 at Opus 4.8's list price.
const FIGURES: SessionMetrics = {
  agentFiles: 0,
  models: [
    {
      model: 'claude-opus-4-8',
      fast: false,
      requests: 2,
      inputTokens: 30,
      outputTokens: 1_000,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 3_000,
      cacheWrite5mTokens: 2_000,
      cacheWrite1hTokens: 1_000,
    },
  ],
};

/** A backend that starts nothing, and keeps what it was asked, in order. */
function fakeBenchmarks(over: Partial<BenchmarkApi> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const state = { runs: [] as BenchmarkRun[] };
  const called =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    (...args: A) => {
      calls.push({ name, args });
      return fn(...args);
    };
  const api: BenchmarkApi = {
    benchmarkPlan: called('plan', over.benchmarkPlan ?? (async (_profileId, model) => ({ ...PLAN, model: model ?? null }))),
    benchmarkConfirm: called('confirm', over.benchmarkConfirm ?? (async () => 'yes-1')),
    benchmarkStart: called(
      'start',
      over.benchmarkStart ??
        (async (plan) => {
          const run = { ...RUN, plan };
          state.runs = [run];
          return run;
        }),
    ),
    benchmarkStop: called(
      'stop',
      over.benchmarkStop ??
        (async (runId) => {
          state.runs = state.runs.map((r) => (r.id === runId ? { ...r, status: 'stopped' as const, endedAtMs: 2 } : r));
          return state.runs.find((r) => r.id === runId)!;
        }),
    ),
    benchmarkRuns: called('runs', over.benchmarkRuns ?? (async () => state.runs)),
  };
  const names = () => calls.map((c) => c.name).filter((n) => n !== 'runs');
  return { api, calls, names, state };
}

function mount(benchmarks = fakeBenchmarks()) {
  const sessions = fakeApi();
  sessions.metrics['bench-session'] = FIGURES;
  const store = new SessionsStore({ api: sessions, clock: new FakeClock(), config: memoryConfig().store });
  const view = render(BenchmarkSection, { props: { store, api: benchmarks.api, pollMs: 5 } });
  return { ...benchmarks, sessions, store, ...view };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Benchmark in the metrics view', () => {
  it('shows exactly what would run before anything is asked or started', async () => {
    const { names, calls } = mount();
    await settle();
    expect(screen.queryByTestId('benchmark-plan')).toBeNull();
    expect(names()).toEqual([]);

    // Only Claude Code profiles are offered: the plain terminal is not.
    const options = within(screen.getByRole('combobox')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Claude Code']);
    await fireEvent.input(screen.getByPlaceholderText("The profile's default"), { target: { value: ' claude-opus-4-8 ' } });
    await click('Review benchmark…');
    await settle();

    expect(calls.find((c) => c.name === 'plan')!.args).toEqual(['claude', 'claude-opus-4-8']);
    const plan = screen.getByTestId('benchmark-plan');
    const said = plan.textContent!.replace(/\s+/g, ' ');
    expect(said).toContain('Nothing has started');
    expect(said).toContain('Profile Claude Code');
    expect(said).toContain('Program C:/tools/claude.exe');
    expect(said).toContain('Model claude-opus-4-8');
    expect(said).toContain("Sends to the provider's own address");
    expect(screen.getByTestId('benchmark-prompts').textContent!.replace(/\s+/g, ' ')).toContain('3 built in, sent one at a time (vantage-basic-v1)');
    expect(within(plan).getAllByRole('listitem').map((li) => li.textContent)).toEqual(PLAN.prompts);
    expect(screen.getByTestId('benchmark-cost').textContent).toBe(PLAN.costNote);
    // Looking is not asking, and not starting.
    expect(names()).toEqual(['plan']);

    await click('Cancel');
    expect(screen.queryByTestId('benchmark-plan')).toBeNull();
    expect(names()).toEqual(['plan']);
  });

  it('starts nothing when the operator does not confirm, and says so', async () => {
    const { names, sessions } = mount(fakeBenchmarks({ benchmarkConfirm: () => Promise.reject(NOT_CONFIRMED) }));
    await click('Review benchmark…');
    await settle();
    await click('Start benchmark…');
    await settle();
    expect(names()).toEqual(['plan', 'confirm']);
    expect(screen.getByTestId('benchmark-error').textContent).toBe(NOT_CONFIRMED);
    expect(screen.queryByTestId('benchmark-run')).toBeNull();
    expect(sessions.callsTo('sessionMetrics')).toEqual([]);
    // The plan is still there to look at; trying again asks again.
    expect(screen.getByTestId('benchmark-plan')).toBeTruthy();
    await click('Start benchmark…');
    await settle();
    expect(names()).toEqual(['plan', 'confirm', 'confirm']);
  });

  it('does not start while the operator has not answered', async () => {
    const answer = deferred<string>();
    const { names } = mount(fakeBenchmarks({ benchmarkConfirm: () => answer.promise }));
    await click('Review benchmark…');
    await settle();
    await click('Start benchmark…');
    await settle();
    expect(names()).toEqual(['plan', 'confirm']);
    const waiting = screen.getByRole('button', { name: 'Waiting for your answer…' }) as HTMLButtonElement;
    expect(waiting.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    answer.reject(NOT_CONFIRMED);
    await settle();
    expect(names()).toEqual(['plan', 'confirm']);
  });

  it('shows a refused start as refused: nothing runs', async () => {
    const refusal = 'Not started: the profile changed after you confirmed. Review the benchmark again.';
    const { names } = mount(fakeBenchmarks({ benchmarkStart: () => Promise.reject(refusal) }));
    await click('Review benchmark…');
    await settle();
    await click('Start benchmark…');
    await settle();
    expect(names()).toEqual(['plan', 'confirm', 'start']);
    expect(screen.getByTestId('benchmark-error').textContent).toBe(refusal);
    expect(screen.queryByTestId('benchmark-run')).toBeNull();
  });

  it('after the confirmation, starts the reviewed plan and shows its results as a benchmark’s, by the metrics view’s own reading', async () => {
    const { names, calls, state, sessions } = mount();
    await click('Review benchmark…');
    await settle();
    await click('Start benchmark…');
    await settle();

    // Started with exactly the plan that was shown, and the confirmation the backend gave for it.
    expect(names()).toEqual(['plan', 'confirm', 'start']);
    expect(calls.find((c) => c.name === 'confirm')!.args).toEqual([PLAN]);
    expect(calls.find((c) => c.name === 'start')!.args).toEqual([PLAN, 'yes-1']);
    expect(screen.queryByTestId('benchmark-plan')).toBeNull();

    const run = screen.getByTestId('benchmark-run');
    expect(run.textContent).toContain('benchmark run');
    expect(screen.getByTestId('benchmark-state').textContent).toBe('Running: prompt 1 of 3');
    expect(run.textContent).toContain('Claude Code · the profile\'s default model · vantage-basic-v1');
    // While it runs there are no figures, and no other benchmark can be reviewed.
    expect(screen.queryByTestId('benchmark-usage')).toBeNull();
    expect(sessions.callsTo('sessionMetrics')).toEqual([]);
    expect((screen.getByRole('button', { name: 'Review benchmark…' }) as HTMLButtonElement).disabled).toBe(true);

    // The fake run ends; the backend found its session's transcript.
    state.runs = [{ ...state.runs[0], status: 'finished', promptsDone: 3, storeKey: 'bench-store', endedAtMs: 2 }];
    await wait(40);
    await settle();

    expect(screen.getByTestId('benchmark-state').textContent).toBe('Finished: 3 of 3 prompts');
    // Read as any session's usage is: `session_metrics` of the run's store and session.
    expect(sessions.callsTo('sessionMetrics')).toEqual([['bench-store', 'bench-session']]);
    const result = screen.getByTestId('benchmark-usage');
    const heading = result.previousElementSibling!.textContent!.replace(/\s+/g, ' ').trim();
    expect(heading).toBe('Benchmark result benchmark estimate');
    expect(result.textContent).toContain('Claude Code · the profile\'s default model · vantage-basic-v1');
    // The figures `UsageSection.test.ts` works out by hand for the same fixture.
    expect(within(result).getByTestId('usage-cost').textContent).toContain('$0.05');
    expect(within(result).getByTestId('usage-hit').textContent).toContain('40%');
    const rows = within(result)
      .getAllByTestId('usage-model')
      .map((row) => row.textContent!.replace(/\s+/g, ' ').trim());
    expect(rows).toEqual(['claude-opus-4-8 $0.05 in 30 · out 1k · read 2k · write 3k · hits 40%']);
    // It is not shown as the operator's own session's usage.
    expect(screen.queryByTestId('usage')).toBeNull();
    // Nothing more was asked or started, and it no longer asks after a run that is over.
    expect(names()).toEqual(['plan', 'confirm', 'start']);
    const asked = calls.length;
    await wait(40);
    expect(calls.length).toBe(asked);
    expect((screen.getByRole('button', { name: 'Review benchmark…' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('stops a running benchmark, and says when a run saved nothing to show', async () => {
    const { names, calls } = mount();
    await click('Review benchmark…');
    await settle();
    await click('Start benchmark…');
    await settle();
    await click('Stop');
    await settle();
    expect(names()).toEqual(['plan', 'confirm', 'start', 'stop']);
    expect(calls.find((c) => c.name === 'stop')!.args).toEqual(['run-1']);
    expect(screen.getByTestId('benchmark-state').textContent).toBe('Stopped after 0 of 3 prompts');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.getByTestId('benchmark-run').textContent).toContain('No saved transcript was found for this run');
    expect(screen.queryByTestId('benchmark-usage')).toBeNull();
  });

  it('shows the runs of this app session when it opens, and why one failed', async () => {
    const failed: BenchmarkRun = {
      ...RUN,
      status: 'failed',
      promptsDone: 1,
      error: 'The agent asked for permission or asked a question. A benchmark answers nothing, so the run was stopped.',
      endedAtMs: 2,
    };
    const { names } = mount(fakeBenchmarks({ benchmarkRuns: async () => [failed] }));
    await settle();
    expect(screen.getByTestId('benchmark-state').textContent).toBe('Failed after 1 of 3 prompts');
    expect(screen.getByTestId('benchmark-run-error').textContent).toBe(failed.error);
    expect(names()).toEqual([]);
  });
});
