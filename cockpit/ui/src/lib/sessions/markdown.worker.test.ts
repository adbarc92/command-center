// @vitest-environment node
// In node, so there is no DOM here: the worker does not have one either.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_HTML } from './sanitize';

interface Scope {
  onmessage: ((event: { data: { id: number; text: string } }) => void) | null;
  postMessage: (message: unknown) => void;
}
let scope: Scope;
let sent: unknown[];
const ask = (id: number, text: string) => (scope.onmessage!({ data: { id, text } }), sent[sent.length - 1]);

beforeEach(async () => {
  sent = [];
  scope = { onmessage: null, postMessage: (message) => void sent.push(message) };
  vi.stubGlobal('self', scope);
  vi.resetModules();
  await import('./markdown.worker');
  vi.unstubAllGlobals();
});

describe('markdown.worker', () => {
  it('has no DOM to use', () => {
    expect(typeof document).toBe('undefined');
  });

  it('says it is ready once it can be asked', () => {
    expect(sent).toEqual([{ ready: true }]);
    expect(scope.onmessage).not.toBeNull();
  });

  it('answers each text with its id and its Markdown as HTML, raw HTML escaped', () => {
    expect(ask(7, '**a** <img src=x>')).toEqual({ id: 7, html: '<p><strong>a</strong> &lt;img src=x&gt;</p>\n' });
    expect(ask(8, '- x')).toEqual({ id: 8, html: '<ul>\n<li>x</li>\n</ul>\n' });
    expect(sent).toHaveLength(3);
  });

  it('answers null for HTML that is too long to be shown, however it got that long', () => {
    expect(ask(1, '&'.repeat(MAX_HTML / 5))).toEqual({ id: 1, html: null });
    const some = ask(2, '&'.repeat(MAX_HTML / 5 - 2)) as { html: string };
    expect(some.html.length).toBeGreaterThan(MAX_HTML - 10);
  });

  it('answers null when the parser throws, and goes on', () => {
    expect(ask(1, `[x]: http://${'a'.repeat(10_000)}\n\n${'[x] '.repeat(1000)}`)).toEqual({ id: 1, html: null });
    expect(ask(2, '*b*')).toEqual({ id: 2, html: '<p><em>b</em></p>\n' });
  });
});
