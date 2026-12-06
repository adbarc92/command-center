import { describe, expect, it } from 'vitest';
import { agentState, boundEntries, DIFF_MAX_LINES, editDiff, endingWords, isWhole, MAX_KEPT, mergeEntries, ownWords, partsShown, reportPreview, shortTime, splitSummary } from './talk';
import { agentSays, entry } from './talk-testkit';
import { T0 } from './testkit';
import { GAP } from './turns';
import type { SessionAgent, TranscriptEntry } from './types';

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
    ['silent, and for how long', { lastMs: T0 - 1_260_000 }, false, 'No word for 21 min'],
    ['silent for hours', { lastMs: T0 - 7_500_000 }, false, 'No word for 2 h'],
    ['not finished when it was never heard of', { lastMs: null }, false, 'Not finished'],
  ])('is %s', (_, over, finished, words) => {
    expect(agentState(agent({ ...over, finished: finished as boolean }), running).words).toBe(words);
  });

  it('is not working when its session does not run, or was started after it', () => {
    expect(agentState(agent({}), { ...running, running: false })).toEqual({ going: false, silent: false, words: 'Did not finish' });
    expect(agentState(agent({}), { ...running, sinceMs: T0 })).toEqual({ going: false, silent: false, words: 'Did not finish' });
  });

  it('goes on though it is silent, and though it was never heard of', () => {
    expect(agentState(agent({}), running)).toMatchObject({ going: true, silent: false });
    expect(agentState(agent({ lastMs: T0 - 3_600_000 }), running)).toMatchObject({ going: true, silent: true });
    expect(agentState(agent({ lastMs: null }), running)).toMatchObject({ going: true, silent: true });
    expect(agentState(agent({ finished: null }), running)).toMatchObject({ going: false });
    expect(agentState(agent({ finished: true }), running)).toMatchObject({ going: false });
  });

  it('is nothing for odd values', () => {
    expect(agentState(agent({ finished: 'yes' as never }), running).words).toBeNull();
    expect(agentState(agent({ startedMs: NaN }), running).words).toBe('Working');
    expect(agentState(agent({ startedMs: 'x' as never, lastMs: 'x' as never }), running).words).toBe('Not finished');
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

describe('what was read before and what is read now', () => {
  const made = (...ids: string[]) => ids.map((uuid) => agentSays(uuid, { uuid }));
  const ids = (list: TranscriptEntry[] | null) => list?.map((e) => (e === GAP ? 'GAP' : e.uuid)).join(' ') ?? null;
  const merged = (before: string, list: string) => ids(mergeEntries(made(...before.split(' ')), made(...list.split(' '))));

  it.each([
    ['more at the end', 'a b c', 'b c d e', 'a b c d e'],
    ['the same', 'a b c', 'a b c', 'a b c'],
    ['only the end', 'a b c', 'c', 'a b c'],
    ['more before', 'c d', 'a b c d e', 'a b c d e'],
    ['the end is gone', 'a b c d', 'b c', 'a b c'],
    ['an end that was rewritten', 'a b c d', 'b x y', 'a b x y'],
    ['repeated ids', 'x a x b x', 'x b x c', 'x a x b x c'],
    ['only repeated ids', 'x x x', 'x x x x', 'x x x x'],
  ])('are put together: %s', (_, before, list, all) => {
    expect(merged(before, list)).toBe(all);
  });

  it('do not adjoin when they have nothing in common', () => {
    expect(mergeEntries(made('a', 'b'), made('c', 'd'))).toBeNull();
  });

  it('are what is read now when nothing was read before, and when the file is empty now', () => {
    expect(ids(mergeEntries([], made('a')))).toBe('a');
    expect(mergeEntries(made('a'), [])).toEqual([]);
  });

  it('are the newer ones where an entry was written again', () => {
    const list = mergeEntries(made('a', 'b'), [agentSays('new words', { uuid: 'b' })])!;
    expect(list.map((e) => (e.blocks[0] as { text: string }).text)).toEqual(['a', 'new words']);
  });

  it('are told by what is in them when ids are missing', () => {
    const at = (text: string, timestampMs: number) => agentSays(text, { uuid: undefined as never, timestampMs });
    const list = mergeEntries([at('a', 1), at('b', 2)], [at('b', 2), at('c', 3)])!;
    expect(list.map((e) => (e.blocks[0] as { text: string }).text)).toEqual(['a', 'b', 'c']);
    expect(mergeEntries([at('a', 1)], [at('a', 2)])).toBeNull();
  });

  it('are not taken to meet where only a repeated id is in both', () => {
    expect(mergeEntries(made('a', 'x', 'x'), made('b', 'x'))).toBeNull();
    expect(ids(mergeEntries(made('x', 'b', 'c'), made('a', 'x', 'b', 'c', 'x', 'd')))).toBe('a x b c x d');
  });

  it('keep a gap there was, until something covers it', () => {
    const before = [...made('a', 'b'), GAP, ...made('e', 'f')];
    expect(ids(mergeEntries(before, made('f', 'g')))).toBe('a b GAP e f g');
    expect(ids(mergeEntries(before, made('b', 'c', 'd', 'e', 'f')))).toBe('a b c d e f');
    expect(ids(mergeEntries(before, made('d', 'e', 'f', 'g')))).toBe('a b GAP d e f g');
  });

  it('may be odd', () => {
    const odd = [null, 5, {}, [], 'x'] as unknown as TranscriptEntry[];
    expect(mergeEntries(odd, odd)).toHaveLength(5);
    expect(() => mergeEntries(odd, made('a'))).not.toThrow();
  });

  it('are put together at once however many there are and whatever their ids', () => {
    const started = performance.now();
    for (const id of [(i: number) => `u${i}`, () => 'x', () => undefined as never]) {
      const list = Array.from({ length: 4000 }, (_, i) => entry({ uuid: id(i) }));
      mergeEntries(list, list.slice(2000));
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('how many entries are kept', () => {
  const made = (n: number, blocks = 1) => Array.from({ length: n }, (_, i) => entry({ uuid: `u${i}`, blocks: Array.from({ length: blocks }, () => ({ kind: 'text', text: 'x' })) }));

  it('is all of them while they are few, and the newest ones otherwise, less often than one at a time', () => {
    const few = made(MAX_KEPT);
    expect(boundEntries(few, 10)).toBe(few);
    const kept = boundEntries(made(MAX_KEPT + 1), 10);
    expect(kept.length).toBeLessThan(MAX_KEPT - 200);
    expect(kept.at(-1)!.uuid).toBe(`u${MAX_KEPT}`);
    expect(boundEntries(made(1000, 9), 10).length).toBeLessThan(500);
  });

  it('is never less than what the last read gave', () => {
    expect(boundEntries(made(MAX_KEPT + 500), MAX_KEPT + 400)).toHaveLength(MAX_KEPT + 400);
  });

  it('counts long texts', () => {
    const long = Array.from({ length: 1000 }, (_, i) => entry({ uuid: `u${i}`, blocks: [{ kind: 'text', text: 'x'.repeat(60_000) }] }));
    expect(boundEntries(long, 1).length).toBeLessThan(400);
  });

  it('begins with no gap', () => {
    const list = [...made(MAX_KEPT + 1), GAP, ...made(20)];
    expect(boundEntries(list, 20)[0]).not.toBe(GAP);
  });
});

describe('whether a read had all there is', () => {
  const list = (n: number, blocks = 1, text = 'x') => Array.from({ length: n }, () => entry({ blocks: Array.from({ length: blocks }, () => ({ kind: 'text', text })) }));

  it('is only said when it cannot have been stopped by a limit', () => {
    expect(isWhole(list(10), 400, 1000)).toBe(true);
    expect(isWhole(list(400), 400, 1000)).toBe(false); // as many as asked for
    expect(isWhole(list(200, 9), 400, 1000)).toBe(false); // blocks
    expect(isWhole(list(60, 4, 'x'.repeat(60_000)), 400, 1000)).toBe(false); // bytes
    expect(isWhole(list(10), 400, 65 * 1024 * 1024)).toBe(false); // the part of the file that is looked at
    expect(isWhole([null, 5] as never, 400, NaN)).toBe(false);
  });
});

describe('the change an edit makes', () => {
  const input = (before: string, after: string) => JSON.stringify({ file_path: 'x', old_string: before, new_string: after });
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join('\n');

  it('is drawn whole up to its bound of lines, and cut past it', () => {
    const whole = editDiff(input('', lines(DIFF_MAX_LINES)))!;
    expect([whole.lines.length, whole.cut]).toEqual([DIFF_MAX_LINES, false]);
    const over = editDiff(input('', lines(DIFF_MAX_LINES + 1)))!;
    expect([over.lines.length, over.cut, over.lines.at(-1)!.text]).toEqual([DIFF_MAX_LINES, true, `l${DIFF_MAX_LINES - 1}`]);
  });

  it('says it is cut when its input was, however few its lines', () => {
    const cut = editDiff('{"file_path":"x","old_string":"a","new_string":"b\\nc…')!;
    expect(cut).toEqual({ lines: [{ sign: '-', text: 'a' }, { sign: '+', text: 'b' }, { sign: '+', text: 'c' }], cut: true });
    expect(editDiff(JSON.stringify({ file_path: 'x', content: 'whole file' }))).toBeNull();
  });
});