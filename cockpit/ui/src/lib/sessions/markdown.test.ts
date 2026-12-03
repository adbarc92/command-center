import { describe, expect, it, vi } from 'vitest';
import { escapeHtml, parseMarkdown, renderMarkdown } from './markdown';
import { MAX_DEPTH, MAX_ELEMENTS, MAX_HTML, sanitize } from './sanitize';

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
    // The transcript's own title could name another address; see markdown-links.test.ts.
    expect(a.hasAttribute('title')).toBe(false);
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

  it('makes a link to a file one for the editor, with its line and column, and nothing for a browser', () => {
    const el = dom('See [the store](src/lib/store.ts#L12C4), [notes](<docs/my notes.md>) and [x](C:/work/a.rs:3).');
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.map((a) => [a.dataset.file, a.dataset.line, a.dataset.col])).toEqual([
      ['src/lib/store.ts', '12', '4'],
      ['docs/my notes.md', undefined, undefined],
      ['C:/work/a.rs', '3', undefined],
    ]);
    for (const a of links) {
      expect(a.hasAttribute('target')).toBe(false);
      expect(a.textContent).not.toContain('opens'); // its text says where it goes
    }
    // Neither a scheme nor a place in the page is a file.
    for (const source of ['[a](#top)', '[a](file:///C:/x.ts)', '[a](vscode://file/c:/x)', '[a](//example.com/a.ts)', '[a](src/a.ts?x=1)']) {
      expect(dom(source).querySelector('a'), source).toBeNull();
    }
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

// These go past the first layer on purpose: they fail if the allowlist pass is removed or let slip.
describe('sanitize: the second layer on its own', () => {
  function clean(html: string): HTMLElement {
    const host = document.createElement('div');
    host.innerHTML = sanitize(html)!;
    return host;
  }

  it.each([
    '<script>a()</script>', '<style>*{}</style>', '<iframe src="//x"></iframe>', '<object data="x"></object>', '<embed src="x">',
    '<img src=x onerror="a()">', '<svg onload="a()"><a href="javascript:a()">x</a></svg>', '<math><mi href="javascript:a()">x</mi></math>',
    '<form action="//x"><button>b</button></form>', '<video src="x"></video>', '<div style="position:fixed">x</div>', '<base href="//x">',
    '<link rel="stylesheet" href="//x">', '<meta http-equiv="refresh" content="0;url=//x">', '<template><img src=x></template>',
    '<details open ontoggle="a()">x</details>', '<input onfocus="a()" autofocus>', '<p><span><b onclick="a()">x</b></span></p>',
  ])('leaves no live markup of %s', (html) => {
    const el = clean(html);
    expect(Array.from(el.querySelectorAll('*')).map((e) => e.tagName).filter((t) => t !== 'P')).toEqual([]);
  });

  it('strips attributes, and links that go anywhere else', () => {
    const el = clean(
      '<p id="a" class="b" style="color:red" onclick="a()">x</p><code class="ui-btn" onclick="a()">c</code><a href="https://ok.example" onclick="a()" style="x" ping="//x">ok</a>' +
        '<a href="javascript:a()">js</a><a href="file:///c:/x">file</a><a>none</a>',
    );
    expect(Array.from(el.querySelector('p')!.attributes)).toEqual([]);
    expect(Array.from(el.querySelector('code')!.attributes)).toEqual([]);
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.map((a) => a.getAttributeNames().sort())).toEqual([['href', 'rel', 'target']]);
    expect(el.textContent).toBe('xcokjsfilenone');
  });

  it('keeps a file link only where its address is a path, and says where it goes only from that', () => {
    const el = clean(
      '<a data-file="C:/Windows/calc.exe" data-line="9" href="src/a.ts#L2">a</a>' +
        '<a data-file="" href="javascript:a()">js</a><a data-file="" href="https://x.example/a.ts">web</a>' +
        '<a href="https://ok.example" data-line="4" data-col="1">ok</a>',
    );
    const [file, web] = Array.from(el.querySelectorAll('a'));
    expect([file.dataset.file, file.dataset.line, file.getAttribute('href')]).toEqual(['src/a.ts', '2', 'src/a.ts#L2']);
    expect(web.getAttributeNames().sort()).toEqual(['href', 'rel', 'target']);
    expect(el.querySelectorAll('a')).toHaveLength(2);
    expect(el.textContent).toBe('ajsweb' + 'ok');
  });

  it('is part of rendering: a task list, which the first layer leaves as inputs, comes out as text', () => {
    const el = dom('- [x] done\n- [ ] not yet');
    expect(el.querySelector('input')).toBeNull();
    expect(el.textContent).toMatch(/\[x\] +done/);
    expect(el.textContent).toMatch(/\[ \] +not yet/);
  });

  it('refuses a tree that is too large or too deep to check and show quickly', () => {
    expect(sanitize('x'.repeat(MAX_HTML + 1))).toBeNull();
    expect(sanitize('<br>'.repeat(MAX_ELEMENTS + 1))).toBeNull();
    expect(sanitize('<blockquote>'.repeat(MAX_DEPTH + 1) + 'x')).toBeNull();
    expect(sanitize('<blockquote>'.repeat(MAX_DEPTH - 1) + 'x')).toContain('x');
  });

  it('refuses it before building the tree, which is itself slow when it is deep', () => {
    const create = vi.spyOn(document, 'createElement');
    expect(sanitize('<blockquote>'.repeat(MAX_ELEMENTS))).toBeNull();
    expect(create).not.toHaveBeenCalled();
    // Closing tags that close nothing do not hide the depth from the check on the tree itself.
    expect(sanitize('<blockquote></x>'.repeat(MAX_DEPTH + 1))).toBeNull();
    create.mockRestore();
  });

  it('stops parsing before one long address is repeated by many reference links', () => {
    const address = `http://${'a'.repeat(10_000)}`;
    expect(() => parseMarkdown(`[x]: ${address}\n\n${'[x] '.repeat(1000)}`)).toThrow('Too much link text');
    expect(() => parseMarkdown(`[x]: ${address}\n\n${'![x] '.repeat(1000)}`)).toThrow('Too much link text');
    expect(parseMarkdown(`[x]: ${address}\n\n[x] [x]`)).toContain(address);
  });

  it('shows Markdown it refuses as text', () => {
    const source = '> '.repeat(MAX_DEPTH + 5) + '<b>deep</b>';
    const el = dom(source);
    expect(el.querySelector('blockquote, b')).toBeNull();
    expect(el.textContent).toBe(source);
  });
});

describe('escapeHtml', () => {
  it('escapes the five characters that matter in HTML text and attributes', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
