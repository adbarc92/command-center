import { describe, expect, it } from 'vitest';
import { fileLinkOf, fileLinkText, findFileLinks } from './file-links';

/** What is found in a line, as the text it covers and where it leads. */
const found = (text: string) => findFileLinks(text).map(({ start, end, path, line, col }) => ({ text: text.slice(start, end), path, line, col }));
const paths = (text: string) => findFileLinks(text).map((l) => l.path);

describe('paths in terminal output', () => {
  it('finds absolute Windows paths, with either slash', () => {
    expect(found('error in C:\\work\\app\\src\\main.ts now')).toEqual([
      { text: 'C:\\work\\app\\src\\main.ts', path: 'C:\\work\\app\\src\\main.ts', line: undefined, col: undefined },
    ]);
    expect(paths('see D:/x/y.ts')).toEqual(['D:/x/y.ts']);
    expect(paths('d:\\Notes\\README')).toEqual(['d:\\Notes\\README']); // a drive says enough
  });

  it('finds relative and POSIX-style paths', () => {
    expect(paths('src/a.ts')).toEqual(['src/a.ts']);
    expect(paths('  ./a.ts and ../lib/b.rs')).toEqual(['./a.ts', '../lib/b.rs']);
    expect(paths('/home/me/project/main.py')).toEqual(['/home/me/project/main.py']);
    expect(paths('src\\lib\\file.svelte')).toEqual(['src\\lib\\file.svelte']);
    expect(paths('./configure')).toEqual(['./configure']); // said to be a path in so many words
    expect(paths('cockpit/ui/src/.gitignore')).toEqual(['cockpit/ui/src/.gitignore']);
    expect(paths('web/app/[id]/page.tsx')).toEqual(['web/app/[id]/page.tsx']);
  });

  it('reads a line and a column in the usual shapes', () => {
    expect(found('src/a.ts:12')).toEqual([{ text: 'src/a.ts:12', path: 'src/a.ts', line: 12, col: undefined }]);
    expect(found('src/a.ts:12:5: error')).toEqual([{ text: 'src/a.ts:12:5', path: 'src/a.ts', line: 12, col: 5 }]);
    expect(found('C:\\x\\y.ts:3:9')).toEqual([{ text: 'C:\\x\\y.ts:3:9', path: 'C:\\x\\y.ts', line: 3, col: 9 }]);
    expect(found('src/a.ts(12,5): error TS2322')).toEqual([{ text: 'src/a.ts(12,5)', path: 'src/a.ts', line: 12, col: 5 }]);
    expect(found('src/a.ts(7)')).toEqual([{ text: 'src/a.ts(7)', path: 'src/a.ts', line: 7, col: undefined }]);
    // A line number is enough to make a name without an extension a file.
    expect(found('src/Makefile:4')).toEqual([{ text: 'src/Makefile:4', path: 'src/Makefile', line: 4, col: undefined }]);
  });

  it('leaves out the punctuation around a path', () => {
    expect(paths('See src/a.ts.')).toEqual(['src/a.ts']);
    expect(paths('(src/a.ts)')).toEqual(['src/a.ts']);
    expect(paths('"src/a.ts",')).toEqual(['src/a.ts']);
    expect(paths("'C:/x/y.ts';")).toEqual(['C:/x/y.ts']);
    expect(paths('Read(src/lib/a.ts)')).toEqual(['src/lib/a.ts']);
    expect(paths('[src/a.ts]')).toEqual(['src/a.ts']);
    expect(found('[src/a.ts:12]')).toEqual([{ text: 'src/a.ts:12', path: 'src/a.ts', line: 12, col: undefined }]);
    expect(paths('in src/a.ts: oops')).toEqual(['src/a.ts']);
    expect(found('at src/a.ts:12.')).toEqual([{ text: 'src/a.ts:12', path: 'src/a.ts', line: 12, col: undefined }]);
    expect(paths('<src/a.ts>')).toEqual(['src/a.ts']);
  });

  it('finds several on one line, at the right places', () => {
    const line = 'M src/a.ts -> lib/b.ts';
    const links = findFileLinks(line);
    expect(links.map((l) => [l.start, l.end])).toEqual([
      [2, 10],
      [14, 22],
    ]);
  });

  it('does not take a share on another machine for a path, however its slashes are written', () => {
    for (const text of [String.raw`see \\srv\share\a.ts`, 'see //srv/share/a.ts:3', String.raw`see /\srv\share\a.ts`, String.raw`see \/srv/share/a.ts`]) {
      expect(paths(text), text).toEqual([]);
    }
  });

  it('does not take a web address, or part of one, for a path', () => {
    expect(paths('https://example.com/src/a.ts')).toEqual([]);
    expect(paths('see http://localhost:5173/src/main.ts:12 and src/b.ts')).toEqual(['src/b.ts']);
    expect(paths('file:///C:/x/y.ts')).toEqual([]);
    expect(paths('git@github.com:owner/repo.git')).toEqual([]);
  });

  it('does not take words with slashes for paths', () => {
    for (const text of ['and/or', 'TCP/IP', 'km/h', '12/05/2026', '1.2/3.4', 'I/O', '@types/node', '@xterm/addon-fit', '/api/v1/users', 'C:', 'a.ts', 'see main.rs:10', '12/05:30', 'src/', '../..']) {
      expect(paths(text), text).toEqual([]);
    }
  });

  it('does not start a path in the middle of a word', () => {
    expect(paths('xsrc/a.ts')).toEqual(['xsrc/a.ts']);
    expect(paths('foo:src/a.ts')).toEqual([]);
    expect(paths('a-b/c.ts')).toEqual(['a-b/c.ts']);
  });

  it('keeps letters of any script', () => {
    expect(paths('docs/über/naïve.md')).toEqual(['docs/über/naïve.md']);
    expect(paths('文档/说明.md')).toEqual(['文档/说明.md']);
  });

  it('stays quick on a long line with nothing in it', () => {
    const line = `${'a/'.repeat(5000)}x`;
    const t = performance.now();
    findFileLinks(line);
    expect(performance.now() - t).toBeLessThan(200);
  });
});

