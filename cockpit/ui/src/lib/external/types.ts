// External sources (O5): programs outside Vantage that tell it about their own sessions and work
// through a feed file the operator added (docs/external-sources.md is the contract for authors).
// The shapes of the Rust commands in src-tauri/src/external_sources.rs:
//
//   external_sources_list   {}                                     -> SourceEntry[]
//   external_source_add     {}  (Rust opens the file picker)       -> SourceEntry | null
//   external_source_set     { key, label?, enabled?, attention? }  -> SourceEntry
//   external_source_remove  { key }                                -> void
//   external_sources_read   {}  (the enabled sources only)         -> FeedRead[]
//
// The page never supplies a feed's path: only the picker in Rust does.

/** One source the operator added. */
export interface SourceEntry {
  /** Made by the app. Items are known by it, never by what the feed says it is. */
  key: string;
  path: string;
  label: string;
  enabled: boolean;
  /** Whether its `waiting` items may reach Waiting on you and the tray. */
  attention: boolean;
}

/** The statuses the contract names; a feed may send others, shown as they are with a neutral mark. */
export const ITEM_STATUSES = ['working', 'waiting', 'idle', 'done', 'failed'] as const;
export type KnownStatus = (typeof ITEM_STATUSES)[number];

export interface FeedItem {
  id: string;
  kind: 'session' | 'work';
  title: string;
  status: string;
  detail?: string;
  approval?: Record<string, unknown>;
  updatedAt: string;
  updatedMs: number;
  /** An absolute local folder; network folders are dropped in Rust. */
  project?: string;
  /** A session the app's own scan may list. */
  session?: { source: string; id: string };
  /** A node of a work graph, named by the graph file's own `repo`. */
  graph?: { repo: string; node: string };
  /** http or https. */
  link?: string;
}

export interface Feed {
  sourceId: string;
  sourceName: string;
  updatedAt: string;
  updatedMs: number;
  items: FeedItem[];
  skipped: number;
  overLimit: number;
}

export type Problem = 'missing' | 'away' | 'unreadable' | 'tooLarge' | 'notAFeed' | 'newerVersion';

export interface FeedRead {
  key: string;
  label: string;
  path: string;
  attention: boolean;
  feed: Feed | null;
  problem: Problem | null;
}

export const PROBLEM_WORDS: Record<Problem, string> = {
  missing: 'File not found.',
  away: 'The feed leads to another computer.',
  unreadable: 'The feed cannot be read.',
  tooLarge: 'The feed is over 1 MiB.',
  notAFeed: 'Not a feed.',
  newerVersion: 'This source needs a newer Vantage.',
};
