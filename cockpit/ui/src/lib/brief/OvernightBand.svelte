<script lang="ts">
  import { Button } from '../ui';
  // Category 1 — Overnight Runs: 1–2 lines per lane + small optional provisional audit strip.
  // A lane that stopped has one way on: the brief it left, or a retry when it left none.
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import FileText from '@lucide/svelte/icons/file-text';
  import GitBranchPlus from '@lucide/svelte/icons/git-branch-plus';
  import PauseCircle from '@lucide/svelte/icons/pause-circle';
  import { displayText, relativeTime } from '../sessions/format';
  import ProvisionalAuditStrip from './ProvisionalAuditStrip.svelte';
  import { briefOfLane } from './store.svelte';
  import type { OvernightLane, OvernightRunSummary, ProvisionalDecision, SpinoffDecisionCard } from './types';

  interface Props {
    runs: readonly OvernightRunSummary[];
    provisionals: readonly ProvisionalDecision[];
    /** The open briefs, where those that lanes left are looked for. */
    cards: readonly SpinoffDecisionCard[];
    nowMs: number;
    onacceptProvisional: (runId: string, decisionId: string) => Promise<void> | void;
    onspinoffProvisional: (item: ProvisionalDecision) => void;
    onopenBrief: (card: SpinoffDecisionCard) => void;
    onretryLane: (lane: OvernightLane) => void;
  }
  let { runs, provisionals, cards, nowMs, onacceptProvisional, onspinoffProvisional, onopenBrief, onretryLane }: Props = $props();

  const lanes = $derived(runs.flatMap((r) => r.lanes));
  const count = (outcome: string) => lanes.filter((l) => l.outcome === outcome).length;
  const stats = $derived(
    [
      `${count('completed')}/${lanes.length} done`,
      ...['parked', 'failed'].filter((outcome) => count(outcome) > 0).map((outcome) => `${count(outcome)} ${outcome}`),
    ].join(' · '),
  );
</script>

<section class="band" data-testid="brief-overnight-band" aria-label="Overnight runs">
  <header class="band-head">
    <h2>Overnight runs</h2>
    {#if lanes.length > 0}<span class="stats ui-num">{stats}</span>{/if}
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
                  {#if lane.blocker || lane.outcome !== 'completed'}
                    {@const stopped = lane.outcome !== 'completed'}
                    {@const left = stopped ? briefOfLane(lane, cards) : null}
                    <div class="line2">
                      <p class="why">
                        {#if lane.blocker}<span class="blocker">{displayText(lane.blocker)}</span>{/if}
                        {#if stopped && lane.briefFile && !left}
                          <!-- Closed since, or in a folder that is not looked in: nothing here to open or to do again. -->
                          <span>{lane.blocker ? '· ' : ''}{displayText(lane.briefFile)} is not among the open briefs.</span>
                        {/if}
                      </p>
                      {#if left}
                        <Button variant="ghost" small data-testid="lane-open-brief" onclick={() => onopenBrief(left)}>
                          <FileText size={13} aria-hidden="true" />
                          <span>Open brief</span>
                        </Button>
                      {:else if stopped && !lane.briefFile}
                        <Button variant="ghost" small data-testid="lane-retry" onclick={() => onretryLane(lane)}>
                          <GitBranchPlus size={13} aria-hidden="true" />
                          <span>Retry…</span>
                        </Button>
                      {/if}
                    </div>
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
    color: var(--wait-mark);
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
  /* What to do about it stays on the line of the reason, however long that is. */
  .line2 {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .line2 :global(.ui-btn) {
    flex: none;
  }
  .why {
    min-width: 0;
    margin: 2px 0 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .blocker {
    color: var(--st-error);
  }
</style>
