<script lang="ts">
  // The benchmark runner's place in the metrics view (O8b): a few fixed prompts run with one
  // profile, and what they used. A benchmark starts an agent, which can cost money, so nothing
  // here starts one: the operator reviews what would run, and the backend then asks them again in
  // a system dialog this page cannot answer. A run's figures are its session's, read and drawn by
  // the same `UsageSection` as any session's, and labelled as a benchmark's.
  import { onMount } from 'svelte';
  import { displayText } from '../sessions/display';
  import type { SessionsStore } from '../sessions/store.svelte';
  import UsageSection from '../sessions/UsageSection.svelte';
  import { defaultBenchmarkApi, type BenchmarkApi } from './api';
  import type { BenchmarkPlan, BenchmarkRun } from './types';

  interface Props {
    store: SessionsStore;
    api?: BenchmarkApi;
    /** How often a running benchmark is asked after. */
    pollMs?: number;
  }
  let { store, api = defaultBenchmarkApi(), pollMs = 1500 }: Props = $props();

  // Only Claude Code profiles can be benchmarked yet; the backend refuses any other.
  const profiles = $derived(store.profiles.filter((p) => p.source === 'claude-code'));
  let chosen = $state('');
  const profileId = $derived(profiles.some((p) => p.id === chosen) ? chosen : (profiles[0]?.id ?? ''));
  let model = $state('');
  /** What would run, while the operator looks at it. Nothing has started. */
  let plan = $state.raw<BenchmarkPlan | null>(null);
  let busy = $state<'plan' | 'confirm' | 'start' | null>(null);
  let problem = $state<string | null>(null);
  let runs = $state.raw<BenchmarkRun[]>([]);
  const running = $derived(runs.some((run) => run.status === 'running'));

  const says = (e: unknown, otherwise: string) => (typeof e === 'string' ? e : e instanceof Error && e.message ? e.message : otherwise);

  async function refresh() {
    try {
      runs = await api.benchmarkRuns();
    } catch {
      // What is shown stays; the next look may work.
    }
  }

  onMount(() => void refresh());

  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => void refresh(), pollMs);
    return () => clearInterval(timer);
  });

  async function review() {
    problem = null;
    busy = 'plan';
    try {
      plan = await api.benchmarkPlan(profileId, model.trim() || undefined);
    } catch (e) {
      problem = says(e, 'The benchmark could not be planned.');
    } finally {
      busy = null;
    }
  }

  /** Asks the backend to ask the operator, and starts only with the confirmation it gives back. */
  async function start() {
    const reviewed = plan;
    if (!reviewed) return;
    problem = null;
    try {
      busy = 'confirm';
      const confirmation = await api.benchmarkConfirm(reviewed);
      busy = 'start';
      const run = await api.benchmarkStart(reviewed, confirmation);
      plan = null;
      runs = [run, ...runs.filter((r) => r.id !== run.id)];
    } catch (e) {
      problem = says(e, 'Not started.');
    } finally {
      busy = null;
    }
  }

  async function stop(run: BenchmarkRun) {
    problem = null;
    try {
      const stopped = await api.benchmarkStop(run.id);
      runs = runs.map((r) => (r.id === stopped.id ? stopped : r));
    } catch (e) {
      problem = says(e, 'The benchmark could not be stopped.');
    }
  }

  const modelWords = (p: BenchmarkPlan) => p.model ?? "the profile's default model";
  const labelOf = (run: BenchmarkRun) => `${run.plan.profileLabel} · ${modelWords(run.plan)} · ${run.plan.suite}`;

  function stateWords(run: BenchmarkRun): string {
    const total = run.plan.prompts.length;
    switch (run.status) {
      case 'running':
        return `Running: prompt ${Math.min(run.promptsDone + 1, total)} of ${total}`;
      case 'finished':
        return `Finished: ${run.promptsDone} of ${total} prompts`;
      case 'stopped':
        return `Stopped after ${run.promptsDone} of ${total} prompts`;
      default:
        return `Failed after ${run.promptsDone} of ${total} prompts`;
    }
  }
</script>

<div class="ui-section-title">
  Benchmark
  <span class="ui-badge" title="A benchmark starts an agent, which can cost money. Nothing starts until you agree in a system dialog.">asks first</span>
