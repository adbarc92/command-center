<script lang="ts" module>
  import type { LaneStatus } from '../workers/types';

  /** The words and tone of a lane's badge. */
  export const LANE_BADGE: Record<LaneStatus, { text: string; tone: 'ok' | 'error' | 'waiting' | 'working' | 'info' }> = {
    idle: { text: 'IDLE', tone: 'info' },
    running: { text: 'RUNNING', tone: 'working' },
    pass: { text: 'PASS', tone: 'ok' },
    checks_failed: { text: 'CHECKS_FAILED', tone: 'error' },
    tampered: { text: 'TAMPERED', tone: 'error' },
    scope_violation: { text: 'SCOPE_VIOLATION', tone: 'error' },
    paused_quota: { text: 'PAUSED (QUOTA)', tone: 'waiting' },
    timeout: { text: 'TIMEOUT', tone: 'error' },
    error: { text: 'WORKER_ERROR', tone: 'error' },
  };
</script>

<script lang="ts">
  // A fenced worker for one graph node (O15a): the request, pre-filled from the node and editable, and
  // what the last run came to. The verdict shown is the one recomputed from the evidence; the worker's
  // own prose is folded away under a warning, never summarised as a result.
  import Play from '@lucide/svelte/icons/play';
  import X from '@lucide/svelte/icons/x';
  import { untrack } from 'svelte';
  import { displayText, errorText } from '../sessions/format';
  import { shownError } from '../sessions/talk';
  import type { WorkerLaneStore } from '../workers/store.svelte';
  import type { WorkerDispatchRequest, WorkerMode } from '../workers/types';
  import type { GraphNode } from './parse';
  import { buildNodeDispatch } from './workerDispatch';

  interface Props {
    node: GraphNode;
    /** The worktree the worker runs in. */
    cwd: string;
    workers: WorkerLaneStore;
    onclose: () => void;
  }
  let { node, cwd, workers, onclose }: Props = $props();

  const MODES: { value: WorkerMode; label: string }[] = [
    { value: 'restricted', label: 'Restricted (edits only)' },
    { value: 'sandbox-shell', label: 'Sandbox shell' },
    { value: 'audit', label: 'Audit (read only)' },
  ];

  // Filled once from the node; the panel is remade for another node.
  const initial = untrack(() => buildNodeDispatch(node, cwd));
  let mode = $state<WorkerMode>(initial.mode);
  let model = $state(initial.model ?? '');
  let prompt = $state(initial.prompt);
  let freezeText = $state(initial.freeze.join('\n'));
  let allowText = $state(initial.allow.join('\n'));
  let checksText = $state(initial.checks.join('\n'));
  let pending = $state(false);
  let actionError = $state<string | null>(null);

  const lane = $derived(workers.laneOf(node.id));
  const report = $derived(lane?.latestReport ?? null);
  const running = $derived(pending || lane?.status === 'running');
  const quarantined = $derived(!!lane?.needsReset);
  const capped = $derived((lane?.repairTurn ?? 0) >= workers.maxRepairTurns);
  const repairable = $derived(lane?.status === 'checks_failed' || lane?.status === 'error');

  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

  function request(text: string): WorkerDispatchRequest {
    return {
      ...initial,
      cwd,
      prompt: text,
      mode,
      model: model.trim() || undefined,
      freeze: lines(freezeText),
      allow: lines(allowText),
      checks: lines(checksText),
    };
  }

  /** The repair prompt: the same task, with what the independent checks said (not what the worker said). */
  function repairPrompt(): string {
    const failed = (report?.checks ?? []).filter((c) => c.exitCode !== 0 || c.timedOut);
    const evidence = failed.length
      ? failed.map((c) => `- \`${c.command}\` exited ${c.timedOut ? 'by timeout' : c.exitCode}${c.stderrTail ? `:\n${c.stderrTail}` : ''}`).join('\n')
      : `- The run ended as ${report?.verdict ?? 'an error'}${lane?.error ? `: ${lane.error}` : ''}${report?.stderrTail ? `\n${report.stderrTail}` : ''}`;
    const turn = (lane?.repairTurn ?? 0) + 1;
    return `${prompt}\n\nRepair turn ${turn} of ${workers.maxRepairTurns}. The previous run failed its independent verification:\n${evidence}\n\nFix the cause within the same allowed paths.`;
  }

  async function act(run: () => Promise<unknown>) {
    actionError = null;
    pending = true;
    try {
      await run();
    } catch (e) {
      actionError = errorText(e);
    } finally {
      pending = false;
    }
  }
