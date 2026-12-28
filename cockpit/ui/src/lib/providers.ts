// MODEL PROVIDERS: which provider a launch profile points its agent at, and its key. Design:
// docs/superpowers/specs/model-providers-design.md.
//
// Vantage never talks to a provider. A preset only writes the environment variables (or, for
// Codex, the arguments) a profile gives its agent. A key never stays here: it is typed into a
// password field, sent to the backend once (`provider_key_set`), and kept in the OS credential
// store. Nothing returns one.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './config.svelte';
import { isAntigravityProgram, isClaudeProgram } from './sessions/handoffs';
import type { AppConfig, LaunchProfile } from './sessions/types';

export type PresetId = 'login' | 'anthropic-key' | 'gateway' | 'ollama' | 'lmstudio' | 'network' | 'codex-local';

/** What a preset asks for besides its key. */
export interface PresetFields {
  /** The address of a gateway or a server on the local network. */
  baseUrl: string;
  /** The model the agent asks for; '' for its default. */
  model: string;
  /** Codex's local server. */
  localProvider: 'ollama' | 'lmstudio';
}

export interface Preset {
  id: PresetId;
  label: string;
  /** Which agent it is for: Claude Code, Codex, or any. */
  agent: 'claude' | 'codex' | 'any';
  /** The variable its key goes in, or null when it takes none. */
  keyVar: string | null;
  /** True when the key may be left out (a local server with authentication off). */
  keyOptional: boolean;
  /** Which of `PresetFields` it shows. */
  asks: readonly ('baseUrl' | 'model' | 'localProvider')[];
  /** The variables it writes. */
  env(fields: PresetFields): Record<string, string>;
}

/** Environment defaults that isolate local Claude Code profiles from Anthropic cloud traffic. */
export const LOCAL_ISOLATION_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_API_KEY: '',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
};

/**
 * The variable that has a local profile's chats run in Vantage's own agent loop and not in Claude
 * Code, and its value. The backend reads it (`uses_local_native` in providers.rs).
 */
export const LOCAL_ADAPTER_VAR = 'VANTAGE_LOCAL_ADAPTER';
export const LOCAL_NATIVE = 'local-native';

/** True for the presets of a model server on this computer, the only ones that loop talks to. */
export function offersLocalNative(provider: string | null | undefined): boolean {
  return provider === 'lmstudio' || provider === 'ollama';
}

export const PRESETS: readonly Preset[] = [
  { id: 'login', label: 'Own login', agent: 'any', keyVar: null, keyOptional: false, asks: [], env: () => ({}) },
  {
    id: 'anthropic-key',
    label: 'Anthropic API key',
    agent: 'claude',
    keyVar: 'ANTHROPIC_API_KEY',
    keyOptional: false,
    asks: ['model'],
    env: (f) => model(f),
  },
  {
    id: 'gateway',
    label: 'Gateway',
    agent: 'claude',
    keyVar: 'ANTHROPIC_AUTH_TOKEN',
    keyOptional: false,
    asks: ['baseUrl', 'model'],
    env: (f) => ({ ANTHROPIC_BASE_URL: f.baseUrl.trim(), ...model(f) }),
  },
  {
    id: 'ollama',
    label: 'Ollama on this computer',
    agent: 'claude',
    keyVar: null,
    keyOptional: false,
    asks: ['model'],
    env: (f) => ({
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ...LOCAL_ISOLATION_ENV,
      ...model(f),
    }),
  },
  {
    id: 'lmstudio',
    label: 'LM Studio on this computer',
    agent: 'claude',
    keyVar: 'ANTHROPIC_AUTH_TOKEN',
    keyOptional: true,
    asks: ['model'],
    env: (f) => ({
      ANTHROPIC_BASE_URL: 'http://localhost:1234',
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
      ...LOCAL_ISOLATION_ENV,
      ...model(f),
    }),
  },
  {
    id: 'network',
    label: 'Server on the local network',
    agent: 'claude',
    keyVar: 'ANTHROPIC_AUTH_TOKEN',
    keyOptional: true,
    asks: ['baseUrl', 'model'],
    env: (f) => ({ ANTHROPIC_BASE_URL: f.baseUrl.trim(), ...model(f) }),
  },
  { id: 'codex-local', label: 'Local model (Codex)', agent: 'codex', keyVar: null, keyOptional: false, asks: ['localProvider', 'model'], env: () => ({}) },
];

