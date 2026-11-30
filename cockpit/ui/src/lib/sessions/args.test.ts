import { describe, expect, it } from 'vitest';
import { platformShell, resumeCommand, resumeProfileFor, substituteArgs } from './args';
import {
  decodeBase64,
  encodeBase64,
  errorText,
  folderName,
  formatCost,
  formatTokens,
  normalizePath,
  projectKey,
  relativeTime,
  sessionTitle,
  truncate,
} from './format';
import type { LaunchProfile } from './types';

const claude: LaunchProfile = {
  id: 'claude',
  label: 'Claude Code',
  program: 'claude',
  newArgs: ['--session-id', '{sessionId}'],
  resumeArgs: ['--resume', '{sessionId}'],
  source: 'claude-code',
};
const shell: LaunchProfile = { id: 'shell', label: 'Terminal', program: '', newArgs: [], resumeArgs: null, source: null };

describe('substituteArgs', () => {
  const vars = { sessionId: 'abc-123', cwd: 'C:/work/alpha' };

  it('replaces {sessionId} and {cwd}', () => {
    expect(substituteArgs(['--session-id', '{sessionId}', '--add-dir', '{cwd}'], vars)).toEqual([
      '--session-id',
      'abc-123',
      '--add-dir',
      'C:/work/alpha',
    ]);
  });

  it('replaces every occurrence, including inside a longer argument', () => {
    expect(substituteArgs(['--log={cwd}/{sessionId}.log', '{sessionId}{sessionId}'], vars)).toEqual([
      '--log=C:/work/alpha/abc-123.log',
      'abc-123abc-123',
    ]);
  });

  it('leaves other braces and plain arguments alone, and does not change its input', () => {
    const args = ['{other}', '--json', '{"a":1}', '{ sessionId }'];
    expect(substituteArgs(args, vars)).toEqual(args);
    expect(args).toEqual(['{other}', '--json', '{"a":1}', '{ sessionId }']);
  });

  it('does not expand a placeholder that arrives inside a value', () => {
    expect(substituteArgs(['{cwd}'], { sessionId: 'x', cwd: 'C:/{sessionId}' })).toEqual(['C:/{sessionId}']);
  });
});

describe('resumeProfileFor', () => {
  const other: LaunchProfile = { ...claude, id: 'claude-yolo', label: 'Claude (skip permissions)' };

  it('picks a profile for the session source that can resume', () => {
    expect(resumeProfileFor([shell, claude], 'claude-code')?.id).toBe('claude');
  });

  it('prefers the given ids in order', () => {
    expect(resumeProfileFor([claude, other], 'claude-code', [null, 'claude-yolo'])?.id).toBe('claude-yolo');
    expect(resumeProfileFor([claude, other], 'claude-code', ['missing', undefined])?.id).toBe('claude');
  });

  it('is null when no profile matches the source or none can resume', () => {
    expect(resumeProfileFor([shell], 'claude-code')).toBeNull();
    expect(resumeProfileFor([claude], 'other-agent')).toBeNull();
    expect(resumeProfileFor([{ ...claude, resumeArgs: null }], 'claude-code')).toBeNull();
  });
});

