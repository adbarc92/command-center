import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TerminalTheme } from './terminal';
import { contrast, dimmed, dimRules, parseHex } from './terminal-dim';

const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

/** The tokens of a theme, as `readTerminalTheme` finds them. */
function themeOf(block: string): TerminalTheme {
  const own = new Map([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
  const ansi: Record<string, string> = {};
  for (const [name, value] of own) {
    if (name.startsWith('ansi-')) ansi[name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return {
    background: own.get('surface-0')!,
    foreground: own.get('fg')!,
    cursor: own.get('fg')!,
    selection: own.get('accent-wash')!,
    fontFamily: '',
    fontSize: 13,
    ansi,
    minContrast: Number(own.get('terminal-min-contrast')),
    dimContrast: 5,
  };
}
const dark = themeOf(css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: light)')));
const light = themeOf(css.slice(css.indexOf(":root[data-theme='light'] {"), css.indexOf('* {')));

describe('dim text in a terminal', () => {
  it.each([
    ['dark', dark],
    ['light', light],
  ])('can be read in every colour of the palette, in the %s theme', (_name, theme) => {
    const rules = dimRules(theme).split('\n');
    const on = parseHex(theme.background)!;
    const plain = rules.filter((r) => /span\.xterm-dim(?:\.xterm-fg-(?:\d{1,2}|1\d\d|2[0-4]\d|25[0-5]))? \{/.test(r));
    expect(plain).toHaveLength(257);
    for (const rule of plain) expect(contrast(parseHex(/#[0-9a-f]{6}/.exec(rule)![0])!, on), rule).toBeGreaterThanOrEqual(4.5);
  });

  it('is still dimmer than the rest, and keeps its hue', () => {
    for (const theme of [dark, light]) {
      const [on, fg] = [parseHex(theme.background)!, parseHex(theme.foreground)!];
      expect(contrast(dimmed(fg, on, 5, fg), on)).toBeLessThan(contrast(fg, on) / 2);
    }
    const [r, g, b] = dimmed([255, 141, 134], parseHex(dark.background)!, 5, [255, 255, 255]);
    expect(r).toBeGreaterThan(Math.max(g, b));
  });

  it('that would not be read even at full strength is as dim text without a colour', () => {
    const [on, fg] = [parseHex(light.background)!, parseHex(light.foreground)!];
    expect(dimmed([232, 235, 237], on, 5, fg)).toEqual(dimmed(fg, on, 5, fg));
  });

  it('is left as it is where nothing is asked for, or a colour is not known', () => {
    expect(dimRules({ ...dark, dimContrast: undefined })).toBe('');
    expect(dimRules({ ...dark, background: 'black' })).toBe('');
  });

  it('a token says how readable', () => {
    expect(Number(/--terminal-dim-contrast: ([\d.]+);/.exec(css)![1])).toBe(dark.dimContrast);
  });
});
