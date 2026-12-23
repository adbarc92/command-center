<script lang="ts">
  import { Button } from '../ui';
  // One turn: what the operator said, what the agent wrote and did, and what it ended with. An
  // earlier one is a single line until it is opened.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { prettyModelName } from '../model-catalog';
  import CopyButton from './CopyButton.svelte';
  import { displayText } from './display';
  import { absoluteTime } from './format';
  import InlineArtifactCard from '../ui/InlineArtifactCard.svelte';
  import SummaryCard from './SummaryCard.svelte';
  import { endingWords, firstLine, ownWords, reason, shortTime, shownError, UNIT_PARTS, type TalkView } from './talk';
  import type { Turn } from './turns';
  import WorkFold from './WorkFold.svelte';

  interface Props {
    turn: Turn;
    view: TalkView;
    last: boolean;
    /** It is the operator's turn. */
    yours: boolean;
    /** How many agents still work, and how many of them have not been heard of for long. */
    working?: number;
    silent?: number;
  }
  let { turn, view, last, yours, working = 0, silent = 0 }: Props = $props();

  const LONG_CHARS = 1200;
  const LONG_LINES = 14;

  /** What is shown for a message. */
  const wordsOf = (text: string) => (text ? ownWords(text) || '(attached context)' : '(no text)');

  const key = $derived(`t:${turn.key}`);
  const open = $derived(last || view.open(key));
  const count = $derived(view.shown(key, turn.items.length));
  const hidden = $derived(turn.items.length - count);
  const items = $derived(open ? turn.items.slice(-count) : []);
  const ending = $derived(endingWords(turn.ending));
  const shortModel = $derived(turn.model ? displayText(prettyModelName(turn.model)) : '');
  const title = $derived(turn.said ? firstLine(wordsOf(turn.said.text)) : 'The rest of an earlier turn');
  const time = $derived(shortTime(turn.said?.atMs ?? null, view.nowMs));
  const { whenNear, keepPlace } = $derived(view);

  const isLong = (text: string) => text.length > LONG_CHARS || text.split('\n', LONG_LINES + 1).length > LONG_LINES;
  const isTyped = (text: string) => /^[/!]/.test(text);
</script>

