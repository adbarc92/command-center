<script lang="ts">
  // Learning Pulse — the learning slots of the current operating regime, and this week's reps.
  // Read-only, from local files. Without a LEARNING folder there is no card.
  import { displayText } from '../sessions/format';
  import type { LearningPulse } from './types';

  let { pulse }: { pulse: LearningPulse | null | undefined } = $props();

  const budget = $derived(
    pulse?.weeklyBudgetMinutes != null ? `<=${Number((pulse.weeklyBudgetMinutes / 60).toFixed(2))}h/wk` : null,
  );
</script>

{#if pulse}
  <section class="band" data-testid="brief-learning-pulse" aria-label="Learning Pulse">
    <header class="band-head">
      <h2 title={displayText(pulse.sourceDir)}>Learning Pulse</h2>
      <span class="pill" data-testid="learning-pulse-regime" data-regime={pulse.regime}>{pulse.regimeLabel}</span>
      <span class="meta ui-num" data-testid="learning-pulse-reps">
        {pulse.weeklyRepsDone} / {pulse.weeklyRunGoal} reps this week{budget ? ` · ${budget}` : ''}
      </span>
    </header>

    {#if pulse.slots.length === 0}
      <p class="empty">No active slots in this loadout.</p>
    {:else}
      <ul class="list">
        <!-- Without a key: the ids are typed by hand, and two alike would take the whole brief down. -->
        {#each pulse.slots as slot}
          <li class="slot" data-testid="learning-pulse-slot">
            <span class="name" title={slot.role ? displayText(slot.role) : undefined}>{displayText(slot.label)}</span>
            {#if slot.bundleId}<span class="bundle">{displayText(slot.bundleId)}</span>{/if}
            {#if slot.nextRep}<span class="next">Next: {displayText(slot.nextRep)}</span>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}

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
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .pill {
    padding: 1px 6px;
    border: 1px solid var(--accent);
    border-radius: var(--radius-xs, 3px);
    font-size: var(--fs-xs);
    color: var(--accent);
  }
  .meta {
    margin-left: auto;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .empty {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .slot {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px var(--sp-2);
    min-width: 0;
  }
  .name {
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg);
  }
  .bundle {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .next {
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
</style>
