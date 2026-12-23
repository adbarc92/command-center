<script lang="ts">
  import type { TaskItem, ConstellationSnapshot } from '../tasks/types';
  import { DOMAINS, domainLabel } from '../tasks/format';

  let { items, snapshot, loading }: {
    items: TaskItem[];
    snapshot: ConstellationSnapshot | null;
    loading: boolean;
  } = $props();

  const open = $derived(items.filter((item) => item.status !== 'done'));
  const counts = $derived(DOMAINS.map((domain) => ({
    domain, count: open.filter((item) => item.domain === domain).length,
  })));
</script>

<section class="rc-panel" data-testid="mirror-view">
  <h2>Open tasks · {open.length}</h2>
  {#each counts as row (row.domain)}
    <label>
      {domainLabel(row.domain)}
      <progress value={row.count} max={open.length || 1}></progress>
      <strong>{row.count}</strong>
    </label>
  {/each}
  <p class="rc-muted">{items.length - open.length} complete · {open.filter((item) => item.executor === 'blocked-human').length} need you</p>
  <h2>Efforts</h2>
  {#if snapshot?.online}
    <div class="metrics">
      <span><strong>{snapshot.efforts.length}</strong> Total</span>
      <span><strong>{snapshot.starving_count}</strong> Starving</span>
      <span><strong>{snapshot.active_ai_count}</strong> AI active</span>
    </div>
  {:else}
    <p class="rc-muted">{loading ? 'Loading efforts…' : 'Constellation is offline.'}</p>
  {/if}
</section>

<style>
  label { display: grid; align-items: center; grid-template-columns: 6em 1fr 3em; gap: 8px; }
  label strong { text-align: right; }
  progress { width: 100%; accent-color: var(--rc-accent); }
  .metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .metrics span { background: var(--rc-surface-2); border-radius: 8px; text-align: center; padding: 10px 2px; }
  .metrics strong { display: block; font-size: 24px; }
</style>