describe('resumeCommand', () => {
  const posix = (cwd: string, sessionId = 'abc-123') => resumeCommand(claude, { sessionId, cwd }, 'posix');
  const pwsh = (cwd: string, sessionId = 'abc-123') => resumeCommand(claude, { sessionId, cwd }, 'powershell');

  it('changes to the folder and resumes, in each shell', () => {
    expect(posix('/work/my app')).toBe("cd -- '/work/my app' && 'claude' '--resume' 'abc-123'");
    expect(pwsh('C:/work/my app')).toBe(
      "Set-Location -LiteralPath 'C:/work/my app'; if ($?) { & 'claude' '--resume' 'abc-123' }",
    );
  });

  it('only resumes when the folder is not known', () => {
    expect(posix('')).toBe("'claude' '--resume' 'abc-123'");
    expect(pwsh('')).toBe("& 'claude' '--resume' 'abc-123'");
  });

  it('quotes a program path with spaces so it runs', () => {
    const spaced = { ...claude, program: 'C:/Program Files/x/claude.exe' };
    const vars = { sessionId: 'x', cwd: '' };
    expect(resumeCommand(spaced, vars, 'posix')).toBe("'C:/Program Files/x/claude.exe' '--resume' 'x'");
    expect(resumeCommand(spaced, vars, 'powershell')).toBe("& 'C:/Program Files/x/claude.exe' '--resume' 'x'");
  });

  it('is null for a profile that cannot resume', () => {
    expect(resumeCommand(shell, { sessionId: 'x', cwd: 'C:/w' }, 'posix')).toBeNull();
    expect(resumeCommand(shell, { sessionId: 'x', cwd: 'C:/w' }, 'powershell')).toBeNull();
  });

  // Reads a command the way its shell would and returns its words, or throws if any
  // character outside quotes is one the shell would act on.
  function words(command: string, kind: 'posix' | 'powershell'): string[] {
    const quote = kind === 'posix' ? /['\\]/ : /['\u2018\u2019\u201a\u201b]/;
    const out: string[] = [];
    let word: string | null = null;
    for (let i = 0; i < command.length; i++) {
      const c = command[i];
      if (c === ' ') {
        if (word !== null) out.push(word);
        word = null;
      } else if (kind === 'posix' && c === '\\') {
        word = (word ?? '') + command[++i];
      } else if (c === "'" || (kind === 'powershell' && quote.test(c))) {
        let body = '';
        for (i++; ; i++) {
          if (i >= command.length) throw new Error(`unclosed quote: ${command}`);
          if (kind === 'posix' ? command[i] === "'" : quote.test(command[i])) {
            if (kind === 'powershell' && i + 1 < command.length && quote.test(command[i + 1])) i++;
            else break;
          }
          body += command[i];
        }
        word = (word ?? '') + body;
      } else {
        word = (word ?? '') + c;
      }
    }
    if (word !== null) out.push(word);
    return out;
  }

  const names = [
    'my app', 'R&D', '100%', '%PATH%', 'wow!', '!!', 'a^b', 'x (1)', "it's", "''", "'", 'ünï 漢字 🎉', '[dev]', '{a}',
    'a;touch canary', 'a\u2019; touch canary; \u2019', '\u2018\u2019\u201a\u201b', '$(touch canary)', '`touch canary`',
    '" & touch canary & "', "'; touch canary; '", "\\'; touch canary; #", 'x\\', '$env:PATH', '$HOME', '~', '#x', 'a|b',
    'a > canary', '@(1)', '--%', '*?',
  ];

  it.each(names)('keeps the folder name %j as one literal word', (name) => {
    expect(words(posix(`/w/${name}`)!, 'posix')).toEqual(['cd', '--', `/w/${name}`, '&&', 'claude', '--resume', 'abc-123']);
    expect(words(pwsh(`C:/w/${name}`)!, 'powershell')).toEqual([
      'Set-Location', '-LiteralPath', `C:/w/${name}`, '', 'if', '($?)', '{', '&', 'claude', '--resume', 'abc-123', '}',
    ].map((w, i) => (i === 2 ? `${w};` : w)).filter((w) => w !== ''));
  });

  it('leaves a trailing backslash unable to escape the closing quote, even in fish', () => {
    expect(posix('/w/x\\')).toBe("cd -- '/w/x'\\\\'' && 'claude' '--resume' 'abc-123'");
  });

  it.each(['-', '-rf', '--help', '+', '~', '-LiteralPath'])('does not let a folder called %j act as an option', (name) => {
    expect(posix(name)).toContain(`cd -- './${name}' && `);
    expect(pwsh(name)).toContain(`-LiteralPath './${name}'; `);
  });

  it('keeps a folder substituted into an argument from acting as an option', () => {
    const withDir = { ...claude, resumeArgs: ['--add-dir', '{cwd}', '--resume', '{sessionId}'] };
    expect(resumeCommand(withDir, { sessionId: 'x', cwd: '--evil' }, 'posix')).toContain("'--add-dir' './--evil'");
  });

  it.each(['\n', '\r', '\0', '\t', '\u001b', '\u007f', '\u0085', '\u2028', '\u2029'])(
    'offers nothing when the folder or the id contains %j',
    (c) => {
      for (const kind of ['posix', 'powershell'] as const) {
        expect(resumeCommand(claude, { sessionId: 'x', cwd: `/w/a${c}b` }, kind)).toBeNull();
        expect(resumeCommand(claude, { sessionId: `x${c}y`, cwd: '/w/a' }, kind)).toBeNull();
      }
    },
  );

  // Quoting protects the shell, not the program: PowerShell 5.1 re-splits arguments on ", a
  // .cmd shim hands & and % to cmd.exe, and an id starting with a dash is an option.
  it.each(['--dangerously-skip-permissions', 'x" --flag "', 'x&calc', '%PATH%', 'a b', "a'b", '$(x)', ''])(
    'offers nothing for the id %j, which is not an id',
    (id) => {
      expect(posix('/w', id)).toBeNull();
      expect(pwsh('C:/w', id)).toBeNull();
    },
  );

  it.each(['a"b', 'R&D', '100%', 'a^b', 'x!', 'x\\'])(
    'offers no PowerShell command when a profile passes the folder %j as an argument',
    (name) => {
      const withDir = { ...claude, resumeArgs: ['--add-dir', '{cwd}'] };
      expect(resumeCommand(withDir, { sessionId: 'x', cwd: `C:/w/${name}` }, 'powershell')).toBeNull();
      expect(resumeCommand(withDir, { sessionId: 'x', cwd: `C:/w/${name}` }, 'posix')).not.toBeNull();
    },
  );

  // They change the order in which the command is shown, so what is read is not what would run.
  it.each(['\u202e', '\u202a', '\u2066', '\u2069'])('offers nothing when the folder contains %j', (c) => {
    expect(posix(`/w/a${c}b`)).toBeNull();
    expect(pwsh(`//host${c}/share`)).toBeNull();
  });

  // Marks that occur in Hebrew and Arabic names; they do no more to the line than a letter there does.
  it.each(['\u200e', '\u200f', '\u061c'])('keeps the command for a folder named with the mark %j', (c) => {
    expect(posix(`/w/\u05d0${c}b`)).toContain(`'/w/\u05d0${c}b'`);
    expect(pwsh(`C:/w/\u05d0${c}b`)).toContain(`'C:/w/\u05d0${c}b'`);
  });

  it('keeps the command for a folder named with joined emoji', () => {
    expect(pwsh('C:/w/👩\u200d💻')).toContain("'C:/w/👩\u200d💻'");
  });

  // PowerShell opens the share named after a provider, though the path does not start like one.
  it.each(['\\FileSystem::\\\\evil.example\\share', '\\Registry::HKEY_CURRENT_USER', '/FileSystem::C:/w', 'C:/a::b'])(
    'offers no PowerShell command for %s, which can name a provider',
    (cwd) => {
      expect(pwsh(cwd)).toBeNull();
    },
  );

  it('keeps the POSIX command for a folder with colons', () => {
    expect(posix('/w/a::b')).toContain("'/w/a::b'");
  });

  it('is one line that does not end in a newline, so pasting it does not run it', () => {
    for (const command of [posix('/w/a'), pwsh('C:/w/a')]) expect(command).toMatch(/^[^\r\n]+$/);
  });
});