function model(f: PresetFields): Record<string, string> {
  return f.model.trim() ? { ANTHROPIC_MODEL: f.model.trim() } : {};
}

/** Every variable some preset writes: choosing another preset takes them all away first. */
export const PRESET_VARS: readonly string[] = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
];

/** Codex's arguments that pick a local model; a preset replaces them. */
const CODEX_LOCAL_FLAGS = new Set(['--oss']);
const CODEX_LOCAL_OPTIONS = new Set(['--local-provider', '-m', '--model']);

export function presetOf(id: string | null | undefined): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

/** True when a profile targets Codex CLI. */
export function isCodexProgram(program: string): boolean {
  const name = program.split(/[\\/]/).pop() ?? '';
  return /^codex(\.(exe|cmd|bat|ps1))?$/i.test(name);
}

/** True when a profile targets Gemini CLI (`gemini`). */
export function isGeminiProgram(program: string): boolean {
  const name = program.split(/[\\/]/).pop() ?? '';
  return /^gemini(\.(exe|cmd|bat|ps1))?$/i.test(name);
}

/** True when a profile targets Antigravity (`agy`). */
export function isAntigravityProfile(profile: Pick<LaunchProfile, 'program' | 'source'>): boolean {
  return profile.source === 'antigravity' || isAntigravityProgram(profile.program);
}

/** Provider presets that apply to `profile`, keeping Claude/Codex/Antigravity options cleanly scoped. */
export function presetsFor(profile: Pick<LaunchProfile, 'program' | 'source'>): readonly Preset[] {
  if (isAntigravityProfile(profile)) return PRESETS.filter((p) => p.agent === 'any');
  if (isCodexProgram(profile.program)) return PRESETS.filter((p) => p.agent === 'any' || p.agent === 'codex');
  if (profile.source === 'claude-code' || isClaudeProgram(profile.program)) {
    return PRESETS.filter((p) => p.agent === 'any' || p.agent === 'claude');
  }
  return PRESETS.filter((p) => p.agent === 'any');
}

/** Antigravity's arguments with `--model <id>` replaced (or removed when `model` is blank). */
export function antigravityModelArgs(args: readonly string[], model: string): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--model') {
      i++;
      continue;
    }
    if (arg.startsWith('--model=')) continue;
    kept.push(arg);
  }
  const m = model.trim();
  return m ? [...kept, '--model', m] : kept;
}

/** The fields a profile's preset was filled with, read back from its variables and arguments. */
export function fieldsOf(profile: Pick<LaunchProfile, 'env' | 'newArgs' | 'provider' | 'program' | 'source'>): PresetFields {
  const env = profile.env ?? {};
  const args = profile.newArgs;
  const at = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? (args[i + 1] ?? '') : '';
  };
  const modelFlag = (allowShort: boolean) => {
    const direct = (allowShort ? at('-m') : '') || at('--model');
    if (direct) return direct;
    const eq = args.find((a) => a.startsWith('--model='));
    return eq ? eq.slice('--model='.length) : '';
  };
  const codex = profile.provider === 'codex-local';
  const agy = isAntigravityProfile(profile);
  return {
    baseUrl: env.ANTHROPIC_BASE_URL ?? '',
    model: codex ? modelFlag(true) : agy ? modelFlag(false) : (env.ANTHROPIC_MODEL ?? ''),
    localProvider: at('--local-provider') === 'lmstudio' ? 'lmstudio' : 'ollama',
  };
}

