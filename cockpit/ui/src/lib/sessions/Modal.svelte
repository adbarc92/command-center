<script lang="ts">
  // A small modal dialog: traps Tab, closes on Escape or a click outside, and gives focus
  // back to whatever had it. Put `data-autofocus` on the control that should start focused.
  import { onMount, type Snippet } from 'svelte';

  interface Props {
    title: string;
    onclose: () => void;
    children: Snippet;
  }
  let { title, onclose, children }: Props = $props();

  const uid = $props.id();
  let panel: HTMLDivElement;

  function focusable(): HTMLElement[] {
    return Array.from(
      panel.querySelectorAll<HTMLElement>('button:not(:disabled), select, input, textarea, a[href], [tabindex="0"]'),
    );
  }

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    (panel.querySelector<HTMLElement>('[data-autofocus]') ?? focusable()[0] ?? panel).focus();
    return () => previous?.focus?.();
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
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" onpointerdown={(e) => e.target === e.currentTarget && onclose()}>
  <div class="panel" role="dialog" aria-modal="true" aria-labelledby={uid} tabindex="-1" bind:this={panel} {onkeydown}>
    <h2 id={uid}>{title}</h2>
    {@render children()}
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 40;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: 14vh;
    background: color-mix(in srgb, var(--surface-0) 60%, transparent);
  }
  .panel {
    width: min(460px, calc(100vw - 2 * var(--sp-5)));
    padding: var(--sp-4);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-1);
    box-shadow: var(--shadow-pop);
  }
  .panel:focus-visible {
    outline: none;
  }
  h2 {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
</style>
