import { describe, expect, it } from 'vitest';
import { PALETTES } from '../preferences.svelte';
import { rawTokens, resolved, type Mode } from '../shell/testing/tokens';
import type { TerminalTheme } from './terminal';
import { contrast, dimmed, dimRules, parseHex } from './terminal-dim';

/** The tokens of a palette, as `readTerminalTheme` finds them. */
function themeOf(palette: string, mode: Mode): TerminalTheme {
  const tokens = rawTokens(palette, mode);
  const t = (name: string) => resolved(tokens, name);
  const ansi: Record<string, string> = {};
  for (const name of Object.keys(tokens)) {
    if (name.startsWith('--ansi-')) ansi[name.slice(7).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = t(name);
  }
  return {
    background: t('surface-0'),
    foreground: t('fg'),
    cursor: t('fg'),
    selection: t('terminal-selection'),
    fontFamily: '',
    fontSize: 13,
    ansi,
    minContrast: Number(t('terminal-min-contrast')),
    dimContrast: 5,
  };
}
const dark = themeOf('ink', 'dark');
const light = themeOf('ink', 'light');
const EVERY = PALETTES.flatMap((id) => (['dark', 'light'] as const).map((mode) => [id, mode, themeOf(id, mode)] as const));

describe('dim text in a terminal', () => {
  it.each(EVERY)('can be read in every colour a program can ask for, in %s, %s', (_id, _mode, theme) => {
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
    expect(Number(resolved(rawTokens('ink', 'dark'), 'terminal-dim-contrast'))).toBe(dark.dimContrast);
  });
});
