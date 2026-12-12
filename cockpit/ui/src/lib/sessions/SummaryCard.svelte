<script lang="ts">
  // What the agent ended its turn with: the one raised card, and the largest text.
  import CopyButton from './CopyButton.svelte';
  import MarkdownBlock from './MarkdownBlock.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import { splitSummary, type TalkView } from './talk';

  interface Props {
    summary: { key: string; text: string };
    view: TalkView;
    /** Of the last turn. That of an earlier one is not raised. */
    last: boolean;
    /** It is the operator's turn. */
    yours: boolean;
    /** How many agents still work, and how many of them have not been heard of for long. */
    working: number;
    silent: number;
  }
  let { summary, view, last, yours, working, silent }: Props = $props();

  const parts = $derived(splitSummary(summary.text));
  const agents = $derived(working === 1 ? '1 agent' : `${working} agents`);
  const { whenNear, keepPlace } = $derived(view);
</script>

<section class="card" class:last aria-label="Summary" data-testid="summary" data-anchor={summary.key} data-landing={last ? '' : undefined}>
  <div class="copy-wrap">
    <CopyButton value={summary.text} what="summary" multiline />
  </div>
  {#if parts.lead !== null}
    <div class="lead md"><MarkdownBlock text={parts.lead} {whenNear} {keepPlace} /></div>
  {/if}
  {#if parts.body}
    <div class="rest md"><MarkdownBlock text={parts.body} {whenNear} {keepPlace} /></div>
  {/if}
  {#if working > 0}
    <p class="working"><StateGlyph glyph="working" /> {#if silent === working}{agents} not finished, with no word for a while{:else}{agents} still working{#if silent > 0}, {silent} of them with no word for a while{/if}{/if}</p>
  {/if}
  {#if parts.ask !== null}
    <div class="ask" data-yours={yours}>
      {#if yours}<StateGlyph glyph="turn" />{/if}<div class="md"><MarkdownBlock text={parts.ask} {whenNear} {keepPlace} /></div>
    </div>
  {/if}
</section>

<style>
  .card {
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75em;
    min-width: 0;
    padding: var(--card-pad);
    border: 1px solid var(--border-subtle);
    border-radius: var(--card-radius);
    overflow-wrap: anywhere;
  }
  .copy-wrap {
    position: absolute;
    top: var(--sp-2);
    right: var(--sp-2);
    opacity: 0;
    transition: opacity 0.12s;
    border-radius: var(--radius-sm);
    background: var(--read-bg);
  }
  .card.last .copy-wrap {
    background: var(--card-bg);
  }
  .card:hover .copy-wrap,
  .card:focus-within .copy-wrap {
    opacity: 1;
  }
  .card.last {
    border-color: var(--card-border);
    background: var(--card-bg);
    box-shadow: inset 0 1px 0 var(--surface-sheen), var(--card-shadow);
    font-size: var(--fs-summary);
    line-height: var(--lh-summary);
  }
  .lead {
    font-weight: 600;
    letter-spacing: -0.015em;
    text-wrap: balance;
  }
  .last .lead,
  .last .rest > :global(div > :is(h1, h2, h3):first-child) {
    font-size: var(--fs-summary-title);
    line-height: 1.35;
    letter-spacing: -0.018em;
  }
  .working {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .ask {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: var(--ask-pad);
    border: 1px solid var(--border-subtle);
    border-radius: var(--ask-radius);
    background: var(--surface-3);
    font-weight: 500;
  }
  .ask[data-yours='true'] {
    border-color: var(--border-subtle);
    border-left: 2px solid var(--ask-border);
    background: var(--ask-bg);
    color: var(--ask-ink);
  }
  .ask > .md {
    min-width: 0;
  }
  .ask > :global(.ui-state) {
    position: relative;
    top: 1px;
  }
</style>
