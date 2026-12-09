<script lang="ts">
  // Copies a value and confirms it for a moment. Values come from transcripts: by default one with
  // a line break or a control character in it is never copied, because pasting it could run part of
  // it. With `multiline`, newlines, carriage returns and tabs are allowed, while dangerous C0/DEL
  // control characters are still refused.
  import { onDestroy } from 'svelte';
  import { hasControl } from './args';

  // Permits \t (0x09), \n (0x0a), and \r (0x0d); refuses remaining C0 controls and DEL.
  // eslint-disable-next-line no-control-regex
  const MULTILINE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
  const COPY_PATH =
    'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2ZM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2';
  const CHECK_PATH = 'M20 6 9 17l-5-5';

  interface Props {
    value: string;
    /** What is being copied, for the label: "folder path", "session id". */
    what: string;
    /** Allow multiline prose or code (\n, \r, \t) while still refusing dangerous control characters. */
    multiline?: boolean;
  }
  let { value, what, multiline = false }: Props = $props();

  let phase = $state<'idle' | 'copied' | 'failed'>('idle');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let gone = false;

  const refused = $derived(multiline ? MULTILINE_CONTROL.test(value) : hasControl(value));

  onDestroy(() => {
    gone = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });

  async function copy() {
    if (refused) return;
    try {
      await navigator.clipboard.writeText(value);
      if (gone) return;
      phase = 'copied';
    } catch {
      if (gone) return;
      phase = 'failed';
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      phase = 'idle';
    }, 1500);
  }

  const label = $derived(
    refused
      ? `The ${what} cannot be copied: it contains control characters`
      : phase === 'copied' ? 'Copied' : phase === 'failed' ? 'Could not copy; select the text instead' : `Copy ${what}`,
  );
</script>

<button type="button" class="ui-icon-btn" aria-label={label} title={label} disabled={refused} onclick={copy}>
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={phase === 'copied' ? CHECK_PATH : COPY_PATH} />
  </svg>
</button>