{#snippet broken(partKey: string, err: unknown)}
  <div class="problem" role="alert" data-testid="entry-error" data-anchor={partKey}>
    <strong>This part could not be shown.</strong>
    <span>{shownError(reason(err))}</span>
  </div>
{/snippet}

<!-- Markdown for the operator's own prose; what was typed as a command is shown as it is. -->
{#snippet said(part: { key: string; text: string }, caption: string | null, atMs: number | null)}
  {@const fold = `s:${part.key}`}
  {@const words = wordsOf(part.text)}
  {@const long = isLong(words)}
  {@const expanded = view.open(fold)}
  <div class="said" data-testid="said" data-anchor={part.key}>
    {#if isTyped(words) && !long}
      <div class="typed">{displayText(words)}</div>
    {:else}
      <div class="bubble md" class:cut={long && !expanded}><InlineArtifactCard text={words} {whenNear} {keepPlace} /></div>
    {/if}
    {#if long}
      <Button variant="ghost" small aria-expanded={expanded} onclick={() => view.toggle(fold)}>
        {expanded ? 'Show less' : 'Show all of it'}
      </Button>
    {/if}
    {#if caption}
      <span class="caption">{caption}</span>
    {:else if atMs !== null && time}
      <time class="caption ui-num" datetime={new Date(atMs).toISOString()} title={absoluteTime(atMs)}>{time}</time>
    {/if}
  </div>
{/snippet}

<section class="turn" class:open data-testid="turn" data-last={last}>
  {#if !last}
    <button
      type="button"
      class="line"
      aria-expanded={open}
      aria-label={open ? `Earlier turn: ${title}` : undefined}
      data-testid="turn-line"
      data-anchor={turn.key}
      onclick={() => view.toggle(key)}
    >
      <span class="chevron" class:open><ChevronRight size={14} aria-hidden="true" /></span>
      <span class="title ui-truncate">{open ? 'Earlier turn' : title}</span>
      {#if shortModel}<span class="word model" data-testid="turn-model" title={displayText(turn.model ?? '')}>{shortModel}</span>{/if}
      {#if ending}<span class="word">{ending.word}</span>{/if}
      {#if time}<span class="word ui-num">{time}</span>{/if}
    </button>
  {/if}

  {#if open}
    {#if turn.said}
      {@const part = turn.said}
      <svelte:boundary onerror={(err, reset) => view.failed(part.key, err, reset)}>
        {@render said(part, null, part.atMs)}
        {#snippet failed(err)}{@render broken(part.key, err)}{/snippet}
      </svelte:boundary>
    {:else if turn.startCut}
      <p class="quiet">The start of this turn is not shown.</p>
    {/if}
    {#if hidden > 0}
      <Button class="more" onclick={() => view.more(key, turn.items.length)}>
        Show {Math.min(hidden, UNIT_PARTS)} more of the {hidden.toLocaleString('en')} earlier parts of this turn
      </Button>
    {/if}
    {#each items as item (item.key)}
      <svelte:boundary onerror={(err, reset) => view.failed(item.key, err, reset)}>
        {#if item.kind === 'prose'}
          <div class="prose-wrap" data-anchor={item.key}>
            <div class="prose md" data-testid="prose"><InlineArtifactCard text={item.text} {whenNear} {keepPlace} /></div>
            <CopyButton value={item.text} what="message" multiline />
          </div>
        {:else if item.kind === 'work'}
          <div data-anchor={item.key}><WorkFold {item} {view} going={last && view.working} open={last && turn.ending === null} /></div>
        {:else if item.kind === 'said'}
          {@render said(item, isTyped(item.text) ? null : 'Sent while it worked', null)}
        {:else}
          {@const lead = item.agentId === null ? null : view.agent(item.agentId)}
          <div class="note" data-testid="note" data-anchor={item.key}>
            {#if lead}
              <button type="button" onclick={lead}>{displayText(item.text)} <ChevronRight size={13} aria-hidden="true" /></button>
            {:else}<span>{displayText(item.text)}</span>{/if}
          </div>
        {/if}
        {#snippet failed(err)}{@render broken(item.key, err)}{/snippet}
      </svelte:boundary>
    {/each}
    {#if ending}
      <p class="ending" data-testid="ending">{ending.line}</p>
    {/if}
    {#if turn.summary}
      {@const summary = turn.summary}
      <svelte:boundary onerror={(err, reset) => view.failed(summary.key, err, reset)}>
        <SummaryCard {summary} {view} {last} {yours} {working} {silent} />
        {#snippet failed(err)}{@render broken(summary.key, err)}{/snippet}
      </svelte:boundary>
    {/if}
    {#if last && shortModel}
      <p class="turn-model" data-testid="turn-model" title={displayText(turn.model ?? '')}>{shortModel}</p>
    {/if}
  {/if}
</section>

<style>
  .turn {
    min-width: 0;
  }
  .turn.open {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--talk-gap);
  }
  .turn.open[data-last='false'] {
    padding-bottom: var(--talk-gap);
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: calc(100% + 16px);
    margin: 0 -8px;
    padding: 7px 8px;
    border: 0;
    border-radius: var(--radius-row);
    background: none;
    font-size: var(--fs-row);
    text-align: left;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .line:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .line .title {
    flex: 1;
  }
  .chevron {
    flex: none;
    display: inline-flex;
    transition: transform 0.12s;
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  .word {
    flex: none;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .word.model {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .turn-model {
    margin: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .said {
    justify-self: end;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    max-width: var(--said-w);
    min-width: 0;
  }
  .bubble {
    max-width: 100%;
    padding: var(--said-pad);
    border-radius: var(--said-radius);
    background: var(--said-bg);
    color: var(--said-ink);
    overflow-wrap: anywhere;
  }
  .bubble.cut {
    max-height: 15em;
    overflow: hidden;
    mask-image: linear-gradient(to bottom, #000 70%, transparent);
  }
  .typed {
    max-width: 100%;
    padding: 3px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .caption {
    padding-right: 4px;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .prose-wrap {
    position: relative;
    max-width: var(--measure);
    min-width: 0;
  }
  .prose {
    overflow-wrap: anywhere;
  }
  .prose-wrap > :global(.ui-icon-btn) {
    position: absolute;
    top: 0;
    right: 0;
    opacity: 0;
    transition: opacity 0.12s;
    background: var(--read-bg);
  }
  .prose-wrap:hover > :global(.ui-icon-btn),
  .prose-wrap:focus-within > :global(.ui-icon-btn) {
    opacity: 1;
  }
  .note,
  .quiet,
  .ending {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
    overflow-wrap: anywhere;
  }
  .ending {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .note button {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    margin-left: -6px;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    text-align: left;
    color: inherit;
    cursor: pointer;
  }
  .note button:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  :global(.ui-btn.more) {
    justify-self: start;
    height: auto;
    min-height: var(--control-sm-h);
    white-space: normal;
    text-align: left;
  }
  .problem {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }
  .problem strong {
    font-weight: 600;
    color: var(--st-error);
  }
</style>
