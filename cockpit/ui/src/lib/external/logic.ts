// What the sidebar, Waiting on you, the tray and the graph pane show of the external sources'
// feeds. Pure: feeds in, rows out. An item only ever has a row of its own; it never writes on the
// operator's session rows.

import type { Waiter } from '../sessions/alerts';
import { displayText, projectKey } from '../sessions/format';
import { matchesWords } from '../sessions/search';
import type { Feed, FeedItem, Problem } from './types';

/** A feed as shown: the last good read for a while after a bad one, to cover a rewrite. */
export interface ShownFeed {
  key: string;
  label: string;
  path: string;
  attention: boolean;
  /** What is shown; null when there is nothing to show. */
  feed: Feed | null;
  /** The last read's problem, if it had one. */
  problem: Problem | null;
}

/** At most this many item rows per source in Waiting on you. */
export const WAITING_CAP = 5;
/** A `done` item older than this folds under Older. */
export const OLDER_MS = 24 * 60 * 60 * 1000;

export const sourceSectionId = (key: string) => `ext:${key}`;
export const sourceHeadKey = (key: string) => `xs:${key}`;
export const olderId = (key: string) => `ext-older:${key}`;
export const olderKey = (key: string) => `xo:${key}`;
export const itemKey = (key: string, id: string) => `x:${key}/${id}`;
/** The same item's row under Waiting on you: a key of its own, so the arrow keys tell the two apart. */
export const waitingKey = (key: string, id: string) => `xw:${key}/${id}`;

export interface ItemRow {
  /** `x:<source key>/<item id>`, beside the sessions' `s:<id>`. */
  key: string;
  sourceKey: string;
  label: string;
  item: FeedItem;
  /** Its time is ahead of now: sorted as now. */
  ahead: boolean;
  sortMs: number;
}

export interface FolderGroup {
  /** The folder's key, or '' for items without one. */
  key: string;
  folder: string | null;
  rows: ItemRow[];
}

export interface SourceSection {
  key: string;
  label: string;
  open: boolean;
  count: number;
  groups: FolderGroup[];
  older: { open: boolean; rows: ItemRow[] } | null;
  updatedMs: number;
  problem: Problem | null;
}

function rowOf(feed: ShownFeed, item: FeedItem, nowMs: number): ItemRow {
  const ahead = item.updatedMs > nowMs;
  return { key: itemKey(feed.key, item.id), sourceKey: feed.key, label: feed.label, item, ahead, sortMs: ahead ? nowMs : item.updatedMs };
}

const newestFirst = (a: ItemRow, b: ItemRow) => b.sortMs - a.sortMs;

/** The words a filter looks at. */
export function itemText(row: ItemRow): string {
  const i = row.item;
  return [i.title, i.detail ?? '', i.status, i.project ?? '', row.label].join('\n').toLowerCase();
}

export interface SectionOptions {
  nowMs: number;
  collapsed: ReadonlySet<string>;
  words?: readonly string[];
}

/** A section per source that has something to show, in the order the sources were added. */
export function sourceSections(feeds: readonly ShownFeed[], { nowMs, collapsed, words = [] }: SectionOptions): SourceSection[] {
  const out: SourceSection[] = [];
  for (const f of feeds) {
    if (!f.feed) continue;
    const rows = f.feed.items.map((i) => rowOf(f, i, nowMs)).filter((r) => words.length === 0 || matchesWords(itemText(r), words));
    if (rows.length === 0) continue;
    const old = (r: ItemRow) => r.item.status === 'done' && nowMs - r.sortMs > OLDER_MS;
    const current = rows.filter((r) => !old(r)).sort(newestFirst);
    const older = rows.filter(old).sort(newestFirst);
    const groups = new Map<string, FolderGroup>();
    for (const r of current) {
      const key = r.item.project ? projectKey(r.item.project) : '';
      const g = groups.get(key) ?? { key, folder: r.item.project ?? null, rows: [] };
      g.rows.push(r);
      groups.set(key, g);
    }
    // Folders by their newest item; No folder last.
    const ordered = [...groups.values()].sort((a, b) => (a.key === '' ? 1 : b.key === '' ? -1 : b.rows[0].sortMs - a.rows[0].sortMs));
    out.push({
      key: f.key,
      label: f.label,
      open: !collapsed.has(sourceSectionId(f.key)),
      count: rows.length,
      groups: ordered,
      older: older.length ? { open: words.length > 0 || collapsed.has(olderId(f.key)), rows: older } : null,
      updatedMs: f.feed.updatedMs,
      problem: f.problem,
    });
  }
  return out;
}

