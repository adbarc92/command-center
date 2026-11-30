// Dim text (SGR 2) in a terminal. xterm.js draws it at half strength, which is less than can be read
// in either theme, and its own contrast setting asks for half as much of dim text. So these are the
// rules that put a colour of its own in place: as far towards the background as the contrast allows.

import type { TerminalTheme } from './terminal';

type Rgb = readonly [number, number, number];

export function parseHex(text: string): Rgb | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(text.trim())?.[1];
  return hex ? [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb : null;
}

const toHex = (c: Rgb): string => `#${c.map((n) => n.toString(16).padStart(2, '0')).join('')}`;

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((n) => {
    const s = n / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `from` as it is when dim on `on`, or `plain` where even its full strength would not be read. */
export function dimmed(from: Rgb, on: Rgb, least: number, plain: Rgb): Rgb {
  const source = contrast(from, on) >= least ? from : plain;
  for (let strength = 0.5; strength < 1; strength += 0.02) {
    const c = source.map((n, i) => Math.round(on[i] + (n - on[i]) * strength)) as unknown as Rgb;
    if (contrast(c, on) >= least) return c;
  }
  return source;
}

/** What programs mean by the colours after the sixteen: a cube of 216, then 24 greys. */
function paletteColour(n: number): Rgb {
  if (n >= 232) return [0, 1, 2].map(() => 8 + (n - 232) * 10) as unknown as Rgb;
  const at = n - 16;
  const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return [level(Math.floor(at / 36)), level(Math.floor(at / 6) % 6), level(at % 6)];
}

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const SIXTEEN = [...NAMES, ...NAMES.map((n) => `bright${n[0].toUpperCase()}${n.slice(1)}`)];

/** The class of what is on the foreground colour. */
const INVERTED = 257;
/** Ahead of xterm's own rules. */
const DIM = '.xterm .xterm-rows span.xterm-dim';

/** Empty where nothing is asked for, or the colours are not known. */
export function dimRules({ background, foreground, ansi = {}, minContrast = 1, dimContrast }: TerminalTheme): string {
  const on = parseHex(background);
  const plain = parseHex(foreground);
  if (!dimContrast || !on || !plain) return '';
  const colour = (from: Rgb) => toHex(dimmed(from, on, dimContrast, plain));
  // On a colour, dim text has no hue: what can be read there does not depend on what it would have been.
  const onColour = (n: number, bg: Rgb) => {
    const text = contrast(on, bg) > contrast(plain, bg) ? on : plain;
    return `${DIM}.xterm-bg-${n}:not(.xterm-cursor) { color: ${toHex(dimmed(text, bg, dimContrast, text))} !important; }`;
  };
  const rules = [`${DIM} { color: ${colour(plain)}; }`];
  for (let n = 0; n < 256; n++) {
    const c = n < 16 ? parseHex(ansi[SIXTEEN[n]] ?? '') : paletteColour(n);
    if (c) rules.push(`${DIM}.xterm-fg-${n} { color: ${colour(c)}; }`, onColour(n, c));
  }
  rules.push(onColour(INVERTED, plain), `${DIM}[style^='background-color'] { color: ${toHex(plain)}; }`);
  // Text that xterm has lifted, to half of what it asks for, or that has a colour of no palette. It is
  // in the element, and cannot be worked out here: on the plain background it is dim, without a hue.
  if (minContrast > 1) {
    rules.push(`${DIM}[style^='color:']:not([class*='xterm-bg-']):not(.xterm-cursor) { color: ${colour(plain)} !important; }`);
  }
  return rules.join('\n');
}
