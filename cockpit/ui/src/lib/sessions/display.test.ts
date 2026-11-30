import { describe, expect, it } from 'vitest';
import { displayHost, displayText } from './display';

describe('displayText', () => {
  it('writes out what could reorder, hide or break up the text around it', () => {
    expect(displayText('hi ‮evil')).toBe('hi \\u{202e}evil');
    expect(displayText('a⁦b⁩؜‎‏')).toBe('a\\u{2066}b\\u{2069}\\u{61c}\\u{200e}\\u{200f}');
    expect(displayText('a\r\nb\u001b[201~\u0085  ')).toBe('a\\u{d}\\u{a}b\\u{1b}[201~\\u{85}\\u{2028}\\u{2029}');
    expect(displayText('pay​pal﻿­')).toBe('pay\\u{200b}pal\\u{feff}\\u{ad}');
  });

  it('leaves ordinary names alone, emoji included', () => {
    for (const name of ["it's & 100% (x)!^", 'ünï 漢字', 'שלום', '\u{1f469}‍\u{1f4bb} ❤️']) expect(displayText(name)).toBe(name);
  });

  it('changes nothing the second time', () => {
    expect(displayText(displayText('a‮b\n'))).toBe(displayText('a‮b\n'));
  });
});

describe('displayHost', () => {
  it('shows a plain name as it is, and any other in ASCII, so that it cannot look like another', () => {
    expect(displayHost('files-2.example.com')).toBe('files-2.example.com');
    expect(displayHost('bücher.example')).toBe('xn--bcher-kva.example');
    for (const host of ['fіles', 'files‮‍']) expect(displayHost(host)).toMatch(/^xn--[a-z0-9-]+$/);
    expect(displayHost('//?/UNC/fіles/../x')).toBe('//?/UNC/f\\u{456}les/../x');
  });
});
