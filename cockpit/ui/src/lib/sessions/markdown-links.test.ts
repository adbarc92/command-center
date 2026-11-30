import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';
import { describeTarget, labelLinks, linkTarget } from './markdown-links';
import { sanitize } from './sanitize';

function link(markdown: string): HTMLAnchorElement | null {
  const host = document.createElement('div');
  host.innerHTML = renderMarkdown(markdown);
  return host.querySelector('a');
}
const shown = (markdown: string) => link(markdown)!.textContent;

describe('what is judged is what is shown', () => {
  // Turned around on screen, 'moc.buhtig' is read as github.com.
  it.each(['\u202e', '\u202d', '\u202b', '\u2067', '\u2068'])('text direction controls are taken out (%j)', (ch) => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdown(`see ${ch}[moc.buhtig](https://evil.example) and more`);
    expect(host.textContent).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
    expect(host.querySelector('a')!.textContent).toContain('moc.buhtig');
    host.innerHTML = renderMarkdown(`[${ch}moc.buhtig](https://evil.example)`);
    expect(host.textContent).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });

  // Characters that leave no mark but are not all format characters.
  it.each(['\u034f', '\u115f', '\u1160', '\u3164', '\uffa0', '\u17b4', '\ufe0f', '\u{e0100}', '\u2800'])(
    'an unseen character does not hide an address (%j)',
    (ch) => {
      expect(shown(`[github${ch}.com](https://evil.example)`)).toContain('(opens https://evil.example/)');
      expect(shown(`[github.${ch}com](https://evil.example)`)).toContain('(opens https://evil.example/)');
      expect(shown(`[git${ch}hub.com](https://evil.example)`)).toContain('(opens https://evil.example/)');
    },
  );

  // The address parser drops tabs and line breaks, so a label can be the address to it and
  // another one to the reader.
  it.each(['\t', '\n', '\r\n'])('a break inside the label is not dropped (%j)', (ch) => {
    const link = (label: string, href: string) => {
      const root = document.createDocumentFragment();
      const a = document.createElement('a');
      a.setAttribute('href', href);
      a.textContent = label;
      root.append(a);
      labelLinks(root);
      return a.textContent!;
    };
    expect(link(`https://bank.example${ch}.evil.example/`, 'https://bank.example.evil.example/')).toContain(
      '(opens https://bank.example.evil.example/)',
    );
    expect(link(`https://bank.example/a${ch}b`, 'https://bank.example/ab')).toContain('(opens ');
  });

  // Shown as a space: what is before it is read as the whole address.
  it.each(['\u2800', '\u3164', '\uffa0', '\u115f', '\u1160'])('a character shown as a blank always says where the link goes (%j)', (ch) => {
    const label = `https://bank.example${ch}.evil.example/`;
    expect(shown(`[${label}](https://bank.example.evil.example/)`)).toContain('(opens https://bank.example.evil.example/)');
    expect(shown(`[bank.example${ch}evil](https://bank.exampleevil/)`)).toContain('(opens ');
    expect(shown(`[${label}](${label})`) ?? '(opens ').toContain('(opens ');
  });

  // The parser keeps these in the path, or the host, and a reader takes them for a slash.
  it.each(['\u2044', '\u2215', '\u29f8'])('a look-alike slash in a label that is the address itself (%j)', (ch) => {
    const href = `https://bank.example/a${ch}b`;
    const root = document.createDocumentFragment();
    const a = document.createElement('a');
    a.setAttribute('href', href);
    a.textContent = href;
    root.append(a);
    labelLinks(root);
    expect(a.textContent).toContain('(opens https://bank.example/a%');
  });

  it('an address in another script that is its own label stays as it is', () => {
    expect(shown('[https://münchen.example/straße](https://münchen.example/straße)')).toBe('https://münchen.example/straße');
    expect(shown('[https://例え.example/](https://例え.example/)')).toBe('https://例え.example/');
  });
  it('leaves an honest link and text in other scripts alone', () => {
    expect(shown('[https://github.com/a/b](https://github.com/a/b)')).toBe('https://github.com/a/b');
    expect(shown('[שלום עולם](https://example.com)')).toBe('שלום עולם');
    expect(shown('[thanks ❤️](https://example.com)')).toBe('thanks ❤️');
  });
});
describe('a link says where it goes when its text says somewhere else', () => {
  it.each([
    ['[https://github.com/login](https://evil.example/x "https://github.com/login")', 'evil.example/x'],
    ['[github.com](https://evil.example)', 'evil.example'],
    ['[GitHub.com/login](https://evil.example/github.com/login)', 'evil.example'],
    ['[www.github.com](https://github.com.evil.example)', 'github.com.evil.example'],
    ['[Sign in at **github**.com now](https://evil.example)', 'evil.example'],
    ['[git\u200bhub.com](https://evil.example)', 'evil.example'],
    ['[github\uff0ecom](https://evil.example)', 'evil.example'],
    ['[github\u3002com](https://evil.example)', 'evil.example'],
    ['[https:\u2215\u2215github.com\u2215login](https://evil.example)', 'evil.example'],
    ['[https://github.com@login](https://evil.example)', 'evil.example'],
    ['[https://github.com@evil.example/](https://github.com@evil.example/)', 'https://evil.example/'],
    ['[https://github.com/a/b](https://github.com/evil/b)', 'https://github.com/evil/b'],
    ['[https://github.com](https://github.com:8443)', 'github.com:8443'],
    ['[https://10.0.0.1/](https://10.0.0.2/)', '10.0.0.2'],
    ['[https://intranet/](https://evil.example/)', 'evil.example'],
    ['[https://[::1]/](https://evil.example/)', 'evil.example'],
    ['[http://localhost:3000](https://evil.example)', 'evil.example'],
    ['[help@bank.example](mailto:a@evil.example)', 'a@evil.example'],
    ['[https://bank.example](mailto:a@evil.example)', 'a@evil.example'],
    ['[g\u0456thub.com](https://evil.example)', 'evil.example'],
    [`[${'x'.repeat(600)}](https://evil.example)`, 'evil.example'],
    // The scheme is part of the address.
    ['[https://bank.example/login](http://bank.example/login)', 'http://bank.example/login'],
    ['[https://bank.example](http://bank.example)', 'http://bank.example/'],
    ['[https:\u2215\u2215bank.example](http://bank.example)', 'http://bank.example/'],
    ['[ftp://bank.example](https://bank.example)', 'https://bank.example/'],
  ])('%s', (source, target) => {
    expect(shown(source)).toMatch(/ \(opens [^()]+\)$/);
    expect(shown(source)!.split(' (opens ')[1]).toContain(target);
  });

  // What is read as one address can begin before the link, go on after it, or be several links.
  it.each([
    ['[github](https://evil.example)[.com](https://evil.example)', 'github (opens https://evil.example/).com (opens https://evil.example/)'],
    ['[github](https://evil.example).com/login', 'github (opens https://evil.example/).com/login'],
    ['github.com[/login](https://evil.example)', 'github.com/login (opens https://evil.example/)'],
    ['github[.com](https://evil.example)', 'github.com (opens https://evil.example/)'],
    ['**github**[.com](https://evil.example)', 'github.com (opens https://evil.example/)'],
    ['`github`[.](https://evil.example)_com_', 'github. (opens https://evil.example/)com'],
    ['git\u200bhub\u200b[\u200b.com](https://evil.example)', ' (opens https://evil.example/)'],
    ['github[\uff0ecom](https://evil.example)', ' (opens https://evil.example/)'],
    ['https://[intranet](https://evil.example)', 'intranet (opens https://evil.example/)'],
    ['https://[bank.example](http://bank.example)', 'bank.example (opens http://bank.example/)'],
    ['[https://](https://evil.example)github.com', '(opens https://evil.example/)github.com'],
    ['[https://user@](https://evil.example)github.com', '(opens https://evil.example/)github.com'],
    ['github.com@[evil.example](https://evil.example)', 'evil.example (opens https://evil.example/)'],
    ['10.0.0.[1](https://evil.example)', '1 (opens https://evil.example/)'],
    ['[trusted.example](https://trusted.example)s', 'trusted.example (opens https://trusted.example/)s'],
    ['github.com/[a/b](https://github.com/evil/b)', 'a/b (opens https://github.com/evil/b)'],
    ['[me@bank.example](mailto:me@bank.example)s', 'me@bank.example (opens mailto:me@bank.example)s'],
    [`github${'x'.repeat(400)}[.com](https://evil.example)`, '.com (opens https://evil.example/)'],
  ])('counting the text around it: %s', (source, text) => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdown(source);
    expect(host.textContent).toContain(text);
  });

  it('cannot be turned around by its own text', () => {
    const text = shown('[\u202emoc.buhtig \u2066github.com](https://evil.example)')!;
    expect(text).toContain(' (opens https://evil.example/)');
    expect(text).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it('always shows the whole host, and cuts a long path', () => {
    const host = `github.com.${'a.'.repeat(60)}evil.example`;
    const text = shown(`[github.com](https://${host}/${'p'.repeat(5000)})`)!;
    expect(text.length).toBeLessThan(400);
    expect(text).toContain(`https://${host}/ppp`);
  });

  it('is part of the second layer too', () => {
    expect(sanitize('<a href="https://evil.example/">github.com</a>')).toContain('(opens https://evil.example/)');
  });
});

describe('a link whose text agrees with it, or names no address, is left alone', () => {
  it.each([
    ['See [the docs](https://example.com/a?b=1&c=2 "Docs").', 'the docs'],
    ['<https://example.com>', 'https://example.com'],
    ['https://example.com/a?u=https://other.example/b', 'https://example.com/a?u=https://other.example/b'],
    ['https://exämple.com/ü', 'https://exämple.com/ü'],
    ['www.example.com/x', 'www.example.com/x'],
    ['[example.com](https://www.example.com/)', 'example.com'],
    ['[example.com/a](https://example.com/a/)', 'example.com/a'],
    ['[https://example.com/a](https://example.com/a#L3)', 'https://example.com/a'],
    ['[https://example.com/abc…](https://example.com/abcdef)', 'https://example.com/abc…'],
    ['[Read it on example.com.](https://example.com/anything)', 'Read it on example.com.'],
    ['[#12](https://github.com/a/b/pull/12)', '#12'],
    ['[v1.2](https://github.com/a/b/releases/v1.2)', 'v1.2'],
    ['me@example.com', 'me@example.com'],
    ['first.last@example.com', 'first.last@example.com'],
    ['[write to us](mailto:me@example.com)', 'write to us'],
    ['[http://example.com/a](https://example.com/a)', 'http://example.com/a'],
    // The text around it is its own.
    ['Go to [the docs](https://example.com). Then github.com.', 'the docs'],
    ['github.com ([source](https://example.com/a))', 'source'],
    ['As github.com says[[1]](https://example.com/a), it is.', '[1]'],
    ['(https://example.com/a).', 'https://example.com/a'],
    ['"[https://example.com/a](https://example.com/a)"(note)', 'https://example.com/a'],
    ['Is it https://example.com/a?!', 'https://example.com/a'],
    ['https://[example.com/a](https://example.com/a)/', 'example.com/a'],
    ['example.com/[docs](https://example.com/docs)', 'docs'],
    ['Email:[me@example.com](mailto:me@example.com).', 'me@example.com'],
    ['\u8bbf\u95ee[example.com](https://example.com)\u83b7\u53d6\uff0c\u8c22\u8c22', 'example.com'],
    ['[example.com](https://example.com)\uc5d0\uc11c', 'example.com'],
    ['\u0648[example.com](https://example.com)', 'example.com'],
    ['a. github\n\n[.com is a domain](https://example.com)', '.com is a domain'],
    ['github<br>\n- [docs](https://example.com)', 'docs'],
    ['github  \n[docs](https://example.com).', 'docs'],
    ['| github. | [com](https://example.com) |\n|---|---|', 'com'],
  ])('%s', (source, text) => {
    expect(shown(source)).toBe(text);
  });
});

describe('the address of a link', () => {
  it('is the one that is opened: plain ASCII, with nothing hidden in it', () => {
    for (const href of ['https://g\u0456thub.com/\u202ex', 'https://a.example/\u2028b\u0085c', 'mailto:a\u202e@b.example?subject=\u202dx']) {
      const target = linkTarget(href)!;
      expect(target).toMatch(/^[\x21-\x7e]+$/);
      expect(sanitize(`<a href="${href}">x</a>`)).toContain(`href="${target}"`);
    }
    expect(linkTarget('https://g\u0456thub.com')).toContain('xn--');
  });

  it('carries no text of the transcript in a tooltip', () => {
    expect(link('[x](https://evil.example "https://github.com")')!.hasAttribute('title')).toBe(false);
    expect(sanitize('<a href="https://evil.example" title="https://github.com">x</a>')).not.toContain('title');
  });

  it('is not a link when it is not an address at all', () => {
    expect(link('[x](https://)')).toBeNull();
    expect(sanitize('<a href="http://[">x</a>')).toBe('x');
    expect(linkTarget('javascript:alert(1)')).toBeNull();
    expect(linkTarget('file:///c:/x')).toBeNull();
  });

  it('is described with the host apart, whatever the address pretends', () => {
    expect(describeTarget('https://github.com@evil.example/x')).toEqual({ host: 'evil.example', address: 'https://github.com@evil.example/x' });
    expect(describeTarget('mailto:a@evil.example')).toEqual({ host: null, address: 'mailto:a@evil.example' });
    expect(describeTarget(`https://a.example/${'x'.repeat(9000)}`).address.length).toBeLessThan(500);
    expect(describeTarget('no address').host).toBeNull();
  });

  it('is worked out quickly for hostile text', () => {
    const started = performance.now();
    for (const unit of ['a.', 'a.bb/', '.', '-', '…', ')', 'https://', 'a.bb ', 'evil.example ', '@', ':']) {
      for (const size of [499, 250_000]) sanitize(`<a href="https://evil.example/">${unit.repeat(size / unit.length)}</a>`);
      sanitize(`<a href="https://evil.example/">evil.example/${unit.repeat(Math.floor(400 / unit.length))}a</a>`.repeat(600));
      sanitize(`<a href="https://evil.example/">x</a>${unit.repeat(Math.floor(250 / unit.length))}`.repeat(600));
    }
    expect(performance.now() - started).toBeLessThan(45_000); // 44 texts; jsdom parses addresses slowly, and a busy machine slower
  }, 60_000);
});
