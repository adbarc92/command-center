<script lang="ts">
  import MarkdownBlock from '../sessions/MarkdownBlock.svelte';
  import { DIFF_MAX_LINES, type Diff } from '../sessions/talk';
  import { inlineScreenshot } from './screenshot';

  let { text = '', diff, screenshot, title = 'Screenshot', whenNear, keepPlace }: {
    text?: string;
    diff?: Diff;
    screenshot?: string;
    title?: string;
    whenNear?: (el: Element, callback: () => void) => () => void;
    keepPlace?: (el: Element, change: () => void) => void;
  } = $props();

  // Preserve normal Markdown (including its lazy rendering and copy controls) for mixed prose.
  const image = $derived(text.startsWith('![') ? /^!\[([^\]\n]*)\]\((data:image\/[^)]+)\)$/.exec(text) : null);
  const source = $derived(screenshot ?? image?.[2] ?? null);
  const lines = $derived.by(() => {
    if (diff) return diff.lines;
    if (!text.startsWith('```diff\n') || !text.endsWith('\n```')) return null;
    const body = text.slice(8, -4);
    const rows = body.split('\n', DIFF_MAX_LINES + 1);
    if (rows.length > DIFF_MAX_LINES || body.includes('```')) return null;
    return rows.map(line => ({ sign: line[0] ?? '', text: line.slice(1) }));
  });
</script>

{#if lines}
  <pre class="diff" aria-label="Change" data-testid="diff">{#each lines as line, n (n)}<span data-sign={line.sign}>{line.sign}{diff ? ' ' : ''}{line.text}</span>{/each}</pre>
{:else if inlineScreenshot(source)}
  <img src={source} alt={image?.[1] || title} loading="lazy" />
{:else if screenshot}
  <span>Preview unavailable. Only embedded screenshots can be displayed.</span>
{:else}
  <MarkdownBlock {text} whenNear={whenNear ?? ((_, run) => { run(); return () => {}; })} keepPlace={keepPlace ?? ((_, run) => run())} />
{/if}

<style>
  img {
    display: block;
    max-width: 100%;
    max-height: 68vh;
    margin: auto;
    object-fit: contain;
    border-radius: var(--radius);
  }
  .diff {
    margin: 0;
    max-height: 340px;
    overflow: auto;
    background: var(--code-bg);
    border-radius: var(--radius);
    font: var(--fs-sm)/1.6 var(--font-mono);
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .diff span { display: block; min-height: 1lh; padding-inline: var(--sp-2); }
  .diff [data-sign='-'] { color: var(--st-error); background: var(--st-error-wash); }
  .diff [data-sign='+'] { color: var(--fg); background: var(--surface-3); }
</style>
