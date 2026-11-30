// Parses Markdown off the page's thread. See markdown-renderer.ts, which starts this and stops
// it when a text takes too long.

import { parseMarkdown } from './markdown';
import { MAX_HTML } from './sanitize';

interface Scope {
  onmessage: ((event: { data: { id: number; text: string } }) => void) | null;
  postMessage(message: unknown): void;
}
const scope = self as unknown as Scope;

scope.onmessage = ({ data: { id, text } }) => {
  let html: string | null = null;
  try {
    html = parseMarkdown(text);
    // A short text can repeat a long link many times; that must not reach the page.
    if (html.length > MAX_HTML) html = null;
  } catch {
    // Shown as text.
  }
  scope.postMessage({ id, html });
};
scope.postMessage({ ready: true });
