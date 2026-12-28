// Whether the local model server a chat runs on is up, what it has loaded, and whether what the
// chat holds still fits in the context it was loaded with.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../../config.svelte';
import { fetchLocalModels } from '../../model-catalog';
import { errorText, formatTokens } from '../format';

/** What `local_endpoint_health` answers (providers.rs). */
export interface EndpointHealth {
  /** Something answered at the address, whatever it said. */
  online: boolean;
  /** `models` are those in memory. Else they are all the server lists, loaded or not. */
  reportsLoaded: boolean;
  models: { id: string; nCtx: number | null }[];
  /** Why there is no list of models, if there is none. */
  detail: string | null;
}

/** How often a server is asked again while its chat is on screen. */
export const HEALTH_EVERY_MS = 15_000;
/** From this share of the server's context on, the badge warns. */
export const CONTEXT_WARN_AT = 0.8;
/** A rough measure of text not sent yet, which nothing has counted. */
const CHARS_PER_TOKEN = 4;

/** Null outside the app, where there is nothing to ask through. */
export async function localEndpointHealth(baseUrl: string): Promise<EndpointHealth | null> {
  if (!inTauri()) return null;
  try {
    // Some local deployments only expose /v1/models. The list does not imply a loaded context.
    if (import.meta.env.VITE_VANTAGE_MODELS_ONLY === '1') {
      const models = (await fetchLocalModels(baseUrl)).map(({ value }) => ({ id: value, nCtx: null }));
      return { online: true, reportsLoaded: false, models, detail: null };
    }
    return await invoke<EndpointHealth>('local_endpoint_health', { baseUrl });
  } catch (err) {
    return { online: false, reportsLoaded: false, models: [], detail: errorText(err) };
  }
}

/** The model that answers this chat: the one it asks for, else the only one there is. */
export function servedModel(health: EndpointHealth, model: string | null): EndpointHealth['models'][number] | null {
  return health.models.find(({ id }) => id === model) ?? (health.models.length === 1 ? health.models[0] : null);
}

export function tokensOf(text: string): number {
  return Math.ceil(text.trim().length / CHARS_PER_TOKEN);
}

/** What to say when `used` tokens come near `nCtx`, or go past it. */
export function contextWarning(used: number, nCtx: number | null): string | null {
  if (nCtx === null || nCtx <= 0 || used < nCtx * CONTEXT_WARN_AT) return null;
  const fill = `~${formatTokens(used)} of ${formatTokens(nCtx)}`;
  return used >= nCtx ? `Does not fit the server's context: ${fill}` : `Context nearly full: ${fill}`;
}
