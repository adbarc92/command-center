<script lang="ts">
  import { Badge, Button, Card, InlineArtifactCard, Pill } from '../ui';
  import { inlineScreenshot } from '../ui/screenshot';
  import { displayText } from '../sessions/format';
  import type { ExternalApprovalCard, ApprovalQueue } from './store.svelte';

  let { card, queue }: { card: ExternalApprovalCard; queue: ApprovalQueue } = $props();
  const decision = $derived(queue.stagedDecisions().find(d => d.id === card.id));
  const sealed = $derived(queue.sealedReceipt(card.id));
  const blocked = $derived(queue.blockReason(card));
  const batch = $derived(card.childIds.length > 0);
  const src = $derived(card.screenshotPath);
  let submitError = $state<string | null>(null);
  let submitting = $state(false);

  async function submit(action: 'approve' | 'reject') {
    if (submitting) return;
    submitError = null;
    submitting = true;
    try {
      if (queue.hasSealBridge()) {
        await queue.commitDecision(card.id, action);
      } else {
        queue.stageDecision(card.id, action);
      }
    } catch (e) {
      submitError = e instanceof Error ? e.message : String(e);
    } finally {
      submitting = false;
    }
  }
</script>

<Card as="article" aria-label={displayText(card.title)} data-testid="approval-card">
  <div class="row">
    <Pill>{card.priority}</Pill>
    <Badge>{displayText(card.kind.replaceAll('_', ' '))}</Badge>
    <span class="ui-num">Est. ${card.estimatedSpendUsd.toFixed(2)}</span>
  </div>
  <strong>{displayText(card.title)}</strong>
  {#if card.summary}<p>{displayText(card.summary)}</p>{/if}
  {#if batch}
    <details>
      <summary>{card.childIds.length} items in this batch</summary>
      <ul>{#each card.childIds as id}<li>{displayText(id)}</li>{/each}</ul>
    </details>
  {/if}
  {#if card.dryRunSummary}
    <div>Dry run<pre>{displayText(card.dryRunSummary)}</pre></div>
  {/if}
  {#if inlineScreenshot(src)}
    <button class="preview" type="button" aria-label="Enlarge screenshot" onclick={() => queue.openLightbox(src, card.title)}>
      <InlineArtifactCard screenshot={src} title={displayText(card.title)} />
    </button>
  {:else if src}
    <p>Screenshot unavailable. The source must embed a PNG, JPEG or WebP preview.</p>
  {/if}
  {#if blocked}<p class="warning">{blocked} {displayText(card.promptInjectionFlags.join(', '))}</p>{/if}
  {#if submitError}<p class="warning" role="alert">{submitError}</p>{/if}
  <div class="row">
    {#if sealed}
      <span role="status">
        {sealed.decision === 'approve' ? 'Approval' : sealed.decision === 'reject' ? 'Rejection' : 'Deferral'}
        sealed locally ({sealed.receiptId} · nothing sent externally)
      </span>
    {:else if decision}
      <span role="status">
        {decision.status === 'staged_approved' ? 'Approval' : 'Rejection'} staged locally
      </span>
      <Button onclick={() => queue.undo(card.id)}>Undo</Button>
    {:else}
      <Button disabled={submitting} onclick={() => void submit('reject')}>Reject{batch ? ' batch' : ''}</Button>
      <Button variant="primary" disabled={submitting || !!blocked} onclick={() => void submit('approve')}>Approve{batch ? ' batch' : ''}</Button>
    {/if}
  </div>
</Card>

<style>
  .row { display: flex; flex-wrap: wrap; gap: var(--space-control); align-items: center; }
  p { margin: 0; }
  summary, .preview { cursor: pointer; }
  pre { margin: var(--sp-1) 0 0; padding: var(--sp-2); background: var(--code-bg); font: var(--fs-sm)/1.5 var(--font-mono); white-space: pre-wrap; }
  .warning { color: var(--st-error); }
  .preview { padding: 0; border: 0; background: var(--surface-1); cursor: zoom-in; }
  .preview :global(img) { max-height: 140px; }
</style>
