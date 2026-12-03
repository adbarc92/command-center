<script lang="ts">
  // A handoff brief, read-only, with Pick up as its main action. What it says is untrusted: it is shown
  // as Markdown the way a transcript is.
  import { claimWords, handoffAgeMs, handoffGoal } from './handoffs';
  import { displayText, relativeTime } from './format';
  import MarkdownBlock from './MarkdownBlock.svelte';
  import Modal from './Modal.svelte';
  import type { SessionsStore } from './store.svelte';
  import type { Handoff } from './types';

  interface Props {
    store: SessionsStore;
    handoff: Handoff;
    /** The brief's text, null while it is being read. */
    text: string | null;
    /** Why it could not be read or picked up. */
    error: string | null;
    busy: boolean;
    onpickup: () => void;
    onclose: () => void;
  }
  let { store, handoff: h, text, error, busy, onpickup, onclose }: Props = $props();

  const active = $derived(h.status === 'active');
  const claim = $derived(active ? claimWords(h.claimedBy ? store.claimantOf(h.claimedBy) : 'gone') : '');
  const now = (_el: Element, callback: () => void) => {
    callback();
    return () => {};
  };
  const inPlace = (_el: Element, change: () => void) => change();
</script>

<Modal title={displayText(handoffGoal(h))} wide {onclose}>
  <p class="meta" data-testid="handoff-meta">
    <span>{store.nameOfFolder(h.folder)}</span>
    {#if h.branch}<span class="mono">{displayText(h.branch)}</span>{/if}
    <span>{relativeTime(handoffAgeMs(h), store.now)}</span>
    {#if active}<span class="claim">{claim}</span>{/if}
  </p>
  <div class="brief" data-testid="handoff-text" aria-busy={text === null && !error}>
    {#if text !== null}
      <MarkdownBlock {text} whenNear={now} keepPlace={inPlace} />
    {:else if !error}
      <p class="quiet">Reading the brief…</p>
    {/if}
  </div>
  {#if !store.pickUpTells}
    <p class="quiet note" data-testid="handoff-untold">
      Your default profile isn't Claude Code, so Pick up opens it in this folder without telling it about this
      brief. You can point it at {displayText(h.file)} yourself.
    </p>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="row end">
    <button type="button" class="ui-btn ghost" onclick={onclose}>Close</button>
    <button type="button" class="ui-btn primary" data-autofocus disabled={busy} onclick={onpickup}>
      {active ? 'Pick up anyway' : 'Pick up'}
    </button>
  </div>
</Modal>

<style>
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-3);
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .claim {
    color: var(--fg);
  }
  .brief {
    max-height: 55vh;
    overflow: auto;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-0);
  }
  .quiet {
    margin: 0;
    color: var(--fg-muted);
  }
  .note {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-sm);
  }
  .error {
    margin: var(--sp-2) 0 0;
    color: var(--st-error);
  }
  .row {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-4);
  }
  .end {
    justify-content: flex-end;
  }
</style>
