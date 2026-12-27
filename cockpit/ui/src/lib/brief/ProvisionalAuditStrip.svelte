<script lang="ts">
  import { Button } from '../ui';
  // Optional, collapsed-by-default provisional-decision audit strip.
  // Primary purpose of provisional choices is auditability — never slows down morning acceleration.
  import Check from '@lucide/svelte/icons/check';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitBranchPlus from '@lucide/svelte/icons/git-branch-plus';
  import { displayText, errorText } from '../sessions/format';
  import type { ProvisionalDecision } from './types';

  interface Props {
    items: readonly ProvisionalDecision[];
    onaccept: (runId: string, decisionId: string) => Promise<void> | void;
    onspinoff: (item: ProvisionalDecision) => void;
  }
  let { items, onaccept, onspinoff }: Props = $props();

  let expanded = $state(false);
  let busyId = $state<string | null>(null);
  let error = $state<string | null>(null);

  async function accept(item: ProvisionalDecision) {
    busyId = `${item.runId}:${item.id}`;
    error = null;
    try {
      await onaccept(item.runId, item.id);
    } catch (err) {
      error = errorText(err);
    } finally {
      busyId = null;
    }
  }
</script>

{#if items.length > 0}
  <div class="audit" data-testid="provisional-audit-strip">
    <button
      type="button"
      class="toggle"
      data-testid="provisional-audit-toggle"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
    >
      <ChevronRight size={13} class="chev {expanded ? 'open' : ''}" aria-hidden="true" />
      <span class="ui-num">{items.length}</span>
      <span>provisional {items.length === 1 ? 'decision' : 'decisions'} (optional audit)</span>
    </button>

    {#if expanded}
      {#if error}
        <p class="error" role="alert" data-testid="provisional-error">{error}</p>
      {/if}
      <ul class="list" data-testid="provisional-audit-list">
        {#each items as item (`${item.runId}:${item.id}`)}
          {@const key = `${item.runId}:${item.id}`}
          <li class="row" data-testid="provisional-item" data-decision-id={item.id}>
            <div class="body">
              <div class="top">
                <span class="repo">{displayText(item.repo)}</span>
                {#if item.pr}<span class="ui-num pr">PR #{item.pr}</span>{/if}
                {#if item.category}<span class="tag">{displayText(item.category)}</span>{/if}
                {#if item.undo}<span class="tag">{displayText(item.undo)}</span>{/if}
              </div>
              <p class="summary">{displayText(item.summary)}</p>
              {#if item.rationale}
                <p class="rationale">{displayText(item.rationale)}</p>
              {/if}
            </div>
            <div class="actions">
              <Button
                variant="ghost" small
                data-testid="provisional-accept"
                disabled={busyId === key}
                onclick={() => void accept(item)}
              >
                <Check size={13} aria-hidden="true" />
                <span>Accept</span>
              </Button>
              <Button
                small
                data-testid="provisional-spinoff"
                disabled={busyId === key}
                onclick={() => onspinoff(item)}
              >
                <GitBranchPlus size={13} aria-hidden="true" />
                <span>Spin off fix</span>
              </Button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  .audit {
    margin-top: var(--sp-2);
    padding-top: var(--sp-2);
    border-top: 1px solid var(--border);
  }
  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px var(--sp-2) 2px 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    font: inherit;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    cursor: pointer;
  }
  /* Marked until each is accepted, but one line until it is opened: it never holds up the morning. */
  .toggle .ui-num {
    padding: 0 6px;
    border-radius: var(--radius-sm);
    background: var(--accent-wash);
    color: var(--fg);
    font-weight: 600;
  }
  .toggle:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .toggle :global(.chev) {
    flex: none;
    transition: transform 120ms ease;
  }
  .toggle :global(.chev.open) {
    transform: rotate(90deg);
  }
  .list {
    list-style: none;
    margin: var(--sp-2) 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-0);
  }
  .body {
    flex: 1;
    min-width: 0;
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .repo {
    font-weight: 500;
    color: var(--fg);
  }
  .pr {
    font-family: var(--font-mono);
  }
  .tag {
    padding: 0 5px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs, 3px);
  }
  .summary {
    margin: 4px 0 0;
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .rationale {
    margin: 2px 0 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .actions {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }
  .error {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-xs);
    color: var(--st-error);
  }
</style>
