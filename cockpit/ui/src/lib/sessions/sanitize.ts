// The allowlist pass every piece of rendered Markdown goes through on the page, over a tree
// that is not attached to the document. See markdown.ts for the layer before it.

import { fileLinkOf } from './file-links';
import { labelLinks, linkTarget } from './markdown-links';

// Bounds on the work done on the page for one text.
export const MAX_HTML = 300_000;
export const MAX_ELEMENTS = 2000;
export const MAX_DEPTH = 40;
const ALLOWED_TAGS = new Set([
  'P', 'BR', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'HR', 'A',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD',
]);
const DROPPED_WITH_CONTENT = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT']);
const ALLOWED_ATTRS: Record<string, readonly string[]> = {
  A: ['href', 'target', 'rel', 'data-file', 'data-line', 'data-col'],
  TH: ['align'],
  TD: ['align'],
  OL: ['start'],
  CODE: ['class'],
};

/** Counted before anything is built: building a tree that is too deep is what takes long. */
function tooManyTags(html: string): boolean {
  let count = 0;
  let depth = 0;
  for (const [, close, name] of html.matchAll(/<(\/?)([a-z]+)/gi)) {
    if (close) depth--;
    else if (++count > MAX_ELEMENTS) return true;
    else if (!/^(br|hr|img|input)$/i.test(name) && ++depth > MAX_DEPTH) return true;
  }
  return false;
}

/** True when an element is nested more than MAX_DEPTH deep. Visits in document order, so parents come first. */
function tooDeep(root: DocumentFragment): boolean {
  const depths = new Map<Node, number>([[root, 0]]);
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const depth = (depths.get(el.parentNode!) ?? 0) + 1;
    if (depth > MAX_DEPTH) return true;
    depths.set(el, depth);
  }
  return false;
}

/**
 * Removes everything outside the allowlist. Null when the HTML is too large or too deep to check
 * without holding up the page; the caller then shows the source as text.
 */
export function sanitize(html: string): string | null {
  if (html.length > MAX_HTML || tooManyTags(html)) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  if (tooDeep(template.content)) return null;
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
    if (tag === 'A' && el.hasAttribute('data-file')) {
      // A path to a file, read again here: what the view opens is only what these say.
      const file = fileLinkOf(el.getAttribute('href') ?? '');
      if (!file) {
        el.replaceWith(document.createTextNode(el.textContent ?? ''));
        continue;
      }
      el.setAttribute('data-file', file.path);
      for (const [name, value] of [['data-line', file.line], ['data-col', file.col]] as const) {
        if (value === undefined) el.removeAttribute(name);
        else el.setAttribute(name, String(value));
      }
      el.removeAttribute('target');
      el.removeAttribute('rel');
    } else if (tag === 'A') {
      const target = linkTarget(el.getAttribute('href') ?? '');
      if (!target) {
        el.replaceWith(document.createTextNode(el.textContent ?? ''));
        continue;
      }
      el.setAttribute('href', target);
      for (const name of ['data-line', 'data-col']) el.removeAttribute(name);
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
    if (tag === 'CODE' && !/^language-[\w+#.-]+$/.test(el.getAttribute('class') ?? '')) {
      el.removeAttribute('class');
    }
  }
  // Once the text is what it will be.
  labelLinks(template.content);
  return template.innerHTML;
}