describe('platformShell', () => {
  it('is PowerShell on Windows and POSIX elsewhere', () => {
    expect(platformShell('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')).toBe('powershell');
    expect(platformShell('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe('posix');
    expect(platformShell('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15')).toBe('posix');
    expect(platformShell('Mozilla/5.0 (darwin) AppleWebKit/537.36')).toBe('posix');
  });
});

describe('format helpers', () => {
  it('normalises paths and keys', () => {
    expect(normalizePath('C:\\work\\alpha\\')).toBe('C:/work/alpha');
    expect(normalizePath('C:')).toBe('C:/');
    expect(normalizePath('/home/me/x/')).toBe('/home/me/x');
    expect(projectKey('C:\\Work\\Alpha')).toBe(projectKey('c:/work/alpha/'));
    expect(projectKey('/home/Me')).not.toBe(projectKey('/home/me'));
  });

  it('names a folder by its last segment', () => {
    expect(folderName('C:/work/alpha')).toBe('alpha');
    expect(folderName('C:\\work\\beta\\')).toBe('beta');
    expect(folderName('')).toBe('No folder');
  });

  it('titles a session by its title, then its last prompt, then a fixed fallback', () => {
    expect(sessionTitle({ title: 'A', lastPrompt: 'B' })).toBe('A');
    expect(sessionTitle({ title: '  ', lastPrompt: 'line one\n  line two' })).toBe('line one line two');
    expect(sessionTitle({ title: null, lastPrompt: null })).toBe('Untitled session');
  });

  it('formats tokens, cost and elapsed time', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(18_400)).toBe('18.4k');
    expect(formatTokens(182_000)).toBe('182k');
    expect(formatTokens(1_250_000)).toBe('1.3M');
    expect(formatCost(0.5)).toBe('$0.50');
    const now = 1_800_000_000_000;
    expect(relativeTime(now - 2000, now)).toBe('just now');
    expect(relativeTime(now - 40_000, now)).toBe('40 s ago');
    expect(relativeTime(now - 12 * 60_000, now)).toBe('12 min ago');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(relativeTime(now - 5 * 86_400_000, now)).toBe('5 d ago');
    // In days of the calendar, as History's headings are.
    const noon = new Date(2026, 5, 17, 12).getTime();
    expect(relativeTime(new Date(2026, 5, 15, 20).getTime(), noon)).toBe('2 d ago');
    expect(relativeTime(new Date(2026, 5, 16, 1).getTime(), noon)).toBe('1 d ago');
    // The day clocks go back has 25 hours, where they do.
    expect(relativeTime(new Date(2026, 10, 1, 0, 5).getTime(), new Date(2026, 10, 1, 23, 55).getTime())).toMatch(/^(23 h|1 d) ago$/);
  });

  it('truncates with an ellipsis', () => {
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('a long session title', 10)).toBe('a long se…');
  });

  it('round-trips bytes through base64, including a split UTF-8 sequence', () => {
    const bytes = new TextEncoder().encode('héllo ✓');
    const head = bytes.slice(0, 2); // ends inside "é"
    expect(Array.from(decodeBase64(encodeBase64(head)))).toEqual(Array.from(head));
    expect(new TextDecoder().decode(decodeBase64(encodeBase64(bytes)))).toBe('héllo ✓');
  });

  it('puts any rejection into words', () => {
    expect(errorText('The folder does not exist')).toBe('The folder does not exist');
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText({ message: 'from an object' })).toBe('from an object');
    expect(errorText({ code: 2 })).toBe('{"code":2}');
  });
});
