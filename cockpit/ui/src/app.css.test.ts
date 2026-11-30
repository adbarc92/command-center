import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The tokens themselves: that both ways into the light theme are the same one, that light has a
// value for every colour of the dark one, and that text can be read on what it is put on.

const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8').replace(/\r\n/g, '\n');

function block(selector: string): Record<string, string> {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  const body = css.slice(at, css.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

const dark = block('\n:root');
const bySystem = block(":root:not([data-theme='dark'])");
const byChoice = block(":root[data-theme='light']");
const themes = { dark, light: { ...dark, ...byChoice } };

const compact = block(":root[data-density='compact']");

function luminance(hex: string): number {
  expect(hex, hex).toMatch(/^#[0-9a-f]{6}$/);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

describe('the light theme', () => {
  it('is the same by system preference and by choice', () => {
    expect(bySystem).toEqual(byChoice);
  });

  it('has its own value for every colour', () => {
    const colours = Object.entries(dark).filter(([, value]) => /^(?:#|rgba)/.test(value)).map(([name]) => name);
    expect(colours.filter((name) => !(name in byChoice))).toEqual([]);
  });
});

describe.each(Object.entries(themes))('in the %s theme', (_name, tokens) => {
  /** A token's value; one that stands for another has that one's. */
  const t = (name: string): string => {
    const value = tokens[`--${name}`];
    expect(value, name).toBeDefined();
    const other = /^var\(--([a-z0-9-]+)\)$/.exec(value);
    return other ? t(other[1]) : value;
  };
  const SURFACES = ['surface-0', 'surface-1', 'surface-2', 'surface-3', 'surface-4'];

  it('text can be read on every surface', () => {
    for (const text of ['fg', 'fg-muted', 'fg-subtle']) {
      for (const surface of SURFACES) {
        expect(contrast(t(text), t(surface)), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('so can what says the state of a session, also on its wash and on a hovered or selected row', () => {
    for (const text of ['st-working', 'st-waiting', 'st-error', 'urgent', 'cold']) {
      for (const surface of [...SURFACES.slice(0, 4), 'urgent-wash', 'st-waiting-wash']) {
        expect(contrast(t(text), t(surface)), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const state of ['working', 'waiting', 'error', 'ok']) {
      expect(contrast(t(`st-${state}`), t(`st-${state}-wash`)), state).toBeGreaterThanOrEqual(4.5);
    }
    for (const text of ['st-waiting', 'urgent', 'cold']) {
      expect(contrast(t(text), t('surface-4')), `${text} on surface-4`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('so can a conversation: on the sheet, a card, the operator’s bubble, an agent’s card, code and a question', () => {
    for (const ground of ['read-bg', 'card-bg', 'said-bg', 'agent-bg', 'reply-bg', 'code-bg', 'ask-bg']) {
      for (const text of ['fg', 'fg-muted', 'fg-subtle']) {
        expect(contrast(t(text), t(ground)), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const ground of ['card-bg', 'agent-bg', 'read-bg', 'ask-bg']) {
      for (const text of ['st-waiting', 'st-working', 'st-error']) {
        expect(contrast(t(text), t(ground)), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(t('said-ink'), t('said-bg'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t('ask-ink'), t('ask-bg'))).toBeGreaterThanOrEqual(4.5);
    // Where something is typed has an edge that can be seen.
    expect(contrast(t('reply-border'), t('reply-bg'))).toBeGreaterThanOrEqual(3);
    expect(contrast(t('reply-border'), t('read-bg'))).toBeGreaterThanOrEqual(3);
  });

  it('so can what is on a row that is selected, hovered or pressed', () => {
    for (const ground of ['row-hover', 'row-selected']) {
      for (const text of ['fg', 'fg-muted', 'fg-subtle', 'st-working', 'st-waiting', 'urgent', 'cold']) {
        expect(contrast(t(text), t(ground)), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('so can text on a fill', () => {
    for (const [ink, fill] of [
      ['urgent-ink', 'urgent'],
      ['btn-ink', 'btn'],
      ['btn-ink', 'btn-hover'],
      ['accent-contrast', 'accent'],
      ['badge-fill-ink', 'badge-fill'],
      ['badge-notch-ink', 'badge-notch'],
    ]) {
      expect(contrast(t(ink), t(fill)), `${ink} on ${fill}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('marks, focus and the edges of controls stand out', () => {
    for (const mark of ['wait-mark', 'urgent', 'st-working', 'st-idle', 'cold', 'accent']) {
      for (const surface of SURFACES) {
        expect(contrast(t(mark), t(surface)), `${mark} on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
    for (const mark of ['wait-mark', 'urgent']) {
      expect(contrast(t(mark), t('fuse-track')), `${mark} on fuse-track`).toBeGreaterThanOrEqual(3);
    }
    for (const surface of ['surface-0', 'surface-1', 'surface-2']) {
      expect(contrast(t('border-strong'), t(surface)), `border-strong on ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('the colours that programs write text in can be read in a terminal', () => {
    for (const name of ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan']) {
      for (const ansi of [`ansi-${name}`, `ansi-bright-${name}`]) {
        expect(contrast(t(ansi), t('surface-0')), ansi).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('the compact setting', () => {
  const px = (value: string) => Number(/^(\d+(?:\.\d+)?)px$/.exec(value)?.[1] ?? NaN);

  it('changes sizes that there are, and no colours', () => {
    for (const [name, value] of Object.entries(compact)) {
      expect(dark, name).toHaveProperty(name);
      expect(value, name).not.toMatch(/#|rgb/);
    }
  });

  it('has the sizes from before: none is larger than the comfortable one', () => {
    expect([compact['--fs-md'], compact['--fs-sm'], compact['--row-tree-h'], compact['--tab-h'], compact['--strip-h']]).toEqual(['13px', '12px', '24px', '32px', '32px']);
    expect([dark['--fs-md'], dark['--fs-read']]).toEqual(['15px', '15px']);
    for (const [name, value] of Object.entries(compact)) {
      if (!Number.isNaN(px(value))) expect(px(value), name).toBeLessThanOrEqual(px(dark[name]));
    }
  });

  it('leaves the text of a terminal alone', () => {
    expect(dark['--fs-terminal']).toBe('13px');
    for (const name of ['--fs-terminal', '--font-terminal']) expect(compact).not.toHaveProperty(name);
  });

  it('keeps the head of a group the sum of what is in it', () => {
    expect(dark['--head-h']).toBe('calc(var(--tab-h) + var(--strip-h) + var(--seam-h) + var(--seam-room))');
    expect(compact).not.toHaveProperty('--head-h');
  });
});

describe('the summary of a turn', () => {
  it('is larger than what is read before it, and from 16 to 20 px', () => {
    for (const name of ['--fs-summary', '--fs-summary-title']) {
      expect(parseFloat(dark[name]), name).toBeGreaterThanOrEqual(16);
      expect(parseFloat(dark[name]), name).toBeLessThanOrEqual(20);
    }
    for (const sizes of [dark, { ...dark, ...compact }]) {
      expect(parseFloat(sizes['--fs-summary'])).toBeGreaterThan(parseFloat(sizes['--fs-read']));
    }
  });
});

describe('a colour that is only for shapes', () => {
  /** The rules that set `property` to the token. */
  const rules = (property: string, token: string) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body]) => new RegExp(`(?:^|[\\s;])${property}:\\s*var\\(--${token}\\)`).test(body))
      .map(([, selector]) => selector.replace(/\/\*[^]*?\*\//g, '').trim().replace(/\s+/g, ' '));

  it('is never the colour of words: --wait-mark colours state marks', () => {
    expect(rules('color', 'wait-mark')).toEqual([".ui-state[data-state='approval'], .ui-state[data-state='turn']"]);
  });

  it('and words’ colour is not that of a dot: in the light theme it looks brown', () => {
    expect(rules('background', 'st-waiting')).toEqual([]);
    expect(rules('background', 'wait-mark')).toEqual(['.ui-wait-dot']);
  });

  it('nor is the accent the colour of words on its own wash', () => {
    expect(rules('color', 'accent')).toEqual([]);
  });
});
