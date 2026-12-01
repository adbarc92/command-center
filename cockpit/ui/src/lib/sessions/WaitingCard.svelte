<script lang="ts">
  // The agent itself says that it waits for an answer. What it asks is shown when the transcript has
  // it whole; it is answered in its terminal, and nowhere else.
  import { displayText } from './display';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import type { ByPointer } from './store.svelte';
  import type { ToolCall } from './turns';

  interface Props {
    /** Its calls that have no result. */
    pending: readonly ToolCall[];
    /** It runs in another window. */
    elsewhere: boolean;
    /** Goes to its terminal. Without it there is none to go to. */
    onterminal?: (by: ByPointer) => void;
  }
  let { pending, elsewhere, onterminal }: Props = $props();

  const questions = $derived(pending.findLast((call) => call.questions.length > 0)?.questions ?? []);
  /** It could be any of several. */
  const call = $derived(questions.length === 0 && pending.length === 1 ? pending[0] : null);
</script>

<section class="card" aria-label="Waiting for your answer" data-testid="waiting-card" data-anchor="waiting" data-landing>
  <h3><StateGlyph glyph="approval" /> The agent waits for your answer{elsewhere ? ' in another window' : ''}</h3>
  {#each questions as question, i (i)}
    <p class="question">{displayText(question.text)}</p>
    {#if question.choices.length > 0}
      <ol>
        {#each question.choices as choice, c (c)}<li>{displayText(choice)}</li>{/each}
      </ol>
    {/if}
  {/each}
  {#if call && (call.target || call.name)}
    <p class="call">Its last step has no result yet:</p>
    <pre>{displayText(call.target ?? call.name)}</pre>
  {/if}
  {#if onterminal}
    <div>
      <button type="button" class="ui-btn primary" onclick={(e) => onterminal({ pointer: byPointer(e) })}>Answer in terminal</button>
    </div>
  {/if}
</section>

<style>
  .card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75em;
    min-width: 0;
    padding: var(--card-pad);
    border: 1px solid var(--card-border);
    border-radius: var(--card-radius);
    background: var(--ask-bg);
    box-shadow: var(--card-shadow);
    font-size: var(--fs-summary);
    line-height: var(--lh-summary);
    color: var(--ask-ink);
    overflow-wrap: anywhere;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    font-size: var(--fs-summary-title);
    font-weight: 600;
    line-height: 1.35;
  }
  p,
  ol {
    margin: 0;
  }
  ol {
    padding-left: 1.5em;
  }
  .question {
    white-space: pre-wrap;
  }
  .call {
    font-size: var(--fs-md);
  }
  pre {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--code-bg);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--fg);
    white-space: pre-wrap;
  }
</style>
