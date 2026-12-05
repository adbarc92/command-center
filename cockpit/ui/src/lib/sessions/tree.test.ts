import { describe, expect, it } from 'vitest';
import { ptyInfo, summary, T0 } from './testkit';
import {
  buildTree,
  FILTER_MAX_ROWS,
  FILTER_PROJECT_LIMIT,
  groupProjects,
  PER_PROJECT_LIMIT,
  projectTree,
  RECENT_WINDOW_MS,
} from './tree';
import type { SessionSummary, Workspace } from './types';

const DAY = 86_400_000;
const ws = (path: string, over: Partial<Workspace> = {}): Workspace => ({ path, name: null, pinned: false, hidden: false, ...over });

/** `count` sessions in one folder, the newest `ageMs` old and each a minute older than the last. */
function sessionsIn(dir: string, count: number, ageMs = 0, prefix = dir): SessionSummary[] {
  return Array.from({ length: count }, (_, i) =>
    summary({ id: `${prefix}#${i}`, projectDir: dir, title: `${prefix} task ${i}`, lastActivityMs: T0 - ageMs - i * 60_000 }),
  );
}

const names = (tree: { projects: { name: string }[] }) => tree.projects.map((p) => p.name);

describe('groupProjects', () => {
  it('makes one project per distinct folder, however the path is written', () => {
    const groups = groupProjects(
      [
        summary({ id: 'a', projectDir: 'C:/work/alpha' }),
        summary({ id: 'b', projectDir: 'C:\\Work\\Alpha\\' }),
        summary({ id: 'c', projectDir: 'C:/work/beta' }),
      ],
      [],
      [],
    );
    expect(groups.map((g) => [g.name, g.sessions.length])).toEqual([
      ['alpha', 2],
      ['beta', 1],
    ]);
  });

  it('adds every workspace, so an added folder with no sessions still shows', () => {
    const groups = groupProjects(sessionsIn('C:/work/alpha', 1), [], [ws('C:/work/empty', { pinned: true })]);
    const empty = groups.find((g) => g.name === 'empty')!;
    expect(empty).toMatchObject({ isWorkspace: true, pinned: true, sessions: [], lastActivityMs: 0 });
  });

  it("uses the workspace's own name when it has one, else the last path segment", () => {
    const groups = groupProjects([], [], [ws('C:/work/alpha', { name: 'Alpha (client)' }), ws('C:/work/beta')]);
    expect(groups.map((g) => g.name).sort()).toEqual(['Alpha (client)', 'beta']);
  });

  it('orders pinned projects first, then by most recent activity', () => {
    const groups = groupProjects(
      [...sessionsIn('C:/w/old', 1, 5 * DAY), ...sessionsIn('C:/w/new', 1, 0), ...sessionsIn('C:/w/pinned', 1, 9 * DAY)],
      [],
      [ws('C:/w/pinned', { pinned: true }), ws('C:/w/pinned-empty', { pinned: true })],
    );
    expect(groups.map((g) => g.name)).toEqual(['pinned', 'pinned-empty', 'new', 'old']);
  });

  it('sorts sessions newest first and lists plain terminals with their folder', () => {
    const groups = groupProjects(
      [
        summary({ id: 'older', projectDir: 'C:/w/a', lastActivityMs: T0 - 5000 }),
        summary({ id: 'newer', projectDir: 'C:/w/a', lastActivityMs: T0 - 1000 }),
      ],
      [ptyInfo({ ptyId: 't1', cwd: 'C:/w/b', startedAtMs: T0 - 10 })],
      [],
    );
    expect(groups.find((g) => g.name === 'a')!.sessions.map((s) => s.id)).toEqual(['newer', 'older']);
    const b = groups.find((g) => g.name === 'b')!;
    expect(b.terminals.map((t) => t.ptyId)).toEqual(['t1']);
    expect(b.lastActivityMs).toBe(T0 - 10);
  });

  it('keeps sessions with no recorded folder together', () => {
    const groups = groupProjects([summary({ id: 'x', projectDir: '' })], [], []);
    expect(groups[0]).toMatchObject({ key: '', path: '', name: 'No folder' });
  });
});

