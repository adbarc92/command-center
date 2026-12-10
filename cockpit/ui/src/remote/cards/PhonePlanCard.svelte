<script lang="ts">
  // Phone plan approval card (ExitPlanMode): renders plan strictly as plain text (never Markdown!),
  // approves ONLY into `default` mode with a passkey re-check, never `auto`.
  import PlainText from '../PlainText.svelte';
  import { formatInputVerbatim, needsRecheckForText, validatePlainReply } from '../plain-text';
  import type { PendingCard, PermissionMode } from '../types';

  interface Props {
    card: PendingCard;
    mode: PermissionMode;
    keyed: boolean;
    busy?: boolean;
    onApprovePlan: () => Promise<void>;
    onKeepPlanning: (note?: string) => Promise<void>;
  }
  let { card, mode, keyed, busy = false, onApprovePlan, onKeepPlanning }: Props = $props();

  let note = $state('');
  let showNote = $state(false);
  let error = $state<string | null>(null);

  const planText = $derived(formatInputVerbatim(card.input));
  const deskOnly = $derived(keyed || Boolean(card.defaultToNo));
  const noteNeedsRecheck = $derived(needsRecheckForText(mode));

  async function handleApprove() {
    error = null;
    try {
      await onApprovePlan();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleKeepPlanning() {
    error = null;
    const trimmed = note.trim();
    if (trimmed) {
      const problem = validatePlainReply(trimmed);
      if (problem) {
        error = problem;
        return;
      }
    }
    try {
      await onKeepPlanning(trimmed || undefined);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="rc-card" role="group" aria-label="Plan approval" data-testid="phone-plan-card">
  <div class="rc-card-kicker">Plan ready for review</div>
  {#if planText}
    <div class="rc-verbatim" data-testid="phone-plan-text"><PlainText text={planText} /></div>
  {/if}

  {#if card.answeredElsewhere}
    <p class="rc-note" role="status">Answered elsewhere</p>
  {:else if keyed}
    <p class="rc-note" data-testid="desk-only-plan">Keyed session: review and approve plans at your desk.</p>
  {:else}
    {#if showNote}
      <label class="rc-field">
        <span class="rc-label">
          Feedback (plain text{noteNeedsRecheck ? ' · passkey required' : ''})
        </span>
        <textarea
          class="rc-input"
          rows="2"
          placeholder="What should change in the plan?"
          bind:value={note}
          disabled={busy}
        ></textarea>
      </label>
    {/if}

    <div class="rc-actions">
      {#if !deskOnly}
        <button
          type="button"
          class="rc-btn primary"
          data-testid="phone-approve-plan"
          disabled={busy}
          onclick={handleApprove}
        >
          Approve into default mode (passkey)
        </button>
      {:else}
        <span class="rc-note">Approve at your desk.</span>
      {/if}
      <button
        type="button"
        class="rc-btn"
        data-testid="phone-keep-planning"
        disabled={busy}
        onclick={handleKeepPlanning}
      >
        {note.trim() && noteNeedsRecheck ? 'Keep planning (passkey)' : 'Keep planning'}
      </button>
      {#if !showNote}
        <button type="button" class="rc-btn ghost" disabled={busy} onclick={() => (showNote = true)}>
          Add feedback
        </button>
      {/if}
    </div>
  {/if}

  {#if error}
    <p class="rc-error" role="alert">{error}</p>
  {/if}
</div>
