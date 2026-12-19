<script lang="ts">
  // Quick Capture bottom sheet: sends a plain-text note to the desk's intake queue.
  // The desk runs the deterministic L0 privacy firewall; L0 captures are blocked and never queued
  // or shown to AI. The phone keeps the draft in memory only and clears it after submitting.
  import { onMount } from 'svelte';
  import PlainText from '../PlainText.svelte';
  import { domainLabel } from './format';
  import type {
    Domain,
    IntakeKind,
    IntakeReceipt,
    IntakeSubmission,
    IntakeTargetQueue,
  } from './types';

  interface Props {
    onSubmit: (submission: IntakeSubmission) => Promise<IntakeReceipt>;
    onClose: () => void;
  }
  let { onSubmit, onClose }: Props = $props();

  const TEXT_MAX = 4000;
  const TITLE_MAX = 120;
  const KINDS: readonly IntakeKind[] = ['note', 'voice', 'task', 'life'];
  const DOMAIN_CHOICES: readonly ('auto' | Domain)[] = ['auto', 'life', 'ops', 'code', 'outreach'];
  const QUEUES: readonly IntakeTargetQueue[] = ['auto', 'life', 'ai'];
  const KIND_LABEL: Record<IntakeKind, string> = {
    note: 'Note',
    voice: 'Voice memo',
    task: 'Task',
    life: 'Life admin',
  };
  const QUEUE_LABEL: Record<IntakeTargetQueue, string> = {
    auto: 'Auto (desk decides)',
    life: 'Life queue',
    ai: 'AI queue',
  };

  let text = $state('');
  let title = $state('');
  let kind = $state<IntakeKind>('note');
  let domain = $state<'auto' | Domain>('auto');
  let targetQueue = $state<IntakeTargetQueue>('auto');
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let receipt = $state<IntakeReceipt | null>(null);
  let textEl = $state<HTMLTextAreaElement | null>(null);

  const isBlocked = $derived(receipt !== null && (receipt.blocked || receipt.tier === 'L0'));

  onMount(() => {
    textEl?.focus();
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting) return;
    error = null;
    const body = text.trim();
    if (!body) {
      error = 'Write something to capture first.';
      return;
    }
    if (body.length > TEXT_MAX) {
      error = `Keep captures under ${TEXT_MAX} characters.`;
      return;
    }
    const submission: IntakeSubmission = {
      text: body,
      title: title.trim() || null,
      kind,
      domain: domain === 'auto' ? null : domain,
      targetQueue,
    };
    submitting = true;
    try {
      receipt = await onSubmit(submission);
      text = '';
      title = '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      submitting = false;
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') onClose();
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="qc-root">
  <button type="button" class="qc-backdrop" aria-label="Close quick capture" onclick={onClose}></button>
  <div
    class="qc-sheet"
    role="dialog"
    aria-modal="true"
    aria-labelledby="qc-title"
    data-testid="quick-capture-sheet"
  >
    <div class="qc-grip" aria-hidden="true"></div>
    <header class="qc-head">
      <h2 id="qc-title">Quick capture</h2>
      <button type="button" class="rc-btn ghost rc-tap" data-testid="capture-close" onclick={onClose}>
        Close
      </button>
    </header>
    <p class="rc-note">
      Plain text only. Your desk screens every capture: private (L0) content is blocked and never queued or shown to AI.
    </p>

    <form class="qc-form" onsubmit={submit}>
      <label class="rc-field">
        <span class="rc-label">What's on your mind?</span>
        <textarea
          class="rc-input"
          rows="4"
          maxlength={TEXT_MAX}
          data-testid="capture-text"
          placeholder="e.g. Follow up with Linden Law on Monday"
          bind:value={text}
          bind:this={textEl}
          disabled={submitting}
          required
        ></textarea>
      </label>

      <label class="rc-field">
        <span class="rc-label">Title (optional)</span>
        <input
          class="rc-input"
          type="text"
          maxlength={TITLE_MAX}
          data-testid="capture-title"
          bind:value={title}
          disabled={submitting}
        />
      </label>

      <div class="qc-grid">
        <label class="rc-field">
          <span class="rc-label">Kind</span>
          <select class="rc-select qc-select" data-testid="capture-kind" bind:value={kind} disabled={submitting}>
            {#each KINDS as k (k)}
              <option value={k}>{KIND_LABEL[k]}</option>
            {/each}
          </select>
        </label>
        <label class="rc-field">
          <span class="rc-label">Domain</span>
          <select class="rc-select qc-select" data-testid="capture-domain" bind:value={domain} disabled={submitting}>
            {#each DOMAIN_CHOICES as d (d)}
              <option value={d}>{d === 'auto' ? 'Auto (desk decides)' : domainLabel(d)}</option>
            {/each}
          </select>
        </label>
        <label class="rc-field">
          <span class="rc-label">Queue</span>
          <select class="rc-select qc-select" data-testid="capture-queue" bind:value={targetQueue} disabled={submitting}>
            {#each QUEUES as q (q)}
              <option value={q}>{QUEUE_LABEL[q]}</option>
            {/each}
          </select>
        </label>
      </div>

      <button
        type="submit"
        class="rc-btn primary full rc-tap"
        data-testid="capture-submit"
        disabled={submitting || !text.trim()}
      >
        {submitting ? 'Capturing…' : 'Capture'}
      </button>
    </form>

    {#if error}
      <p class="rc-error" role="alert" data-testid="capture-error">{error}</p>
    {/if}

    {#if receipt}
      <div
        class="qc-status"
        class:blocked={isBlocked}
        role="status"
        aria-live="polite"
        data-testid="capture-status"
      >
        {#if isBlocked}
          <strong>Blocked — private (L0) content.</strong>
          Nothing was queued or shown to AI. Keep this one on paper or at your desk.
        {:else}
          <strong>Captured.</strong>
        {/if}
        <dl class="qc-receipt">
          <dt>Receipt</dt>
          <dd><code>{receipt.id}</code></dd>
          <dt>Privacy</dt>
          <dd><span class="tb-badge tier {receipt.tier.toLowerCase()}">{receipt.tier}</span></dd>
          <dt>Queue</dt>
          <dd>{isBlocked ? 'none (blocked)' : (receipt.queue ?? 'auto')}</dd>
        </dl>
        {#if receipt.reasons.length > 0}
          <ul class="qc-reasons">
            {#each receipt.reasons as r, i (i)}
              <li><PlainText text={r} /></li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  </div>
</div>
