<script lang="ts">
  // Phone permission card: Vantage's own labels, verbatim command box, Allow once (passkey
  // re-check), Deny (optional plain-text note; hidden on keyed sessions). Never offers "Always
  // allow" or "Allow for this session". Never builds SDK PermissionResult.
  import { formatInputVerbatim, needsRecheckForText, validatePlainReply } from '../plain-text';
  import type { PendingCard, PermissionMode } from '../types';

  interface Props {
    card: PendingCard;
    mode: PermissionMode;
    keyed: boolean;
    busy?: boolean;
    onAllowOnce: () => Promise<void>;
    onDeny: (note?: string) => Promise<void>;
  }
  let { card, mode, keyed, busy = false, onAllowOnce, onDeny }: Props = $props();

  let note = $state('');
  let showNote = $state(false);
  let error = $state<string | null>(null);

  const verbatim = $derived(formatInputVerbatim(card.input));
  const deskOnlyAllow = $derived(keyed || Boolean(card.defaultToNo));
  const noteNeedsRecheck = $derived(needsRecheckForText(mode));

  async function handleAllow() {
    error = null;
    try {
      await onAllowOnce();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleDeny() {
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
      await onDeny(trimmed || undefined);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="rc-card" role="group" aria-label="Permission request" data-testid="phone-permission-card">
  <div class="rc-card-kicker">Agent asks to run</div>
  <div class="rc-card-title">{card.toolName ?? 'Tool'}</div>
  {#if card.title}
    <p class="rc-card-sub">{card.title}</p>
  {/if}
  {#if card.reason}
    <p class="rc-card-sub">{card.reason}</p>
  {/if}
  {#if card.blockedPath}
    <p class="rc-card-sub">Path: {card.blockedPath}</p>
  {/if}
  {#if verbatim}
    <pre class="rc-verbatim" data-testid="permission-verbatim">{verbatim}</pre>
  {/if}

  {#if card.answeredElsewhere}
    <p class="rc-note" role="status">Answered elsewhere</p>
  {:else}
    {#if deskOnlyAllow}
      <p class="rc-note" data-testid="desk-only-allow">
        {keyed ? 'Keyed session: approving is at your desk.' : 'Answer at your desk to approve this request.'}
      </p>
    {/if}

    {#if !keyed && showNote}
      <label class="rc-field">
        <span class="rc-label">
          Denial note (plain text{noteNeedsRecheck ? ' · passkey required' : ''})
        </span>
        <textarea
          class="rc-input"
          rows="2"
          placeholder="Optional note to the agent…"
          bind:value={note}
          disabled={busy}
        ></textarea>
      </label>
    {/if}

    <div class="rc-actions">
      {#if !deskOnlyAllow}
        <button
          type="button"
          class="rc-btn primary"
          data-testid="phone-allow-once"
          disabled={busy}
          onclick={handleAllow}
        >
          Allow once (passkey)
        </button>
      {/if}
      <button
        type="button"
        class="rc-btn danger"
        data-testid="phone-deny"
        disabled={busy}
        onclick={handleDeny}
      >
        {note.trim() && noteNeedsRecheck ? 'Deny with note (passkey)' : 'Deny'}
      </button>
      {#if !keyed && !showNote}
        <button type="button" class="rc-btn ghost" disabled={busy} onclick={() => (showNote = true)}>
          Add note
        </button>
      {/if}
    </div>
  {/if}

  {#if error}
    <p class="rc-error" role="alert">{error}</p>
  {/if}
</div>
