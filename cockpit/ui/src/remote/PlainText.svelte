<script lang="ts">
  // Safe plain-text renderer for the phone PWA.
  // Never parses HTML or Markdown; links appear verbatim with their full URL and never navigate.
  import { splitPlainText } from './plain-text';

  interface Props {
    text: string;
  }
  let { text }: Props = $props();
  const segments = $derived(splitPlainText(text));
</script>

<span class="plain-text" data-testid="plain-text">
  {#each segments as seg, i (i)}
    {#if seg.kind === 'url'}
      <span class="plain-url" data-testid="plain-url">{seg.value}</span>
    {:else}
      {seg.value}
    {/if}
  {/each}
</span>

<style>
  .plain-text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .plain-url {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.92em;
    color: var(--rc-accent);
    text-decoration: underline dotted;
    user-select: all;
  }
</style>
