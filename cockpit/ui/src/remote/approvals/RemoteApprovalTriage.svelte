<script lang="ts">
  // Remote Control PWA External Approval Triage (A3; provisional ADR 0017).
  // Security invariants:
  //   - All untrusted strings render via PlainText.svelte.
  //   - Screenshot zoom renders strictly inline data:image/(png|jpeg|webp);base64, previews.
  //   - Every single-card or batch decision triggers an action-bound WebAuthn re-check in parent.
  //   - Cards with promptInjectionFlags or active killSwitchLevel cannot be approved.
  import PlainText from '../PlainText.svelte';
  import type {
    ExternalApprovalDecisionKind,
    ExternalApprovalsSnapshot,
    PendingExternalApprovalCard,
    SealedApprovalReceipt,
  } from '../types';

  interface Props {
    snapshot: ExternalApprovalsSnapshot | null;
    busy?: boolean;
    onDecide: (
      card: PendingExternalApprovalCard,
      decision: ExternalApprovalDecisionKind,
      note?: string,
    ) => Promise<SealedApprovalReceipt>;
    onBatchDecide: (
      sourceId: string,
      cardIds: string[],
      contentHashes: string[],
      decision: ExternalApprovalDecisionKind,
      note?: string,
    ) => Promise<SealedApprovalReceipt[]>;
    onRefresh?: () => Promise<void>;
  }

  let { snapshot, busy = false, onDecide, onBatchDecide, onRefresh }: Props = $props();

  const MAX_BATCH_SIZE = 64;

  // Bind each selection to the card's reviewed contentHash so a refresh that changes a card's
  // contents automatically invalidates its selection until the owner re-reviews and re-selects it.
  let selectedHashes = $state<Record<string, string>>({});
  let note = $state('');
  let error = $state<string | null>(null);
  let lastReceipt = $state<SealedApprovalReceipt | null>(null);
  let acting = $state(false);
  let zoomPreview = $state<{ src: string; title: string } | null>(null);

  const cards = $derived(snapshot?.cards ?? []);
  // Keep deferred cards visible for revisit; only terminal approve/reject receipts leave the queue.
  const pendingCards = $derived(
    cards.filter(c => !c.sealedReceipt || c.sealedReceipt.decision === 'defer'),
  );
  const killSwitchLevel = $derived(snapshot?.killSwitchLevel ?? 0);
  const chainValid = $derived(snapshot ? snapshot.chainValid : true);

  function cardKey(card: { sourceId: string; id: string }): string {
    return `${card.sourceId}\0${card.id}`;
  }

  function safeInlineDataUri(src: string | null | undefined): string | null {
    if (!src) return null;
    const trimmed = src.trim();
    if (
      (trimmed.startsWith('data:image/png;base64,') ||
        trimmed.startsWith('data:image/jpeg;base64,') ||
        trimmed.startsWith('data:image/webp;base64,')) &&
      trimmed.length <= 48 * 1024 &&
      !/\s/.test(trimmed)
    ) {
      return trimmed;
    }
    return null;
  }

  function isBlockedForApprove(card: PendingExternalApprovalCard): string | null {
    if (card.promptInjectionFlags.length > 0) {
      return `Blocked by prompt injection flags: ${card.promptInjectionFlags.join(', ')}`;
    }
    if (killSwitchLevel !== 0 || card.killSwitchLevel !== 0) {
      return `Approvals paused (Kill switch L${Math.max(killSwitchLevel, card.killSwitchLevel)})`;
    }
    return null;
  }

  // Permanently prune selections whose card disappeared or changed contentHash on refresh so an
  // A -> B -> A revert can never silently resurrect an invalidated selection.
  $effect(() => {
    const liveHashes = new Map(pendingCards.map(c => [cardKey(c), c.contentHash ?? '']));
    let dirty = false;
    for (const [key, hash] of Object.entries(selectedHashes)) {
      if (!liveHashes.has(key) || liveHashes.get(key) !== hash) {
        dirty = true;
        break;
      }
    }
    if (dirty) {
      const next: Record<string, string> = {};
      for (const [key, hash] of Object.entries(selectedHashes)) {
        if (liveHashes.get(key) === hash) next[key] = hash;
      }
      selectedHashes = next;
    }
  });

  function isCardSelected(card: PendingExternalApprovalCard): boolean {
    const key = cardKey(card);
    return (
      Object.prototype.hasOwnProperty.call(selectedHashes, key) &&
      selectedHashes[key] === (card.contentHash ?? '')
    );
  }

  function toggleSelect(card: PendingExternalApprovalCard) {
    const key = cardKey(card);
    if (isCardSelected(card)) {
      const next = { ...selectedHashes };
      delete next[key];
      selectedHashes = next;
    } else {
      selectedHashes = { ...selectedHashes, [key]: card.contentHash ?? '' };
    }
  }

  const selectedPending = $derived(pendingCards.filter(c => isCardSelected(c)));
  const selectedSourceId = $derived(selectedPending[0]?.sourceId ?? null);
  const singleSourceSelected = $derived(
    selectedPending.length >= 2 &&
      selectedPending.every(c => c.sourceId === selectedSourceId),
  );
  const batchWithinLimit = $derived(selectedPending.length <= MAX_BATCH_SIZE);
  const canBatchApprove = $derived(
    chainValid &&
      singleSourceSelected &&
      batchWithinLimit &&
      selectedPending.every(c => !isBlockedForApprove(c)),
  );
  const canBatchReject = $derived(singleSourceSelected && batchWithinLimit);

  async function decideOne(card: PendingExternalApprovalCard, decision: ExternalApprovalDecisionKind) {
    if (busy || acting) return;
    error = null;
    acting = true;
    try {
      const receipt = await onDecide(card, decision, note.trim() || undefined);
      lastReceipt = receipt;
      note = '';
      const key = cardKey(card);
      if (Object.prototype.hasOwnProperty.call(selectedHashes, key)) {
        const next = { ...selectedHashes };
        delete next[key];
        selectedHashes = next;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      acting = false;
    }
  }

  async function decideBatch(decision: ExternalApprovalDecisionKind) {
    if (busy || acting || !singleSourceSelected || !batchWithinLimit || !selectedSourceId) return;
    error = null;
    acting = true;
    try {
      const submitted = selectedPending.slice();
      const ids = submitted.map(c => c.id);
      const hashes = submitted.map(c => selectedHashes[cardKey(c)] ?? '');
      const receipts = await onBatchDecide(
        selectedSourceId,
        ids,
        hashes,
        decision,
        note.trim() || undefined,
      );
      lastReceipt = receipts[receipts.length - 1] ?? null;
      const next = { ...selectedHashes };
      for (const c of submitted) delete next[cardKey(c)];
      selectedHashes = next;
      note = '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      acting = false;
    }
  }
</script>

<section class="ext-triage" data-testid="remote-approval-triage" aria-label="External approval triage">
  <header class="ext-header">
    <div>
      <h2>External Approvals</h2>
      <span class="ext-meta" role="status">
        {pendingCards.length} pending · Kill switch L{killSwitchLevel}
      </span>
    </div>
    {#if onRefresh}
      <button type="button" class="ext-btn" disabled={busy || acting} onclick={() => onRefresh?.()}>
        Refresh
      </button>
    {/if}
  </header>

  <div class="ext-banner" role="note">
    Passkey confirmation required on every external decision. Decisions write HMAC-sealed local receipts only.
  </div>

  {#if snapshot && !snapshot.chainValid}
    <div class="ext-error" role="alert">
      Approval receipt chain failed verification on desk. Approving is blocked until inspected.
    </div>
  {/if}

  {#if snapshot?.truncated}
    <div class="ext-banner" role="status" data-testid="ext-truncated-notice">
      Showing {snapshot.cards.length} of {snapshot.totalCards ?? snapshot.cards.length} pending cards to stay under the 64 KiB frame limit. Decide visible cards and tap Refresh to load the rest.
    </div>
  {/if}

  {#if error}
    <div class="ext-error" role="alert" data-testid="ext-triage-error">{error}</div>
  {/if}

  {#if lastReceipt}
    <div class="ext-receipt" role="status" data-testid="ext-triage-receipt">
      Sealed <strong>{lastReceipt.decision}</strong> for <code>{lastReceipt.cardId}</code>
      (<code>{lastReceipt.receiptId}</code> · nothing sent externally)
    </div>
  {/if}

  {#if selectedPending.length >= 2}
    <div class="ext-batch-bar" data-testid="ext-batch-bar">
      <span>{selectedPending.length} selected</span>
      {#if !singleSourceSelected}
        <span class="ext-meta" role="note">Select cards from one source for batch actions</span>
      {:else if !batchWithinLimit}
        <span class="ext-meta" role="note" data-testid="ext-batch-limit-notice">Max {MAX_BATCH_SIZE} cards per batch ({selectedPending.length} selected)</span>
      {/if}
      <button
        type="button"
        class="ext-btn primary"
        disabled={busy || acting || !canBatchApprove}
        onclick={() => decideBatch('approve')}
      >
        Batch approve ({selectedPending.length})
      </button>
      <button
        type="button"
        class="ext-btn"
        disabled={busy || acting || !canBatchReject}
        onclick={() => decideBatch('reject')}
      >
        Batch reject
      </button>
    </div>
  {/if}

  <label class="ext-note">
    <span>Optional note (max 500 chars)</span>
    <input
      type="text"
      maxlength={500}
      bind:value={note}
      placeholder="Note recorded in sealed receipt"
      disabled={busy || acting}
    />
  </label>

  {#if pendingCards.length === 0}
    <p class="ext-empty" data-testid="ext-triage-empty">No pending external approval cards.</p>
  {:else}
    <div class="ext-list">
      {#each pendingCards as card (card.sourceId + ':' + card.id)}
        {@const blocked = isBlockedForApprove(card)}
        {@const previewSrc = safeInlineDataUri(card.screenshotPath)}
        {@const deferred = card.sealedReceipt?.decision === 'defer'}
        <article class="ext-card" data-testid="ext-triage-card" data-source-id={card.sourceId} data-card-id={card.id}>
          <div class="ext-card-top">
            <label class="ext-check">
              <input
                type="checkbox"
                checked={isCardSelected(card)}
                onchange={() => toggleSelect(card)}
                disabled={busy || acting}
              />
              <span class="ext-pill">{card.priority}</span>
            </label>
            <span class="ext-source" data-testid="ext-card-source"><PlainText text={card.sourceName || card.sourceId} /></span>
            {#if deferred}
              <span class="ext-pill" data-testid="ext-deferred-badge">Deferred</span>
            {/if}
            <span class="ext-kind"><PlainText text={card.kind.replaceAll('_', ' ')} /></span>
            <span class="ext-spend">Est. ${card.estimatedSpendUsd.toFixed(2)}</span>
          </div>

          <h3><PlainText text={card.title} /></h3>
          {#if card.summary}
            <p class="ext-summary"><PlainText text={card.summary} /></p>
          {/if}

          {#if card.childIds.length > 0}
            <div class="ext-children">{card.childIds.length} child items in batch</div>
          {/if}

          {#if card.dryRunSummary}
            <pre class="ext-dryrun"><PlainText text={card.dryRunSummary} /></pre>
          {/if}

          {#if previewSrc}
            <button
              type="button"
              class="ext-preview-btn"
              aria-label="Zoom screenshot"
              onclick={() => (zoomPreview = { src: previewSrc, title: card.title })}
            >
              <img src={previewSrc} alt={card.title} />
              <span>Tap to zoom screenshot</span>
            </button>
          {/if}

          {#if blocked}
            <p class="ext-warning" role="alert"><PlainText text={blocked} /></p>
          {/if}

          <div class="ext-actions">
            <button
              type="button"
              class="ext-btn primary"
              disabled={busy || acting || Boolean(blocked) || Boolean(snapshot && !snapshot.chainValid)}
              onclick={() => decideOne(card, 'approve')}
            >
              Approve
            </button>
            <button
              type="button"
              class="ext-btn"
              disabled={busy || acting}
              onclick={() => decideOne(card, 'defer')}
            >
              Defer
            </button>
            <button
              type="button"
              class="ext-btn danger"
              disabled={busy || acting}
              onclick={() => decideOne(card, 'reject')}
            >
              Reject
            </button>
          </div>
        </article>
      {/each}
    </div>
  {/if}
</section>

{#if zoomPreview}
  <div class="ext-lightbox" role="dialog" aria-modal="true" aria-label="Screenshot zoom" data-testid="ext-zoom-lightbox">
    <div class="ext-lightbox-inner">
      <div class="ext-lightbox-head">
        <strong><PlainText text={zoomPreview.title} /></strong>
        <button type="button" class="ext-btn" onclick={() => (zoomPreview = null)}>Close</button>
      </div>
      <img src={zoomPreview.src} alt={zoomPreview.title} />
    </div>
  </div>
{/if}

<style>
  .ext-triage { display: grid; gap: 12px; }
  .ext-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .ext-header h2 { margin: 0; font-size: 1rem; }
  .ext-meta { font-size: 0.8rem; opacity: 0.75; }
  .ext-banner { padding: 10px 12px; border-radius: 10px; background: rgba(173, 163, 255, 0.12); font-size: 0.82rem; }
  .ext-error { padding: 10px 12px; border-radius: 10px; background: rgba(255, 107, 107, 0.16); color: #ffb3b3; font-size: 0.85rem; }
  .ext-receipt { padding: 10px 12px; border-radius: 10px; background: rgba(102, 217, 166, 0.16); font-size: 0.85rem; }
  .ext-batch-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 8px 10px; border-radius: 10px; background: rgba(255, 255, 255, 0.06); }
  .ext-note { display: grid; gap: 4px; font-size: 0.8rem; }
  .ext-note input { padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(0, 0, 0, 0.2); color: inherit; }
  .ext-list { display: grid; gap: 12px; }
  .ext-card { display: grid; gap: 8px; padding: 12px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(255, 255, 255, 0.04); }
  .ext-card-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.8rem; }
  .ext-check { display: inline-flex; align-items: center; gap: 6px; }
  .ext-pill { padding: 2px 6px; border-radius: 999px; background: rgba(173, 163, 255, 0.2); font-weight: 600; }
  .ext-spend { margin-left: auto; font-variant-numeric: tabular-nums; }
  .ext-card h3 { margin: 0; font-size: 0.96rem; }
  .ext-summary, .ext-empty { margin: 0; font-size: 0.85rem; opacity: 0.85; }
  .ext-dryrun { margin: 0; padding: 8px; border-radius: 8px; background: rgba(0, 0, 0, 0.28); font-size: 0.78rem; white-space: pre-wrap; overflow-x: auto; }
  .ext-preview-btn { display: grid; gap: 4px; padding: 6px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.15); background: transparent; color: inherit; cursor: zoom-in; }
  .ext-preview-btn img { max-height: 140px; max-width: 100%; object-fit: contain; border-radius: 6px; }
  .ext-warning { margin: 0; color: #ff9c9c; font-size: 0.82rem; }
  .ext-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .ext-btn { min-height: 44px; padding: 8px 14px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(255, 255, 255, 0.08); color: inherit; font-weight: 600; cursor: pointer; }
  .ext-btn.primary { background: #5344c4; border-color: #ada3ff; color: #fff; }
  .ext-btn.danger { border-color: rgba(255, 107, 107, 0.45); }
  .ext-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .ext-lightbox { position: fixed; inset: 0; z-index: 60; background: rgba(0, 0, 0, 0.85); display: grid; place-items: center; padding: 16px; }
  .ext-lightbox-inner { max-width: 96vw; max-height: 92vh; display: grid; gap: 10px; background: #14141d; padding: 14px; border-radius: 12px; }
  .ext-lightbox-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .ext-lightbox img { max-width: 90vw; max-height: 78vh; object-fit: contain; }
</style>
