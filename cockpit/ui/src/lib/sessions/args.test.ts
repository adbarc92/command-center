import { describe, expect, it } from 'vitest';
import { resumeCommand, resumeProfileFor, substituteArgs } from './args';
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
  it('is a command line that changes to the folder and resumes', () => {
    expect(resumeCommand(claude, { sessionId: 'abc-123', cwd: 'C:/work/my app' })).toBe(
      'cd "C:/work/my app" && claude --resume abc-123',
    );
  });

  it('is null for a profile that cannot resume', () => {
    expect(resumeCommand(shell, { sessionId: 'x', cwd: 'C:/w' })).toBeNull();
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
