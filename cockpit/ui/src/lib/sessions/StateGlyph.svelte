<script lang="ts">
  // The mark of a session's state. Each has a shape of its own, so it reads without its colour;
  // the words go beside it, or in `label` where there is no room for them.
  import type { Glyph } from './attention';

  interface Props {
    glyph: Glyph;
    /** In the last stretch of its cache. */
    urgent?: boolean;
    /** Said to screen readers and shown as the tooltip. Without it the mark is decoration. */
    label?: string;
    size?: number;
  }
  let { glyph, urgent = false, label, size = 14 }: Props = $props();
</script>

<span class="ui-state" data-state={glyph} data-urgent={urgent ? '' : undefined} data-testid="state-glyph" title={label}>
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {#if glyph === 'approval'}
      <path
        fill="currentColor"
        stroke="none"
        fill-rule="evenodd"
        d="M8 1.2a6.8 6.8 0 1 0 0 13.6A6.8 6.8 0 0 0 8 1.2zM5.4 4.9h1.8v6.2H5.4zM8.8 4.9h1.8v6.2H8.8z"
      />
    {:else if glyph === 'turn'}
      <path fill="currentColor" stroke-width="1" d="M2 2.5h12v8.5H8.2L4.8 14v-3H2z" />
    {:else if glyph === 'working'}
      <path stroke-width="2" d="M13.6 8A5.6 5.6 0 1 1 8 2.4" />
    {:else if glyph === 'idle'}
      <circle cx="8" cy="8" r="4.2" />
    {:else if glyph === 'elsewhere'}
      <path stroke-width="1.4" d="M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v4h-9v-9h4" />
    {:else if glyph === 'terminal'}
      <path d="M2.5 4l4 4-4 4M8.5 12.5h5" />
    {:else}
      <circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" />
    {/if}
  </svg>
  {#if label}<span class="ui-sr">{label}.</span>{/if}
</span>

<style>
  span {
    flex: none;
    display: inline-flex;
  }
</style>
