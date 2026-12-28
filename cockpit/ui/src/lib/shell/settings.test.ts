import { describe, it, expect } from 'vitest';
import { defaultConfig } from '../config.svelte';
import { presetOf } from '../providers';
import type { LaunchProfile } from '../sessions/types';
import {
  addProfile,
  applyDraft,
  badgeTwin,
  draftOf,
  emptyDraft,
  joinArgs,
  profileId,
  removeProfile,
  splitArgs,
} from './settings';

describe('splitArgs', () => {
  it('splits on any run of whitespace', () => {
    expect(splitArgs('--resume  {sessionId}\t--verbose')).toEqual(['--resume', '{sessionId}', '--verbose']);
  });

  it('returns no arguments for a blank line', () => {
    expect(splitArgs('')).toEqual([]);
    expect(splitArgs('   ')).toEqual([]);
  });

  it('keeps quoted text together and drops the quotes, double or single', () => {
    expect(splitArgs('--name "my session" -x')).toEqual(['--name', 'my session', '-x']);
    expect(splitArgs("--name 'my session' -x")).toEqual(['--name', 'my session', '-x']);
  });

  it('joins a quoted part to the text it touches', () => {
    expect(splitArgs('--cwd="{cwd}"')).toEqual(['--cwd={cwd}']);
    expect(splitArgs('a"b c"d')).toEqual(['ab cd']);
  });

  it('keeps the other kind of quote literally inside a quoted part', () => {
    expect(splitArgs(`"it's" 'say "hi"'`)).toEqual(["it's", 'say "hi"']);
  });

  it('treats an empty pair of quotes as an empty argument', () => {
    expect(splitArgs('--flag "" end')).toEqual(['--flag', '', 'end']);
  });

  it('reads \\" and \\\\ as escapes inside double quotes only', () => {
    expect(splitArgs('"say \\"hi\\""')).toEqual(['say "hi"']);
    expect(splitArgs('"a\\\\b"')).toEqual(['a\\b']);
    expect(splitArgs("'a\\\\b'")).toEqual(['a\\\\b']); // single quotes: no escapes
  });

  it('leaves backslashes alone elsewhere, so Windows paths need no escaping', () => {
    expect(splitArgs('C:\\tools\\claude.exe --dir "C:\\Program Files\\App"')).toEqual([
      'C:\\tools\\claude.exe',
      '--dir',
      'C:\\Program Files\\App',
    ]);
  });

  it('lets an unclosed quote take the rest of the line', () => {
    expect(splitArgs('--name "my session')).toEqual(['--name', 'my session']);
  });
});

describe('joinArgs', () => {
  it('leaves plain arguments bare and quotes the ones that need it', () => {
    expect(joinArgs(['--resume', '{sessionId}'])).toBe('--resume {sessionId}');
    expect(joinArgs(['--name', 'my session'])).toBe('--name "my session"');
    expect(joinArgs(['', "it's"])).toBe(`"" "it's"`);
  });

  it('round-trips through splitArgs for awkward arguments', () => {
    const cases: string[][] = [
      [],
      ['--session-id', '{sessionId}'],
      ['a b', '', 'c'],
      ['say "hi"', "it's"],
      ['C:\\Program Files\\App', 'C:\\dir with space\\'],
      ['trailing\\', 'two\\\\ slashes x', 'quote\\"mix y'],
      ['tab\there'],
    ];
    for (const args of cases) expect(splitArgs(joinArgs(args))).toEqual(args);
  });
});

