<script lang="ts">
  // Task Brain: the unified phone view of every desk queue (personal items have no AI actions).
  // One-tap Port to AI / Split / Resume route through the desk's launcher; the phone never runs
  // agents itself. All untrusted strings render through PlainText.
  import PlainText from '../PlainText.svelte';
  import { formatRelative } from '../plain-text';
  import {
    DOMAINS,
    EXECUTORS,
    approvalKindLabel,
    canResume,
    domainLabel,
    executorLabel,
    parseSubtasks,
    phaseLabel,
    sortTasks,
    sourceLabel,
  } from './format';
  import type { Domain, Executor, TaskBrainStats, TaskItem, TaskLaunchNotice } from './types';

  interface Props {
    items: TaskItem[];
    stats?: TaskBrainStats | null;
    warnings?: string[];
    generatedAtMs?: number | null;
    busy?: boolean;
    loading?: boolean;
    loadError?: string | null;
    lastLaunch?: TaskLaunchNotice | null;
    onPort: (item: TaskItem) => Promise<void>;
    onSplit: (item: TaskItem, subtasks: string[]) => Promise<void>;
    onResume: (item: TaskItem) => Promise<void>;
    onOpenCapture: () => void;
    onExplore: (view: 'checklist' | 'constellation') => void;
    onRefresh?: () => void;
  }
  let {
    items,
    stats = null,
    warnings = [],
    generatedAtMs = null,
    busy = false,
    loading = false,
    loadError = null,
    lastLaunch = null,
    onPort,
    onSplit,
    onResume,
    onOpenCapture,
    onExplore,
    onRefresh,
  }: Props = $props();

  type DomainFilter = 'all' | Domain;
  type ExecutorFilter = 'all' | Executor;
  const DOMAIN_FILTERS: readonly DomainFilter[] = ['all', ...DOMAINS];
  const EXECUTOR_FILTERS: readonly ExecutorFilter[] = ['all', ...EXECUTORS];

  let domainFilter = $state<DomainFilter>('all');
  let executorFilter = $state<ExecutorFilter>('all');

  let pending = $state<{ taskId: string; action: 'port' | 'split' | 'resume' } | null>(null);
  let actionError = $state<{ taskId: string; message: string } | null>(null);

  let splitFor = $state<string | null>(null);
  let splitText = $state('');
  let splitError = $state<string | null>(null);

  const sorted = $derived(sortTasks(items));
  const visible = $derived(
    sorted.filter(
      (i) =>
        (domainFilter === 'all' || i.domain === domainFilter) &&
        (executorFilter === 'all' || i.executor === executorFilter),
    ),
  );
  const domainCounts = $derived(
    DOMAIN_FILTERS.map((d) => (d === 'all' ? items.length : items.filter((i) => i.domain === d).length)),
  );
  const disabled = $derived(busy || pending !== null);

  function domainFilterLabel(d: DomainFilter): string {
    return d === 'all' ? 'All' : domainLabel(d);
  }

  function executorFilterLabel(e: ExecutorFilter): string {
    return e === 'all' ? 'All' : executorLabel(e);
  }

  async function run(
    item: TaskItem,
    action: 'port' | 'split' | 'resume',
    fn: () => Promise<void>,
  ): Promise<boolean> {
    if (disabled) return false;
    pending = { taskId: item.id, action };
    actionError = null;
    try {
      await fn();
      return true;
    } catch (e) {
      actionError = { taskId: item.id, message: e instanceof Error ? e.message : String(e) };
      return false;
    } finally {
      pending = null;
    }
  }

  function openSplit(item: TaskItem) {
    splitFor = splitFor === item.id ? null : item.id;
    splitText = '';
    splitError = null;
  }

  async function submitSplit(event: SubmitEvent, item: TaskItem) {
    event.preventDefault();
    const { subtasks, error } = parseSubtasks(splitText);
    if (error) {
      splitError = error;
      return;
    }
    splitError = null;
    const ok = await run(item, 'split', () => onSplit(item, subtasks));
    if (ok) {
      splitFor = null;
      splitText = '';
    }
  }

  function isPending(item: TaskItem, action: 'port' | 'split' | 'resume'): boolean {
    return pending?.taskId === item.id && pending.action === action;
  }
</script>