describe('file links in a conversation', () => {
  it('reads a path, with a line and column by either convention', () => {
    expect(fileLinkOf('src/a.ts')).toEqual({ path: 'src/a.ts' });
    expect(fileLinkOf('src/a.ts#L12')).toEqual({ path: 'src/a.ts', line: 12 });
    expect(fileLinkOf('src/a.ts#L12C4')).toEqual({ path: 'src/a.ts', line: 12, col: 4 });
    expect(fileLinkOf('src/a.ts#L12-L20')).toEqual({ path: 'src/a.ts', line: 12 });
    expect(fileLinkOf('src/a.ts:12:4')).toEqual({ path: 'src/a.ts', line: 12, col: 4 });
    expect(fileLinkOf('README.md')).toEqual({ path: 'README.md' }); // a link says it is one
    expect(fileLinkOf('README.md#install')).toEqual({ path: 'README.md' });
    expect(fileLinkOf('C:/x/y.ts')).toEqual({ path: 'C:/x/y.ts' });
    expect(fileLinkOf('C:%5Cx%5Cmy%20file.ts')).toEqual({ path: 'C:\\x\\my file.ts' });
    expect(fileLinkOf('/home/me/a.py')).toEqual({ path: '/home/me/a.py' });
    expect(fileLinkOf('  ./a.ts ')).toEqual({ path: './a.ts' });
  });

  it('is not every href', () => {
    for (const href of ['', '#top', '#L12', 'https://example.com/a.ts', 'mailto:a@b.c', 'javascript:alert(1)', 'file:///C:/x.ts', 'vscode://file/c:/x', '//example.com/a.ts', 'a.ts?x=1', 'src/a.ts\n', 'data:text/plain,hi', 'src/', '..']) {
      expect(fileLinkOf(href), JSON.stringify(href)).toBeNull();
    }
  });

  it('is never a share on another machine, however its slashes are written', () => {
    for (const href of [
      '\\\\srv\\share\\a.ts',
      '//srv/share/a.ts',
      '/\\srv\\share\\a.ts',
      '\\/srv/share/a.ts',
      '/%5Csrv%5Cshare%5Ca.ts',
      '%5C%5Csrv%5Cshare%5Ca.ts',
      '%5C/srv/share/a.ts',
    ]) {
      expect(fileLinkOf(href), JSON.stringify(href)).toBeNull();
    }
    // An encoded slash stays encoded: a name in the session's folder, not a share.
    expect(fileLinkOf('%2F%2Fsrv/a.ts')).toEqual({ path: '%2F%2Fsrv/a.ts' });
    // One slash is a path on this machine.
    expect(fileLinkOf('/srv/share/a.ts')).toEqual({ path: '/srv/share/a.ts' });
    expect(fileLinkOf('\\srv\\share\\a.ts')).toEqual({ path: '\\srv\\share\\a.ts' });
  });

  it('is written back as it is read', () => {
    expect(fileLinkText({ path: 'src/a.ts' })).toBe('src/a.ts');
    expect(fileLinkText({ path: 'src/a.ts', line: 3 })).toBe('src/a.ts:3');
    expect(fileLinkText({ path: 'src/a.ts', line: 3, col: 7 })).toBe('src/a.ts:3:7');
  });
});
