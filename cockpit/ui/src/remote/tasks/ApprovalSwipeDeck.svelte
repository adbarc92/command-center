<script lang="ts">
  // Approval Swipe Deck: one human decision at a time.
  // Safety invariants:
  //   - Approving stages execution only. Nothing auto-sends or auto-deploys from the phone.
  //   - Approving external kinds (email, social, Tier-2 deploy) requires a passkey re-check; the
  //     parent wires that BEFORE calling taskBrainApprove.
  //   - All untrusted host strings render through PlainText (never parsed as HTML).
  //   - Swipe is a convenience only; every action has a 44px+ button. `touch-action: pan-y`
  //     keeps vertical scrolling native.
  import PlainText from '../PlainText.svelte';
  import {
    approvalKindLabel,
    approvalNeedsPasskey,
    decisionLabel,
    domainLabel,
  } from './format';
  import type { ApprovalReceipt, TaskItem } from './types';

  interface Props {
    cards: TaskItem[];
    busy?: boolean;
    lastReceipt?: ApprovalReceipt | null;
    lastReceiptTitle?: string | null;
    onApprove: (card: TaskItem, note?: string) => Promise<void>;
    onDefer: (card: TaskItem, note?: string) => Promise<void>;
    onReject: (card: TaskItem, note?: string) => Promise<void>;
    onRequestEdit?: (card: TaskItem, note: string) => Promise<void>;
  }
  let {
    cards,
    busy = false,
    lastReceipt = null,
    lastReceiptTitle = null,
    onApprove,
    onDefer,
    onReject,
    onRequestEdit,
  }: Props = $props();

  const SWIPE_THRESHOLD_PX = 100;
  const NOTE_MAX = 500;

  let note = $state('');
  let showNote = $state(false);
  let error = $state<string | null>(null);
  let acting = $state<'approve' | 'defer' | 'reject' | 'edit' | null>(null);

  // Pointer drag state (not reactive except for the visual offset).
  let dragStart: { x: number; y: number; pointerId: number } | null = null;
  let dragAxis: 'x' | 'y' | null = null;
  let dx = $state(0);
  let dragging = $state(false);

  const top = $derived<TaskItem | null>(cards[0] ?? null);
  const remaining = $derived(cards.length);
  const disabled = $derived(busy || acting !== null);
  const passkeyApprove = $derived(top ? approvalNeedsPasskey(top.approvalKind) : false);
  const options = $derived(
    top?.approvalKind === 'ledgerChoice' && top.contextBundle.options
      ? Object.entries(top.contextBundle.options)
      : [],
  );
  const swipeHint = $derived(
    dx >= SWIPE_THRESHOLD_PX * 0.4 ? 'approve' : dx <= -SWIPE_THRESHOLD_PX * 0.4 ? 'defer' : null,
  );

  function resetCardState() {
    note = '';
    showNote = false;
    dx = 0;
  }

  async function act(kind: 'approve' | 'defer' | 'reject' | 'edit') {
    const card = top;
    if (!card || disabled) return;
    error = null;
    const trimmed = note.trim();
    if (kind === 'edit' && !trimmed) {
      showNote = true;
      error = 'Add a note describing the edits you want.';
      return;
    }
    acting = kind;
    try {
      if (kind === 'approve') await onApprove(card, trimmed || undefined);
      else if (kind === 'defer') await onDefer(card, trimmed || undefined);
      else if (kind === 'reject') await onReject(card, trimmed || undefined);
      else if (onRequestEdit) await onRequestEdit(card, trimmed);
      resetCardState();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      dx = 0;
    } finally {
      acting = null;
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (disabled || !top) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as Element | null;
    if (target?.closest('button, a, input, textarea, select, summary, label')) return;
    dragStart = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    dragAxis = null;
  }

  function onPointerMove(e: PointerEvent) {
    if (!dragStart || e.pointerId !== dragStart.pointerId) return;
    const mx = e.clientX - dragStart.x;
    const my = e.clientY - dragStart.y;
    if (dragAxis === null) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      dragAxis = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
      if (dragAxis === 'x') {
        dragging = true;
        const el = e.currentTarget as Element | null;
        try {
          el?.setPointerCapture(e.pointerId);
        } catch {
          // pointer may already be released
        }
      }
    }
    if (dragAxis === 'x') dx = mx;
  }

  function endDrag(commit: boolean) {
    const finalDx = dx;
    dragStart = null;
    dragAxis = null;
    dragging = false;
    dx = 0;
    if (!commit) return;
    if (finalDx >= SWIPE_THRESHOLD_PX) void act('approve');
    else if (finalDx <= -SWIPE_THRESHOLD_PX) void act('defer');
  }

  function onPointerUp(e: PointerEvent) {
    if (!dragStart || e.pointerId !== dragStart.pointerId) return;
    endDrag(dragAxis === 'x');
  }

  function onPointerCancel(e: PointerEvent) {
    if (!dragStart || e.pointerId !== dragStart.pointerId) return;
    endDrag(false);
  }
