<script lang="ts">
  import { onMount } from 'svelte';
  import PlainText from '../PlainText.svelte';
  import { screenClientSideSecret } from '../captureOutbox';
  import type { IntakeReceipt } from './types';

  interface Props {
    onSubmit: (text: string) => Promise<IntakeReceipt | null>;
    onClose: () => void;
  }
  let { onSubmit, onClose }: Props = $props();
  let text = $state('');
  let submitting = $state(false);
  let queued = $state(false);
  let error = $state<string | null>(null);
  let receipt = $state<IntakeReceipt | null>(null);
  let textEl = $state<HTMLTextAreaElement | null>(null);

  onMount(() => textEl?.focus());

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const body = text.trim();
    if (submitting || !body) return;
    receipt = null;
    queued = false;
    error = null;
    if (screenClientSideSecret(body).blocked) {
      text = '';
      error = 'Sensitive content detected. Nothing was saved or sent.';
      return;
    }
    submitting = true;
    try {
      receipt = await onSubmit(body);
      queued = !receipt;
      text = '';
    } catch {
      error = 'Could not confirm capture. Check your desk before retrying.';
    } finally {
      submitting = false;
      textEl?.focus();
    }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') onClose(); }} />

<div class="qc-root">
  <button type="button" class="qc-backdrop" aria-label="Close quick capture" onclick={onClose}></button>
  <div class="qc-sheet" role="dialog" aria-modal="true" aria-labelledby="qc-title" data-testid="quick-capture-sheet">
    <div class="qc-grip" aria-hidden="true"></div>
    <header class="qc-head">
      <h2 id="qc-title">Quick capture</h2>
      <button type="button" class="rc-btn ghost rc-tap" data-testid="capture-close" onclick={onClose}>
        Close
      </button>
    </header>
    <form class="qc-form" onsubmit={submit}>
      <label class="rc-field">
        <span class="rc-label">What's on your mind?</span>
        <textarea
          class="rc-input"
          rows="4"
          maxlength={4000}
          data-testid="capture-text"
          placeholder="Call the dentist on Tuesday"
          bind:value={text}
          bind:this={textEl}
          disabled={submitting}
          required
        ></textarea>
      </label>
      <p class="rc-note">Leave out secrets. Unsent drafts stay on this phone until your desk receives them.</p>
      <button type="submit" class="rc-btn primary full rc-tap" data-testid="capture-submit" disabled={submitting || !text.trim()}>
        {submitting ? 'Capturing…' : 'Capture'}
      </button>
    </form>
    {#if error}
      <p class="rc-error" role="alert" data-testid="capture-error">{error}</p>
    {:else if receipt || queued}
      <div class="qc-status" class:blocked={receipt?.blocked} role="status" data-testid="capture-status">
        {#if !receipt}
          Saved on this phone. Sign in again to retry.
        {:else if receipt.blocked || receipt.tier === 'L0Secret' || receipt.tier === 'L0'}
          <strong>Blocked by your desk.</strong> The draft was removed.
        {:else}
          <strong>Captured.</strong>
          <PlainText text={receipt.id} /> · <PlainText text={receipt.queue} />
          {#if receipt.tier === 'L0Personal'} · Personal, human only{/if}
        {/if}
      </div>
    {/if}
  </div>
</div>
