<script lang="ts">
  // Category 1 — Overnight Runs: 1–2 lines per lane + small optional provisional audit strip.
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import PauseCircle from '@lucide/svelte/icons/pause-circle';
  import { displayText, relativeTime } from '../sessions/format';
  import ProvisionalAuditStrip from './ProvisionalAuditStrip.svelte';
  import type { OvernightRunSummary, ProvisionalDecision } from './types';

  interface Props {
    runs: readonly OvernightRunSummary[];
    provisionals: readonly ProvisionalDecision[];
    nowMs: number;
    onacceptProvisional: (runId: string, decisionId: string) => Promise<void> | void;
    onspinoffProvisional: (item: ProvisionalDecision) => void;
  }
  let { runs, provisionals, nowMs, onacceptProvisional, onspinoffProvisional }: Props = $props();

  const totalLanes = $derived(runs.reduce((n, r) => n + r.lanes.length, 0));
  const completedCount = $derived(
    runs.reduce((n, r) => n + r.lanes.filter((l) => l.outcome === 'completed').length, 0),
  );
  const blockerCount = $derived(
    runs.reduce(
      (n, r) => n + r.lanes.filter((l) => l.outcome === 'parked' || l.outcome === 'failed').length,
      0,
    ),
  );
</script>

<section class="band" data-testid="brief-overnight-band" aria-label="Overnight runs">
  <header class="band-head">
    <h2>Overnight runs</h2>
    {#if totalLanes > 0}
      <span class="stats ui-num">
        {completedCount}/{totalLanes} done{#if blockerCount > 0} · {blockerCount} parked{/if}
      </span>
    {/if}
  </header>

  {#if runs.length === 0}
    <p class="empty" data-testid="overnight-empty">No overnight runs in this window.</p>
  {:else}
    <div class="runs">
      {#each runs as run (run.runId)}
        <div class="run" data-testid="overnight-run" data-run-id={run.runId}>
          <div class="run-meta">
            <span class="age">{relativeTime(run.finishedAtMs ?? run.startedAtMs, nowMs)}</span>
            {#if run.usagePct !== null && run.budgetPct !== null}
              <span class="usage ui-num">
                +{run.usagePct.toFixed(1)}% / {run.budgetPct.toFixed(1)}% budget
              </span>
            {:else if run.usagePct !== null}
              <span class="usage ui-num">+{run.usagePct.toFixed(1)}% used</span>
            {/if}
          </div>
          <ul class="lanes">
            {#each run.lanes as lane (lane.laneId)}
              <li class="lane" data-testid="overnight-lane" data-outcome={lane.outcome}>
                <span class="icon" aria-hidden="true">
                  {#if lane.outcome === 'failed'}
                    <CircleAlert size={14} class="err" />
                  {:else if lane.outcome === 'parked'}
                    <PauseCircle size={14} class="wait" />
                  {:else}
                    <CheckCircle2 size={14} class="ok" />
                  {/if}
                </span>
                <div class="lane-body">
                  <div class="line1">
                    <span class="repo">{displayText(lane.repo)}</span>
                    {#if lane.pr}<span class="pr ui-num">PR #{lane.pr}</span>{/if}
                    <span class="summary">{displayText(lane.summary)}</span>
                    {#if lane.checks}<span class="checks">{displayText(lane.checks)}</span>{/if}
                  </div>
                  {#if lane.blocker}
                    <p class="blocker">{displayText(lane.blocker)}</p>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        </div>
      {/each}
    </div>
  {/if}

  <ProvisionalAuditStrip
    items={provisionals}
    onaccept={onacceptProvisional}
    onspinoff={onspinoffProvisional}
  />
</section>

<style>
  .band {
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    min-width: 0;
  }
  .band-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .stats {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .empty {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .runs {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .run-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    margin-bottom: 4px;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .lanes {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .lane {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
  }
  .icon {
    flex: none;
    padding-top: 2px;
    display: inline-flex;
  }
  .icon :global(.ok) {
    color: var(--accent);
  }
  .icon :global(.wait) {
    color: var(--urgent, var(--fg-muted));
  }
  .icon :global(.err) {
    color: var(--st-error);
  }
  .lane-body {
    flex: 1;
    min-width: 0;
  }
  .line1 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px var(--sp-2);
  }
  .repo {
    font-weight: 500;
    color: var(--fg);
  }
  .pr {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .summary {
    color: var(--fg);
  }
  .checks {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .blocker {
    margin: 2px 0 0;
    font-size: var(--fs-xs);
    color: var(--st-error);
  }
</style>