describe('buildTree: what is shown by default', () => {
  it('shows projects active in the last 14 days and counts the rest as older', () => {
    const tree = projectTree(
      [
        ...sessionsIn('C:/w/today', 1, 0),
        ...sessionsIn('C:/w/edge', 1, RECENT_WINDOW_MS),
        ...sessionsIn('C:/w/stale', 1, RECENT_WINDOW_MS + 1),
        ...sessionsIn('C:/w/ancient', 1, 200 * DAY),
      ],
      [],
      [],
      { nowMs: T0 },
    );
    expect(names(tree)).toEqual(['today', 'edge']);
    expect(tree.olderCount).toBe(2);
  });

  it('always shows pinned projects, however old', () => {
    const tree = projectTree(sessionsIn('C:/w/ancient', 1, 200 * DAY), [], [ws('C:/w/ancient', { pinned: true })], { nowMs: T0 });
    expect(names(tree)).toEqual(['ancient']);
    expect(tree.projects[0]).toMatchObject({ pinned: true, older: false });
    expect(tree.olderCount).toBe(0);
  });

  it('omits hidden workspaces and their sessions entirely', () => {
    const tree = projectTree(
      [...sessionsIn('C:/w/secret', 3), ...sessionsIn('C:/w/shown', 1)],
      [],
      [ws('C:/w/secret', { hidden: true })],
      { nowMs: T0, showOlder: true },
    );
    expect(names(tree)).toEqual(['shown']);
    expect(tree.olderCount).toBe(0);
    expect(projectTree(sessionsIn('C:/w/secret', 3), [], [ws('C:/w/secret', { hidden: true })], { nowMs: T0, filter: 'secret' }).projects).toEqual([]);
  });

  it('shows the 5 most recent sessions and counts the rest behind "Show more"', () => {
    const tree = projectTree(sessionsIn('C:/w/a', 12), [], [], { nowMs: T0 });
    const [a] = tree.projects;
    expect(PER_PROJECT_LIMIT).toBe(5);
    expect(a.sessions.map((s) => s.id)).toEqual(['C:/w/a#0', 'C:/w/a#1', 'C:/w/a#2', 'C:/w/a#3', 'C:/w/a#4']);
    expect(a.moreCount).toBe(7);
    expect(a.count).toBe(12);
  });

  it('shows everything when a project has no more than the limit', () => {
    const [a] = projectTree(sessionsIn('C:/w/a', 5), [], [], { nowMs: T0 }).projects;
    expect(a.sessions).toHaveLength(5);
    expect(a.moreCount).toBe(0);
  });

  it('caps each project by itself', () => {
    const tree = projectTree([...sessionsIn('C:/w/a', 3), ...sessionsIn('C:/w/b', 12, 1000)], [], [], { nowMs: T0 });
    expect(tree.projects.map((p) => [p.name, p.sessions.length, p.moreCount])).toEqual([
      ['a', 3, 0],
      ['b', 5, 7],
    ]);
  });

  it('reveals older projects on request, collapsed until opened', () => {
    const data = [...sessionsIn('C:/w/now', 1), ...sessionsIn('C:/w/stale', 3, 30 * DAY)];
    const shown = projectTree(data, [], [], { nowMs: T0, showOlder: true });
    expect(names(shown)).toEqual(['now', 'stale']);
    expect(shown.olderCount).toBe(0);
    expect(shown.projects[1]).toMatchObject({ older: true, collapsed: true, sessions: [], count: 3 });

    const opened = projectTree(data, [], [], { nowMs: T0, showOlder: true, opened: new Set(['c:/w/stale']) });
    expect(opened.projects[1].collapsed).toBe(false);
    expect(opened.projects[1].sessions).toHaveLength(3);
  });

  it('counts all of a folder, also what is listed somewhere else', () => {
    const [a] = projectTree(sessionsIn('C:/w/a', 12), [], [], { nowMs: T0, listedIds: new Set(['C:/w/a#0', 'C:/w/a#1']) }).projects;
    expect(a.sessions.map((s) => s.id)).toEqual(['C:/w/a#2', 'C:/w/a#3', 'C:/w/a#4', 'C:/w/a#5', 'C:/w/a#6']);
    expect(a).toMatchObject({ total: 12, count: 10, moreCount: 5, query: '' });
  });

  it('leaves out what is archived, and a folder of nothing else unless it was added', () => {
    const data = [...sessionsIn('C:/w/a', 3), ...sessionsIn('C:/w/gone', 2), ...sessionsIn('C:/w/kept', 1)];
    const archivedIds = new Set(['C:/w/a#1', 'C:/w/gone#0', 'C:/w/gone#1', 'C:/w/kept#0']);
    const tree = projectTree(data, [], [ws('C:/w/kept')], { nowMs: T0, archivedIds });
    expect(names(tree)).toEqual(['a', 'kept']);
    expect(tree.projects[0]).toMatchObject({ total: 2, count: 2 });
    expect(tree.projects[0].sessions.map((s) => s.id)).toEqual(['C:/w/a#0', 'C:/w/a#2']);
    expect(projectTree(data, [], [], { nowMs: T0, archivedIds, filter: 'task' }).projects.flatMap((p) => p.sessions.map((s) => s.id))).toEqual(['C:/w/a#0', 'C:/w/a#2']);
  });

  it('renders nothing inside a collapsed project but keeps its count', () => {
    const [a] = projectTree(sessionsIn('C:/w/a', 12), [ptyInfo({ cwd: 'C:/w/a' })], [], {
      nowMs: T0,
      collapsed: new Set(['c:/w/a']),
    }).projects;
    expect(a).toMatchObject({ collapsed: true, sessions: [], terminals: [], moreCount: 0, count: 13 });
  });

  it('keeps a session hosted here visible beyond the limit, and its old project out of "older"', () => {
    const data = sessionsIn('C:/w/stale', 9, 40 * DAY);
    const tree = projectTree(data, [], [], { nowMs: T0, hostedIds: new Set(['C:/w/stale#8']) });
    expect(names(tree)).toEqual(['stale']);
    expect(tree.projects[0].older).toBe(false);
    expect(tree.projects[0].sessions.map((s) => s.id)).toEqual([
      'C:/w/stale#0',
      'C:/w/stale#1',
      'C:/w/stale#2',
      'C:/w/stale#3',
      'C:/w/stale#4',
      'C:/w/stale#8',
    ]);
    expect(tree.projects[0].moreCount).toBe(3);
  });

  it('keeps a folder with a running terminal out of "older"', () => {
    const tree = projectTree([], [ptyInfo({ cwd: 'C:/w/shell-only', startedAtMs: T0 - 60 * DAY })], [], { nowMs: T0 });
    expect(names(tree)).toEqual(['shell-only']);
    expect(tree.projects[0].terminals).toHaveLength(1);
  });

  it('only slices: thousands of sessions yield a handful of rows', () => {
    const many: SessionSummary[] = [];
    for (let p = 0; p < 200; p++) many.push(...sessionsIn(`C:/w/p${p}`, 25, p * DAY, `p${p}`));
    const tree = projectTree(many, [], [], { nowMs: T0 });
    expect(many).toHaveLength(5000);
    expect(tree.projects).toHaveLength(15); // ages 0 to 14 days
    expect(tree.olderCount).toBe(185);
    expect(tree.projects.reduce((n, p) => n + p.sessions.length, 0)).toBe(15 * PER_PROJECT_LIMIT);
  });
});