<section class="tb-view" data-testid="task-brain-view" aria-label="Task Brain">
  <header class="rc-topbar">
    <h1>Task Brain</h1>
    <div class="rc-top-actions">
      {#if onRefresh}
        <button
          type="button"
          class="rc-btn ghost rc-tap"
          data-testid="task-brain-refresh"
          disabled={loading}
          onclick={onRefresh}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      {/if}
      <button
        type="button"
        class="rc-btn primary rc-tap"
        data-testid="quick-capture-open"
        onclick={onOpenCapture}
      >
        + Capture
      </button>
    </div>
  </header>

  <main class="rc-list">
    <nav class="explore-nav" aria-label="Task views">
      <button class="rc-btn ghost rc-tap" onclick={() => onExplore('checklist')}>Checklist</button>
      <button class="rc-btn ghost rc-tap" onclick={() => onExplore('constellation')}>Constellation</button>
    </nav>
    {#if loadError}
      <p class="rc-error" role="alert">{loadError}</p>
    {/if}

    {#if stats}
      <div class="tb-stats" data-testid="task-brain-stats">
        <div class="tb-stat"><span class="tb-stat-n">{stats.total}</span><span class="tb-stat-l">Tasks</span></div>
        <div class="tb-stat"><span class="tb-stat-n">{stats.aiReady}</span><span class="tb-stat-l">AI ready</span></div>
        <div class="tb-stat"><span class="tb-stat-n">{stats.human}</span><span class="tb-stat-l">Human</span></div>
        <div class="tb-stat">
          <span class="tb-stat-n">{stats.blockedHuman}</span><span class="tb-stat-l">Needs you</span>
        </div>
      </div>
      {#if stats.l0RedactedCount > 0}
        <p class="rc-note" data-testid="task-brain-l0-note">
          {stats.l0RedactedCount} secret {stats.l0RedactedCount === 1 ? 'item stays' : 'items stay'} on the desk and
          {stats.l0RedactedCount === 1 ? 'is' : 'are'} not shown here.
        </p>
      {/if}
    {/if}

    {#each warnings as w, i (i)}
      <div class="rc-banner warn tb-warning" role="status"><PlainText text={w} /></div>
    {/each}

    <div class="tb-filters">
      <div class="tb-chip-row" role="group" aria-label="Filter by domain">
        {#each DOMAIN_FILTERS as d, idx (d)}
          <button
            type="button"
            class="tb-chip"
            class:active={domainFilter === d}
            aria-pressed={domainFilter === d}
            data-testid="filter-domain-{d}"
            onclick={() => (domainFilter = d)}
          >
            {domainFilterLabel(d)}
            <span class="tb-chip-count">{domainCounts[idx]}</span>
          </button>
        {/each}
      </div>
      <div class="tb-chip-row" role="group" aria-label="Filter by executor">
        {#each EXECUTOR_FILTERS as e (e)}
          <button
            type="button"
            class="tb-chip"
            class:active={executorFilter === e}
            aria-pressed={executorFilter === e}
            data-testid="filter-executor-{e}"
            onclick={() => (executorFilter = e)}
          >
            {executorFilterLabel(e)}
          </button>
        {/each}
      </div>
    </div>

    {#if lastLaunch}
      <div class="tb-launch" role="status" aria-live="polite" data-testid="task-launch-status">
        <strong>{lastLaunch.action === 'resume' ? 'Resumed' : 'Ported to AI'}:</strong>
        <PlainText text={lastLaunch.title} />
        <div class="tb-launch-meta">
          <span>{lastLaunch.result.backend}</span>
          {#if lastLaunch.result.conversationId}
            <span>conversation <code>{lastLaunch.result.conversationId}</code></span>
          {/if}
          {#if lastLaunch.result.workerJobId}
            <span>job <code>{lastLaunch.result.workerJobId}</code></span>
          {/if}
        </div>
        {#if lastLaunch.result.summary}
          <div class="tb-launch-summary"><PlainText text={lastLaunch.result.summary} /></div>
        {/if}
      </div>
    {/if}

    <div class="tb-list">
      {#each visible as item (item.id)}
        {@const cp = item.checkpoint}
        {@const ctx = item.contextBundle}
        <article class="tb-task" data-testid="task-card" data-task-id={item.id}>
          <div class="tb-badges">
            <span class="tb-badge domain {item.domain}">{domainLabel(item.domain)}</span>
            <span class="tb-badge exec {item.executor}">{executorLabel(item.executor)}</span>
            {#if item.priority}
              <span class="tb-badge prio {item.priority.toLowerCase()}">{item.priority}</span>
            {/if}
            <span class="tb-badge tier {item.privacyTier.toLowerCase()}">{item.privacyTier}</span>
            {#if item.approvalKind}
              <span class="tb-badge kind">{approvalKindLabel(item.approvalKind)}</span>
            {/if}
          </div>

          <h2 class="tb-task-title"><PlainText text={item.title} /></h2>

          <div class="tb-task-meta">
            {#if item.repo}<span><PlainText text={item.repo} /></span>{/if}
            <span>{sourceLabel(item.source)}</span>
            {#if item.updatedAtMs}<span>{formatRelative(item.updatedAtMs)}</span>{/if}
          </div>

          {#if ctx.summary}
            <p class="tb-task-summary"><PlainText text={ctx.summary} /></p>
          {/if}

          {#if cp}
            <div class="tb-checkpoint" data-testid="task-checkpoint">
              <span class="tb-badge phase">{phaseLabel(cp.phase)}</span>
              {#if cp.conversationId}
                <span class="tb-checkpoint-conv">conversation <code>{cp.conversationId}</code></span>
              {/if}
              {#if cp.workerJobId}
                <span class="tb-checkpoint-conv">job <code>{cp.workerJobId}</code></span>
              {/if}
              {#if cp.childIds && cp.childIds.length > 0}
                <span class="tb-checkpoint-conv">{cp.childIds.length} subtasks</span>
              {/if}
            </div>
          {/if}

          <details class="tb-context">
            <summary>Context</summary>
            <dl class="tb-context-list">
              {#if ctx.sourcePath}<dt>Source</dt><dd><PlainText text={ctx.sourcePath} /></dd>{/if}
              {#if ctx.repo && ctx.repo !== item.repo}<dt>Repo</dt><dd><PlainText text={ctx.repo} /></dd>{/if}
              {#if ctx.branch}<dt>Branch</dt><dd><PlainText text={ctx.branch} /></dd>{/if}
              {#if ctx.pillar}<dt>Pillar</dt><dd><PlainText text={ctx.pillar} /></dd>{/if}
              {#if ctx.block}<dt>Block</dt><dd><PlainText text={ctx.block} /></dd>{/if}
              {#if ctx.gates.length > 0}<dt>Gates</dt><dd>{ctx.gates.join(', ')}</dd>{/if}
              {#if ctx.estMin != null}<dt>Estimate</dt><dd>{ctx.estMin} min</dd>{/if}
              {#if ctx.goal}<dt>Goal</dt><dd><PlainText text={ctx.goal} /></dd>{/if}
              {#if ctx.doneWhen}<dt>Done when</dt><dd><PlainText text={ctx.doneWhen} /></dd>{/if}
              {#if ctx.notes}<dt>Notes</dt><dd><PlainText text={ctx.notes} /></dd>{/if}
              {#if ctx.parentId}<dt>Parent</dt><dd><PlainText text={ctx.parentId} /></dd>{/if}
              {#if ctx.options}
                <dt>Options</dt>
                <dd>
                  {#each Object.entries(ctx.options) as [key, label] (key)}
                    <div>
                      <strong>{key}</strong>: <PlainText text={label} />
                      {#if key === ctx.defaultChoice} (default){/if}
                    </div>
                  {/each}
                </dd>
              {/if}
              <dt>Task ID</dt><dd><PlainText text={item.id} /></dd>
            </dl>
            {#if ctx.redacted}
              <p class="rc-note">Some context stayed on the desk for privacy.</p>
            {/if}
          </details>

          {#if item.status !== 'done' && (item.privacyTier === 'L1' || item.privacyTier === 'L2')}
            <div class="tb-task-actions">
              {#if item.executor !== 'ai-running'}
                <button
                  type="button"
                  class="rc-btn primary rc-tap"
                  data-testid="task-port-btn"
                  disabled={disabled}
                  onclick={() => run(item, 'port', () => onPort(item))}
                >
                  {isPending(item, 'port') ? 'Porting…' : 'Port to AI'}
                </button>
              {/if}
              {#if canResume(item)}
                <button
                  type="button"
                  class="rc-btn rc-tap"
                  data-testid="task-resume-btn"
                  disabled={disabled}
                  onclick={() => run(item, 'resume', () => onResume(item))}
                >
                  {isPending(item, 'resume') ? 'Resuming…' : 'Resume'}
                </button>
              {/if}
              <button
                type="button"
                class="rc-btn ghost rc-tap"
                data-testid="task-split-btn"
                aria-expanded={splitFor === item.id}
                disabled={disabled}
                onclick={() => openSplit(item)}
              >
                Split
              </button>
            </div>
          {/if}

          {#if splitFor === item.id && (item.privacyTier === 'L1' || item.privacyTier === 'L2')}
            <form class="tb-split" data-testid="task-split-drawer" onsubmit={(e) => submitSplit(e, item)}>
              <label class="rc-field">
                <span class="rc-label">Subtasks — one per line, at least two</span>
                <textarea
                  class="rc-input"
                  rows="3"
                  data-testid="task-split-input"
                  placeholder={'Draft the outline\nWrite the tests'}
                  bind:value={splitText}
                  disabled={disabled}
                ></textarea>
              </label>
              {#if splitError}
                <p class="rc-error" role="alert">{splitError}</p>
              {/if}
              <div class="rc-actions">
                <button type="submit" class="rc-btn primary rc-tap" data-testid="task-split-submit" disabled={disabled}>
                  {isPending(item, 'split') ? 'Splitting…' : 'Split task'}
                </button>
                <button type="button" class="rc-btn ghost rc-tap" onclick={() => (splitFor = null)}>Cancel</button>
              </div>
            </form>
          {/if}

          {#if actionError?.taskId === item.id}
            <p class="rc-error" role="alert" data-testid="task-action-error">{actionError.message}</p>
          {/if}
        </article>
      {:else}
        <p class="rc-empty" data-testid="task-brain-empty">
          {items.length === 0 ? 'No open tasks on the desk.' : 'No tasks match these filters.'}
        </p>
      {/each}
    </div>

    {#if generatedAtMs}
      <p class="rc-note tb-generated">Snapshot from the desk {formatRelative(generatedAtMs)}.</p>
    {/if}
  </main>
</section>