describe('launch profiles', () => {
  it('derives an id from the name and never repeats one', () => {
    expect(profileId('My Codex CLI!', [])).toBe('my-codex-cli');
    expect(profileId('Claude', ['claude'])).toBe('claude-2');
    expect(profileId('Claude', ['claude', 'claude-2'])).toBe('claude-3');
    expect(profileId('???', [])).toBe('profile');
  });

  it('adds a profile with split arguments and a unique id', () => {
    const config = defaultConfig();
    const id = addProfile(config, {
      ...emptyDraft(),
      label: 'Claude Code', // the same name as a built-in profile
      program: ' claude ',
      newArgs: '--session-id {sessionId} --add-dir "{cwd}/my docs"',
      resumeArgs: '',
      source: 'claude-code',
      badgeText: '',
      badgeShape: 'outline',
    });
    expect(id).toBe('claude-code');
    expect(new Set(config.profiles.map((p) => p.id)).size).toBe(config.profiles.length);
    const again = addProfile(config, { ...emptyDraft(), label: 'Claude Code' });
    expect(again).toBe('claude-code-2');

    const added = config.profiles.find((p) => p.id === id)!;
    expect(added.program).toBe('claude');
    expect(added.newArgs).toEqual(['--session-id', '{sessionId}', '--add-dir', '{cwd}/my docs']);
    expect(added.resumeArgs).toBeNull(); // blank means it cannot resume
    expect(added.source).toBe('claude-code');
  });

  it('shows a profile as one line per argument list and writes edits back', () => {
    const config = defaultConfig();
    const claude = config.profiles[0];
    const draft = draftOf(claude);
    expect(draft).toEqual({
      label: 'Claude Code',
      program: 'claude',
      newArgs: '--session-id {sessionId}',
      resumeArgs: '--resume {sessionId}',
      source: 'claude-code',
      badgeText: '',
      badgeShape: 'outline',
      provider: 'login',
      baseUrl: '',
      model: '',
      localProvider: 'ollama',
      localNative: false,
      vars: '',
    });

    applyDraft(claude, { ...draft, label: '  ', program: '', resumeArgs: ' ', source: '' });
    expect(claude.label).toBe('Claude Code'); // a blank name is not saved
    expect(claude.program).toBe(''); // blank means the default shell
    expect(claude.resumeArgs).toBeNull();
    expect(claude.source).toBeNull();
    expect(claude.id).toBe('claude'); // an edit never changes the id
  });

  it('keeps a profile’s env when it is edited', () => {
    const config = defaultConfig();
    config.profiles[0].env = { FOO: 'bar' };
    applyDraft(config.profiles[0], { ...draftOf(config.profiles[0]), program: 'claude-next' });
    expect(config.profiles[0].env).toEqual({ FOO: 'bar' });
  });

  describe('with the native loop fixed by the source', () => {
    const nativeProfile = (extra: Record<string, string> = {}): LaunchProfile => ({
      id: 'local',
      label: 'Local',
      program: 'claude',
      newArgs: [],
      resumeArgs: null,
      source: 'local-native',
      provider: 'lmstudio',
      env: { ...presetOf('lmstudio').env({ baseUrl: '', model: 'synthetic-model', localProvider: 'ollama' }), ...extra },
    });

    it('shows the toggle as on without the variable, and saves the profile unchanged', () => {
      const profile = nativeProfile();
      const draft = draftOf(profile);
      expect(draft).toMatchObject({ localNative: true, source: 'local-native', vars: '' });
      applyDraft(profile, draft);
      expect(profile).toEqual(nativeProfile());
      expect(draftOf(profile)).toEqual(draft);
    });

    it('shows the toggle as on for a profile without a provider', () => {
      const profile: LaunchProfile = { ...nativeProfile(), provider: undefined, env: undefined };
      expect(draftOf(profile).localNative).toBe(true);
      applyDraft(profile, draftOf(profile));
      expect(profile.source).toBe('local-native');
      expect(profile.env).toBeUndefined();
    });

    it('keeps one copy of a variable that is there as well', () => {
      const profile = nativeProfile({ VANTAGE_LOCAL_ADAPTER: 'local-native' });
      applyDraft(profile, draftOf(profile));
      applyDraft(profile, draftOf(profile));
      expect(profile).toEqual(nativeProfile({ VANTAGE_LOCAL_ADAPTER: 'local-native' }));
    });

    it('still writes and removes the variable for a Claude Code source', () => {
      const profile: LaunchProfile = { ...nativeProfile(), source: 'claude-code' };
      expect(draftOf(profile).localNative).toBe(false);
      applyDraft(profile, { ...draftOf(profile), localNative: true });
      expect(profile.env?.VANTAGE_LOCAL_ADAPTER).toBe('local-native');
      expect(draftOf(profile)).toMatchObject({ localNative: true, vars: '' });
      applyDraft(profile, { ...draftOf(profile), localNative: false });
      expect(profile.env).toEqual(nativeProfile().env);
    });
  });

  it('saves a badge of at most two characters that can be seen, and none when it is blank', () => {
    const { profiles } = defaultConfig();
    const [, shell] = profiles;
    applyDraft(shell, { ...draftOf(shell), badgeText: ' a\u200bbc', badgeShape: 'notched' });
    expect(shell.badge).toEqual({ text: 'ab', shape: 'notched' });
    expect(draftOf(shell)).toMatchObject({ badgeText: 'ab', badgeShape: 'notched' });
    applyDraft(shell, { ...draftOf(shell), badgeText: ' ' });
    expect('badge' in shell).toBe(false);
  });

  it('leaves a saved badge as it is when something else is edited', () => {
    const { profiles } = defaultConfig();
    const [, shell] = profiles;
    shell.badge = { text: 'X', shape: 'of a later version' };
    applyDraft(shell, { ...draftOf(shell), label: 'Other' });
    expect(shell).toMatchObject({ label: 'Other', badge: { text: 'X', shape: 'of a later version' } });
    applyDraft(shell, { ...draftOf(shell), badgeShape: 'rounded' });
    expect(shell.badge).toEqual({ text: 'X', shape: 'rounded' });
  });

  it('finds another profile that looks the same, also by the letters of its name', () => {
    const config = defaultConfig();
    expect(badgeTwin(config, 'claude', { text: 'TE', shape: 'outline' })).toBe('Terminal');
    expect(badgeTwin(config, 'claude', { text: 'TE', shape: 'filled' })).toBeNull();
    expect(badgeTwin(config, 'shell', { text: 'TE', shape: 'outline' })).toBeNull();
    expect(badgeTwin(config, null, null)).toBeNull();
  });

  it('refuses to remove the default profile and removes any other', () => {
    const config = defaultConfig();
    expect(removeProfile(config, config.defaultProfileId)).toBe(false);
    expect(config.profiles.map((p) => p.id)).toEqual(['claude', 'shell']);
    expect(removeProfile(config, 'shell')).toBe(true);
    expect(config.profiles.map((p) => p.id)).toEqual(['claude']);
    expect(removeProfile(config, 'missing')).toBe(false);
  });
});