describe('buildTree: filtering', () => {
  const data = [
    ...sessionsIn('C:/w/alpha', 3, 0, 'alpha'),
    ...sessionsIn('C:/w/beta', 3, 60 * DAY, 'beta'),
    summary({ id: 'special', projectDir: 'C:/w/gamma', title: null, lastPrompt: 'Tidy the Importer', lastActivityMs: T0 - 90 * DAY }),
  ];

  it('matches session titles, case-insensitively, including the last-prompt fallback', () => {
    const tree = projectTree(data, [], [], { nowMs: T0, filter: '  IMPORTER ' });
    expect(tree.filtering).toBe(true);
    expect(names(tree)).toEqual(['gamma']);
    expect(tree.projects[0].sessions.map((s) => s.id)).toEqual(['special']);
  });

  it('searches everything: old projects and collapsed projects are included', () => {
    const tree = projectTree(data, [], [], { nowMs: T0, filter: 'beta task 1', collapsed: new Set(['c:/w/beta']) });
    expect(names(tree)).toEqual(['beta']);
    expect(tree.projects[0]).toMatchObject({ collapsed: false, older: false, count: 1 });
    expect(tree.olderCount).toBe(0);
  });

  it('matches folder names and paths, and then shows all of that folder', () => {
    const byName = projectTree(data, [], [], { nowMs: T0, filter: 'gamm' });
    expect(names(byName)).toEqual(['gamma']);
    expect(byName.projects[0].sessions).toHaveLength(1);

    const renamed = projectTree(data, [], [ws('C:/w/alpha', { name: 'Client portal' })], { nowMs: T0, filter: 'portal' });
    expect(names(renamed)).toEqual(['Client portal']);
    expect(renamed.projects[0].sessions).toHaveLength(3);
  });

  it('finds text with invisible characters in it by that same text, and as it is shown', () => {
    const word = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645';
    const flag = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}';
    const list = [summary({ id: 's', title: `x ${word} y`, projectDir: 'C:/w/a' }), summary({ id: 'f', title: `Go ${flag} co\u00adop`, projectDir: 'C:/w/b' })];
    const found = (filter: string) => projectTree(list, [], [], { nowMs: T0, filter }).projects.flatMap((p) => p.sessions.map((s) => s.id));
    for (const filter of [word, '\u06cc\u200c', '\\u{200c}']) expect(found(filter), filter).toEqual(['s']);
    for (const filter of [flag, 'CO\u00adOP', '\\u{ad}']) expect(found(filter), filter).toEqual(['f']);

    const named = projectTree([], [ptyInfo({ cwd: 'C:/w/a', title: `sh ${word}` })], [ws('C:/w/b', { name: word })], { nowMs: T0, filter: word });
    expect(named.projects.map((p) => [p.path, p.count]).sort()).toEqual([['C:/w/a', 1], ['C:/w/b', 0]]);
  });

  it('finds sessions by every word, in any order, also in the branch, the model or the folder', () => {
    const list = [
      summary({ id: 'a', title: 'Retry the import', projectDir: 'C:/w/portal', gitBranch: 'fix/queue', model: 'claude-opus' }),
      summary({ id: 'b', title: 'Import once', projectDir: 'C:/w/other' }),
    ];
    const found = (filter: string, workspaces: Workspace[] = []) =>
      projectTree(list, [], workspaces, { nowMs: T0, filter }).projects.flatMap((p) => p.sessions.map((s) => s.id));
    expect(found('import  retry')).toEqual(['a']);
    expect(found('queue opus')).toEqual(['a']);
    expect(found('portal import')).toEqual(['a']);
    expect(found('client once', [ws('C:/w/other', { name: 'Client site' })])).toEqual(['b']);
    expect(found('client retry', [ws('C:/w/other', { name: 'Client site' })])).toEqual([]);
  });

  it('says what is left of the filter for the sessions of a folder, and how many of them match in all', () => {
    const tree = projectTree(sessionsIn('C:/w/alpha', 12, 0, 'alpha'), [], [], { nowMs: T0, filter: 'alpha task 1', listedIds: new Set(['alpha#1']) });
    // The folder's name has "alpha"; the sessions have the rest: 1, 10 and 11, the first listed elsewhere.
    expect(tree.projects[0]).toMatchObject({ query: 'task 1', total: 3, count: 2, moreCount: 0 });
  });

  it('returns no projects when nothing matches', () => {
    expect(projectTree(data, [], [], { nowMs: T0, filter: 'zzz' }).projects).toEqual([]);
  });

  it('limits each project while filtering and offers the rest', () => {
    const tree = projectTree(sessionsIn('C:/w/a', 40), [], [], { nowMs: T0, filter: 'task' });
    expect(tree.projects[0].sessions).toHaveLength(FILTER_PROJECT_LIMIT);
    expect(tree.projects[0].moreCount).toBe(40 - FILTER_PROJECT_LIMIT);
    expect(tree.truncatedCount).toBe(0);
  });

  it('caps the rows of a broad filter and says how many it left out', () => {
    const many: SessionSummary[] = [];
    for (let p = 0; p < 310; p++) many.push(...sessionsIn(`C:/w/p${p}`, 6, p * 1000, `p${p}`));
    const tree = buildTree(groupProjects(many, [], []), { nowMs: T0, filter: 'task' });
    const rows = tree.projects.reduce((n, p) => n + p.sessions.length, 0);
    expect(rows).toBe(FILTER_MAX_ROWS);
    const revealable = tree.projects.reduce((n, p) => n + p.moreCount, 0);
    expect(rows + revealable + tree.truncatedCount).toBe(310 * 6);
    expect(tree.truncatedCount).toBeGreaterThan(0);
  });

  it('treats a blank filter as no filter', () => {
    expect(projectTree(data, [], [], { nowMs: T0, filter: '   ' }).filtering).toBe(false);
  });
});