/** Codex's arguments with the preset's local-model arguments in place of any earlier ones. */
export function codexLocalArgs(args: readonly string[], fields: PresetFields): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (CODEX_LOCAL_FLAGS.has(args[i])) continue;
    if (CODEX_LOCAL_OPTIONS.has(args[i])) {
      i++;
      continue;
    }
    kept.push(args[i]);
  }
  const m = fields.model.trim();
  return [...kept, '--oss', '--local-provider', fields.localProvider, ...(m ? ['-m', m] : [])];
}

/** True when a variable's name says it holds a secret. The backend has the same rule. */
export function looksSecret(name: string): boolean {
  const upper = name.toUpperCase();
  return /(_API_KEY|_TOKEN|_SECRET|_KEY)$/.test(upper) || upper === 'AWS_SECRET_ACCESS_KEY';
}

/** The values local servers expect in a secret-looking variable, which are not keys. */
const PLACEHOLDERS = new Set(['', 'ollama', 'lmstudio']);

/** Parses the plain variables, one `NAME=value` a line. Blank lines are skipped. */
export function parseVars(text: string): { vars: Record<string, string>; problem: string | null } {
  const vars: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    const name = eq < 0 ? line : line.slice(0, eq).trim();
    if (eq < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return { vars, problem: `“${line.length > 40 ? `${line.slice(0, 40)}…` : line}” is not NAME=value.` };
    }
    vars[name] = line.slice(eq + 1);
  }
  return { vars, problem: null };
}

/** One `NAME=value` a line, sorted by name. */
export function formatVars(vars: Record<string, string>): string {
  return Object.keys(vars)
    .sort()
    .map((k) => `${k}=${vars[k]}`)
    .join('\n');
}

/**
 * Why `vars` cannot be saved as plain variables, or null. A secret-looking name with a real value
 * is a key: on a Claude Code profile it goes in the key field, elsewhere in the agent's own login.
 */
export function secretVarProblem(vars: Record<string, string>, claude: boolean): string | null {
  for (const [name, value] of Object.entries(vars)) {
    if (!looksSecret(name) || PLACEHOLDERS.has(value)) continue;
    return claude
      ? `${name} looks like a key, so it is not saved as a plain variable. Choose a provider that takes a key and save it in the key field, where it is kept in the system's credential store.`
      : `${name} looks like a key, so it is not saved as a plain variable. Use the agent's own login for its key.`;
  }
  return null;
}

/** The warning for an address that sends prompts in the clear to another computer, or null. */
export function plainHttpWarning(baseUrl: string): string | null {
  const m = /^http:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(baseUrl.trim());
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host.startsWith('127.')) return null;
  return 'Prompts, code and any token go over the network unencrypted.';
}

/** The window's user agent, or '' outside a browser. */
export function currentUserAgent(): string {
  return typeof navigator === 'undefined' ? '' : navigator.userAgent;
}

/**
 * The profile's own values for the plain variable `name`, trimmed. As in the backend (`same_name`
 * and `plain_values` in providers.rs), names compare without regard to case on Windows only, where
 * one variable can be written in more than one case.
 */
export function plainValues(env: LaunchProfile['env'], name: string, userAgent: string): string[] {
  const windows = /\bWindows\b/.test(userAgent);
  return Object.entries(env ?? {})
    .filter(([key]) => key === name || (windows && key.toUpperCase() === name))
    .map(([, value]) => value.trim());
}

/**
 * The switches that have Claude Code use a cloud provider, ahead of any other credential. Named one
 * by one: others that start with `CLAUDE_CODE_USE_` are of a tool, not of a provider.
 */
const CLOUD_SWITCHES = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
];

/**
 * True when the profile has Claude Code use Amazon Bedrock (Mantle too), Google Vertex AI, Microsoft
 * Foundry, or Anthropic's own platform on AWS or Google Cloud, which bill their own account. A
 * switch is on only when every copy of it says so: one that is off (`0`), or that is not understood,
 * leaves the profile on its login.
 */
