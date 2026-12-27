import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { skippedDenyRules } from '../src/lean.js';

describe('skippedDenyRules: where the settings of the operator are read', () => {
  const before = process.cwd();
  let root: string;
  let cwd: string;
  let daemon: string;
  let home: string;

  /** Settings in `dir` with one deny rule, named so a test can tell which file was read. */
  const deny = (dir: string, rule: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ permissions: { deny: [rule] } }));
  };
  const read = (env: NodeJS.ProcessEnv) => {
    const problems: string[] = [];
    const rules = skippedDenyRules(cwd, env, (message) => problems.push(message));
    return { rules, problems };
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'vantage-lean-dir-'));
    cwd = path.join(root, 'chat', 'project');
    daemon = path.join(root, 'host', 'daemon');
    home = path.join(root, 'home');
    for (const dir of [cwd, daemon, home]) mkdirSync(dir, { recursive: true });
    // The host runs somewhere other than the chat's folder, and the home directory is a scratch one.
    process.chdir(daemon);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    expect(homedir()).toBe(home);
    deny(path.join(home, '.claude'), 'home');
  });
  afterEach(() => {
    process.chdir(before);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['.claude-alt', './config', 'custom/cfg', '../shared'])(
    'resolves the relative %s against the folder of the chat, not of the host',
    (dir) => {
      deny(path.join(daemon, dir), 'host');
      deny(path.join(cwd, dir), 'chat');
      expect(read({ CLAUDE_CONFIG_DIR: dir })).toEqual({ rules: ['chat'], problems: [] });
    },
  );

  it('reads neither the host folder nor the home one when the chat has no such directory', () => {
    deny(path.join(daemon, '.claude-alt'), 'host');
    expect(read({ CLAUDE_CONFIG_DIR: '.claude-alt' })).toEqual({ rules: [], problems: [] });
  });

  it('names the resolved file when it cannot be read', () => {
    mkdirSync(path.join(cwd, 'cfg'));
    writeFileSync(path.join(cwd, 'cfg', 'settings.json'), '{ not json');
    const { rules, problems } = read({ CLAUDE_CONFIG_DIR: 'cfg' });
    expect(rules).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(path.join(cwd, 'cfg', 'settings.json'));
  });

  it('keeps an absolute directory as it is', () => {
    const dir = path.join(root, 'elsewhere');
    deny(dir, 'absolute');
    expect(read({ CLAUDE_CONFIG_DIR: dir })).toEqual({ rules: ['absolute'], problems: [] });
  });

  it.each([
    ['unset', {}],
    ['undefined', { CLAUDE_CONFIG_DIR: undefined }],
    ['empty', { CLAUDE_CONFIG_DIR: '' }],
    ['blank', { CLAUDE_CONFIG_DIR: '  ' }],
  ])('reads ~/.claude when the variable is %s', (_which, env) => {
    deny(cwd, 'chat');
    expect(read(env)).toEqual({ rules: ['home'], problems: [] });
  });
});
