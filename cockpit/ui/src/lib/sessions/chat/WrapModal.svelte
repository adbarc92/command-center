<script lang="ts">
  // Wrap & Roll: closes out a session in its folder's repository. It updates docs/STATUS.md and the
  // work graph, and writes a handoff brief if the work is paused. "Preview" shows the same plan and
  // writes nothing. Nothing here commits or pushes.
  import { untrack } from 'svelte';
  import { Button, Modal } from '../../ui';
  import { displayText, errorText } from '../format';
  import type { HandoffPriority } from '../types';
  import { wrapAndRoll, type SessionFriction, type WrapResult } from './wrap';

  interface Props {
    /** The session's folder. */
    cwd: string;
    /** What was written after `/wrap`. */
    focus?: string;
    /** Kept on this computer with a real wrap; a preview keeps nothing. Null: nothing is known. */
    friction?: SessionFriction | null;
    onclose: () => void;
  }
  let { cwd, focus: initialFocus = '', friction = null, onclose }: Props = $props();

  let focus = $state(untrack(() => initialFocus));
  let done = $state('');
  let pr = $state('');
  let paused = $state(false);
  let pauseTitle = $state('');
  let priority = $state<HandoffPriority>('P2');
  let next = $state('');

  let busy = $state(false);
  let error = $state<string | null>(null);
  let result = $state.raw<WrapResult | null>(null);
  /** It has been written: there is nothing more to do here than read what was. */
  let wrapped = $state(false);

  /** Null: none given. Undefined: what is written is not one. */
  const prNumber = $derived.by(() => {
    const text = pr.trim();
    if (!text) return null;
    const number = Number(/^#?(\d+)$/.exec(text)?.[1]);
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
  });
  const problem = $derived(
    !cwd
      ? 'This session has no folder to wrap up.'
      : prNumber === undefined
        ? 'The pull request must be a number, such as 123.'
        : null,
  );
  const canRun = $derived(!busy && problem === null && (!paused || pauseTitle.trim() !== ''));

  const writes = $derived(result?.writes ?? []);
  const notes = $derived.by(() => {
    if (!result) return [];
    const { graph, archive } = result;
    const lines: string[] = [];
    if (graph?.marked?.length) lines.push(`Marked done: ${graph.marked.join(', ')}`);
    if (graph?.newlyUnblocked?.length) lines.push(`Newly unblocked: ${graph.newlyUnblocked.join(', ')}`);
    if (archive) {
      const entries = `${archive.entries} log ${archive.entries === 1 ? 'entry' : 'entries'}`;
      lines.push(`Moved to ${archive.file}: ${entries}${archive.notes ? ' and the summary notes' : ''}`);
    }
    return lines;
  });

  async function run(dryRun: boolean) {
    if (!canRun || prNumber === undefined) return;
    busy = true;
    error = null;
    result = null;
    try {
      const plan = await wrapAndRoll({
        cwd,
        focus: focus.trim() || null,
        done: done.split(',').map((id) => id.trim()).filter(Boolean),
        pr: prNumber,
        pause_title: paused ? pauseTitle.trim() : null,
        priority: paused ? priority : null,
        next: (paused && next.trim()) || null,
        dry_run: dryRun,
        friction,
      });
      if (plan.dryRun !== dryRun) {
        throw new Error('The wrap script answered with a different mode than requested.');
      }
      result = plan;
      wrapped = !dryRun;
    } catch (err) {
      error = `${dryRun ? 'Could not preview' : 'Could not wrap up'}: ${errorText(err)}`;
    } finally {
      busy = false;
    }
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    void run(false);
  }

  /** A preview is of what was filled in then. */
  function edited() {
    result = null;
    error = null;
  }
</script>

{#snippet outcome()}
  {#if result}
    <section class="plan" data-testid="wrap-result" aria-label={wrapped ? 'What was written' : 'What would be written'}>
      <p class="ui-label" role="status">{wrapped ? 'Session wrapped up' : 'Preview: nothing has been written'}</p>
      {#if writes.length > 0}
        <ul>
          {#each writes as write, at (at)}
            <li>
              <span class="action">{displayText(write.action)}</span>
              <span class="mono">{displayText(write.file)}</span>
              <span class="ui-num sub">{write.bytes} B</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="hint">Nothing to change.</p>
      {/if}
      {#each notes as line, at (at)}<p class="hint">{displayText(line)}</p>{/each}
      {#each result.warnings ?? [] as warning, at (at)}
        <p class="warning" data-testid="wrap-warning">{displayText(warning)}</p>
      {/each}
      {#if result.summary}<pre data-testid="wrap-summary">{displayText(result.summary)}</pre>{/if}
    </section>
  {/if}
{/snippet}

<Modal title="Wrap & Roll" wide onclose={() => { if (!busy) onclose(); }}>
  {#if wrapped}
    <div class="form" data-testid="wrap-done">
      {@render outcome()}
      <div class="row end">
        <Button variant="primary" data-testid="wrap-close" onclick={onclose}>Close</Button>
      </div>
    </div>
  {:else}
    <form class="form" data-testid="wrap-dialog" onsubmit={submit} oninput={edited}>
      <p class="desc">
        Close out this session: updates <span class="mono">docs/STATUS.md</span> and the work graph. It does not commit
        or push.
      </p>

      <div class="field">
        <label class="ui-label" for="wrap-focus">Focus (optional)</label>
        <input
          id="wrap-focus"
          class="ui-input"
          data-testid="wrap-focus"
          data-autofocus
          placeholder="One line on what this session was about"
          bind:value={focus}
          disabled={busy}
        />
      </div>

      <div class="field">
        <label class="ui-label" for="wrap-done-ids">Finished work-graph nodes (optional)</label>
        <input
          id="wrap-done-ids"
          class="ui-input mono"
          data-testid="wrap-done-ids"
          placeholder="Node ids, separated by commas"
          bind:value={done}
          disabled={busy}
        />
      </div>

      <div class="field">
        <label class="ui-label" for="wrap-pr">Pull request (optional)</label>
        <input
          id="wrap-pr"
          class="ui-input"
          data-testid="wrap-pr"
          inputmode="numeric"
          placeholder="e.g. 123"
          bind:value={pr}
          disabled={busy}
        />
      </div>

      <label class="check">
        <input type="checkbox" data-testid="wrap-pause" bind:checked={paused} disabled={busy} />
        <span>Pause this work and write a handoff brief</span>
      </label>

      {#if paused}
        <div class="field">
          <label class="ui-label" for="wrap-pause-title">Handoff title</label>
          <input
            id="wrap-pause-title"
            class="ui-input"
            data-testid="wrap-pause-title"
            placeholder="What is left to pick up"
            bind:value={pauseTitle}
            disabled={busy}
          />
        </div>
        <div class="field">
          <label class="ui-label" for="wrap-priority">Priority</label>
          <select id="wrap-priority" class="ui-select" data-testid="wrap-priority" bind:value={priority} disabled={busy}>
            <option value="P0">P0 — Urgent</option>
            <option value="P1">P1 — High</option>
            <option value="P2">P2 — Medium</option>
            <option value="P3">P3 — Low</option>
          </select>
        </div>
        <div class="field">
          <label class="ui-label" for="wrap-next">Next step (optional)</label>
          <input
            id="wrap-next"
            class="ui-input"
            data-testid="wrap-next"
            placeholder="Where to start again"
            bind:value={next}
            disabled={busy}
          />
        </div>
      {/if}

      {#if problem ?? error}<p class="error" role="alert" data-testid="wrap-error">{displayText(problem ?? error ?? '')}</p>{/if}
      {@render outcome()}

      <div class="row end">
        <Button variant="ghost" onclick={onclose} disabled={busy}>Cancel</Button>
        <Button data-testid="wrap-preview" disabled={!canRun} onclick={() => void run(true)}>Preview</Button>
        <Button type="submit" variant="primary" data-testid="wrap-submit" disabled={!canRun}>
          {busy ? 'Working…' : 'Wrap & Roll'}
        </Button>
      </div>
    </form>
  {/if}
</Modal>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .desc,
  .hint {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    cursor: pointer;
  }
  .plan {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }
  .plan p {
    margin: 0;
  }
  .plan ul {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .plan li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2);
  }
  .action {
    min-width: 6ch;
    font-weight: 600;
  }
  .sub {
    color: var(--fg-muted);
  }
  .plan pre {
    max-height: 30vh;
    margin: 0;
    overflow: auto;
    font-family: var(--font-mono);
    white-space: pre-wrap;
    color: var(--fg-muted);
  }
  .warning {
    color: var(--st-waiting);
  }
  .error {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .row {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
  }
  .end {
    justify-content: flex-end;
  }
</style>
