<script lang="ts">
  // Copies a value and confirms it for a moment.
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';

  interface Props {
    value: string;
    /** What is being copied, for the label: "folder path", "session id". */
    what: string;
  }
  let { value, what }: Props = $props();

  let phase = $state<'idle' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function copy() {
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
    phase === 'copied' ? 'Copied' : phase === 'failed' ? 'Could not copy; select the text instead' : `Copy ${what}`,
  );
</script>

<button type="button" class="ui-icon-btn" aria-label={label} title={label} onclick={copy}>
  {#if phase === 'copied'}
    <Check size={13} aria-hidden="true" />
  {:else}
    <Copy size={13} aria-hidden="true" />
  {/if}
</button>
