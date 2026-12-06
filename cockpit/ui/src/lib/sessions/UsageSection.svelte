<script module lang="ts">
  import type { SessionMetrics } from './types';

  /** Figures already read, by session: opening Details again does not read the files again. */
  const known = new Map<string, { metrics: SessionMetrics; atMs: number }>();

  /** For tests: forget every figure read. */
  export function forgetUsage(): void {
    known.clear();
  }
</script>

<script lang="ts">
  // What a session used, per model and in all, from its saved transcripts: tokens in and out,
  // the cache's reads and writes, and a cost estimated from the list prices in `metrics.ts`.
  // Reading means reading whole files, so it is done once when Details first shows the session,
  // off the page's thread, and again only on Refresh.
  import { displayText } from './display';
  import { absoluteTime, formatTokens, relativeTime } from './format';
  import { costOf, formatRatio, formatUsd, hitRatio, modelLabel, PRICES_AS_OF, totalsOf } from './metrics';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    storeKey: string;
    sessionId: string;
  }
  let { store, storeKey, sessionId }: Props = $props();

  const key = $derived(`${storeKey}\n${sessionId}`);
  let shown = $state.raw<{ key: string; metrics: SessionMetrics; atMs: number } | null>(null);
  let reading = $state<string | null>(null);
  let failed = $state<{ key: string; message: string } | null>(null);

  async function read(which: string, store_key: string, id: string) {
    reading = which;
    failed = null;
    try {
      const metrics = await store.api.sessionMetrics(store_key, id);
      const atMs = store.now;
      known.set(which, { metrics, atMs });
      if (which === key) shown = { key: which, metrics, atMs };
    } catch (e) {
      if (which === key) failed = { key: which, message: typeof e === 'string' ? e : 'The transcripts could not be read.' };
    } finally {
      if (reading === which) reading = null;
    }
  }

  $effect(() => {
    const which = key;
    const had = known.get(which);
    if (had) {
      shown = { key: which, ...had };
      return;
    }
    shown = null;
    void read(which, storeKey, sessionId);
  });

  const current = $derived(shown && shown.key === key ? shown : null);
  const models = $derived(
    (current?.metrics.models ?? []).map((m) => ({ ...m, cost: costOf(m), hit: hitRatio(m) })),
  );
  const totals = $derived(totalsOf(current?.metrics.models ?? []));
  const exact = (n: number) => n.toLocaleString('en-US');
</script>

<div class="ui-section-title">
  Usage
  <span class="ui-badge" title={`Added up from the saved transcripts. Costs at list prices as of ${PRICES_AS_OF}; not a bill.`}>estimate</span>
</div>
<div data-testid="usage">
  {#if current && current.metrics.models.length > 0}
    <dl class="ui-kv">
      <dt>Est. cost</dt>
      <dd data-testid="usage-cost">
        <span class="ui-num">{formatUsd(totals.costUsd)}</span>
        {#if totals.unpriced.length > 0}
          <span class="ui-muted">not counting {totals.unpriced.map(displayText).join(', ')}: no price here</span>
        {/if}
      </dd>
      <dt>Input</dt>
      <dd title={exact(totals.inputTokens)}><span class="ui-num">{formatTokens(totals.inputTokens)}</span> <span class="ui-muted">not cached</span></dd>
      <dt>Output</dt>
      <dd title={exact(totals.outputTokens)}><span class="ui-num">{formatTokens(totals.outputTokens)}</span></dd>
      <dt>Cache read</dt>
      <dd title={exact(totals.cacheReadTokens)}><span class="ui-num">{formatTokens(totals.cacheReadTokens)}</span></dd>
      <dt>Cache write</dt>
      <dd title={exact(totals.cacheWriteTokens)}><span class="ui-num">{formatTokens(totals.cacheWriteTokens)}</span></dd>
      <dt>Cache hits</dt>
      <dd title="Of all the input sent, the share read from the cache" data-testid="usage-hit">
        <span class="ui-num">{formatRatio(hitRatio(totals))}</span>
      </dd>
      <dt>Requests</dt>
      <dd>
        <span class="ui-num">{exact(totals.requests)}</span>
        {#if current.metrics.agentFiles > 0}
          <span class="ui-muted">with {current.metrics.agentFiles} agent {current.metrics.agentFiles === 1 ? 'transcript' : 'transcripts'}</span>
        {/if}
      </dd>
    </dl>
    <ul class="models" aria-label="By model">
      {#each models as m (`${m.model}\n${m.fast}`)}
        <li data-testid="usage-model">
          <div class="line">
            <span class="mono name">{displayText(modelLabel(m))}</span>
            <span class="ui-num cost">{m.cost === null ? 'no price' : formatUsd(m.cost)}</span>
          </div>
          <div class="ui-muted ui-num figures">
            in {formatTokens(m.inputTokens)} · out {formatTokens(m.outputTokens)} · read {formatTokens(m.cacheReadTokens)} ·
            write {formatTokens(m.cacheWriteTokens)} · hits {formatRatio(m.hit)}
          </div>
        </li>
      {/each}
    </ul>
  {:else if current}
    <p class="none">The transcripts record no usage yet.</p>
  {:else if failed && failed.key === key}
    <p class="none">{displayText(failed.message)}</p>
  {:else}
    <p class="none">Reading the saved transcripts…</p>
  {/if}
  <div class="foot">
    <span class="ui-subtle">
      List prices as of {PRICES_AS_OF}{#if current}; read <span title={absoluteTime(current.atMs)}>{relativeTime(current.atMs, store.now)}</span>{/if}
    </span>
    <button type="button" class="ui-btn small" disabled={reading === key} onclick={() => read(key, storeKey, sessionId)}>
      {failed && failed.key === key ? 'Try again' : 'Refresh'}
    </button>
  </div>
</div>

<style>
  .none {
    margin: 0;
    padding: var(--sp-1) var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .models {
    list-style: none;
    margin: 0;
    padding: 0 var(--sp-3);
    font-size: var(--fs-sm);
  }
  .models li {
    padding: var(--sp-1) 0;
    border-top: 1px solid var(--border);
  }
  .line {
    display: flex;
    gap: var(--sp-2);
  }
  .name {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
    color: var(--fg);
  }
  .cost {
    flex: none;
    color: var(--fg);
  }
  .figures {
    font-size: var(--fs-xs);
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3) 0;
    font-size: var(--fs-xs);
  }
</style>
