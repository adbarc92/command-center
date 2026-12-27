import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE, PALETTES } from './lib/preferences.svelte';
import { block, BY_CHOICE, BY_SYSTEM, COLOURS, contrast, css, distance, paletteBlock, rawTokens, resolved, SIZES, type Mode } from './lib/shell/testing/tokens';

// The tokens themselves: that both ways into the light theme are the same one, that every palette is
// whole, and that text can be read on what it is put on, in every palette and mode.

const sizes = block(SIZES);
const compact = block(":root[data-density='compact']");
const MODES: readonly Mode[] = ['dark', 'light'];
const CASES = PALETTES.flatMap((id) => MODES.map((mode) => [id, mode] as const));

describe('the light theme', () => {
  it('is the same by system preference and by choice', () => {
    expect(block(BY_SYSTEM)).toEqual(block(BY_CHOICE));
  });

  it('has its own value for every colour that is not a palette’s or made of others', () => {
    const own = block(BY_CHOICE);
    const literal = Object.entries(block(COLOURS)).filter(([, value]) => /^(?:#|rgba)|var\(--d-/.test(value));
    expect(literal.map(([name]) => name).filter((name) => !(name in own))).toEqual([]);
  });
});

describe('the palettes', () => {
  it('are all there, each with the same parts, and ink without any attribute', () => {
    expect(DEFAULT_PALETTE).toBe('ink');
    const names = Object.keys(paletteBlock('ink')).sort();
    expect(names.length).toBeGreaterThan(20);
    for (const id of PALETTES) expect(Object.keys(paletteBlock(id)).sort(), id).toEqual(names);
    expect(css).toContain("\n:root,\n[data-palette='ink'] {");
  });

  it('are used only through tokens that say what they are for', () => {
    const uses = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /var\(--[dl]-/.test(body)).map(([, s]) => s.replace(/\/\*[^]*?\*\//g, '').trim());
    expect(uses).toEqual([COLOURS, BY_SYSTEM, BY_CHOICE].map((s) => s.trim()));
  });

  it('give a terminal colours that it can read: plain ones', () => {
    for (const [id, mode] of CASES) {
      const tokens = rawTokens(id, mode);
      for (const name of ['surface-0', 'fg', ...Object.keys(tokens).filter((n) => n.startsWith('--ansi-'))]) {
        expect(resolved(tokens, name), `${id} ${mode} ${name}`).toMatch(/^#[0-9a-f]{6}$/);
        expect(tokens[name.startsWith('--') ? name : `--${name}`]).not.toContain('color-mix');
      }
      expect(resolved(tokens, 'terminal-selection')).toMatch(/^#[0-9a-f]{8}$/);
    }
  });
});

describe.each(CASES)('in %s, %s,', (id, mode) => {
  const tokens = rawTokens(id, mode);
  const t = (name: string) => resolved(tokens, name);
  const SURFACES = ['surface-0', 'surface-1', 'surface-2', 'surface-3', 'surface-4'];
  const all = (pairs: readonly (readonly [string, string])[], least = 4.5) => {
    const low = pairs.map(([a, b]) => [`${a} on ${b}`, contrast(t(a), t(b))] as const).filter(([, c]) => c < least);
    expect(low).toEqual([]);
  };
  const cross = (texts: readonly string[], grounds: readonly string[]) => texts.flatMap((a) => grounds.map((b) => [a, b] as const));
  const TEXT = ['fg', 'fg-muted', 'fg-subtle'];

  it('text can be read on every surface', () => all(cross(TEXT, SURFACES)));

  it('so can what says the state of a session, also on its wash and on a hovered or selected row', () => {
    all(cross(['st-working', 'st-waiting', 'st-error', 'urgent', 'cold'], SURFACES.slice(0, 4)));
    all(cross(['st-working', 'st-waiting', 'urgent', 'cold'], ['row-hover', 'row-selected']));
    all(['working', 'waiting', 'error', 'ok'].map((s) => [`st-${s}`, `st-${s}-wash`] as const));
    all([['urgent', 'urgent-wash']]);
    all(cross(['urgent', 'cold'], ['surface-4']));
  });

  it('so can a conversation: on the sheet, a card, the operator’s bubble, an agent’s card, code and a question', () => {
    all(cross(TEXT, ['read-bg', 'card-bg', 'said-bg', 'agent-bg', 'reply-bg', 'code-bg', 'ask-bg']));
    all(cross(['st-waiting', 'st-working', 'st-error', 'accent'], ['read-bg', 'card-bg', 'agent-bg']));
    all([
      ['said-ink', 'said-bg'],
      ['ask-ink', 'ask-bg'],
      ['st-waiting', 'ask-bg'],
      ['fg-muted', 'st-error-wash'],
    ]);
    // Where something is typed has an edge that can be seen.
    all(cross(['reply-border'], ['reply-bg', 'read-bg']), 3);
  });

  it('so can what is on a row or a button', () => {
    all(cross(TEXT, ['row-hover', 'row-selected', 'btn-soft', 'btn-soft-hover']));
  });

  it('so can text on a fill', () => {
    all([
      ['urgent-ink', 'urgent'],
      ['btn-ink', 'btn'],
      ['btn-ink', 'btn-hover'],
      ['accent-contrast', 'accent'],
      ['badge-fill-ink', 'badge-fill'],
      ['badge-notch-ink', 'badge-notch'],
    ]);
  });

  it('marks, bars, focus and the edges of controls stand out', () => {
    all(cross(['wait-mark', 'urgent', 'st-working', 'st-idle', 'cold', 'accent'], SURFACES), 3);
    all(cross(['bar', 'urgent'], ['bar-track']), 3);
    all(cross(['border-strong'], ['surface-0', 'surface-1', 'surface-2']), 3);
  });

  // The operator's turn has no colour of its own (below): its mark is told from the accent's by shape.
  it('the last stretch is like neither the accent nor the operator’s turn', () => {
    for (const [a, b] of [['urgent', 'accent'], ['urgent', 'st-waiting'], ['urgent', 'wait-mark']]) {
      expect(distance(t(a), t(b)), `${a} and ${b}`).toBeGreaterThan(0.08);
    }
  });

  it('has amber only for the last stretch of a cache: the operator’s turn is in plain colours', () => {
    const p = mode === 'dark' ? 'd' : 'l';
    const amber = new Set([t(`${p}-wait`), '#ad6500']);
    const names = Object.keys({ ...block(COLOURS), ...(mode === 'light' ? block(BY_CHOICE) : {}) }).filter((n) => !n.startsWith('--ansi-'));
    expect(names.filter((n) => amber.has(t(n)))).toEqual(['--urgent']);
    expect([t('wait-mark'), t('st-waiting'), t('st-waiting-wash'), t('ask-bg')]).toEqual([t('fg-muted'), t('fg'), t('surface-3'), t('surface-3')]);
  });

  it('the colours that programs write text in can be read in a terminal', () => {
    const names = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'];
    all(cross(names.flatMap((n) => [`ansi-${n}`, `ansi-bright-${n}`]), ['surface-0']));
  });
});

describe('the compact setting', () => {
  const px = (value: string) => Number(/^(\d+(?:\.\d+)?)px$/.exec(value)?.[1] ?? NaN);

  it('changes sizes that there are, and no colours', () => {
    for (const [name, value] of Object.entries(compact)) {
      expect(sizes, name).toHaveProperty(name);
      expect(value, name).not.toMatch(/#|rgb/);
    }
  });

  it('has the sizes from before: none is larger than the comfortable one', () => {
    expect([compact['--fs-md'], compact['--fs-sm'], compact['--row-tree-h'], compact['--tab-h'], compact['--strip-h']]).toEqual(['13px', '12px', '24px', '32px', '32px']);
    expect([sizes['--fs-md'], sizes['--fs-read']]).toEqual(['15px', '15px']);
    for (const [name, value] of Object.entries(compact)) {
      if (!Number.isNaN(px(value))) expect(px(value), name).toBeLessThanOrEqual(px(sizes[name]));
    }
  });

  it('leaves the text of a terminal alone', () => {
    expect(sizes['--fs-terminal']).toBe('13px');
    for (const name of ['--fs-terminal', '--font-terminal']) expect(compact).not.toHaveProperty(name);
  });

  it('keeps the head of a group the sum of what is in it', () => {
    expect(sizes['--head-h']).toBe('calc(var(--tab-h) + var(--strip-h) + var(--seam-h) + var(--seam-room))');
    expect(compact).not.toHaveProperty('--head-h');
  });
});

describe('the summary of a turn', () => {
  it('is larger than what is read before it, and from 16 to 20 px', () => {
    for (const name of ['--fs-summary', '--fs-summary-title']) {
      expect(parseFloat(sizes[name]), name).toBeGreaterThanOrEqual(16);
      expect(parseFloat(sizes[name]), name).toBeLessThanOrEqual(20);
    }
    for (const at of [sizes, { ...sizes, ...compact }]) {
      expect(parseFloat(at['--fs-summary'])).toBeGreaterThan(parseFloat(at['--fs-read']));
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

// What is above reads app.css only.
describe('the styles in the components', () => {
  const src = resolve(process.cwd(), 'src');
  const read = (file: string) => readFileSync(resolve(src, file), 'utf8');
  const parts = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.svelte'))
    .map((file) => ({ file: file.replace(/\\/g, '/'), text: read(file) }));

  it('have amber only for the last stretch of a cache as well: a row’s fuse and the seam', () => {
    const users = parts.filter(({ text }) => /--urgent\b/.test(text)).map(({ file }) => file);
    expect(users.sort()).toEqual(['lib/sessions/ExplorerLiveRow.svelte', 'lib/sessions/Seam.svelte']);
  });

  it('use no token that there is not: the browser drops all of a declaration that has one', () => {
    const set = (text: string) => [...text.matchAll(/(--[a-z0-9-]+)\s*[:=]/g)].map(([, name]) => name);
    const known = new Set([...set(css), ...set(read('remote/remote.css'))]);
    const missing = parts.flatMap(({ file, text }) => {
      const own = new Set(set(text));
      const used = new Set([...text.matchAll(/var\((--[a-z0-9-]+)\)/g)].map(([, name]) => name));
      return [...used].filter((name) => !known.has(name) && !own.has(name)).map((name) => `${file}: ${name}`);
    });
    expect(missing).toEqual([]);
  });
});
