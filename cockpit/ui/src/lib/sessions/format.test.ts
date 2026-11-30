import { describe, expect, it } from 'vitest';
import { folderName, networkHost, normalizePath, projectKey } from './format';

describe('paths', () => {
  it('leaves a Unix path as it is: a backslash and a trailing space are part of the name', () => {
    expect(normalizePath('/home/me/odd\\name')).toBe('/home/me/odd\\name');
    expect(normalizePath('/home/me/ends in space ')).toBe('/home/me/ends in space ');
    expect(normalizePath('/home/me/ends in space /')).toBe('/home/me/ends in space ');
    expect(normalizePath('/home/me/odd\\')).toBe('/home/me/odd\\');
    expect(folderName('/home/me/odd\\name')).toBe('odd\\name');
    expect(projectKey('/home/me/odd\\name')).not.toBe(projectKey('/home/me/odd/name'));
    expect(projectKey('/home/me/x ')).not.toBe(projectKey('/home/me/x'));
  });

  it('converts drive and UNC paths, without trimming them', () => {
    expect(normalizePath('C:\\work\\alpha\\')).toBe('C:/work/alpha');
    expect(normalizePath('C:\\')).toBe('C:/');
    expect(normalizePath('c:')).toBe('c:/');
    expect(normalizePath('C:/mixed\\kinds')).toBe('C:/mixed/kinds');
    expect(normalizePath('\\\\server\\share\\a b\\')).toBe('//server/share/a b');
    expect(normalizePath('//server/share\\x')).toBe('//server/share/x');
    expect(normalizePath("C:\\R&D\\100% (new) ^!'é ")).toBe("C:/R&D/100% (new) ^!'é ");
  });

  it('compares Windows folders without regard to case, and Unix ones with it', () => {
    expect(projectKey('C:\\Work\\Alpha')).toBe(projectKey('c:/work/alpha/'));
    expect(projectKey('\\\\Server\\Share')).toBe(projectKey('//server/share'));
    expect(projectKey('/home/Me')).not.toBe(projectKey('/home/me'));
  });
});

describe('networkHost', () => {
  it('names the host of a network path, however its slashes are written', () => {
    expect(networkHost('\\\\Files\\team\\x')).toBe('files');
    expect(networkHost('//files/team/x')).toBe('files');
    expect(networkHost('/\\files/team')).toBe('files');
    expect(networkHost('//files@SSL@8443/team')).toBe('files@ssl@8443');
    expect(networkHost('//?/UNC/files/team')).toBe('files');
    expect(networkHost('\\\\.\\unc\\files\\team')).toBe('files');
    expect(networkHost('\\??\\UNC\\files\\team')).toBe('files');
  });

  it('does not let one device path stand for another', () => {
    expect(networkHost('//?/GLOBALROOT/Device/Mup/evil/x')).not.toBe(networkHost('//?/C:/work'));
    expect(networkHost('//?/GLOBALROOT/Device/Mup/evil/x')).toContain('evil');
  });

  it('never takes a segment that Windows resolves away for the host', () => {
    // All but the last lead somewhere other than the host they seem to name (GetFullPathNameW).
    for (const path of [
      '//?/UNC/files/../evil/x',
      '\\\\?\\UNC\\files\\..\\evil\\x',
      '//?/UNC/files//../evil/x',
      '//?/UNC/files/./../evil/x',
      '//./UNC/./evil/x',
      '//./unc/../UNC/evil/x',
      '//?/UNC/a/b/../../../evil/x',
      '////files/../evil/x',
      '//files/../evil/x',
    ]) {
      const host = networkHost(path);
      expect(['files', '.', '..', 'a', 'unc', 'evil'], path).not.toContain(host);
      // The whole path is what the operator is asked about.
      expect(host, path).toBe(path.toLowerCase());
    }
    // One such path does not stand for another, even when they differ only in their slashes.
    expect(networkHost('////good/../evil/x')).not.toBe(networkHost('///good/../evil/x'));
    // Dots that are part of a name change nothing.
    expect(networkHost('//?/UNC/files.example.com/..team/a.b')).toBe('files.example.com');
    expect(networkHost('//files.example.com/.config/x')).toBe('files.example.com');
  });

  it('is null for a local folder', () => {
    for (const path of ['C:/work', 'C:\\work', '/home/me', '/home//me', 'work', '', '/', '\\work']) {
      expect(networkHost(path), path).toBeNull();
    }
  });
});