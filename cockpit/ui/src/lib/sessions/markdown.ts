// Markdown for transcript text. The text is untrusted: it is model output, and it quotes
// files and tool results. Two layers keep it inert:
//   1. The renderer escapes raw HTML in the source instead of passing it through, refuses
//      links that are not http(s), mailto or a path to a file, and never emits an image.
//   2. The result is parsed into a detached tree and everything outside a short list of
//      tags and attributes is removed, so a mistake in layer 1 cannot produce live markup.
//      See sanitize.ts.
// The view still has to keep link clicks from navigating the app window; see Conversation.svelte.

import { Marked, type Tokens } from 'marked';
import { fileLinkOf } from './file-links';
import { SAFE_HREF } from './markdown-links';
import { MAX_HTML, sanitize } from './sanitize';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// One long address can be repeated by many short reference links, so what links and images add
// is counted, and parsing stops when it is already more than would be shown.
let linkChars = 0;
function countLink(token: Tokens.Link | Tokens.Image): void {
  linkChars += token.href.length + (token.title?.length ?? 0);
  if (linkChars > MAX_HTML) throw new Error('Too much link text');
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text);
    },
    link(token: Tokens.Link): string {
      countLink(token);
      const label = this.parser.parseInline(token.tokens);
      const href = token.href.trim();
      // A path to a file is a link the view opens in the operator's editor, never the browser's.
      if (!SAFE_HREF.test(href)) return fileLinkOf(href) ? `<a href="${escapeHtml(href)}" data-file="">${label}</a>` : label;
      // Its title is left out: it would be shown as if the app said it.
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
    image(token: Tokens.Image): string {
      countLink(token);
      // No remote loads from a transcript: an image is shown as its description and address.
      return escapeHtml(token.text ? `[image: ${token.text}] ${token.href}` : token.href);
    },
  },
});

/** The first layer. No DOM, so the worker can run it. Slow, or throwing, on some short texts. */
export function parseMarkdown(source: string): string {
  linkChars = 0;
  return marked.parse(source, { async: false });
}

/**
 * Untrusted Markdown to HTML that is safe to hand to `{@html}`. It parses here and now, which
 * some texts can make take minutes: the app goes through `markdownRenderer()` instead.
 */
export function renderMarkdown(source: string): string {
  let html: string | null;
  try {
    html = sanitize(parseMarkdown(source));
  } catch {
    html = null;
  }
  // Text the parser cannot handle is still shown, as text.
  return html ?? `<p>${escapeHtml(source)}</p>`;
}