</script>

<section class="sd-deck" data-testid="approval-swipe-deck" aria-label="Approval swipe deck">
  <div class="sd-safety" role="note" data-testid="swipe-safety-banner">
    <strong>Human approval required before external send or deploy.</strong>
    Approving stages execution only — nothing auto-sends.
  </div>

  {#if lastReceipt}
    <div class="sd-receipt" role="status" aria-live="polite" data-testid="swipe-receipt">
      <span class="sd-receipt-decision">{decisionLabel(lastReceipt.decision)}</span>
      <span class="sd-receipt-title"><PlainText text={lastReceiptTitle ?? lastReceipt.taskId} /></span>
      <code class="sd-receipt-phase">{lastReceipt.phase}</code>
      <span class="sd-receipt-send">
        {lastReceipt.externalSendPerformed ? 'Desk reported an external send' : 'Nothing was sent'}
      </span>
    </div>
  {/if}

  {#if top}
    <div class="sd-count" aria-live="polite">
      {remaining === 1 ? '1 card waiting' : `${remaining} cards waiting`}
      <span class="sd-hint">Swipe right to approve · left to defer</span>
    </div>

    <div class="sd-stage">
      <article
        class="sd-card"
        class:dragging
        class:hint-approve={swipeHint === 'approve'}
        class:hint-defer={swipeHint === 'defer'}
        style:transform={dx !== 0 ? `translateX(${dx}px) rotate(${dx / 40}deg)` : undefined}
        data-testid="swipe-card"
        data-task-id={top.id}
        aria-label="Approval card"
        onpointerdown={onPointerDown}
        onpointermove={onPointerMove}
        onpointerup={onPointerUp}
        onpointercancel={onPointerCancel}
      >
        {#if swipeHint}
          <div class="sd-swipe-label {swipeHint}" aria-hidden="true">
            {swipeHint === 'approve' ? 'Approve →' : '← Defer'}
          </div>
        {/if}

        <div class="tb-badges">
          <span class="tb-badge tier {top.privacyTier.toLowerCase()}" data-testid="swipe-privacy">
            {top.privacyTier}
          </span>
          {#if top.approvalKind}
            <span class="tb-badge kind" data-testid="swipe-kind">{approvalKindLabel(top.approvalKind)}</span>
          {/if}
          {#if top.priority}
            <span class="tb-badge prio {top.priority.toLowerCase()}">{top.priority}</span>
          {/if}
          <span class="tb-badge domain {top.domain}">{domainLabel(top.domain)}</span>
        </div>

        <h2 class="sd-title"><PlainText text={top.title} /></h2>

        {#if top.repo}
          <div class="sd-meta">Repo: <PlainText text={top.repo} /></div>
        {/if}

        {#if top.contextBundle.summary}
          <p class="sd-summary"><PlainText text={top.contextBundle.summary} /></p>
        {/if}

        {#if top.contextBundle.notes}
          <div class="sd-notes">
            <div class="rc-label">Notes</div>
            <PlainText text={top.contextBundle.notes} />
          </div>
        {/if}

        {#if top.contextBundle.gates.length > 0}
          <div class="sd-meta">Gates: {top.contextBundle.gates.join(', ')}</div>
        {/if}

        {#if options.length > 0}
          <div class="sd-options" data-testid="swipe-options">
            <div class="rc-label">Options</div>
            {#each options as [key, label] (key)}
              <div class="sd-option" class:default={key === top.contextBundle.defaultChoice}>
                <span class="sd-option-key">{key}</span>
                <span class="sd-option-label"><PlainText text={label} /></span>
                {#if key === top.contextBundle.defaultChoice}<span class="rc-pill">default</span>{/if}
              </div>
            {/each}
            {#if top.contextBundle.defaultChoice}
              <p class="rc-note">
                Approve accepts the default ({top.contextBundle.defaultChoice}). To choose differently, add a note and
                request edits.
              </p>
            {/if}
          </div>
        {/if}

        {#if top.contextBundle.redacted}
          <p class="rc-note">Some context stayed on the desk for privacy.</p>
        {/if}

        {#if passkeyApprove}
          <p class="sd-passkey-note">Approving this card asks for your passkey.</p>
        {/if}
      </article>
    </div>

    {#if showNote}
      <label class="rc-field sd-note-field">
        <span class="rc-label">Note to the desk (plain text, optional for approve / defer / reject)</span>
        <textarea
          class="rc-input"
          rows="3"
          maxlength={NOTE_MAX}
          placeholder="e.g. tighten the subject line"
          data-testid="swipe-note"
          bind:value={note}
          disabled={disabled}
        ></textarea>
      </label>
    {/if}

    <div class="sd-actions">
      <button
        type="button"
        class="rc-btn danger sd-btn"
        data-testid="swipe-reject-btn"
        disabled={disabled}
        onclick={() => act('reject')}
      >
        {acting === 'reject' ? 'Rejecting…' : 'Reject'}
      </button>
      <button
        type="button"
        class="rc-btn sd-btn"
        data-testid="swipe-defer-btn"
        disabled={disabled}
        onclick={() => act('defer')}
      >
        {acting === 'defer' ? 'Deferring…' : 'Defer'}
      </button>
      <button
        type="button"
        class="rc-btn primary sd-btn"
        data-testid="swipe-approve-btn"
        disabled={disabled}
        onclick={() => act('approve')}
      >
        {acting === 'approve' ? 'Approving…' : passkeyApprove ? 'Approve (passkey)' : 'Approve'}
      </button>
    </div>

    <div class="sd-secondary">
      {#if showNote}
        {#if onRequestEdit}
          <button
            type="button"
            class="rc-btn ghost sd-btn"
            data-testid="swipe-edit-btn"
            disabled={disabled || !note.trim()}
            onclick={() => act('edit')}
          >
            {acting === 'edit' ? 'Sending…' : 'Request edits'}
          </button>
        {/if}
        <button
          type="button"
          class="rc-btn ghost sd-btn"
          disabled={disabled}
          onclick={() => {
            showNote = false;
            note = '';
          }}
        >
          Discard note
        </button>
      {:else}
        <button
          type="button"
          class="rc-btn ghost sd-btn"
          data-testid="swipe-note-btn"
          disabled={disabled}
          onclick={() => (showNote = true)}
        >
          Add note / request edits
        </button>
      {/if}
    </div>

    {#if error}
      <p class="rc-error" role="alert" data-testid="swipe-error">{error}</p>
    {/if}
  {:else}
    <div class="sd-empty" data-testid="swipe-empty">
      <div class="sd-empty-title">All caught up</div>
      <p class="rc-muted">No approvals are waiting. New drafts and decisions appear here as the desk stages them.</p>
    </div>
  {/if}
</section>
