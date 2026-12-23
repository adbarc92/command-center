<script lang="ts">
  import { Badge } from '../ui';
  import { displayText } from '../sessions/format';
  import ApprovalBatchCard from './ApprovalBatchCard.svelte';
  import ScreenshotLightbox from './ScreenshotLightbox.svelte';
  import type { ApprovalQueue } from './store.svelte';

  let { queue, first, source }: { queue: ApprovalQueue; first: string; source: string } = $props();
  const cards = $derived([...queue.cards.filter(c => c.id === first), ...queue.cards.filter(c => c.id !== first)]);
  const preview = $derived(queue.lightbox());
</script>

<section aria-label="Approval queue" data-testid="approval-queue">
  <header>
    <strong>{displayText(source)}</strong>
    <span role="status">{queue.pendingCount()} pending</span>
    <Badge tone={queue.killSwitchLevel() ? 'error' : 'ok'}>Kill switch L{queue.killSwitchLevel()}</Badge>
  </header>
  <p>Staged locally until the feed changes or the window closes. Nothing is sent or executed.</p>
  {#each cards as card (card.id)}
    <ApprovalBatchCard {card} {queue} />
  {/each}
</section>
{#if preview}
  <ScreenshotLightbox {...preview} onclose={queue.closeLightbox} />
{/if}

<style>
  section { display: grid; gap: var(--sp-3); margin-bottom: var(--space-panel); }
  header { display: flex; gap: var(--sp-2); flex-wrap: wrap; align-items: center; }
  strong { flex: 1; overflow-wrap: anywhere; }
  p { margin: 0; color: var(--fg-muted); font-size: var(--fs-sm); }
</style>
