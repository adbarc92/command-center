<script lang="ts">
  import PlainText from '../PlainText.svelte';
  import type { TaskItem } from '../tasks/types';

  let { items, onCheckoff }: {
    items: TaskItem[];
    onCheckoff: (id: string) => Promise<void>;
  } = $props();
  let pending = $state<string | null>(null);
  let failed = $state<string | null>(null);
  const tasks = $derived(items.filter((item) =>
    item.executor === 'human' && item.approvalKind == null && item.status !== 'done'
    && !item.contextBundle.gates.length && item.privacyTier !== 'L0Secret' && item.privacyTier !== 'L0',
  ));

  async function complete(id: string) {
    if (pending) return;
    pending = id;
    failed = null;
    try {
      await onCheckoff(id);
    } catch {
      failed = id;
    } finally {
      pending = null;
    }
  }
</script>

<section class="rc-panel" data-testid="checklist-view">
  <h2>To do · {tasks.length}</h2>
  {#each tasks as item (item.id)}
    {@const personal = item.privacyTier === 'L0Personal'}
    {@const prep = item.ai_prep || item.contextBundle.summary || item.contextBundle.notes}
    <article>
      <button class="rc-tap" disabled={pending !== null} onclick={() => complete(item.id)} data-testid="checkoff">
        <span class="tick" aria-hidden="true">{pending === item.id ? '…' : ''}</span>
        <span><span class="sr-only">Complete </span><PlainText text={item.title} /></span>
        {#if (item.mention_count ?? 0) > 1}
          <span class="mentions">🔥 {item.mention_count}<span class="sr-only"> mentions</span></span>
        {/if}
      </button>
      {#if failed === item.id}
        <p class="rc-error" role="alert">Could not confirm completion. Refresh before retrying.</p>
      {/if}
      {#if personal}
        <small class="rc-muted">Personal · Human only</small>
      {:else if prep}
        <details>
          <summary>AI-Prep</summary>
          <PlainText text={prep} />
        </details>
      {/if}
    </article>
  {:else}
    <p class="rc-muted">No tasks ready to check off. Approvals are in Swipe.</p>
  {/each}
</section>

<style>
  article { border-top: 1px solid var(--rc-border); padding-top: 6px; }
  button { display: flex; align-items: center; gap: 12px; width: 100%; padding: 0; background: none; border: 0; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .tick { flex: none; width: 24px; height: 24px; text-align: center; border-radius: 50%; border: 2px solid var(--rc-accent); }
  .mentions { margin-left: auto; white-space: nowrap; background: var(--rc-surface-2); padding: 4px 8px; border-radius: 20px; }
  details, small { margin-left: 36px; }
  summary { line-height: 44px; cursor: pointer; color: var(--rc-accent); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
