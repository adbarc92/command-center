// The only door to the external-source commands. Outside the desktop app there are no sources.

import { invoke } from '@tauri-apps/api/core';
import { inTauri } from '../config.svelte';
import type { FeedRead, SourceEntry } from './types';

export interface SourceChange {
  label?: string;
  enabled?: boolean;
  attention?: boolean;
}

export interface ExternalApi {
  list(): Promise<SourceEntry[]>;
  /** Opens the file picker; null when the operator cancels. */
  add(): Promise<SourceEntry | null>;
  set(key: string, change: SourceChange): Promise<SourceEntry>;
  remove(key: string): Promise<void>;
  /** The enabled sources' feeds, read now. */
  read(): Promise<FeedRead[]>;
}

export function createTauriExternalApi(): ExternalApi {
  return {
    list: () => invoke<SourceEntry[]>('external_sources_list'),
    add: () => invoke<SourceEntry | null>('external_source_add'),
    set: (key, change) => invoke<SourceEntry>('external_source_set', { key, ...change }),
    remove: (key) => invoke<void>('external_source_remove', { key }),
    read: () => invoke<FeedRead[]>('external_sources_read'),
  };
}

/** Nothing to read in a plain browser. */
export const noExternalApi: ExternalApi = {
  list: async () => [],
  add: async () => null,
  set: async () => Promise.reject(new Error('No external sources outside the desktop app.')),
  remove: async () => {},
  read: async () => [],
};

export function defaultExternalApi(): ExternalApi {
  return inTauri() ? createTauriExternalApi() : noExternalApi;
}
