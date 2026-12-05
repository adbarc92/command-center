<script lang="ts">
  // The line between two panes. While it is dragged only a ghost of it moves: what is on either side
  // is laid out once, when it is let go, so a terminal is not resized over and over. Escape leaves it
  // where it was. With the keyboard the arrow keys move it, Home and End as far as it goes.
  interface Props {
    label: string;
    /** It is between panes side by side; else between panes one above the other. */
    upright: boolean;
    /** The value grows leftward or upward: the size of the pane after it. The arrow keys move the line, not the value. */
    reversed?: boolean;
    value: number;
    min: number;
    max: number;
    /** How far one arrow key moves it. With Shift it is four times that. */
    step: number;
    /** The value, for screen readers. */
    text?: string;
    /** The value for a place on screen, and the place for a value, in client pixels. */
    valueAt: (px: number) => number;
    placeOf: (value: number) => number;
    onset: (value: number) => void;
    /** A double click puts it where it was at first. */
    onreset: () => void;
  }
  let { label, upright, reversed = false, value, min, max, step, text, valueAt, placeOf, onset, onreset }: Props = $props();

  let bar: HTMLDivElement;
  let ghost = $state.raw<{ value: number; at: number; from: number; length: number } | null>(null);
  /** How far the pointer is from the line it holds. */
  let offset = 0;

  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const along = (event: PointerEvent) => (upright ? event.clientX : event.clientY);

  function show(to: number) {
    const box = bar.getBoundingClientRect();
    ghost = {
      value: to,
      at: placeOf(to),
      from: upright ? box.top : box.left,
      length: upright ? box.height : box.width,
    };
  }

  function onpointerdown(event: PointerEvent) {
    if (event.button !== 0) return;
    // Also keeps the keyboard where it is.
    event.preventDefault();
    bar.setPointerCapture?.(event.pointerId);
    offset = along(event) - placeOf(value);
    show(value);
  }
  function onpointermove(event: PointerEvent) {
    if (ghost) show(clamp(valueAt(along(event) - offset)));
  }
  function onpointerup() {
    const to = ghost?.value;
    ghost = null;
    if (to !== undefined && to !== value) onset(to);
  }
  function cancel() {
    ghost = null;
  }
  function onwindowkey(event: KeyboardEvent) {
    if (!ghost || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const by = (event.shiftKey ? step * 4 : step) * (reversed ? -1 : 1);
    let to: number;
    if (event.key === (upright ? 'ArrowLeft' : 'ArrowUp')) to = value - by;
    else if (event.key === (upright ? 'ArrowRight' : 'ArrowDown')) to = value + by;
    else if (event.key === 'Home') to = min;
    else if (event.key === 'End') to = max;
    else return;
    event.preventDefault();
    if (clamp(to) !== value) onset(clamp(to));
  }
</script>

<svelte:window onkeydowncapture={onwindowkey} />

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="divider"
  class:upright
  role="separator"
  tabindex="0"
  aria-orientation={upright ? 'vertical' : 'horizontal'}
  aria-label={label}
  aria-valuenow={Math.round(value)}
  aria-valuemin={min}
  aria-valuemax={max}
  aria-valuetext={text}
  title="Drag to resize. Double-click to reset."
  data-testid="divider"
  bind:this={bar}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointercancel={cancel}
  onlostpointercapture={cancel}
  ondblclick={onreset}
  {onkeydown}
></div>

{#if ghost}
  <div
    class="ghost"
    class:upright
    data-testid="divider-ghost"
    style:left={`${upright ? ghost.at : ghost.from}px`}
    style:top={`${upright ? ghost.from : ghost.at}px`}
    style:width={upright ? undefined : `${ghost.length}px`}
    style:height={upright ? `${ghost.length}px` : undefined}
  ></div>
{/if}

<style>
  /* The line is drawn by what it divides; this is what can be taken hold of. */
  .divider {
    width: 100%;
    height: 100%;
    cursor: row-resize;
    touch-action: none;
  }
  .divider.upright {
    cursor: col-resize;
  }
  .divider:hover {
    background: var(--accent-wash);
  }
  .divider:focus-visible {
    background: var(--accent);
    outline-offset: 0;
  }
  .ghost {
    position: fixed;
    z-index: var(--z-menu);
    height: var(--seam-h);
    margin-top: calc(var(--seam-h) / -2);
    background: var(--accent);
    pointer-events: none;
  }
  .ghost.upright {
    width: var(--seam-h);
    margin: 0 0 0 calc(var(--seam-h) / -2);
  }
</style>
