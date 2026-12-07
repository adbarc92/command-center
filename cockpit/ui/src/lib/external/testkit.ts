// Fixtures for the external-source tests. Test support only; nothing in the app imports this file.

import type { ExternalApi, SourceChange } from './api';
import type { ShownFeed } from './logic';
import type { Feed, FeedItem, FeedRead, SourceEntry } from './types';

export const NOW = Date.UTC(2026, 11, 6, 21, 5, 0);

export function feedItem(over: Partial<FeedItem> = {}): FeedItem {
  return {
    id: 'run-17/O5a',
    kind: 'work',
    title: 'External-source contract: spec',
    status: 'working',
    updatedAt: '2026-12-06T21:03:12Z',
    updatedMs: NOW - 60_000,
    ...over,
  };
}

export function feed(items: FeedItem[], over: Partial<Feed> = {}): Feed {
  return { sourceId: 'orchestrator', sourceName: 'Orchestrator', updatedAt: '', updatedMs: NOW - 30_000, items, skipped: 0, overLimit: 0, ...over };
}

export function shown(items: FeedItem[], over: Partial<ShownFeed> = {}): ShownFeed {
  return { key: 'k1', label: 'Runs', path: 'C:/feeds/runs.json', attention: true, feed: feed(items), problem: null, ...over };
}

/** An API over a list kept in memory, whose reads say what `feeds` holds per key. */
export function fakeExternalApi(entries: SourceEntry[] = [], feeds: Record<string, Feed | null> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const state = { entries: [...entries], feeds: { ...feeds }, next: null as SourceEntry | null };
  const api: ExternalApi = {
    list: async () => (calls.push({ name: 'list', args: [] }), structuredClone(state.entries)),
    add: async () => {
      calls.push({ name: 'add', args: [] });
      if (state.next) state.entries.push(state.next);
      return state.next;
    },
    set: async (key: string, change: SourceChange) => {
      calls.push({ name: 'set', args: [key, change] });
      const e = state.entries.find((x) => x.key === key)!;
      Object.assign(e, change);
      return { ...e };
    },
    remove: async (key: string) => {
      calls.push({ name: 'remove', args: [key] });
      state.entries = state.entries.filter((e) => e.key !== key);
    },
    read: async (): Promise<FeedRead[]> => {
      calls.push({ name: 'read', args: [] });
      return state.entries
        .filter((e) => e.enabled)
        .map((e) => {
          const f = state.feeds[e.key] ?? null;
          return { key: e.key, label: e.label, path: e.path, attention: e.attention, feed: f, problem: f ? null : 'missing' };
        });
    },
  };
  return { api, calls, state };
}

export const entry = (over: Partial<SourceEntry> = {}): SourceEntry => ({
  key: 'k1',
  path: 'C:/feeds/runs.json',
  label: 'Runs',
  enabled: true,
  attention: true,
  ...over,
});
