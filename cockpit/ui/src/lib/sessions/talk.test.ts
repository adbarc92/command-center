import { describe, expect, it } from 'vitest';
import { agentState, endingWords, ownWords, partsShown, reportPreview, shortTime, splitSummary } from './talk';
import { T0 } from './testkit';
import type { SessionAgent } from './types';

describe('the parts of a summary', () => {
  it('are a short first paragraph, a last question, and what is between them', () => {
    expect(splitSummary('It is fixed.\n\nThe wait was too short.\n\n- one\n- two\n\nPush it now?')).toEqual({
      lead: 'It is fixed.',
      body: 'The wait was too short.\n\n- one\n- two',
      ask: 'Push it now?',
    });
  });

  it.each([
    ['a long first paragraph', `${'long '.repeat(60)}\n\nrest`],
    ['a list', '- one\n- two'],
    ['a heading', '# Done\n\n- one'],
    ['a quote', '> well\n\nrest of it'],
    ['code', '```\nIs this code?\n```'],
    ['a table', 'a | b\n--|--\n1 | 2'],
    ['a heading that is underlined', 'Done\n====\n\nrest of it'],
  ])('leave %s in the body', (_, text) => {
    expect(splitSummary(text)).toEqual({ lead: null, body: text, ask: null });
  });

  it.each([
    ['in a list', 'Well.\n\n- Push it?'],
    ['in a quote', 'Well.\n\n> Push it?'],
    ['in code', 'Well.\n\n```\nls\n\nwhat?\n```'],
    ['in code that does not end', 'Well.\n\n```\nls\n\nwhat?'],
    ['in a list, further in', 'Well.\n\n1. one\n\n   Push it?'],
    ['not last', 'Well.\n\nPush it?\n\nI can do either.'],
  ])('take no question that is %s', (_, text) => {
    const { body, ask } = splitSummary(text);
    expect(ask).toBeNull();
    expect(`Well.\n\n${body}`).toBe(text);
  });

  it('do not part a link from its address further down', () => {
    const text = 'See [docs][1].\n\nMore.\n\nAll right?\n\n[1]: https://example.com';
    expect(splitSummary(text)).toEqual({ lead: null, body: text, ask: null });
  });

  it('are a question alone when there is nothing else, and it is the title', () => {
    expect(splitSummary('Push it now?')).toEqual({ lead: 'Push it now?', body: '', ask: null });
  });

  it('are found in text with any line breaks, also when it is odd or huge', () => {
    expect(splitSummary('Done.\r\n\r\nPush?')).toEqual({ lead: 'Done.', body: '', ask: 'Push?' });
    expect(splitSummary('')).toEqual({ lead: null, body: '', ask: null });
    const started = performance.now();
    for (const unit of ['a\n\n', '```\n', '| ', '[x', ' \n', '*', 'a ', '? ']) splitSummary(unit.repeat(300_000 / unit.length));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('how a turn ended', () => {
  it('is said in words, and not for one that finished or goes on', () => {
    expect(endingWords('finished')).toBeNull();
    expect(endingWords(null)).toBeNull();
    const said = (['interrupted', 'cut', 'refused', 'failed'] as const).map((e) => endingWords(e)!);
    expect(new Set(said.map(({ line }) => line)).size).toBe(4);
    expect(new Set(said.map(({ word }) => word)).size).toBe(4);
  });
});

describe('what the operator said themselves', () => {
  it.each(['ide_opened_file', 'ide_selection', 'browser_instruction', 'system-reminder'])('is without a whole block of %s', (name) => {
    expect(ownWords(`<${name}>a\n\nb</${name}>\n\nFix it`)).toBe('Fix it');
    expect(ownWords(`Fix it\n\n  <${name}>a</${name}>\nand more\n<${name}></${name}>`)).toBe('Fix it\n\nand more');
    expect(ownWords(`<${name}>a</${name}> Fix it`)).toBe('Fix it');
    expect(ownWords(`<${name}>a</${name}>`)).toBe('');
  });

  it.each([
    'Fix it',
    '  spaces are theirs  ',
    '<ide_selection>not closed\n\nFix it',
    '</ide_selection>Fix it',
    '<ide_selection_2>Fix it</ide_selection_2>',
    '<div>Fix it</div>',
    'What is `<system-reminder>x</system-reminder>` for?',
    '```\n<system-reminder>x</system-reminder>\n```\nWhat is this for?',
    '<IDE_SELECTION>Fix it</IDE_SELECTION>',
  ])('is %j as it is', (text) => {
    expect(ownWords(text)).toBe(text);
  });

  it('is kept after a block that another is inside', () => {
    expect(ownWords('<system-reminder><ide_selection>a</ide_selection></system-reminder>\nFix it')).toBe('Fix it');
  });

  it('is found at once in text made to take long', () => {
    const started = performance.now();
    for (const unit of ['<ide_selection>', '<ide_selection>\n', '</ide_selection>\n', '```\n', ' ', '\n', '<ide_selection></ide_selection>']) ownWords(unit.repeat(64_000 / unit.length));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('what an agent is doing', () => {
  const agent = (over: Partial<SessionAgent>): SessionAgent => ({
    id: 'a', parentId: null, toolUseId: null, type: null, description: null,
    startedMs: T0 - 180_000, lastMs: T0 - 1000, finished: false, report: null, reportCut: false, ...over,
  });
  const running = { running: true, sinceMs: null, nowMs: T0 };

  it.each([
    ['done', {}, true, 'Done'],
    ['working, and for how long', {}, false, 'Working, 3 min'],
    ['working, just started', { startedMs: T0 - 5000 }, false, 'Working'],
    ['working, for hours', { startedMs: T0 - 7_500_000 }, false, 'Working, 2 h'],
    ['nothing when that cannot be told', {}, null, null],
    ['nothing after a long silence', { lastMs: T0 - 3_600_000 }, false, null],
    ['nothing when it was never heard of', { lastMs: null }, false, null],
  ])('is %s', (_, over, finished, words) => {
    expect(agentState(agent({ ...over, finished: finished as boolean }), running).words).toBe(words);
  });

  it('is not working when its session does not run, or was started after it', () => {
    expect(agentState(agent({}), { ...running, running: false })).toEqual({ working: false, words: 'Did not finish' });
    expect(agentState(agent({}), { ...running, sinceMs: T0 })).toEqual({ working: false, words: 'Did not finish' });
  });

  it('is nothing for odd values', () => {
    expect(agentState(agent({ finished: 'yes' as never }), running).words).toBeNull();
    expect(agentState(agent({ startedMs: NaN }), running).words).toBe('Working');
    expect(agentState(agent({ startedMs: 'x' as never, lastMs: 'x' as never }), running).words).toBeNull();
  });
});

describe('the first lines of a report', () => {
  it('are its words without their marks, and not its headings', () => {
    expect(reportPreview('## Findings\n\n**One** more `test` has\nthe same problem.\n- a')).toBe('One more test has the same problem. a');
    expect(reportPreview('# All fine')).toBe('All fine');
    expect(reportPreview('Fine.\n\nThere is no other problem in this file.\n\nRan it 40 times.')).toBe('Fine. There is no other problem in this file.');
  });

  it('are bounded, and empty without any', () => {
    expect(reportPreview('word '.repeat(10_000)).length).toBeLessThanOrEqual(241);
    expect(reportPreview(' \n\n')).toBe('');
    expect(reportPreview(null as never)).toBe('');
  });
});

describe('a time', () => {
  it('is that of the day today, with the date otherwise, and nothing when it is none', () => {
    const now = new Date(2026, 10, 30, 18, 0).getTime();
    const today = shortTime(new Date(2026, 10, 30, 9, 5).getTime(), now)!;
    const before = shortTime(new Date(2026, 10, 28, 9, 5).getTime(), now)!;
    expect(today).toMatch(/9.05/);
    expect(before.length).toBeGreaterThan(today.length);
    for (const odd of [null, NaN, Infinity, 1e300, 'soon' as never]) expect(shortTime(odd, now)).toBeNull();
  });
});

describe('how much is shown', () => {
  const unit = (key: string, size: number) => ({ key, size });

  it('is a bounded part of each, and all of what is short', () => {
    expect(partsShown([unit('a', 30), unit('b', 5000)], {}, {}, {})).toEqual({ a: 30, b: 100 });
  });

  it('is what was asked for, as far as the view has room, the first ones first', () => {
    const units = Array.from({ length: 40 }, (_, i) => unit(`u${i}`, 1000));
    const shown = partsShown(units, {}, {}, { u0: 900 });
    expect(shown.u0).toBe(900);
    expect(shown.u1).toBe(100);
    expect(shown.u39).toBe(1);
    expect(Object.values(shown).reduce((a, b) => a + b)).toBeLessThanOrEqual(2040);
  });

  it('never takes away what is on screen, and adds what is new to it up to a bound', () => {
    const full = Array.from({ length: 20 }, (_, i) => unit(`u${i}`, 100));
    const shown = partsShown(full, {}, {}, {});
    const sizes = Object.fromEntries(full.map(({ key, size }) => [key, size]));
    const next = partsShown([unit('new', 1000), unit('u0', 106), ...full.slice(1)], shown, sizes, {});
    expect(next).toMatchObject({ new: 100, u0: 106, u19: 100 });
    // One of which only a part is shown keeps that too, with what is new.
    const part = [unit('part', 5000), ...full.slice(0, 19)];
    const before = partsShown(part, {}, {}, {});
    expect(partsShown([unit('part', 5007), ...full.slice(0, 19)], before, { part: 5000, ...sizes }, {}).part).toBe(107);
    const flood = [...Array.from({ length: 300 }, (_, i) => unit(`n${i}`, 1000)), ...full];
    const total = Object.values(partsShown(flood, shown, sizes, {})).reduce((a, b) => a + b);
    expect(total).toBeLessThanOrEqual(2000 + 200 + 300);
  });
});
