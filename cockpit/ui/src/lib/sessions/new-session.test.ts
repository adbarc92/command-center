import { describe, expect, it } from 'vitest';
import { folderOptions, typedPath } from './new-session';

describe('New session: a path that is typed', () => {
  it('is one only when it is a full path, as each system writes them', () => {
    expect(typedPath('C:\\work\\alpha\\')).toBe('C:/work/alpha');
    expect(typedPath('d:/x')).toBe('d:/x');
    expect(typedPath('\\\\server\\share\\x')).toBe('//server/share/x');
    expect(typedPath('/home/me/x/')).toBe('/home/me/x');
    expect(typedPath('/home/me/a\\b')).toBe('/home/me/a\\b'); // part of a name there
    for (const text of ['alpha', 'alpha/beta', '~/code', './x', 'C:', 'C:x', '', '\\\\']) expect(typedPath(text), text).toBeNull();
  });

  it('comes without the quotes and marks that copying a path adds', () => {
    expect(typedPath('"C:\\work\\my folder"')).toBe('C:/work/my folder');
    expect(typedPath('\u202aC:\\work\\alpha')).toBe('C:/work/alpha');
  });
});

describe('New session: the folders', () => {
  const known = [
    { path: 'C:/work/beta', name: 'beta' },
    { path: 'C:/work/Alpha', name: 'Alpha' },
    { path: 'D:/other/alpha-two', name: 'alpha-two' },
  ];
  const paths = (typed: string | null, extra: string[] = []) => folderOptions(typed, { known, extra }).map((o) => (o.unused ? `+${o.path}` : o.path));

  it('are all of them while nothing is typed, the browsed ones first, each once', () => {
    expect(paths(null)).toEqual(['C:/work/beta', 'C:/work/Alpha', 'D:/other/alpha-two']);
    expect(paths(null, ['E:/new', '', 'c:/work/alpha', 'E:/new'])).toEqual(['+E:/new', 'C:/work/beta', 'C:/work/Alpha', 'D:/other/alpha-two']);
  });

  it('are found by every word, in the name or the path', () => {
    expect(paths('alpha')).toEqual(['C:/work/Alpha', 'D:/other/alpha-two']);
    expect(paths('two other')).toEqual(['D:/other/alpha-two']);
    expect(paths('none')).toEqual([]);
    expect(paths('')).toHaveLength(3);
  });

  it('start with a full path that is typed, as it is known or as it was typed', () => {
    expect(paths('E:\\fresh\\start')).toEqual(['+E:/fresh/start']);
    expect(paths('c:\\work\\alpha')).toEqual(['C:/work/Alpha']);
    expect(paths('C:\\work\\')).toEqual(['+C:/work', 'C:/work/beta', 'C:/work/Alpha']);
  });
});