describe('a hidden folder with something running in it', () => {
  const hidden = [ws('C:/w/secret', { hidden: true })];
  const sessions = sessionsIn('C:/w/secret', 3);
  const running = new Set([sessions[2].id]);

  it('keeps the running sessions and terminals, and nothing else', () => {
    const terminals = [ptyInfo({ ptyId: 't1', cwd: 'C:/w/secret' }), ptyInfo({ ptyId: 't2', cwd: 'C:/w/secret', alive: false })];
    for (const filter of ['', 'secret']) {
      const tree = projectTree(sessions, terminals, hidden, { nowMs: T0, filter, hostedIds: running, runningIds: running });
      expect(names(tree)).toEqual(['secret']);
      expect(tree.projects[0]).toMatchObject({ hidden: true, count: 2, moreCount: 0 });
      expect(tree.projects[0].sessions.map((s) => s.id)).toEqual([...running]);
      expect(tree.projects[0].terminals.map((p) => p.ptyId)).toEqual(['t1']);
    }
  });

  it('leaves it out again once nothing runs there', () => {
    const tree = projectTree(sessions, [ptyInfo({ cwd: 'C:/w/secret', alive: false })], hidden, { nowMs: T0, hostedIds: running, runningIds: new Set() });
    expect(tree).toMatchObject({ projects: [], olderCount: 0 });
  });
});
