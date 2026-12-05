// The design tokens as they come out for a palette and a mode: what app.css says, with `var()` and
// `color-mix()` worked out. Test support only.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8').replace(/\r\n/g, '\n');

export type Tokens = Record<string, string>;

/** What the rule with this selector, as it is written, sets. */
export function block(selector: string): Tokens {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`no rule ${selector}`);
  const body = css.slice(at, css.indexOf('}', at)).replace(/\/\*[^]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim().replace(/\s+/g, ' ')]));
}

export const SIZES = ':root';
export const COLOURS = ':root,\n[data-palette]';
export const BY_SYSTEM = "  :root:not([data-theme='dark']),\n  :root:not([data-theme='dark']) [data-palette]";
export const BY_CHOICE = ":root[data-theme='light'],\n:root[data-theme='light'] [data-palette]";
/** What a palette is made of. The default one is also there without its name. */
export const paletteBlock = (id: string) => block(id === 'ink' ? ":root,\n[data-palette='ink']" : `[data-palette='${id}']`);

export type Mode = 'dark' | 'light';

export function rawTokens(palette: string, mode: Mode): Tokens {
  return { ...block(SIZES), ...paletteBlock(palette), ...block(COLOURS), ...(mode === 'light' ? block(BY_CHOICE) : {}) };
}

const hex = (c: readonly number[]) => `#${c.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
const parts = (text: string) => [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16));

export function resolved(tokens: Tokens, name: string): string {
  const value = tokens[name.startsWith('--') ? name : `--${name}`];
  if (value === undefined) throw new Error(`no token ${name}`);
  return evaluate(tokens, value);
}

function evaluate(tokens: Tokens, value: string): string {
  const other = /^var\((--[a-z0-9-]+)\)$/.exec(value);
  if (other) return resolved(tokens, other[1]);
  const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(value);
  if (!mix || mix[3] === 'transparent') return value;
  const [a, b] = [mix[1], mix[3]].map((v) => parts(evaluate(tokens, v)));
  const share = Number(mix[2]) / 100;
  return hex(a.map((n, i) => n * share + b[i] * (1 - share)));
}

function linear(text: string): number[] {
  if (!/^#[0-9a-f]{6}$/.test(text)) throw new Error(`not a colour: ${text}`);
  return parts(text).map((n) => {
    const c = n / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
}

function luminance(text: string): number {
  const [r, g, b] = linear(text);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** How different two colours look: their distance in OKLab, of which 0.02 can just be seen. */
export function distance(a: string, b: string): number {
  const lab = (text: string) => {
    const [r, g, bl] = linear(text);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bl);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bl);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bl);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
  };
  const [x, y] = [lab(a), lab(b)];
  return Math.hypot(...x.map((n, i) => n - y[i]));
}