/** The rows the arrow keys go through, in order. */
export function sectionKeys(sections: readonly SourceSection[]): string[] {
  return sections.flatMap((s) =>
    s.open
      ? [
          sourceHeadKey(s.key),
          ...s.groups.flatMap((g) => g.rows.map((r) => r.key)),
          ...(s.older ? [olderKey(s.key), ...(s.older.open ? s.older.rows.map((r) => r.key) : [])] : []),
        ]
      : [sourceHeadKey(s.key)],
  );
}

/**
 * The `waiting` items that reach Waiting on you: from sources whose attention switch is on, at most
 * `WAITING_CAP` each, newest first. One that links a session already waiting is left out, so nothing
 * is counted twice.
 */
export function waitingRows(
  feeds: readonly ShownFeed[],
  sessionWaiting: (link: { source: string; id: string }) => boolean,
  nowMs: number,
): ItemRow[] {
  return feeds.flatMap((f) =>
    !f.attention || !f.feed
      ? []
      : f.feed.items
          .filter((i) => i.status === 'waiting' && !(i.session && sessionWaiting(i.session)))
          .map((i) => ({ ...rowOf(f, i, nowMs), key: waitingKey(f.key, i.id) }))
          .sort(newestFirst)
          .slice(0, WAITING_CAP),
  );
}

/** What the sources add to the tray's count: at most 1 each. */
export const trayExtra = (rows: readonly ItemRow[]): number => new Set(rows.map((r) => r.sourceKey)).size;

/** An external waiting item, as the OS alert system speaks of it. */
export function externalWaiterOf(row: ItemRow): Waiter {
  const title = displayText(row.item.title);
  const detail = row.item.detail ? displayText(row.item.detail) : '';
  return {
    id: itemKey(row.sourceKey, row.item.id),
    // Stable while waiting so a feed bumping `updatedAt` on an already-waiting item cannot spam alerts.
    episode: 'ext:waiting',
    sinceMs: row.sortMs,
    project: displayText(row.label),
    why: detail ? `${title} — ${detail}` : title,
    sure: true,
    cooldownKey: row.sourceKey,
  };
}

/** One source's mark on a graph node: its newest item there. */
export interface ExternalMark {
  sourceKey: string;
  label: string;
  status: string;
  detail?: string;
}

export interface NodeMarks {
  marks: ExternalMark[];
  /** Every item on the node, one line each, for the tooltip. */
  tip: string;
  /** The newest item's session among those that name one. */
  session: { source: string; id: string } | null;
}

/**
 * The marks on the nodes of the graph whose file says `repo`; none without one. A time ahead of now
 * counts as now. `listed` says whether the app lists a linked session: only such a one is offered.
 */
export function graphMarks(
  feeds: readonly ShownFeed[],
  repo: string | null | undefined,
  nowMs: number = Date.now(),
  listed: (link: { source: string; id: string }) => boolean = () => true,
): Map<string, NodeMarks> {
  const out = new Map<string, NodeMarks>();
  if (!repo) return out;
  const all = new Map<string, { label: string; sourceKey: string; item: FeedItem }[]>();
  for (const f of feeds)
    for (const item of f.feed?.items ?? [])
      if (item.graph?.repo === repo) {
        const list = all.get(item.graph.node) ?? [];
        list.push({ label: f.label, sourceKey: f.key, item });
        all.set(item.graph.node, list);
      }
  for (const [node, list] of all) {
    const at = (e: { item: FeedItem }) => Math.min(e.item.updatedMs, nowMs);
    list.sort((a, b) => at(b) - at(a));
    const marks: ExternalMark[] = [];
    for (const e of list)
      if (!marks.some((m) => m.sourceKey === e.sourceKey))
        marks.push({ sourceKey: e.sourceKey, label: e.label, status: e.item.status, detail: e.item.detail });
    // Each item is made safe on its own, so a line break inside a feed's text cannot start a line.
    const tip = list
      .map((e) => displayText(`${e.label}: ${e.item.status} · ${e.item.title}${e.item.detail ? ` (${e.item.detail})` : ''}`))
      .join('\n');
    const linked = list.find((e) => e.item.session && listed(e.item.session));
    out.set(node, { marks, tip, session: linked?.item.session ?? null });
  }
  return out;
}

/** Whether `folder` is one of the operator's added workspaces. */
export const isWorkspace = (folder: string | undefined, workspaces: readonly { path: string; hidden?: boolean }[]): boolean =>
  !!folder && workspaces.some((w) => !w.hidden && projectKey(w.path) === projectKey(folder));

/** Whether a linked session is one the app lists and is itself waiting. */
export const linkWaiting =
  (byId: ReadonlyMap<string, { source: string }>, waiting: readonly { id: string }[]) =>
  (link: { source: string; id: string }): boolean =>
    byId.get(link.id)?.source === link.source && waiting.some((s) => s.id === link.id);