</script>

<section class="panel" aria-label={`Fenced worker for ${node.id}`} data-testid="worker-dispatch-panel">
  <header class="head">
    <span class="id">{node.id}</span>
    <span class="title ui-truncate" title={node.title}>{node.title}</span>
    {#if lane && lane.status !== 'idle'}
      <span class="ui-badge" data-tone={LANE_BADGE[lane.status].tone} data-testid="worker-verdict">{LANE_BADGE[lane.status].text}</span>
    {/if}
    <button type="button" class="ui-icon-btn" aria-label="Close the worker panel" title="Close" data-testid="worker-dispatch-close" onclick={onclose}>
      <X size={14} aria-hidden="true" />
    </button>
  </header>

  <p class="cwd ui-truncate" title={cwd ? displayText(cwd) : undefined}>{cwd ? displayText(cwd) : 'No worktree: open a session in the repository first.'}</p>

  <div class="row">
    <label class="field">
      <span class="ui-label">Mode</span>
      <select class="ui-select" bind:value={mode} disabled={running}>
        {#each MODES as m (m.value)}
          <option value={m.value}>{m.label}</option>
        {/each}
      </select>
    </label>
    <label class="field">
      <span class="ui-label">Model</span>
      <input class="ui-input" bind:value={model} placeholder={workers.defaultModel} spellcheck="false" disabled={running} />
    </label>
  </div>
  <label class="field">
    <span class="ui-label">Prompt</span>
    <textarea class="ui-input area" rows="6" bind:value={prompt} disabled={running}></textarea>
  </label>
  <div class="row">
    <label class="field">
      <span class="ui-label">Allow (one per line)</span>
      <textarea class="ui-input area mono" rows="2" bind:value={allowText} spellcheck="false" disabled={running}></textarea>
    </label>
    <label class="field">
      <span class="ui-label">Freeze (one per line)</span>
      <textarea class="ui-input area mono" rows="2" bind:value={freezeText} spellcheck="false" disabled={running}></textarea>
    </label>
  </div>
  <label class="field">
    <span class="ui-label">Checks (run independently, one per line)</span>
    <textarea class="ui-input area mono" rows="2" bind:value={checksText} spellcheck="false" disabled={running}></textarea>
  </label>

  <div class="actions">
    <button
      type="button"
      class="ui-btn small primary"
      data-testid="worker-dispatch-submit"
      disabled={running || quarantined || !cwd || !prompt.trim()}
      onclick={() => act(() => workers.dispatch(request(prompt)))}
    >
      <Play size={12} aria-hidden="true" />Dispatch
    </button>
    <button
      type="button"
      class="ui-btn small"
      data-testid="worker-dispatch-repair"
      title={capped ? `Repair cap reached (${workers.maxRepairTurns} turns)` : 'Send the failure back to a new worker turn'}
      disabled={running || quarantined || capped || !repairable || !cwd}
      onclick={() => act(() => workers.dispatchRepair(request(repairPrompt())))}
    >
      Repair {lane?.repairTurn ?? 0}/{workers.maxRepairTurns}
    </button>
    {#if quarantined}
      <button
        type="button"
        class="ui-btn small danger"
        data-testid="worker-dispatch-ack-reset"
        title="Only once the worktree has been reset to a known state"
        onclick={() => workers.acknowledgeReset(node.id)}
      >
        Acknowledge reset
      </button>
    {/if}
  </div>

  {#if quarantined}
    <p class="note error" role="alert">Quarantined: reset the worktree, then acknowledge the reset to dispatch again.</p>
  {/if}
  {#if lane?.status === 'paused_quota'}
    <p class="note waiting">Paused: the quota says stop. Nothing was spent; refresh the quota and dispatch again later.</p>
  {/if}
  {#if actionError || lane?.error}
    <p class="note error" role="alert" data-testid="worker-dispatch-error">{shownError(actionError ?? lane?.error ?? '')}</p>
  {/if}

  {#if report}
    <div class="report" data-testid="worker-report">
      <p class="meta ui-subtle">
        {report.verdict} · exit {report.exitCode} · {report.model ? displayText(report.model) : 'model ?'} · {report.wallS.toFixed(1)} s{#if report.headMoved}{' '}· HEAD moved{/if}
      </p>
      {#if report.freeze.violations.length}
        <h4>Frozen paths touched</h4>
        <ul class="paths" data-testid="worker-freeze-violations">
          {#each report.freeze.violations as v, i (i)}
            <li><code>{displayText(v.path)}</code>{#if v.reason}{' '}<span class="ui-subtle">{displayText(v.reason)}</span>{/if}</li>
          {/each}
        </ul>
      {/if}
      {#if report.scope.disallowed.length}
        <h4>Changed outside the allowlist</h4>
        <ul class="paths" data-testid="worker-scope-disallowed">
          {#each report.scope.disallowed as p, i (i)}
            <li><code>{displayText(p)}</code></li>
          {/each}
        </ul>
      {/if}
      {#if report.checks.length}
        <h4>Independent checks</h4>
        <ul class="paths" data-testid="worker-checks">
          {#each report.checks as c, i (i)}
            <li class:failed={c.exitCode !== 0 || c.timedOut}>
              <code>{displayText(c.command)}</code>
              <span class="exit">{c.timedOut ? 'timed out' : `exit ${c.exitCode}`}</span>
            </li>
          {/each}
        </ul>
      {/if}
      {#if report.changedFiles.length}
        <h4>Changed files ({report.changedFiles.length})</h4>
        <ul class="paths">
          {#each report.changedFiles as f, i (i)}
            <li><code>{displayText(f)}</code></li>
          {/each}
        </ul>
      {/if}
      {#if lane && lane.candidates.length > 1}
        <h4>Candidates</h4>
        <ul class="paths" data-testid="worker-candidates">
          {#each lane.candidates as c, i (i)}
            <li><code class="ui-truncate">{displayText(c.cwd)}</code> <span class="exit">{c.verdict}</span></li>
          {/each}
        </ul>
      {/if}
      {#if report.stderrTail}
        <details>
          <summary>stderr</summary>
          <pre>{shownError(report.stderrTail)}</pre>
        </details>
      {/if}
      <details class="untrusted">
        <summary>Untrusted worker prose (verify independently)</summary>
        <pre>{report.untrustedWorkerOutput ? shownError(report.untrustedWorkerOutput) : '(none)'}</pre>
      </details>
    </div>
  {/if}
</section>

<style>
  .panel {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: var(--sp-1) var(--sp-2) var(--sp-2) var(--gutter);
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .id {
    flex: none;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .title {
    flex: 1;
    font-weight: 500;
  }
  .cwd {
    margin: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .row {
    display: flex;
    gap: var(--sp-2);
  }
  .row > .field {
    flex: 1;
    min-width: 0;
  }
  .field {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .field .ui-label {
    margin-bottom: 2px;
    font-size: var(--fs-xs);
  }
  .field .ui-input,
  .field .ui-select {
    height: var(--control-sm-h);
    font-size: var(--fs-sm);
  }
  .area {
    height: auto !important;
    padding: var(--sp-1) var(--sp-2);
    resize: vertical;
    font: inherit;
    line-height: 1.4;
  }
  .field .ui-input.mono,
  .mono,
  code,
  pre {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1);
  }
  .note {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .note.error {
    color: var(--st-error);
  }
  .note.waiting {
    color: var(--st-waiting);
  }
  .report {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding-top: var(--sp-2);
    border-top: 1px solid var(--border);
  }
  .meta {
    margin: 0;
    font-size: var(--fs-xs);
  }
  h4 {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--fg-muted);
  }
  .paths {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .paths li {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .paths li.failed {
    color: var(--st-error);
  }
  .exit {
    flex: none;
    margin-left: auto;
    font-size: var(--fs-xs);
    color: inherit;
  }
  details summary {
    cursor: pointer;
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .untrusted summary {
    color: var(--st-waiting);
  }
  pre {
    max-height: 200px;
    margin: var(--sp-1) 0 0;
    padding: var(--sp-1) var(--sp-2);
    overflow: auto;
    border-radius: var(--radius-sm);
    background: var(--surface-0);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--fg-muted);
  }
</style>
