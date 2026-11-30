import { describe, expect, it } from 'vitest';
import { badgeFor, badgeText, initials, savedBadge } from './badges';
import { anyHistory, buildSearch, queryWords } from './search';
import { summary, T0 } from './testkit';
import { groupProjects } from './tree';
import type { LaunchProfile, SessionSummary } from './types';

const index = (sessions: SessionSummary[]) => buildSearch(sessions, groupProjects(sessions, [], []));
const ids = (list: readonly SessionSummary[]) => list.map((s) => s.id);

describe('finding sessions', () => {
  const sessions = [
    summary({ id: 'inside', title: 'Rework the reconnect logic', lastActivityMs: T0 }),
    summary({ id: 'start', title: 'Connect the worker', lastActivityMs: T0 - 1 }),
    summary({ id: 'word', title: 'Fix connect timeouts', lastActivityMs: T0 - 2 }),
    summary({ id: 'folder', title: 'Write docs', projectDir: 'C:/work/connect', lastActivityMs: T0 - 3 }),
    summary({ id: 'other', title: 'Nothing', lastActivityMs: T0 - 4 }),
  ];

  it('needs every word somewhere: title, folder, branch or model', () => {
    const { findSessions } = index(sessions);
    expect(ids(findSessions('connect', 9).sessions).sort()).toEqual(['folder', 'inside', 'start', 'word']);
    expect(ids(findSessions('docs connect', 9).sessions)).toEqual(['folder']);
    expect(ids(findSessions('connect  zzz', 9).sessions)).toEqual([]);
    expect(findSessions('MAIN claude-test', 9).total).toBe(5);
  });

  it('finds the sessions of a folder by the name it was given, in History as well', () => {
    const list = [summary({ id: 'a', title: 'Fix rounding', projectDir: 'C:/work/x1' }), summary({ id: 'b', projectDir: 'C:/work/x2' })];
    const found = buildSearch(list, groupProjects(list, [], [{ path: 'C:/work/x1', name: 'Ledger', pinned: false, hidden: false }]));
    expect(ids(found.findSessions('ledger round', 9).sessions)).toEqual(['a']);
    expect(ids(found.filterSessions({ ...anyHistory, query: 'LEDGER' }))).toEqual(['a']);
    expect(found.findSessions('ledger zzz', 9).total).toBe(0);
  });

  it('puts the best title first, and the newest among equals', () => {
    expect(ids(index(sessions).findSessions('connect', 9).sessions)).toEqual(['start', 'word', 'inside', 'folder']);
  });

  it('with nothing typed is the newest first, and says how many there are', () => {
    const { sessions: found, total } = index(sessions).findSessions('  ', 2);
    expect([ids(found), total]).toEqual([['inside', 'start'], 5]);
  });

  it('matches names as they are shown, with what is invisible written out', () => {
    const { findSessions } = index([summary({ id: 'h', title: 'a\u202eb' })]);
    expect(findSessions('a\\u{202e}b', 9).total).toBe(1);
    expect(findSessions('a\u202eb', 9).total).toBe(1);
    expect(queryWords(' A\tb ')).toEqual(['a', 'b']);
  });
});

describe('finding folders', () => {
  it('goes by name and path, and leaves out hidden ones and sessions without one', () => {
    const sessions = [summary({ id: 'a', projectDir: 'C:/work/alpha' }), summary({ id: 'b', projectDir: 'C:/old/beta' }), summary({ id: 'c', projectDir: '' })];
    const groups = groupProjects(sessions, [], [{ path: 'C:/old/beta', name: null, pinned: false, hidden: true }]);
    const { findFolders } = buildSearch(sessions, groups);
    expect(findFolders('', 9).map((f) => f.name)).toEqual(['alpha']);
    expect(findFolders('work alp', 9)).toEqual([{ key: 'c:/work/alpha', path: 'C:/work/alpha', name: 'alpha' }]);
    expect(findFolders('beta', 9)).toEqual([]);
  });
});

describe('the history filter', () => {
  it('narrows by words, folder and source, newest first', () => {
    const { filterSessions } = index([
      summary({ id: 'a', projectDir: 'C:/Work/Alpha', lastActivityMs: T0 - 2 }),
      summary({ id: 'b', source: 'codex', lastActivityMs: T0 - 1 }),
      summary({ id: 'c', projectDir: 'C:/work/beta', title: 'Docs', lastActivityMs: T0 }),
    ]);
    expect(ids(filterSessions(anyHistory))).toEqual(['c', 'b', 'a']);
    expect(ids(filterSessions({ ...anyHistory, folder: 'c:/work/alpha' }))).toEqual(['b', 'a']);
    expect(ids(filterSessions({ ...anyHistory, source: 'codex' }))).toEqual(['b']);
    expect(ids(filterSessions({ ...anyHistory, query: 'docs', folder: 'c:/work/alpha' }))).toEqual([]);
  });
});

describe('with 250 folders and 5,000 sessions', () => {
  const many = Array.from({ length: 5000 }, (_, i) =>
    summary({ id: `s${i}`, title: `Task ${i} about the retry policy`, projectDir: `C:/work/folder-${i % 250}`, lastActivityMs: T0 - i * 1000 }),
  );

  it('answers while typing', () => {
    const search = index(many);
    search.findSessions('warm up', 1);
    const started = performance.now();
    for (const q of ['r', 're', 'ret', 'retry', 'retry 49', 'retry 499', 'folder-12', 'zzz']) {
      search.findSessions(q, 30);
      search.findFolders(q, 10);
      search.filterSessions({ ...anyHistory, query: q });
    }
    // Eight keystrokes; a tenth of this each is what is meant. Generous for a busy machine.
    expect(performance.now() - started).toBeLessThan(1500);
    expect(search.findSessions('retry 499', 30).total).toBe(15);
  });

  it('is built again quickly after one of them changes', () => {
    index(many).findSessions('x', 1);
    const started = performance.now();
    index([...many.slice(1), { ...many[0], title: 'Renamed' }]).findSessions('renamed', 5);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('profile badges', () => {
  const profile = (over: Partial<LaunchProfile> = {}): LaunchProfile => ({ id: 'codex', label: 'Codex CLI', program: 'codex', newArgs: [], resumeArgs: null, source: null, ...over });

  it('are the operator’s own, else the initials, and none for the default profile', () => {
    expect(badgeFor(profile({ badge: { text: 'CX', shape: 'filled' } }), 'claude')).toEqual({ text: 'CX', shape: 'filled' });
    expect(badgeFor(profile(), 'claude')).toEqual({ text: 'CC', shape: 'outline' });
    expect(badgeFor(profile(), 'codex')).toBeNull();
    expect(badgeFor(profile({ badge: { text: 'CX', shape: 'filled' } }), 'codex')).not.toBeNull();
    expect(badgeFor(null, 'claude')).toBeNull();
    expect([initials('Local model'), initials('shell'), initials('  '), initials('a-b-c')]).toEqual(['LM', 'SH', '?', 'AB']);
  });

  it('are at most two characters that can be seen, in a known shape', () => {
    expect([badgeText('a\u202eb\u200bcd'), badgeText('  ')]).toEqual(['ab', '']);
    for (const badge of [null, 'x', {}, { text: 5 }, { text: '\u200b' }]) expect(savedBadge({ badge: badge as never })).toBeNull();
    expect(savedBadge({ badge: { text: 'abc', shape: 'star' } })).toEqual({ text: 'ab', shape: 'outline' });
  });
});
