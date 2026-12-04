<script lang="ts">
  // What every card shares: the box, and its keys. They act only while the focus is in the card.
  // Coming in by keyboard holds them (guard.ts), so a key meant for somewhere else answers nothing.
  import type { Snippet } from 'svelte';
  import { hold, isModifier, pressKey, type GuardState } from '../guard';

  interface Props {
    label: string;
    /** Answered elsewhere: nothing here answers any more. */
    stale: boolean;
    /** Esc: deny, then interrupt. */
    ondeny: () => void;
    oninterrupt: () => void;
    onnumber?: (n: number) => void;
    children: Snippet;
  }
  let { label, stale, ondeny, oninterrupt, onnumber, children }: Props = $props();

  let guard = $state.raw<GuardState | null>(null);
  let pointer = false;

  function arrive(e: FocusEvent & { currentTarget: HTMLElement }) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    guard = pointer ? null : hold(Date.now());
  }

  function press() {
    pointer = true;
    guard = null;
  }

  function key(e: KeyboardEvent) {
    if (stale) return;
    // Tab leaves, and chords are the app's; but a modified Enter or Space still presses a button.
    const chord = (e.ctrlKey || e.metaKey || e.altKey) && e.key !== 'Enter' && e.key !== ' ';
    if (guard) {
      if (e.key === 'Tab' || chord || isModifier(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      guard = pressKey(guard, { key: e.key, repeat: e.repeat, composing: e.isComposing }, Date.now());
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ondeny();
      oninterrupt();
      return;
    }
    const typing = e.target instanceof HTMLTextAreaElement || (e.target instanceof HTMLInputElement && e.target.type === 'text');
    if (!typing && onnumber && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      onnumber(Number(e.key));
    }
  }
</script>

<svelte:window onpointerup={() => (pointer = false)} />

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="card"
  role="group"
  aria-label={label}
  tabindex="0"
  data-testid="chat-card"
  onfocusin={arrive}
  onpointerdown={press}
  onkeydown={key}
>
  {@render children()}
  {#if stale}
    <p class="note" role="status">Already answered</p>
  {:else if guard}
    <p class="note" role="status">Keys are held. Pause, then press <kbd class="ui-kbd">Enter</kbd>, or click the card.</p>
  {/if}
</div>

<style>
  .card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75em;
    min-width: 0;
    padding: var(--card-pad);
    border: 1px solid var(--ask-border);
    border-radius: var(--card-radius);
    background: var(--card-bg);
    box-shadow: var(--card-shadow);
    font-size: var(--fs-summary);
    line-height: var(--lh-summary);
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .card :global(:is(h3, p)) {
    margin: 0;
  }
  .card :global(h3) {
    font-size: var(--fs-summary-title);
    font-weight: 600;
    line-height: 1.35;
  }
  .card :global(.actions) {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .note {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
