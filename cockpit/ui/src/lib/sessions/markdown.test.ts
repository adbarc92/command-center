import { describe, expect, it } from 'vitest';
import { escapeHtml, renderMarkdown } from './markdown';

/** Parses rendered output the way the page would, so the assertions are about live markup. */
function dom(markdown: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderMarkdown(markdown);
  return host;
}

describe('renderMarkdown: ordinary Markdown', () => {
  it('renders prose, emphasis, lists, code and tables', () => {
    const el = dom('Some **bold** and `code`.\n\n- one\n- two\n\n```ts\nconst a = 1 < 2;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |');
    expect(el.querySelector('strong')?.textContent).toBe('bold');
    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.querySelector('pre code')?.textContent).toContain('const a = 1 < 2;');
    expect(el.querySelector('pre code')?.className).toBe('language-ts');
    expect(el.querySelectorAll('td')).toHaveLength(2);
  });

  it('gives safe links rel and target so they cannot reach back into the app', () => {
    const a = dom('See [the docs](https://example.com/a?b=1&c=2 "Docs").').querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://example.com/a?b=1&c=2');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('title')).toBe('Docs');
    expect(dom('<https://example.com>').querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('renderMarkdown: untrusted input', () => {
  const hostile = [
    '<script>window.__pwned = true</script>',
    '<img src=x onerror="window.__pwned = true">',
    '[click me](javascript:window.__pwned=true)',
    '[data](data:text/html,<script>alert(1)</script>)',
    '<a href="javascript:alert(1)">raw anchor</a>',
    '<iframe src="https://example.com"></iframe>',
    '<svg onload="alert(1)"><circle /></svg>',
    '<div style="position:fixed" onclick="alert(1)">block html</div>',
    '![tracking pixel](https://example.com/p.gif)',
    'inline <b onmouseover="alert(1)">html</b> here',
    '<details open ontoggle="alert(1)">x</details>',
    '[x](JaVaScRiPt:alert(1))',
    '[x](  javascript:alert(1))',
    '<a href="https://ok.example" onclick="alert(1)" style="color:red">attrs</a>',
  ];

  it.each(hostile)('renders %s as inert text', (source) => {
    const el = dom(source);
    expect(el.querySelector('script, img, iframe, svg, object, embed, style, details, div, b')).toBeNull();
    for (const node of Array.from(el.querySelectorAll('*'))) {
      for (const attr of Array.from(node.attributes)) {
        expect(attr.name.startsWith('on')).toBe(false);
        expect(attr.name).not.toBe('style');
        expect(attr.name).not.toBe('src');
      }
    }
    for (const a of Array.from(el.querySelectorAll('a'))) {
      expect(a.getAttribute('href')).toMatch(/^(https?:\/\/|mailto:)/i);
    }
  });

  it('keeps the escaped source readable instead of dropping it', () => {
    expect(dom('<script>alert(1)</script>').textContent).toContain('<script>alert(1)</script>');
    expect(dom('before <img src=x onerror="alert(1)"> after').textContent).toContain('<img src=x onerror="alert(1)">');
    expect(dom('<b>not bold</b>').textContent).toContain('<b>not bold</b>');
  });

  it('shows a refused link as its label and an image as its address', () => {
    const link = dom('[click me](javascript:alert(1))');
    expect(link.querySelector('a')).toBeNull();
    expect(link.textContent).toContain('click me');
    const image = dom('![a chart](https://example.com/chart.png)');
    expect(image.querySelector('img')).toBeNull();
    expect(image.textContent).toContain('https://example.com/chart.png');
  });

  it('does not run anything when the output is put in the document', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML = renderMarkdown('<script>window.__pwned = true</script><img src=x onerror="window.__pwned = true">');
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    host.remove();
  });

  it('escapes HTML inside code spans and code blocks', () => {
    const el = dom('`<script>a</script>`\n\n```html\n<img onerror=x>\n```');
    expect(el.querySelector('script, img')).toBeNull();
    expect(el.querySelector('code')?.textContent).toBe('<script>a</script>');
  });
});

describe('escapeHtml', () => {
  it('escapes the five characters that matter in HTML text and attributes', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