export function usesCloudProvider(
  profile: Pick<LaunchProfile, 'env'> | null | undefined,
  userAgent: string = currentUserAgent(),
): boolean {
  return CLOUD_SWITCHES.some((name) => {
    const values = plainValues(profile?.env, name, userAgent);
    return values.length > 0 && values.every((value) => /^(1|true|yes|on)$/i.test(value));
  });
}

/** True when a profile may hold a key: Claude Code, by its source and its program's name. */
export function mayHoldKeys(profile: Pick<LaunchProfile, 'program' | 'source'>): boolean {
  // A bare name or an absolute path: a relative one would be found in the session's folder.
  const p = profile.program;
  const fixed = !/[\\/]/.test(p) || /^([A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(p);
  return profile.source === 'claude-code' && isClaudeProgram(p) && fixed;
}

/** True when the profile holds a key reference. */
export function isKeyed(profile: Pick<LaunchProfile, 'secretEnv'> | null | undefined): boolean {
  return !!profile?.secretEnv && Object.keys(profile.secretEnv).length > 0;
}

/** True when going from `before` to `after` changes what only the backend may change of a keyed profile. */
export function keyedFieldsChanged(before: LaunchProfile, after: LaunchProfile): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const sorted = (env: Record<string, string> | undefined) => (env ? Object.fromEntries(Object.entries(env).sort()) : null);
  return (
    before.program !== after.program ||
    !same(before.newArgs, after.newArgs) ||
    !same(before.resumeArgs, after.resumeArgs) ||
    !same(sorted(before.env), sorted(after.env)) ||
    (before.source ?? null) !== (after.source ?? null)
  );
}

/**
 * What a terminal start adds for a profile that holds a key: the backend starts the saved
 * profile, so it is told which run it is and the one argument the UI added after the profile's
 * own (`argv` past `template`). Nothing for any other profile.
 */
export function keyedStart(
  profile: LaunchProfile,
  resume: boolean,
  argv: readonly string[],
  template: readonly string[],
): { resume?: boolean; prompt?: string | null } {
  if (!isKeyed(profile)) return {};
  const extra = argv.length === template.length + 1 && template.every((a, i) => a === argv[i]);
  return { resume, prompt: extra ? argv[argv.length - 1] : null };
}

// ── the backend ───────────────────────────────────────────────────────────

export interface KeyStatus {
  saved: boolean;
  /** Where it is kept: "Windows Credential Manager". */
  store: string;
}

export interface ProviderKeysBackend {
  status(profileId: string, variable: string): Promise<KeyStatus>;
  /** Shows a native confirmation; rejects when it is declined. */
  set(profileId: string, variable: string, value: string): Promise<AppConfig>;
  remove(profileId: string, variable: string): Promise<AppConfig>;
  /** A keyed profile's program, arguments, variables or source. Native confirmation. */
  setKeyedProfile(profile: LaunchProfile): Promise<AppConfig>;
}

const OUTSIDE = 'Keys can be saved only in the Vantage app.';

export const providerKeys: ProviderKeysBackend = {
  status: (profileId, variable) =>
    inTauri() ? invoke<KeyStatus>('provider_key_status', { profileId, variable }) : Promise.resolve({ saved: false, store: 'nowhere' }),
  set: (profileId, variable, value) =>
    inTauri() ? invoke<AppConfig>('provider_key_set', { profileId, variable, value }) : Promise.reject(new Error(OUTSIDE)),
  remove: (profileId, variable) =>
    inTauri() ? invoke<AppConfig>('provider_key_delete', { profileId, variable }) : Promise.reject(new Error(OUTSIDE)),
  setKeyedProfile: (profile) =>
    inTauri() ? invoke<AppConfig>('profile_keyed_set', { profile }) : Promise.reject(new Error(OUTSIDE)),
};
