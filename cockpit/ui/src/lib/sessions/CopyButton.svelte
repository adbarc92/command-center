<script lang="ts">
  // Copies a value and confirms it for a moment. Values come from transcripts: one with a line
  // break or a control character in it is never copied, because pasting it could run part of it.
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import { hasControl } from './args';

  interface Props {
    value: string;
    /** What is being copied, for the label: "folder path", "session id". */
    what: string;
  }
  let { value, what }: Props = $props();

  let phase = $state<'idle' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | null = null;

  const refused = $derived(hasControl(value));

  async function copy() {
    if (refused) return;
    try {
      await navigator.clipboard.writeText(value);
      phase = 'copied';
    } catch {
      phase = 'failed';
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => (phase = 'idle'), 1500);
  }

  const label = $derived(
    refused
      ? `The ${what} cannot be copied: it contains control characters`
      : phase === 'copied' ? 'Copied' : phase === 'failed' ? 'Could not copy; select the text instead' : `Copy ${what}`,
  );
</script>

<button type="button" class="ui-icon-btn" aria-label={label} title={label} disabled={refused} onclick={copy}>
  {#if phase === 'copied'}
    <Check size={13} aria-hidden="true" />
  {:else}
    <Copy size={13} aria-hidden="true" />
  {/if}
</button>
