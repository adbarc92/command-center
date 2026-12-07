import { describe, expect, it } from 'vitest';
import { buildSections, standingOf, type Standing } from './attention';
import {
  blocksInView,
  COLD_OPEN,
  folderBlocks,
  folderKeys,
  folderMeta,
  liveKeys,
  liveSections,
  parentKey,
  rowWords,
  totalRows,
} from './explorer';
import { ptyInfo, summary, T0 } from './testkit';
import { projectTree } from './tree';

const MIN = 60_000;
const DAY = 86_400_000;

function standing(id: string, over: Partial<Standing> = {}): Standing {
  const base = standingOf({
    id,
    summary: null,
    pty: { alive: true, startedAtMs: T0 - 60 * MIN },
    live: { status: 'idle', statusSinceMs: T0 - MIN },
    status: { status: 'waiting', reason: 'Your turn' },
    elsewhere: false,
    archivedAtMs: null,
    nowMs: T0,
  });
  return { ...base, section: 'waiting', ready: false, ...over };
}
const cold = (id: string) => standing(id, { phase: 'cold', coldAtMs: T0 - MIN });

describe('liveSections', () => {
  const all = { matches: () => true, filtering: false, collapsed: new Set<string>(), keep: new Set<string | null>() };

  it('lists what there is, in order, with plain terminals under Idle', () => {
    const list = liveSections(
      buildSections([standing('w'), standing('r', { section: 'running', need: null })], [ptyInfo({ ptyId: 't' })]),
      all,
    );
    expect(list.map((s) => [s.label, s.count, s.open])).toEqual([
      ['Waiting on you', 1, true],
      ['Running', 1, true],
      ['Idle', 1, true],
    ]);
    expect(liveKeys(list)).toEqual(['sec:waiting', 's:w', 'sec:running', 's:r', 'sec:idle', 't:t']);
    expect(liveSections(buildSections([], []), all)).toEqual([]);
  });

  it('a closed section has its heading only', () => {
    const list = liveSections(buildSections([standing('w')], []), { ...all, collapsed: new Set(['waiting']) });
    expect(list[0]).toMatchObject({ open: false, count: 1 });
    expect(liveKeys(list)).toEqual(['sec:waiting']);
  });

  it('a filter leaves out what does not match, and terminals', () => {
    const list = liveSections(buildSections([standing('a'), standing('b')], [ptyInfo({})]), {
      ...all,
      filtering: true,
      matches: (id) => id === 'b',
    });
    expect(liveKeys(list)).toEqual(['sec:waiting', 's:b']);
  });

  it('folds finished turns that have gone cold, but not one or two, and never an approval', () => {
    const asks = standing('asks', { need: 'approval', phase: 'cold' });
    const few = liveSections(buildSections([cold('a'), cold('b'), asks], []), all);
    expect(few[0].cold).toBeNull();
    const sections = buildSections([cold('a'), cold('b'), cold('c'), standing('warm'), asks], []);
    const [waiting] = liveSections(sections, all);
    expect(waiting.count).toBe(5);
    expect(waiting.sessions.map((s) => s.id)).toEqual(['asks', 'warm']);
    expect(waiting.cold).toMatchObject({ count: 3, open: false, shown: [] });
    expect(liveKeys([waiting])).toEqual(['sec:waiting', 's:asks', 's:warm', 'cold']);

    const [open] = liveSections(sections, { ...all, collapsed: new Set([COLD_OPEN]) });
    expect(open.cold!.shown.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    // What is in front, or has the keyboard, stays listed.
    const [kept] = liveSections(sections, { ...all, keep: new Set([null, 's:b']) });
    expect(kept.cold!.shown.map((s) => s.id)).toEqual(['b']);
    // A filter looks into it.
    expect(liveSections(sections, { ...all, filtering: true })[0].cold).toBeNull();
  });
});

describe('folder blocks', () => {
  const options = { showOlder: false, folded: new Set<string>(), inUse: () => false, history: true };
  const sessions = (dir: string, count: number, ageMs = 0) =>
    Array.from({ length: count }, (_, i) => summary({ id: `${dir}#${i}`, projectDir: dir, lastActivityMs: T0 - ageMs - i * 1000 }));
  const data = [...sessions('/w/a', 7), ...sessions('/w/b', 1, DAY), ...sessions('/w/old', 2, 40 * DAY)];

  it('have rows for the heading, what is shown of the sessions, and the rest of them', () => {
    const blocks = folderBlocks(projectTree(data, [], [], { nowMs: T0 }), options);
    expect(blocks.map((b) => [b.key, b.top, b.rows])).toEqual([
      ['f:/w/a', 0, 7],
      ['f:/w/b', 7, 2],
      ['older', 9, 1],
      ['history', 10, 1],
    ]);
    expect(totalRows(blocks)).toBe(11);
    expect(folderKeys(blocks).slice(0, 8)).toEqual(['f:/w/a', ...[0, 1, 2, 3, 4].map((i) => `s:/w/a#${i}`), 'all:/w/a', 'f:/w/b']);
  });

  it('put older folders after the line that shows them, also when one in use is as old', () => {
    const tree = projectTree([...data, ...sessions('/w/used', 1, 90 * DAY)], [], [], {
      nowMs: T0,
      showOlder: true,
      listedIds: new Set(['/w/used#0']),
    });
    const blocks = folderBlocks(tree, { ...options, showOlder: true });
    expect(blocks.map((b) => b.key)).toEqual(['f:/w/a', 'f:/w/b', 'f:/w/used', 'older', 'f:/w/old', 'history']);
    expect(blocks[3]).toMatchObject({ count: 1, open: true });
  });

  it('say that a folder is empty, unless something is running in it', () => {
    const tree = projectTree([], [], [{ path: '/w/new', name: null, pinned: true, hidden: false }], { nowMs: T0 });
    expect(folderBlocks(tree, options)[0]).toMatchObject({ note: true, rows: 2 });
    expect(folderBlocks(tree, { ...options, inUse: () => true })[0]).toMatchObject({ note: false, rows: 1 });
  });

  it('can be folded while filtering', () => {
    const tree = projectTree(data, [], [], { nowMs: T0, filter: 'w/a' });
    expect(folderBlocks(tree, { ...options, folded: new Set(['/w/a']), history: false }).map((b) => b.rows)).toEqual([1]);
  });

  it('end with what is archived, folded until it is opened, before History', () => {
    const tree = projectTree(data, [], [], { nowMs: T0 });
    const archived = sessions('/w/z', 2);
    const shut = folderBlocks(tree, { ...options, archived: { sessions: archived, open: false } });
    expect(shut.slice(-2).map((b) => [b.key, b.rows])).toEqual([['archived', 1], ['history', 1]]);
    expect(shut.at(-2)).toMatchObject({ kind: 'archived', count: 2, open: false });
    const open = folderBlocks(tree, { ...options, archived: { sessions: archived, open: true } });
    expect(open.slice(-2).map((b) => [b.key, b.rows])).toEqual([['archived', 3], ['history', 1]]);
    expect(folderKeys(open).slice(-4)).toEqual(['archived', 's:/w/z#0', 's:/w/z#1', 'history']);
    expect(folderBlocks(tree, { ...options, archived: { sessions: [], open: true } }).map((b) => b.key)).not.toContain('archived');
  });

  it('are drawn when in view, or when they have to stay', () => {
    const many = Array.from({ length: 100 }, (_, i) => sessions(`/w/${i}`, 2, i * 1000)).flat();
    const blocks = folderBlocks(projectTree(many, [], [], { nowMs: T0 }), { ...options, history: false });
    expect(totalRows(blocks)).toBe(300);
    const keys = (keep: (string | null)[]) => blocksInView(blocks, 30, 36, keep).map((b) => b.key);
    expect(keys([null])).toEqual(['f:/w/10', 'f:/w/11']);
    expect(keys(['s:/w/90#1', 'f:/w/10'])).toEqual(['f:/w/10', 'f:/w/11', 'f:/w/90']);
  });
});

describe('where Left goes', () => {
  const keys = ['sec:waiting', 's:a', 'cold', 's:b', 'sec:folders', 'f:/x', 's:c', 'all:/x', 'older', 'f:/y', 's:d', 'archived', 's:e', 'history'];
  it.each([
    ['s:a', 'sec:waiting'],
    ['cold', 'sec:waiting'],
    ['s:b', 'cold'],
    ['s:c', 'f:/x'],
    ['all:/x', 'f:/x'],
    ['f:/x', 'sec:folders'],
    ['f:/y', 'older'],
    ['s:d', 'f:/y'],
    ['sec:waiting', null],
    ['sec:folders', null],
    ['archived', null],
    ['s:e', 'archived'],
    ['history', null],
  ])('from %s: %s', (key, parent) => expect(parentKey(keys, key)).toBe(parent));

  // An external source's section (O5): its heading, its rows, its Older fold.
  const ext = ['sec:waiting', 's:a', 'xw:k/1', 'xs:k', 'x:k/1', 'x:k/2', 'xo:k', 'x:k/3', 'sec:folders'];
  it.each([
    ['xw:k/1', 'sec:waiting'],
    ['xs:k', null],
    ['x:k/2', 'xs:k'],
    ['xo:k', 'xs:k'],
    ['x:k/3', 'xo:k'],
  ])('from %s: %s', (key, parent) => expect(parentKey(ext, key)).toBe(parent));
});

describe('words', () => {
  it('a waiting row says what it wants, and leaves the rest to marks', () => {
    expect(rowWords(standing('a', { elsewhere: true }), 'Codex')).toEqual({ state: 'Your turn', said: true, extra: '' });
    expect(rowWords(standing('a', { need: 'approval', reported: true }), null).state).toBe('Needs your answer');
  });

  it('others leave that to their section, and say what is not plain from it', () => {
    const working = standing('a', { section: 'running', need: null });
    expect(rowWords(working, null)).toEqual({ state: 'Working', said: false, extra: '' });
    expect(rowWords({ ...working, elsewhere: true }, 'Codex').extra).toBe('in another window, Codex');
    expect(rowWords(standing('a', { section: 'idle', ready: true }), null).extra).toBe('ready, nothing asked yet');
    expect(rowWords(standing('a', { section: 'idle', need: null }), null).extra).toBe('');
  });

  it('a folder says what is running in it, else how long ago something did', () => {
    const live = { waiting: 1, approvals: 0, running: 2, idle: 1 };
    expect(folderMeta(live, T0, T0)).toBe('1 waiting, 2 working');
    expect(folderMeta({ ...live, waiting: 0, running: 0 }, T0, T0)).toBe('1 idle');
    expect(folderMeta(undefined, T0 - 3 * 3_600_000, T0)).toBe('3 h ago');
    expect(folderMeta(undefined, 0, T0)).toBe('');
  });
});
