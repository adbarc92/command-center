<script lang="ts">
  // One piece of Markdown: plain text at once, replaced by the rendered form when it is near
  // the visible part and has been rendered. Some text never gets that far and stays plain.
  import { flushSync } from 'svelte';
  import { markdownRenderer } from './markdown-renderer';

  interface Props {
    text: string;
    /** Calls back once when the element is on screen or nearly. Returns a way to stop waiting. */
    whenNear: (el: Element, callback: () => void) => () => void;
    /** Makes a change that may alter the element's height without moving what is being read. */
    keepPlace: (el: Element, change: () => void) => void;
  }
  let { text, whenNear, keepPlace }: Props = $props();

  const renderer = markdownRenderer();
  let el: HTMLDivElement;
  let done = $state.raw<{ text: string; html: string | null } | null>(null);
  const html = $derived(done?.text === text ? done.html : (renderer.cached(text) ?? null));

  $effect(() => {
    const wanted = text;
    if (renderer.cached(wanted) !== undefined) return;
    let live = true;
    const stop = whenNear(el, async () => {
      const result = await renderer.render(wanted);
      if (!live || result === null) return;
      keepPlace(el, () => {
        done = { text: wanted, html: result };
        flushSync();
      });
    });
    return () => {
      live = false;
      stop();
    };
  });
</script>

<!-- The HTML comes sanitised from the renderer: raw HTML escaped, then allowlisted. -->
<div bind:this={el} class:raw={html === null}>{#if html !== null}{@html html}{:else}{text}{/if}</div>

<style>
  .raw {
    white-space: pre-wrap;
  }
</style>
