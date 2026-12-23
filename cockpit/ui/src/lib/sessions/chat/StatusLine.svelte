<script lang="ts">
  import { Button } from '../../ui';
  // The chat's model, which leads to the panel that changes it, and how full its context is.
  import type { ChatUsage } from '../chat-types';
  import { displayText } from '../display';
  import { formatTokens } from '../format';

  interface Props {
    usage: ChatUsage | null;
    onmodel: () => void;
  }
  let { usage, onmodel }: Props = $props();

  const context = $derived.by(() => {
    if (usage?.contextUsed == null) return null;
    const of = usage.contextMax == null ? '' : ` of ${formatTokens(usage.contextMax)}`;
    return `${formatTokens(usage.contextUsed)}${of} context used`;
  });
</script>

<div class="status" data-testid="status-line">
  <Button variant="ghost" small title="Change the model" onclick={onmodel}>
    {displayText(usage?.model ?? '') || 'Model'}
  </Button>
  {#if context}<span class="ui-num">{context}</span>{/if}
</div>

<style>
  .status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
