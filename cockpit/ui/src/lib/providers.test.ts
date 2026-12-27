import { describe, expect, it } from 'vitest';
import { defaultConfig } from './config.svelte';
import {
  antigravityModelArgs,
  codexLocalArgs,
  keyedFieldsChanged,
  keyedStart,
  looksSecret,
  mayHoldKeys,
  parseVars,
  plainHttpWarning,
  PRESETS,
  presetOf,
  presetsFor,
  secretVarProblem,
  usesCloudProvider,
} from './providers';
import { isLocalProfile, localEndpointUrl } from './model-catalog';
import { applyDraft, draftOf, draftProblem } from './shell/settings';
import type { LaunchProfile } from './sessions/types';

const claude = (): LaunchProfile => structuredClone(defaultConfig().profiles[0]);
const fields = { baseUrl: 'https://gateway.example', model: 'claude-x', localProvider: 'ollama' as const };

describe('where a profile sends its agent', () => {
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  const others = ['Mozilla/5.0 (X11; Linux x86_64)', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'];
  const url = 'https://gateway.example';
  const switches = [
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ];

  it('reads the server address in any case on Windows, and only as spelled elsewhere', () => {
    const mixed = { env: { Anthropic_Base_Url: ` ${url} ` } };
    expect(localEndpointUrl(mixed, windows)).toBe(url);
    expect(isLocalProfile(mixed, windows)).toBe(true);
    // A blank copy does not hide the other one.
    const twice = { env: { ANTHROPIC_BASE_URL: '', Anthropic_Base_Url: url } };
    expect(isLocalProfile(twice, windows)).toBe(true);
    for (const userAgent of others) {
      expect(localEndpointUrl(mixed, userAgent)).toBeNull();
      expect(isLocalProfile(mixed, userAgent)).toBe(false);
      expect(isLocalProfile(twice, userAgent)).toBe(false);
      // The preset's own address is still used.
      expect(localEndpointUrl({ provider: 'ollama', ...mixed }, userAgent)).toBe('http://localhost:11434');
    }
    for (const userAgent of [windows, ...others]) {
      expect(isLocalProfile({ env: { ANTHROPIC_BASE_URL: url } }, userAgent)).toBe(true);
      expect(isLocalProfile({ env: { ANTHROPIC_BASE_URL: ' ' } }, userAgent)).toBe(false);
    }
  });

  it('knows a cloud provider by its switch, when that is on', () => {
    for (const name of switches) {
      for (const userAgent of [windows, ...others]) {
        for (const on of ['1', ' 1 ', 'true', 'TRUE', 'yes', 'on']) expect(usesCloudProvider({ env: { [name]: on } }, userAgent)).toBe(true);
        for (const off of ['', '0', 'false', 'no', 'off', 'maybe']) expect(usesCloudProvider({ env: { [name]: off } }, userAgent)).toBe(false);
      }
      // It is not a server of the operator's, whose models can be listed.
      expect(isLocalProfile({ env: { [name]: '1' } }, windows)).toBe(false);
    }
    // One that is off does not hide another that is on.
    expect(usesCloudProvider({ env: { CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_MANTLE: '1' } }, windows)).toBe(true);
    // Not every switch of that prefix is a provider's.
    expect(usesCloudProvider({ env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' } }, windows)).toBe(false);
    expect(usesCloudProvider({}, windows)).toBe(false);
    expect(usesCloudProvider(null, windows)).toBe(false);
  });

  it('reads a switch in any case on Windows, and only as spelled elsewhere', () => {
    for (const name of switches) {
      const mixed = { env: { [name.toLowerCase()]: '1' } };
      const differ = { env: { [name]: '1', [name.toLowerCase()]: '0' } };
      expect(usesCloudProvider(mixed, windows)).toBe(true);
      // Either copy may be the one the agent gets.
      expect(usesCloudProvider(differ, windows)).toBe(false);
      for (const userAgent of others) {
        expect(usesCloudProvider(mixed, userAgent)).toBe(false);
        expect(usesCloudProvider(differ, userAgent)).toBe(true);
      }
    }
  });
});

describe('provider presets', () => {
  it('each preset writes its variables', () => {
    const env = (id: string) => presetOf(id).env(fields);
    expect(env('login')).toEqual({});
    expect(env('anthropic-key')).toEqual({ ANTHROPIC_MODEL: 'claude-x' });
    expect(env('gateway')).toEqual({ ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_MODEL: 'claude-x' });
    expect(env('ollama')).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
      ANTHROPIC_MODEL: 'claude-x',
    });
    expect(env('lmstudio')).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:1234',
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
      ANTHROPIC_MODEL: 'claude-x',
    });
    expect(env('network')).toEqual({ ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_MODEL: 'claude-x' });
    expect(presetOf('gateway').keyVar).toBe('ANTHROPIC_AUTH_TOKEN');
    expect(presetOf('anthropic-key').keyVar).toBe('ANTHROPIC_API_KEY');
    expect(presetOf('nonsense').id).toBe('login');
    // No preset keeps a key in a variable.
    for (const p of PRESETS) {
      for (const [k, v] of Object.entries(p.env(fields))) if (looksSecret(k)) expect(['', 'ollama', 'lmstudio']).toContain(v);
    }
  });

  it('a draft with a preset writes its variables over the profile, and reads back the same', () => {
    const profile = claude();
    profile.env = { KEEP: 'me', ANTHROPIC_BASE_URL: 'https://old.example' };
    applyDraft(profile, { ...draftOf(profile), provider: 'gateway', baseUrl: 'https://gateway.example', model: '', vars: 'KEEP=me' });
    expect(profile.env).toEqual({ KEEP: 'me', ANTHROPIC_BASE_URL: 'https://gateway.example' });
    expect(profile.provider).toBe('gateway');
    expect(draftOf(profile)).toMatchObject({ provider: 'gateway', baseUrl: 'https://gateway.example', vars: 'KEEP=me' });

    // Back to the agent's own login: the preset's variables go, the operator's stay.
    applyDraft(profile, { ...draftOf(profile), provider: 'login' });
    expect(profile.env).toEqual({ KEEP: 'me' });
    expect(profile.provider).toBeUndefined();

    applyDraft(profile, { ...draftOf(profile), provider: 'ollama', model: 'qwen3-coder', vars: '' });
    expect(profile.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
      ANTHROPIC_MODEL: 'qwen3-coder',
    });
    expect(draftOf(profile).vars).toBe('');

    // Switching back to login clears all local isolation preset vars.
    applyDraft(profile, { ...draftOf(profile), provider: 'login', vars: '' });
    expect(profile.env).toBeUndefined();
  });

  it('Codex’s local model is arguments, replaced rather than added again', () => {
    expect(codexLocalArgs(['--full-auto'], { ...fields, model: 'gpt-oss:20b' })).toEqual([
      '--full-auto',
      '--oss',
      '--local-provider',
      'ollama',
      '-m',
      'gpt-oss:20b',
    ]);
    const once = codexLocalArgs([], { ...fields, model: '' });
    expect(codexLocalArgs(once, { ...fields, localProvider: 'lmstudio', model: '' })).toEqual(['--oss', '--local-provider', 'lmstudio']);
    const codex: LaunchProfile = { id: 'codex', label: 'Codex', program: 'codex', newArgs: [], resumeArgs: null, source: null };
    applyDraft(codex, { ...draftOf(codex), provider: 'codex-local', localProvider: 'lmstudio', model: 'm1' });
    expect(codex.newArgs).toEqual(['--oss', '--local-provider', 'lmstudio', '-m', 'm1']);
    expect(draftOf(codex)).toMatchObject({ provider: 'codex-local', localProvider: 'lmstudio', model: 'm1' });
  });

  it('scopes presets per agent and round-trips Antigravity --model cleanly', () => {
    const agy: LaunchProfile = {
      id: 'antigravity',
      label: 'Antigravity (Neon)',
      program: 'agy',
      newArgs: ['--model', 'gemini-4-neon-high'],
      resumeArgs: ['--conversation', '{sessionId}'],
      source: 'antigravity',
    };
    expect(presetsFor(agy).map((p) => p.id)).toEqual(['login']);
    expect(presetsFor(claude()).map((p) => p.id)).toContain('ollama');
    expect(presetsFor({ program: 'codex', source: null }).map((p) => p.id)).toEqual(['login', 'codex-local']);

    expect(antigravityModelArgs(['--model', 'gemini-4-neon-high'], 'gemini-4-carbon-high')).toEqual([
      '--model',
      'gemini-4-carbon-high',
    ]);
    expect(antigravityModelArgs(['--model=gemini-4-neon-high', '--sandbox'], '')).toEqual(['--sandbox']);
    expect(draftOf(agy).model).toBe('gemini-4-neon-high');
    applyDraft(agy, { ...draftOf(agy), model: 'gemini-4-neon-xhigh' });
    expect(agy.newArgs).toEqual(['--model', 'gemini-4-neon-xhigh']);
  });

  it('a secret-looking plain variable cannot be saved', () => {
    expect(secretVarProblem({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-FAKE' }, true)).toMatch(/key field/);
    expect(secretVarProblem({ OPENAI_API_KEY: 'sk-FAKE' }, false)).toMatch(/own login/);
    expect(secretVarProblem({ AWS_SECRET_ACCESS_KEY: 'x' }, false)).not.toBeNull();
    expect(secretVarProblem({ ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '', FOO: 'bar' }, true)).toBeNull();
    const draft = { ...draftOf(claude()), vars: 'ANTHROPIC_API_KEY=sk-ant-FAKE' };
    expect(draftProblem(draft)).toMatch(/looks like a key/);
    expect(draftProblem({ ...draftOf(claude()), vars: 'not a pair' })).toMatch(/NAME=value/);
    expect(draftProblem({ ...draftOf(claude()), provider: 'gateway', baseUrl: '' })).toMatch(/address/);
    // A Claude Code preset on another agent's profile.
    expect(draftProblem({ ...draftOf(claude()), program: 'codex', provider: 'gateway', baseUrl: 'https://g.example' })).toMatch(/Claude Code/);
    expect(parseVars('A=1\n\n B = 2 ')).toEqual({ vars: { A: '1', B: ' 2' }, problem: null });
  });

  it('warns about a plain http address on another computer only', () => {
    expect(plainHttpWarning('http://192.168.1.20:11434')).toMatch(/unencrypted/);
    expect(plainHttpWarning('http://gpu-box.lan:1234')).toMatch(/unencrypted/);
    expect(plainHttpWarning('http://localhost:11434')).toBeNull();
    expect(plainHttpWarning('http://127.0.0.1:1234')).toBeNull();
    expect(plainHttpWarning('https://gateway.example')).toBeNull();
  });

  it('only Claude Code profiles may hold keys', () => {
    expect(mayHoldKeys(claude())).toBe(true);
    expect(mayHoldKeys({ program: 'C:\\npm\\claude.cmd', source: 'claude-code' })).toBe(true);
    expect(mayHoldKeys({ program: 'codex', source: 'claude-code' })).toBe(false);
    expect(mayHoldKeys({ program: 'claude', source: null })).toBe(false);
    expect(mayHoldKeys({ program: './claude.cmd', source: 'claude-code' })).toBe(false);
    expect(mayHoldKeys({ program: 'tools\\claude.exe', source: 'claude-code' })).toBe(false);
    expect(mayHoldKeys({ program: '/usr/local/bin/claude', source: 'claude-code' })).toBe(true);
  });

  it('a keyed start tells the backend which run it is and the prompt, and nothing for others', () => {
    const plain = claude();
    expect(keyedStart(plain, false, ['--session-id', 'x', 'hi'], ['--session-id', 'x'])).toEqual({});
    const keyed = { ...claude(), secretEnv: { ANTHROPIC_AUTH_TOKEN: { keychain: 'k1' } } };
    expect(keyedStart(keyed, false, ['--session-id', 'x', 'hi'], ['--session-id', 'x'])).toEqual({ resume: false, prompt: 'hi' });
    expect(keyedStart(keyed, false, ['--session-id', 'x'], ['--session-id', 'x'])).toEqual({ resume: false, prompt: null });
    expect(keyedStart(keyed, true, [], [])).toEqual({ resume: true, prompt: null });
  });

  it('knows which edits of a keyed profile need the backend', () => {
    const before = { ...claude(), env: { A: '1', B: '2' } };
    expect(keyedFieldsChanged(before, { ...before, label: 'Renamed', env: { B: '2', A: '1' } })).toBe(false);
    expect(keyedFieldsChanged(before, { ...before, program: 'cmd' })).toBe(true);
    expect(keyedFieldsChanged(before, { ...before, env: { A: '1' } })).toBe(true);
    expect(keyedFieldsChanged(before, { ...before, newArgs: [] })).toBe(true);
  });
});
