import { describe, expect, it } from 'vitest';
import { nothingToShow, parseDiff, splitPath, statusLetter, statusWords, totals, type DiffRow } from './changes';
import type { ChangedFile } from './types';

const lines = (...all: string[]) => all.map((l) => `${l}\n`).join('');

describe('parseDiff', () => {
  it('numbers the lines on each side and leaves out the file header', () => {
    const rows = parseDiff(
      lines(
        'diff --git a/a.txt b/a.txt',
        'index 1111111..2222222 100644',
        '--- a/a.txt',
        '+++ b/a.txt',
        '@@ -1,3 +1,3 @@ fn main()',
        ' one',
        '-two',
        '+2',
        ' three',
      ),
    );
    expect(rows).toEqual<DiffRow[]>([
      { kind: 'hunk', text: '@@ -1,3 +1,3 @@ fn main()' },
      { kind: 'context', text: 'one', old: 1, new: 1 },
      { kind: 'removed', text: 'two', old: 2, new: null },
      { kind: 'added', text: '2', old: null, new: 2 },
      { kind: 'context', text: 'three', old: 3, new: 3 },
    ]);
  });

  it('starts each hunk at the lines its header names', () => {
    const rows = parseDiff(lines('@@ -10,2 +12,2 @@', ' a', '-b', '+c', '@@ -40 +42 @@', '-x', '+y'));
    const numbered = rows.filter((r) => r.kind !== 'hunk' && r.kind !== 'note') as Extract<DiffRow, { old: unknown }>[];
    expect(numbered.map((r) => [r.old, r.new])).toEqual([
      [10, 12],
      [11, null],
      [null, 13],
      [40, null],
      [null, 42],
    ]);
  });

  it('reads a new file as all added', () => {
    const rows = parseDiff(lines('--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1,2 @@', '+hello', '+world'));
    expect(rows.slice(1)).toEqual([
      { kind: 'added', text: 'hello', old: null, new: 1 },
      { kind: 'added', text: 'world', old: null, new: 2 },
    ]);
  });

  it('does not take a removed line that looks like a header for one', () => {
    const rows = parseDiff(lines('@@ -1,2 +1 @@', '--- not a header', '-++ nor this', '+kept'));
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'removed', 'removed', 'added']);
    expect(rows[1]).toMatchObject({ text: '-- not a header' });
  });

  it('keeps the note about a missing newline', () => {
    const rows = parseDiff(lines('@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file'));
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'removed', 'note', 'added', 'note']);
    expect(rows[2]).toEqual({ kind: 'note', text: 'No newline at end of file' });
  });

  it('reads a context line whose space was stripped as empty', () => {
    const rows = parseDiff(lines('@@ -1,3 +1,3 @@', ' a', '', ' c'));
    expect(rows[2]).toEqual({ kind: 'context', text: '', old: 2, new: 2 });
  });

  it('copes with Windows line ends and with a diff that was cut off', () => {
    const rows = parseDiff('@@ -1,5 +1,5 @@\r\n a\r\n-b\r\n');
    expect(rows).toEqual([
      { kind: 'hunk', text: '@@ -1,5 +1,5 @@' },
      { kind: 'context', text: 'a', old: 1, new: 1 },
      { kind: 'removed', text: 'b', old: 2, new: null },
    ]);
  });

  it('has nothing for an empty diff', () => {
    expect(parseDiff('')).toEqual([]);
  });
});

describe('a file in the list', () => {
  it('has its status in words and in a letter', () => {
    expect(statusWords('untracked')).toBe('New, not yet added to git');
    expect(statusLetter('modified')).toBe('M');
    expect(statusLetter('deleted')).toBe('D');
  });

  it('is split into its name and its folder', () => {
    expect(splitPath('src/lib/a.ts')).toEqual({ name: 'a.ts', folder: 'src/lib' });
    expect(splitPath('README.md')).toEqual({ name: 'README.md', folder: '' });
    expect(splitPath('vendor/repo/')).toEqual({ name: 'repo', folder: 'vendor' });
  });

  it('adds up what was counted', () => {
    const f = (added: number | null, removed: number | null) => ({ added, removed }) as ChangedFile;
    expect(totals([f(3, 1), f(null, null), f(2, 0)])).toEqual({ added: 5, removed: 1 });
  });
});

describe('nothingToShow', () => {
  it('says why a diff without lines has none', () => {
    const header = (...more: string[]) => lines('diff --git a/x b/x', ...more);
    expect(nothingToShow('untracked', '')).toBe('This new file is empty.');
    expect(nothingToShow('added', header('new file mode 100644', 'index 0000000..e69de29'))).toBe('This new file is empty.');
    expect(nothingToShow('deleted', header('deleted file mode 100644', 'index e69de29..0000000'))).toBe('This file was empty, and has been deleted.');
    expect(nothingToShow('modified', header('old mode 100644', 'new mode 100755'))).toBe('Only whether this file can be run has changed, not its content.');
    expect(nothingToShow('modified', '')).toBe('Nothing to show for this file: its content is the same as in the last commit.');
  });
});
