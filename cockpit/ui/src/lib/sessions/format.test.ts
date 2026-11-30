import { describe, expect, it } from 'vitest';
import { displayHost, displayText, folderName, networkHost, normalizePath, projectKey, sessionTitle, terminalTitle } from './format';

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

describe('networkHost and look-alike names', () => {
  it('folds only ASCII case, so one name never stands for another', () => {
    expect(networkHost('//bac\u212aup/share')).not.toBe(networkHost('//backup/share')); // KELVIN SIGN
    expect(networkHost('//BACKUP/share')).toBe(networkHost('//backup/share'));
  });
});

describe('displayHost', () => {
  it('leaves a plain ASCII name as it is', () => {
    expect(displayHost('files.example.com')).toBe('files.example.com');
    expect(displayHost('files@ssl@8443')).toBe('files@ssl@8443');
  });

  it('writes any other name in ASCII, so it cannot look like another', () => {
    expect(displayHost('b\u00fccher.example')).toBe('xn--bcher-kva.example');
    expect(displayHost('\u4f8b\u3048')).toBe('xn--r8jz45g');
    expect(displayHost('bac\u212aup')).not.toContain('backup');
    const odd = ['bac\u212aup', 'file\u034fserver', 'file\ufe0fserver', 'file\u3164server', 'f\u0456les', 'fi\u200bles', 'fi\u202eles'];
    for (const host of odd) expect(displayHost(host), host).toMatch(/^xn--[a-z0-9-]+$/);
    expect(new Set(odd.map(displayHost)).size).toBe(odd.length);
  });

  it('writes out what is not ASCII in a path that stands for itself', () => {
    expect(displayHost('//?/UNC/fi\u0456les/../evil')).toBe('//?/UNC/fi\\u{456}les/../evil');
    expect(displayHost('a\u0007b')).toBe('a\\u{7}b');
    expect(displayHost('\u0456'.repeat(64))).toBe('\\u{456}'.repeat(64));
  });
});

describe('displayText', () => {
  it('writes out control, bidirectional and invisible characters', () => {
    for (const ch of ['\u0000', '\u001b', '\n', '\u009b', '\u00ad', '\u034f', '\u061c', '\u115f', '\u200b', '\u200d', '\u200e', '\u2028', '\u202a', '\u202e', '\u2066', '\u2069', '\u2060', '\u2800', '\u3164', '\ufe0f', '\ufeff', '\u{e0041}']) {
      const code = ch.codePointAt(0)!.toString(16);
      expect(displayText(`a${ch}b`), code).toBe(`a\\u{${code}}b`);
    }
  });

  it('leaves ordinary text alone, emoji included', () => {
    for (const text of ["R&D 100% (new) ^!'", '\u00c9t\u00e9 \u4f8b\u3048 \u0430\u0431\u0432 \u05e9\u05dc\u05d5\u05dd', '\u2764\ufe0f \u{1f469}\u200d\u{1f680} \u{1f3f3}\ufe0f\u200d\u{1f308} 1\ufe0f\u20e3 \u{1f44d}\u{1f3fd}']) {
      expect(displayText(text)).toBe(text);
    }
  });

  it('is applied to titles and folder names', () => {
    expect(sessionTitle({ title: 'hi \u202eevil\u001b[201~', lastPrompt: null })).toBe('hi \\u{202e}evil\\u{1b}[201~');
    expect(terminalTitle({ title: 'a\u2066b' })).toBe('a\\u{2066}b');
    expect(folderName('C:/work/al\u202epha')).toBe('al\\u{202e}pha');
    expect(sessionTitle({ title: '\u200b', lastPrompt: null })).toBe('\\u{200b}');
  });
});
