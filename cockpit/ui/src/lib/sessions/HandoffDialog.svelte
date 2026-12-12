<script lang="ts">
  // A handoff brief, read-only, with Pick up as its main action. What it says is untrusted: it is shown
  // as Markdown the way a transcript is, and its links are followed the same way: a file opens in the
  // editor, anything else outside the app. A click on one never navigates the app window.
  import { untrack } from 'svelte';
  import { claimWords, handoffAgeMs, handoffGoal, normalizePriority, supportsPromptPickup } from './handoffs';
  import { displayText, relativeTime } from './format';
  import { followLink } from './link-click';
  import MarkdownBlock from './MarkdownBlock.svelte';
  import Modal from './Modal.svelte';
  import type { SessionsStore } from './store.svelte';
  import type { Handoff, HandoffPriority } from './types';

  interface Props {
    store: SessionsStore;
    handoff: Handoff;
    /** The brief's text, null while it is being read. */
    text: string | null;
    /** Why it could not be read or picked up. */
    error: string | null;
    busy: boolean;
    onpickup: (profileId?: string) => void;
    onpriority?: (priority: HandoffPriority | null) => void;
    ondismiss?: () => void;
    onclose: () => void;
  }
  let { store, handoff: h, text, error, busy, onpickup, onpriority, ondismiss, onclose }: Props = $props();

  let profileId = $state(untrack(() => store.profile(store.config.defaultProfileId)?.id ?? store.profiles[0]?.id ?? ''));
  const selectedProfile = $derived(store.profiles.find((p) => p.id === profileId) ?? store.profiles[0]);
  const tells = $derived(selectedProfile ? supportsPromptPickup(selectedProfile) : store.pickUpTells);
  const isSpinoff = $derived(h.kind === 'spinoff' || /(?:^|\/)spinoff-/i.test(h.file));
  const priority = $derived(normalizePriority(h.priority));
  const active = $derived(h.status === 'active');
  const claim = $derived(active ? claimWords(h.claimedBy ? store.claimantOf(h.claimedBy) : 'gone') : '');
  const now = (_el: Element, callback: () => void) => {
    callback();
    return () => {};
  };
  const inPlace = (_el: Element, change: () => void) => change();

  /** What following a link came to, when there is something to say. */
  let notice = $state<string | null>(null);
  async function onlinkclick(event: MouseEvent) {
    const said = await followLink(event, (file) => store.openFile(file, h.folder));
    if (said !== undefined) notice = said;
  }
</script>

<Modal title={displayText(handoffGoal(h))} wide {onclose}>
  <p class="meta" data-testid="handoff-meta">
    {#if priority}<span class="ui-badge" data-testid="handoff-priority-badge" data-priority={priority}>{priority}</span>{/if}
    {#if isSpinoff}<span class="ui-badge" data-testid="handoff-kind">Spinoff</span>{/if}
    {#if h.queue === 'overnight'}<span class="ui-badge" data-testid="handoff-queue">Overnight</span>{/if}
    <span>{store.nameOfFolder(h.folder)}</span>
    {#if h.branch}<span class="mono">{displayText(h.branch)}</span>{/if}
    <span>{relativeTime(handoffAgeMs(h), store.now)}</span>
    {#if active}<span class="claim">{claim}</span>{/if}
  </p>
  <!-- Its links take the keys themselves: a click on one comes here. It takes the focus to scroll. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
  <div
    class="brief"
    data-testid="handoff-text"
    role="region"
    aria-label="The brief"
    tabindex="0"
    aria-busy={text === null && !error}
    onclick={onlinkclick}
    onauxclick={onlinkclick}
  >
    {#if text !== null}
      <MarkdownBlock {text} whenNear={now} keepPlace={inPlace} />
    {:else if !error}
      <p class="quiet">Reading the brief…</p>
    {/if}
  </div>
  {#if notice}<p class="quiet note" role="status" data-testid="handoff-notice">{notice}</p>{/if}
  {#if onpriority}
    <div class="launch-row">
      <label class="ui-label" for="handoff-priority">Priority</label>
      <select
        id="handoff-priority"
        class="ui-select"
        data-testid="handoff-priority"
        value={priority ?? ''}
        disabled={busy}
        onchange={(e) => {
          const select = e.currentTarget as HTMLSelectElement;
          const chosen = normalizePriority(select.value);
          select.value = priority ?? '';
          onpriority(chosen);
        }}
      >
        <option value="">None</option>
        <option value="P0">P0 — Urgent</option>
        <option value="P1">P1 — High</option>
        <option value="P2">P2 — Medium</option>
        <option value="P3">P3 — Low</option>
      </select>
    </div>
  {/if}
  {#if store.profiles.length > 1}
    <div class="launch-row">
      <label class="ui-label" for="handoff-profile">Launch with</label>
      <select id="handoff-profile" class="ui-select" data-testid="handoff-profile" bind:value={profileId} disabled={busy}>
        {#each store.profiles as p (p.id)}
          <option value={p.id}>{displayText(p.label)}</option>
        {/each}
      </select>
    </div>
  {/if}
  {#if !tells}
    <p class="quiet note" data-testid="handoff-untold">
      This profile doesn't accept a handoff prompt automatically, so Pick up opens it in this folder without
      telling it about this brief. You can point it at {displayText(h.file)} yourself.
    </p>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="row end">
    {#if ondismiss}
      <button type="button" class="ui-btn ghost dismiss" data-testid="handoff-dismiss" disabled={busy} onclick={ondismiss}>
        Dismiss
      </button>
    {/if}
    <button type="button" class="ui-btn ghost" onclick={onclose}>Close</button>
    <button type="button" class="ui-btn primary" data-autofocus disabled={busy} onclick={() => onpickup(profileId || undefined)}>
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
  .meta [data-priority='P0'] {
    border-color: var(--st-error, var(--accent));
    color: var(--st-error, var(--accent));
    font-weight: 600;
  }
  .meta [data-priority='P1'] {
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
  .meta [data-priority='P2'] {
    border-color: var(--border-strong, var(--border));
    color: var(--fg);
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
  .dismiss {
    margin-right: auto;
  }
  .launch-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .launch-row select {
    max-width: 240px;
  }
</style>
