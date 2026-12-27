// Multi-provider model catalog and CLI discovery.
//
// Provides curated fallback model lists per session source (Claude Code, Antigravity / Neon) and
// merges live models discovered from the backend (`providers_discover`, `provider_models`) or an
// open chat channel (`supportedModels`).

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './config.svelte';
import { LOCAL_ISOLATION_ENV } from './providers';
import type { LaunchProfile } from './sessions/types';

export interface DiscoveredProvider {
  id: string;
  label: string;
  program: string;
  source: string | null;
  available: boolean;
  resolvedPath: string | null;
  supportsChat: boolean;
  defaultModel: string | null;
}

export interface ModelOption {
  value: string;
  displayName: string;
  description?: string;
  resolvedModel?: string;
}

export interface ProviderMeta {
  source: string;
  label: string;
  shortLabel: string;
  supportsChat: boolean;
  defaultModel: string | null;
  fallbackModels: readonly ModelOption[];
}

export const CLAUDE_MODELS: readonly ModelOption[] = [
  { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Deep reasoning & coding' },
  { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: 'Balanced speed & quality' },
  { value: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', description: 'Fast & lightweight' },
];

export const ANTIGRAVITY_MODELS: readonly ModelOption[] = [
  { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', description: 'Maximum reasoning effort' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: 'Default Neon reasoning' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', description: 'Balanced Neon speed' },
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)', description: 'Lowest latency Neon' },
  { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', description: 'High-throughput coding' },
  { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', description: 'Fast everyday coding' },
  { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)', description: 'Fastest Carbon coding' },
  { value: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)', description: 'Deep Hydrogen reasoning' },
  { value: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)', description: 'Standard Hydrogen' },
  { value: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)', description: 'Balanced Hydrogen' },
  { value: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)', description: 'Fast Hydrogen' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', description: 'Multi-step orchestration' },
  { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', description: 'Multi-step orchestration' },
  { value: 'gemini-pro-orchestrator-argon', displayName: 'Orchestrator (Argon)', description: 'Multi-step orchestration' },
  { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', description: 'Claude Opus via Antigravity' },
  { value: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)', description: 'Claude Opus via Antigravity' },
  { value: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)', description: 'Claude Opus via Antigravity' },
  { value: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', description: 'Claude Sonnet via Antigravity' },
  { value: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', description: 'Claude Sonnet via Antigravity' },
  { value: 'claude-sonnet-5-5-low', displayName: 'Claude Sonnet 5.5 (Low)', description: 'Claude Sonnet via Antigravity' },
];

export const PROVIDERS: Readonly<Record<string, ProviderMeta>> = {
  'claude-code': {
    source: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude',
    supportsChat: true,
    defaultModel: null,
    fallbackModels: CLAUDE_MODELS,
  },
  antigravity: {
    source: 'antigravity',
    label: 'Antigravity (Neon)',
    shortLabel: 'Neon',
    supportsChat: true,
    defaultModel: 'gemini-4-neon-high',
    fallbackModels: ANTIGRAVITY_MODELS,
  },
};

export function providerMeta(source: string | null | undefined): ProviderMeta | null {
  return source ? (PROVIDERS[source] ?? null) : null;
}

/** Reads `ANTHROPIC_BASE_URL` case-insensitively (Windows env keys may use mixed case), or preset defaults. */
export function localEndpointUrl(
  profile: Pick<LaunchProfile, 'provider' | 'env'> | null | undefined,
): string | null {
  if (!profile) return null;
  if (profile.env) {
    for (const [k, v] of Object.entries(profile.env)) {
      if (k.toUpperCase() === 'ANTHROPIC_BASE_URL' && v.trim()) {
        return v.trim();
      }
    }
  }
  if (profile.provider === 'lmstudio') return 'http://localhost:1234';
  if (profile.provider === 'ollama') return 'http://localhost:11434';
  return null;
}

/** True when a profile targets a local model server or custom Anthropic-compatible endpoint. */
export function isLocalProfile(
  profile: Pick<LaunchProfile, 'provider' | 'env'> | null | undefined,
): boolean {
  if (!profile) return false;
  if (profile.provider === 'lmstudio' || profile.provider === 'ollama' || profile.provider === 'network') {
    return true;
  }
  return Boolean(localEndpointUrl(profile));
}

/** Short agent name shown in composer hints and steering tags ("Claude", "Neon", or the profile label). */
export function agentDisplayName(
  profile: Pick<LaunchProfile, 'label' | 'source' | 'provider' | 'env'> | null | undefined,
  source?: string | null,
): string {
  const src = profile?.source ?? source ?? null;
  if (src === 'antigravity') return 'Neon';
  if (isLocalProfile(profile)) return profile?.label || 'Local';
  if (src === 'claude-code' || !src) return 'Claude';
  return profile?.label || 'Agent';
}

/** Built-in launch profile template for Antigravity (Gemini 4 Neon). */
export function antigravityProfileTemplate(model = 'gemini-4-neon-high'): LaunchProfile {
  return {
    id: 'antigravity',
    label: 'Antigravity (Neon)',
    program: 'agy',
    newArgs: model ? ['--model', model] : [],
    resumeArgs: ['--conversation', '{sessionId}'],
    source: 'antigravity',
    badge: { text: 'AG', shape: 'filled' },
  };
}

/** Built-in launch profile template for Codex CLI. */
export function codexProfileTemplate(): LaunchProfile {
  return {
    id: 'codex',
    label: 'Codex',
    program: 'codex',
    newArgs: [],
    resumeArgs: null,
    source: null,
    badge: { text: 'CX', shape: 'outline' },
  };
}

/** Built-in launch profile template for Gemini CLI. */
export function geminiCliProfileTemplate(): LaunchProfile {
  return {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    program: 'gemini',
    newArgs: [],
    resumeArgs: null,
    source: null,
    badge: { text: 'GM', shape: 'outline' },
  };
}

/** Built-in launch profile template for local Ollama via Claude Code. */
export function ollamaProfileTemplate(model = ''): LaunchProfile {
  return {
    id: 'ollama',
    label: 'Ollama (Local)',
    program: 'claude',
    newArgs: ['--session-id', '{sessionId}'],
    resumeArgs: ['--resume', '{sessionId}'],
    source: 'claude-code',
    provider: 'ollama',
    env: {
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ...LOCAL_ISOLATION_ENV,
      ...(model.trim() ? { ANTHROPIC_MODEL: model.trim() } : {}),
    },
    badge: { text: 'OL', shape: 'rounded' },
  };
}

/** Built-in launch profile template for local LM Studio via Claude Code. */
export function lmStudioProfileTemplate(model = ''): LaunchProfile {
  return {
    id: 'lmstudio',
    label: 'LM Studio (Local)',
    program: 'claude',
    newArgs: ['--session-id', '{sessionId}'],
    resumeArgs: ['--resume', '{sessionId}'],
    source: 'claude-code',
    provider: 'lmstudio',
    env: {
      ANTHROPIC_BASE_URL: 'http://localhost:1234',
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
      ...LOCAL_ISOLATION_ENV,
      ...(model.trim() ? { ANTHROPIC_MODEL: model.trim() } : {}),
    },
    badge: { text: 'LM', shape: 'rounded' },
  };
}

/**
 * The profile's own value for the plain variable `name`, trimmed, or null. As in the backend
 * (`same_name` in providers.rs), names compare without regard to case on Windows only. There one
 * variable can be written in more than one case; when those copies differ, which one the agent gets
 * is not known, so neither is the value.
 */
function plainValue(env: LaunchProfile['env'], name: string, userAgent: string): string | null {
  const windows = /\bWindows\b/.test(userAgent);
  const values = new Set(
    Object.entries(env ?? {})
      .filter(([key]) => key === name || (windows && key.toUpperCase() === name))
      .map(([, value]) => value.trim()),
  );
  return values.size === 1 ? [...values][0] || null : null;
}

/** Reads any default model pinned on a profile (`--model`/`-m`, or else `ANTHROPIC_MODEL`). */
export function modelFromProfile(
  profile: Pick<LaunchProfile, 'newArgs' | 'env' | 'source'> | null | undefined,
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string | null {
  if (!profile) return null;
  const args = profile.newArgs;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--model' || arg === '-m') && args[i + 1]) return args[i + 1];
    if (arg.startsWith('--model=')) return arg.slice('--model='.length) || null;
  }
  const envModel = plainValue(profile.env, 'ANTHROPIC_MODEL', userAgent);
  if (envModel) return envModel;
  return providerMeta(profile.source)?.defaultModel ?? null;
}

/** Merges live models (from `supportedModels` or `provider_models`) with curated fallbacks. */
export function mergeModelOptions(
  live: readonly ModelOption[],
  fallback: readonly ModelOption[],
  activeModel?: string | null,
): ModelOption[] {
  const byValue = new Map<string, ModelOption>();
  for (const m of live) {
    if (!m?.value) continue;
    byValue.set(m.value, {
      value: m.value,
      displayName: m.displayName || prettyModelName(m.value),
      description: m.description ?? '',
      resolvedModel: m.resolvedModel,
    });
  }
  // When live models are returned, trust them as the authoritative list (filling missing descriptions
  // from fallback); otherwise fall back to the curated catalog.
  if (byValue.size === 0) {
    for (const m of fallback) byValue.set(m.value, { ...m });
  } else {
    const fallbackByValue = new Map(fallback.map((m) => [m.value, m]));
    for (const [key, item] of byValue) {
      if (!item.description) {
        const fb = fallbackByValue.get(key);
        if (fb?.description) byValue.set(key, { ...item, description: fb.description });
      }
    }
  }
  if (activeModel) {
    const matches = [...byValue.values()].some(
      (m) => m.value === activeModel || m.resolvedModel === activeModel,
    );
    if (!matches) {
      byValue.set(activeModel, {
        value: activeModel,
        displayName: prettyModelName(activeModel),
        description: 'Current model',
      });
    }
  }
  return [...byValue.values()];
}

const KNOWN_LABELS = new Map<string, string>(
  [...CLAUDE_MODELS, ...ANTIGRAVITY_MODELS].map((m) => [m.value, m.displayName]),
);

/** Human-readable display label for a model id. */
export function prettyModelName(modelId: string | null | undefined, models?: readonly ModelOption[]): string {
  if (!modelId) return '';
  const fromList = models?.find((m) => m.value === modelId || m.resolvedModel === modelId);
  if (fromList?.displayName) return fromList.displayName;
  const stripped = modelId.replace(/-\d{8}$/, '');
  const known = KNOWN_LABELS.get(modelId) ?? KNOWN_LABELS.get(stripped);
  if (known) return known;
  // Format common ids cleanly, e.g. `gemini-4-neon-xhigh` -> `Gemini 4 Neon (XHigh)`.
  const neon = /^gemini-(\d+(?:\.\d+)?)-(neon|carbon|hydrogen)-(xhigh|high|medium|low)$/i.exec(stripped);
  if (neon) {
    const family = neon[2][0].toUpperCase() + neon[2].slice(1).toLowerCase();
    const effort = neon[3].toLowerCase() === 'xhigh' ? 'XHigh' : neon[3][0].toUpperCase() + neon[3].slice(1).toLowerCase();
    return `Gemini ${neon[1]} ${family} (${effort})`;
  }
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-(xhigh|high|medium|low))?$/i.exec(stripped);
  if (claude) {
    const tier = claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase();
    const effort = claude[4]
      ? ` (${claude[4].toLowerCase() === 'xhigh' ? 'XHigh' : claude[4][0].toUpperCase() + claude[4].slice(1).toLowerCase()})`
      : '';
    return `Claude ${tier} ${claude[2]}.${claude[3]}${effort}`;
  }
  return modelId;
}

let discoveredCache: Promise<DiscoveredProvider[]> | null = null;
const modelsCache = new Map<string, Promise<ModelOption[]>>();

/** Discovers installed coding-agent CLIs on PATH via Tauri (`providers_discover`). */
export function discoverProviders(): Promise<DiscoveredProvider[]> {
  if (!inTauri()) return Promise.resolve([]);
  if (!discoveredCache) {
    discoveredCache = invoke<DiscoveredProvider[]>('providers_discover').catch(() => {
      discoveredCache = null;
      return [];
    });
  }
  return discoveredCache;
}

/** Fetches available models for a session source, falling back to curated defaults. */
export function fetchProviderModels(source: string | null | undefined): Promise<ModelOption[]> {
  const meta = providerMeta(source);
  const fallback = meta ? [...meta.fallbackModels] : [];
  if (!source || !inTauri() || source !== 'antigravity') {
    return Promise.resolve(fallback);
  }
  let pending = modelsCache.get(source);
  if (!pending) {
    pending = invoke<ModelOption[]>('provider_models', { provider: source })
      .then((live) => mergeModelOptions(Array.isArray(live) ? live : [], fallback))
      .catch(() => {
        modelsCache.delete(source);
        return fallback;
      });
    modelsCache.set(source, pending);
  }
  return pending;
}

/** The models a local or custom endpoint serves now. Rejects when it cannot be reached. */
export async function fetchLocalModels(baseUrl: string): Promise<ModelOption[]> {
  if (!inTauri()) return [];
  const models = await invoke<ModelOption[]>('local_endpoint_models', { baseUrl });
  return Array.isArray(models) ? models : [];
}

/** Clears cached discovery/model promises (for tests). */
export function resetModelCatalogCache(): void {
  discoveredCache = null;
  modelsCache.clear();
}
