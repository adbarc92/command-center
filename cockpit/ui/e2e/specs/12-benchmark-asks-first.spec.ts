// Locks in BM-1 (O8b): a benchmark starts an agent only after the operator has reviewed exactly
// what would run and confirmed it, and its results show in the metrics view (Details), labelled
// as a benchmark's. The harness stands in for the backend: its `benchmark_confirm` answers as the
// system dialog would, and no agent exists to start.

import { expect, test } from '../harness/tauri-bridge';

test.describe('Benchmark runner asks before spending (BM-1)', () => {
  test('reviews the plan, starts nothing when declined, and after confirmation shows labelled results in Details', async ({
    page,
    vantage,
  }) => {
    // Synthetic figures for the run's session, as `session_metrics` would return them.
    vantage.state.metrics['bench-session-1'] = {
      agentFiles: 0,
      models: [
        {
          model: 'claude-opus-4-8',
          fast: false,
          requests: 3,
          inputTokens: 30,
          outputTokens: 1000,
          cacheReadTokens: 2000,
          cacheWriteTokens: 3000,
          cacheWrite5mTokens: 2000,
          cacheWrite1hTokens: 1000,
        },
      ],
    };

    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();
    await page.keyboard.press('Control+Shift+D');
    const benchmark = page.getByTestId('details').getByTestId('benchmark');
    await expect(benchmark).toBeVisible();
    await expect(benchmark).toContainText('so it asks first');

    // Reviewing shows exactly what would run. It asks nothing and starts nothing.
    await benchmark.getByRole('button', { name: 'Review benchmark…' }).click();
    const plan = benchmark.getByTestId('benchmark-plan');
    await expect(plan).toContainText('Nothing has started');
    await expect(plan).toContainText('Claude Code');
    await expect(plan).toContainText('/usr/local/bin/claude');
    await expect(plan).toContainText("The profile's default");
    await expect(plan.getByTestId('benchmark-prompts')).toContainText('3 built in');
    await expect(plan.getByTestId('benchmark-cost')).toContainText('Cost unknown');
    expect(vantage.ipcCalls('benchmark_plan')).toHaveLength(1);
    expect(vantage.ipcCalls('benchmark_confirm')).toHaveLength(0);
    expect(vantage.ipcCalls('benchmark_start')).toHaveLength(0);

    // The operator declines in the system dialog: nothing starts, and the page says so.
    vantage.state.benchmark.operatorConfirms = false;
    await plan.getByRole('button', { name: 'Start benchmark…' }).click();
    await expect(benchmark.getByTestId('benchmark-error')).toContainText('not confirmed');
    expect(vantage.ipcCalls('benchmark_confirm')).toHaveLength(1);
    expect(vantage.ipcCalls('benchmark_start')).toHaveLength(0);
    expect(vantage.ipcCalls('chat_open')).toHaveLength(0);
    await expect(benchmark.getByTestId('benchmark-run')).toHaveCount(0);

    // They agree: the reviewed plan starts, with the confirmation given for it.
    vantage.state.benchmark.operatorConfirms = true;
    await plan.getByRole('button', { name: 'Start benchmark…' }).click();
    const run = benchmark.getByTestId('benchmark-run');
    await expect(run).toHaveCount(1);
    await expect(run).toContainText('benchmark run');
    const reviewed = vantage.ipcCalls('benchmark_plan').length;
    expect(reviewed).toBe(1);
    const confirms = vantage.ipcCalls('benchmark_confirm');
    const starts = vantage.ipcCalls('benchmark_start');
    expect(starts).toHaveLength(1);
    expect(starts[0].args.plan).toEqual(confirms[confirms.length - 1].args.plan);
    expect(String(starts[0].args.confirmation)).toMatch(/^confirmation-/);
    // Never started ahead of its confirmation.
    const order = vantage
      .ipcCalls()
      .map((c) => c.cmd)
      .filter((cmd) => cmd === 'benchmark_confirm' || cmd === 'benchmark_start');
    expect(order).toEqual(['benchmark_confirm', 'benchmark_confirm', 'benchmark_start']);

    // When it has finished, its figures are in Details, labelled as a benchmark's result and read
    // the way any session's usage is.
    const result = run.getByTestId('benchmark-usage');
    await expect(result).toBeVisible();
    await expect(run.getByTestId('benchmark-state')).toHaveText('Finished: 3 of 3 prompts');
    await expect(run).toContainText('Benchmark result');
    await expect(result).toContainText('Claude Code');
    await expect(result.getByTestId('usage-cost')).toContainText('$0.05');
    await expect(result.getByTestId('usage-model')).toContainText('claude-opus-4-8');
    const read = vantage.ipcCalls('session_metrics').filter((c) => c.args.id === 'bench-session-1');
    expect(read).toHaveLength(1);
    expect(read[0].args.storeKey).toBe('benchmarks');
    // The session's own usage is still there, and is not the benchmark's.
    await expect(page.getByTestId('details').getByTestId('usage')).toHaveCount(1);
  });
});
