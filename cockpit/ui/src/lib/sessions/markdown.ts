// Markdown for transcript text. The text is untrusted: it is model output, and it quotes
// files and tool results. Two layers keep it inert:
//   1. The renderer escapes raw HTML in the source instead of passing it through, refuses
//      links that are not http(s) or mailto, and never emits an image.
//   2. The result is parsed into a detached tree and everything outside a short list of
//      tags and attributes is removed, so a mistake in layer 1 cannot produce live markup.
// The view still has to keep link clicks from navigating the app window; see Transcript.svelte.

import { Marked, type Tokens } from 'marked';

const SAFE_HREF = /^(https?:\/\/|mailto:)/i;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
      const label = this.parser.parseInline(token.tokens);
      const href = token.href.trim();
      if (!SAFE_HREF.test(href)) return label;
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
      return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
    image(token: Tokens.Image): string {
      // No remote loads from a transcript: an image is shown as its description and address.
      return escapeHtml(token.text ? `[image: ${token.text}] ${token.href}` : token.href);
    },
  },
});

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'HR', 'A',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD',
]);
const DROPPED_WITH_CONTENT = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT']);
const ALLOWED_ATTRS: Record<string, readonly string[]> = {
  A: ['href', 'title', 'target', 'rel'],
  TH: ['align'],
  TD: ['align'],
  OL: ['start'],
  CODE: ['class'],
};

function sanitize(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const el of Array.from(template.content.querySelectorAll('*'))) {
    if (!template.content.contains(el)) continue; // already removed along with a parent
    const tag = el.tagName;
    if (DROPPED_WITH_CONTENT.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'INPUT') {
      // A task-list checkbox becomes its text form.
      el.replaceWith(document.createTextNode(el.hasAttribute('checked') ? '[x] ' : '[ ] '));
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      el.replaceWith(document.createTextNode(el.textContent ?? ''));
      continue;
    }
    const allowed = ALLOWED_ATTRS[tag] ?? [];
    for (const attr of Array.from(el.attributes)) {
      if (!allowed.includes(attr.name)) el.removeAttribute(attr.name);
    }
    if (tag === 'A') {
      const href = el.getAttribute('href') ?? '';
      if (!SAFE_HREF.test(href)) {
        el.replaceWith(document.createTextNode(el.textContent ?? ''));
        continue;
      }
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
    if (tag === 'CODE' && !/^language-[\w+#.-]+$/.test(el.getAttribute('class') ?? '')) {
      el.removeAttribute('class');
    }
  }
  return template.innerHTML;
}

/** Untrusted Markdown to HTML that is safe to hand to `{@html}`. */
export function renderMarkdown(source: string): string {
  let html: string;
  try {
    html = marked.parse(source, { async: false });
  } catch {
    // Text the parser cannot handle is still shown, as text.
    html = `<p>${escapeHtml(source)}</p>`;
  }
  return sanitize(html);
}
