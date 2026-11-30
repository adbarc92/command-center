<script lang="ts" module>
  import type { CreateReq } from './api';
  import type { Unit } from './fleet';

  /**
   * What the host overlay is currently asking the human to decide. Exactly one modal is
   * ever open at a time; `App.svelte` derives this from host-owned fleet state:
   *  - `oracle`  — a unit entered `awaiting_oracle_approval`; show the frozen test set and
   *                approve/reject (wired to `fleet.cmd(id, 'approve_oracle'|'reject_oracle')`).
   *  - `launch`  — a real-mode launch was staged (`fleet.pendingLaunch`); confirm/cancel.
   */
  export type ApprovalRequest =
    | { kind: 'oracle'; unit: Unit }
    | { kind: 'launch'; req: CreateReq };
</script>

<script lang="ts">
  import { tick } from 'svelte';

  interface Props {
    /** The decision to surface, or null when no modal should show. */
    request: ApprovalRequest | null;
    /** Approve the tests (oracle) / start the real unit (launch). */
    onapprove: () => void;
    /** Reject the tests (oracle) / cancel (launch). */
    onreject: () => void;
  }

  let { request, onapprove, onreject }: Props = $props();

  // The modal's own focus anchor. When a request opens we pull focus here so keystrokes
  // land on the host overlay, not on whatever was focused in the content beneath. The
  // content subtree is additionally made `inert` by App.svelte, which removes it from
  // focus/hit-testing entirely (a backdrop + z-index alone does NOT stop a focused
  // element underneath from receiving keys).
  let dialogEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    if (request && dialogEl) {
      // Defer until the node is in the DOM, then steal focus to the dialog.
      void tick().then(() => dialogEl?.focus());
    }
  });

  // ESC rejects/cancels; Enter approves/confirms. Keeps the host fully in control while open.
  // Enter on a focused button is left to that button: without this, tabbing to "Reject
  // tests" and pressing Enter would approve.
  function onkeydown(e: KeyboardEvent) {
    if (!request) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onreject();
    } else if (e.key === 'Enter') {
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      onapprove();
    }
  }
</script>

{#if request}
  <!-- z-index above all content. The backdrop is the visual layer; the real input block
       is App.svelte marking the content subtree `inert`. -->
  <div
    class="overlay"
    data-testid="approval-overlay"
    role="presentation"
    onkeydown={onkeydown}
  >
    <div class="backdrop" data-testid="approval-backdrop"></div>

    <div
      class="modal"
      bind:this={dialogEl}
      tabindex="-1"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="approval-title"
      aria-describedby="approval-note"
      data-testid="approval-modal"
    >
      {#if request.kind === 'oracle'}
        <h2 id="approval-title">Approve the tests for this unit?</h2>
        <div class="meta">
          <span class="mono">{request.unit.id}</span>
          <span class="ui-badge" title="Autonomy tier">{request.unit.tier}</span>
        </div>
        <p class="task">{request.unit.task}</p>

        <div class="block">
          <div class="block-h">
            Frozen test set
            <span class="ui-subtle ui-num">
              {request.unit.oracleFiles.length} {request.unit.oracleFiles.length === 1 ? 'file' : 'files'}
            </span>
          </div>
          {#if request.unit.oracleFiles.length}
            <ul class="files mono" data-testid="approval-files">
              {#each request.unit.oracleFiles as f}<li>{f}</li>{/each}
            </ul>
          {:else}
            <div class="files none">The unit reported no test files.</div>
          {/if}
        </div>

        <p class="note" id="approval-note">
          Approving freezes these tests as the spec the unit must satisfy. Only you can approve
          them; a plugin cannot.
        </p>

        <div class="acts">
          <span class="keys"><span class="ui-kbd">Enter</span> approves <span class="ui-kbd">Esc</span> rejects</span>
          <button type="button" class="ui-btn" data-testid="approval-reject" onclick={onreject}>Reject tests</button>
          <button type="button" class="ui-btn primary" data-testid="approval-approve" onclick={onapprove}>Approve tests</button>
        </div>
      {:else}
        <h2 id="approval-title">Start a real unit?</h2>
        <p class="task">{request.req.task}</p>

        <dl class="ui-kv params">
          <dt>Mode</dt>
          <dd>Real</dd>
          <dt>Autonomy tier</dt>
          <dd>{request.req.tier.toUpperCase()}</dd>
          <dt>Review rounds</dt>
          <dd class="ui-num">{request.req.min_review_rounds}</dd>
        </dl>

        <p class="note" id="approval-note">
          A real unit spends real money and needs ANTHROPIC_API_KEY and Docker. Starting it
          creates a live unit.
        </p>

        <div class="acts">
          <span class="keys"><span class="ui-kbd">Enter</span> starts <span class="ui-kbd">Esc</span> cancels</span>
          <button type="button" class="ui-btn" data-testid="approval-reject" onclick={onreject}>Cancel</button>
          <button type="button" class="ui-btn primary" data-testid="approval-approve" onclick={onapprove}>Start real unit</button>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 1000; /* above all content */
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-5);
  }
  .backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
  }
  .modal {
    position: relative;
    width: min(480px, 100%);
    max-height: calc(100vh - 48px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-4);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow-pop);
  }
  /* Focus lands on the dialog itself when it opens; its border is the cue. */
  .modal:focus-visible {
    outline: none;
    border-color: var(--accent);
  }

  h2 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .task {
    margin: 0;
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }

  .block {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .block-h {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-muted);
  }
  .files {
    margin: 0;
    padding: var(--sp-2);
    list-style: none;
    max-height: 180px;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-0);
    font-size: var(--fs-sm);
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .files.none {
    color: var(--fg-subtle);
  }
  .params {
    padding: 0;
  }

  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }

  .acts {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
  }
  .keys {
    margin-right: auto;
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .keys .ui-kbd + .ui-kbd,
  .keys .ui-kbd:not(:first-child) {
    margin-left: var(--sp-2);
  }
</style>