</div>
<div class="benchmark" data-testid="benchmark">
  {#if plan}
    <div data-testid="benchmark-plan">
      <p class="lead">This is what would run. Nothing has started.</p>
      <dl class="ui-kv">
        <dt>Profile</dt>
        <dd>{displayText(plan.profileLabel)}</dd>
        <dt>Program</dt>
        <dd class="mono">{displayText(plan.program)}</dd>
        <dt>Model</dt>
        <dd>{plan.model ? displayText(plan.model) : "The profile's default"}</dd>
        <dt>Sends to</dt>
        <dd>{displayText(plan.sendsTo)}</dd>
        {#if plan.keyed}
          <dt>Key</dt>
          <dd>Billed to the provider key this profile holds</dd>
        {/if}
        <dt>Prompts</dt>
        <dd data-testid="benchmark-prompts">
          <span class="ui-num">{plan.prompts.length}</span> built in, sent one at a time
          <span class="ui-muted">({displayText(plan.suite)})</span>
        </dd>
        <dt>Folder</dt>
        <dd class="mono">{displayText(plan.cwd)}</dd>
        <dt>Cost</dt>
        <dd data-testid="benchmark-cost">{displayText(plan.costNote)}</dd>
      </dl>
      <ol class="prompts" aria-label="The prompts">
        {#each plan.prompts as prompt, i (i)}
          <li>{displayText(prompt)}</li>
        {/each}
      </ol>
      <div class="row">
        <button type="button" class="ui-btn primary small" disabled={busy !== null} onclick={start}>
          {busy === 'confirm' ? 'Waiting for your answer…' : busy === 'start' ? 'Starting…' : 'Start benchmark…'}
        </button>
        <button type="button" class="ui-btn small" disabled={busy !== null} onclick={() => (plan = null)}>Cancel</button>
      </div>
      <p class="note ui-subtle">Vantage asks once more in a system dialog. Nothing starts unless you agree there.</p>
    </div>
  {:else}
    <p class="lead">
      Runs a few fixed prompts with one profile and shows what they used. It starts an agent, which can cost money, so it asks
      first.
    </p>
    {#if profiles.length > 0}
      <div class="row">
        <label>
          <span class="ui-subtle">Profile</span>
          <select class="ui-select" value={profileId} onchange={(e) => (chosen = e.currentTarget.value)}>
            {#each profiles as p (p.id)}
              <option value={p.id}>{displayText(p.label)}</option>
            {/each}
          </select>
        </label>
        <label>
          <span class="ui-subtle">Model</span>
          <input class="ui-input" type="text" spellcheck="false" autocomplete="off" placeholder="The profile's default" bind:value={model} />
        </label>
      </div>
      <div class="row">
        <button
          type="button"
          class="ui-btn small"
          disabled={busy !== null || running}
          title={running ? 'A benchmark is running. Stop it or let it finish first.' : undefined}
          onclick={review}
        >
          Review benchmark…
        </button>
      </div>
    {:else}
      <p class="lead ui-subtle">There is no Claude Code profile to benchmark.</p>
    {/if}
  {/if}
  {#if problem}
    <p class="lead" role="alert" data-testid="benchmark-error">{displayText(problem)}</p>
  {/if}
  {#if runs.length > 0}
    <ul class="runs" aria-label="Benchmark runs">
      {#each runs as run (run.id)}
        <li data-testid="benchmark-run">
          <div class="line">
            <span class="ui-badge">benchmark run</span>
            <span class="state" data-testid="benchmark-state">{stateWords(run)}</span>
            {#if run.status === 'running'}
              <button type="button" class="ui-btn small" onclick={() => stop(run)}>Stop</button>
            {/if}
          </div>
          {#if run.status === 'running' || !run.storeKey}
            <!-- An ended run's figures say what ran themselves. -->
            <div class="ui-muted what">{displayText(labelOf(run))}</div>
          {/if}
          {#if run.error}
            <p class="why" data-testid="benchmark-run-error">{displayText(run.error)}</p>
          {/if}
          {#if run.status !== 'running'}
            {#if run.storeKey}
              <UsageSection {store} storeKey={run.storeKey} sessionId={run.sessionId} benchmark={labelOf(run)} />
            {:else}
              <p class="why ui-subtle">No saved transcript was found for this run, so there are no figures.</p>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .lead,
  .note {
    margin: 0;
    padding: var(--sp-1) var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-3);
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
    font-size: var(--fs-xs);
  }
  .prompts {
    margin: 0;
    padding: 0 var(--sp-3) var(--sp-1) calc(var(--sp-3) + 1.4em);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .runs li {
    margin-top: var(--sp-2);
    padding-top: var(--sp-2);
    border-top: 1px solid var(--border);
  }
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
    padding: 0 var(--sp-3);
    font-size: var(--fs-sm);
  }
  .state {
    flex: 1;
    min-width: 0;
    color: var(--fg);
  }
  .what,
  .why {
    margin: 0;
    padding: var(--sp-1) var(--sp-3) 0;
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }
  .why {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
