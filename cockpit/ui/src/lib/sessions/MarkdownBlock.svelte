<script lang="ts">
  // One piece of Markdown: plain text at once, replaced by the rendered form when it is near
  // the visible part and has been rendered. Some text never gets that far and stays plain.
  import { flushSync } from 'svelte';
  import { markdownRenderer } from './markdown-renderer';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function makeIcon(kind: 'copy' | 'check'): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (kind === 'copy') {
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('width', '14');
      rect.setAttribute('height', '14');
      rect.setAttribute('x', '8');
      rect.setAttribute('y', '8');
      rect.setAttribute('rx', '2');
      rect.setAttribute('ry', '2');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2');
      svg.append(rect, path);
    } else {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M20 6 9 17l-5-5');
      svg.append(path);
    }
    return svg;
  }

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

  function attachCodeCopy(root: HTMLDivElement): () => void {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const cleanups: (() => void)[] = [];
    let live = true;

    for (const pre of root.querySelectorAll<HTMLPreElement>('pre')) {
      if (pre.querySelector('.md-code-copy')) continue;
      pre.classList.add('md-code-pre');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ui-icon-btn md-code-copy';
      btn.setAttribute('aria-label', 'Copy code');
      btn.setAttribute('title', 'Copy code');
      btn.append(makeIcon('copy'));

      let btnTimer: ReturnType<typeof setTimeout> | null = null;
      const reset = () => {
        btnTimer = null;
        btn.setAttribute('aria-label', 'Copy code');
        btn.setAttribute('title', 'Copy code');
        btn.removeAttribute('data-copied');
        btn.replaceChildren(makeIcon('copy'));
      };

      const onClick = async (event: MouseEvent) => {
        event.stopPropagation();
        const codeEl = pre.querySelector('code');
        const value =
          codeEl !== null
            ? (codeEl.textContent ?? '')
            : Array.from(pre.childNodes)
                .filter((node) => node !== btn)
                .map((node) => node.textContent ?? '')
                .join('');
        let ok = false;
        try {
          await navigator.clipboard.writeText(value);
          ok = true;
        } catch {
          ok = false;
        }
        if (!live) return;
        if (btnTimer !== null) {
          clearTimeout(btnTimer);
          timers.delete(btnTimer);
        }
        if (ok) {
          btn.setAttribute('aria-label', 'Copied');
          btn.setAttribute('title', 'Copied');
          btn.setAttribute('data-copied', 'true');
          btn.replaceChildren(makeIcon('check'));
        } else {
          btn.setAttribute('aria-label', 'Could not copy; select the text instead');
          btn.setAttribute('title', 'Could not copy; select the text instead');
          btn.removeAttribute('data-copied');
          btn.replaceChildren(makeIcon('copy'));
        }
        btnTimer = setTimeout(() => {
          if (btnTimer !== null) timers.delete(btnTimer);
          reset();
        }, 1500);
        timers.add(btnTimer);
      };

      btn.addEventListener('click', onClick);
      pre.append(btn);
      cleanups.push(() => {
        btn.removeEventListener('click', onClick);
        btn.remove();
      });
    }

    return () => {
      live = false;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const stop of cleanups) stop();
    };
  }

  $effect(() => {
    const wanted = text;
    const rendered = html;
    if (rendered === null) {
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
    }
    if (!rendered.includes('<pre') || !el) return;
    return attachCodeCopy(el);
  });
</script>

<!-- The HTML comes sanitised from the renderer: raw HTML escaped, then allowlisted. -->
<div bind:this={el} class:raw={html === null}>{#if html !== null}{@html html}{:else}{text}{/if}</div>

<style>
  .raw {
    white-space: pre-wrap;
  }
  div :global(pre.md-code-pre) {
    position: relative;
  }
  div :global(.md-code-copy) {
    position: absolute;
    top: var(--sp-1);
    right: var(--sp-1);
    opacity: 0;
    transition: opacity 0.12s;
    background: var(--code-bg);
  }
  div :global(pre.md-code-pre:hover .md-code-copy),
  div :global(pre.md-code-pre:focus-within .md-code-copy),
  div :global(.md-code-copy[data-copied='true']) {
    opacity: 1;
  }
  div :global(.md-code-copy[data-copied='true']) {
    color: var(--st-ok);
  }
</style>
