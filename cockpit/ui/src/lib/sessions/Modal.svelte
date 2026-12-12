<script lang="ts">
  // A small modal dialog: what is behind it is inert, Tab stays inside, Escape or a click outside
  // closes it, and focus goes back to whatever had it. Put `data-autofocus` on the control that should
  // start focused.
  import { onMount, type Snippet } from 'svelte';
  import { putInFront } from './in-front';
  import { onBeside } from './switcher-go';

  interface Props {
    title: string;
    onclose: () => void;
    /** For one with a list in it. */
    wide?: boolean;
    /** Nearly the whole window, for one that is read side by side. */
    large?: boolean;
    children: Snippet;
  }
  let { title, onclose, wide = false, large = false, children }: Props = $props();

  const uid = $props.id();
  let scrim: HTMLDivElement;
  let panel: HTMLDivElement;

  function focusable(): HTMLElement[] {
    return Array.from(
      panel.querySelectorAll<HTMLElement>('button:not(:disabled), select, input, textarea, a[href], [tabindex="0"]'),
    );
  }

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    const back = putInFront(scrim);
    (panel.querySelector<HTMLElement>('[data-autofocus]') ?? focusable()[0] ?? panel).focus();
    return () => {
      back();
      previous?.focus?.();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onclose();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusable();
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    // Also from the dialog itself, which a click on its words gives the keyboard to.
    if (event.shiftKey ? at > 0 : at >= 0 && at < items.length - 1) return;
    event.preventDefault();
    items.at(event.shiftKey ? -1 : 0)!.focus();
  }

  /** The keyboard can be nowhere, when what had it has gone or been disabled. */
  function onwindowkey(event: KeyboardEvent) {
    if (!scrim.hasAttribute('inert') && !panel.contains(event.target as Node)) onkeydown(event);
  }
</script>

<svelte:window onkeydowncapture={onwindowkey} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" class:large bind:this={scrim} onmousedown={(e) => onBeside(e, onclose)}>
  <div class="panel" class:wide class:large role="dialog" aria-modal="true" aria-labelledby={uid} tabindex="-1" bind:this={panel} {onkeydown}>
    <h2 id={uid}>{title}</h2>
    {@render children()}
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: var(--z-dialog);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 10vh var(--sp-5) var(--sp-4);
    background: var(--scrim);
    backdrop-filter: blur(8px);
  }
  .panel {
    width: min(460px, 100%);
    max-height: 100%;
    padding: var(--sp-4);
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-pop);
    background: var(--surface-2);
    box-shadow: inset 0 1px 0 var(--surface-sheen), var(--shadow-pop);
  }
  .panel.wide {
    width: min(600px, 100%);
  }
  .scrim.large {
    padding: var(--sp-5);
  }
  .panel.large {
    display: flex;
    flex-direction: column;
    width: min(1400px, 100%);
    height: 100%;
    overflow: hidden;
  }
  .panel:focus-visible {
    outline: none;
  }
  h2 {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-lg);
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--fg);
  }
</style>
