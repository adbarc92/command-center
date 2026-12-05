// The sidebar's project tree, derived from session summaries, plain terminals and the
// operator's workspaces. Pure, so the rules (what is shown, in what order, how much of it)
// can be tested without a component.
//
// It is two steps so the expensive one runs only when the data changes:
//   groupProjects  buckets and sorts everything by project folder
//   buildTree      applies the view options (filter, recency window, per-project limit)
// The view draws what is in sight of what `buildTree` returns, so thousands of sessions in the
// store cost nothing on screen.

import { displayText, folderName, normalizePath, projectKey, terminalTitle } from './format';
import { matchesWords, queryWords, sessionMatches } from './search';
import type { PtyInfo, SessionSummary, Workspace } from './types';

export const RECENT_WINDOW_MS = 14 * 86_400_000;
export const PER_PROJECT_LIMIT = 5;
/** Per-project limit while a filter is active. */
export const FILTER_PROJECT_LIMIT = 5;
/** Most session rows a filtered tree returns in total; the rest are counted only. */
export const FILTER_MAX_ROWS = 1500;

export interface ProjectGroup {
  key: string;
  path: string;
  name: string;
  pinned: boolean;
  hidden: boolean;
  /** In `config.workspaces`. */
  isWorkspace: boolean;
  /** The newest session activity or terminal start; 0 when the folder has neither. */
  lastActivityMs: number;
  /** Newest first. */
  sessions: SessionSummary[];
  terminals: PtyInfo[];
}

export interface ProjectNode {
  key: string;
  path: string;
  name: string;
  pinned: boolean;
  /** The operator hid the folder; it is here only for what is still running in it. */
  hidden: boolean;
  isWorkspace: boolean;
  /** Outside the recency window and not pinned: shown only under "older folders". */
  older: boolean;
  collapsed: boolean;
  lastActivityMs: number;
  /** Sessions and terminals in the project (those matching, while filtering). */
  count: number;
  /** The slice to render; empty while collapsed. */
  sessions: SessionSummary[];
  terminals: PtyInfo[];
  /** Sessions held back by the limit. */
  moreCount: number;
  /** All sessions of the folder (those matching), also the ones listed somewhere else. */
  total: number;
  /** While filtering: what of the filter the folder's own name does not answer. */
  query: string;
}

export interface ProjectTree {
  projects: ProjectNode[];
  /** Projects held back behind "older folders". 0 while they are shown or a filter is on. */
  olderCount: number;
  filtering: boolean;
  /** While filtering: matching sessions left out because the tree hit its row cap. */
  truncatedCount: number;
}

export interface TreeOptions {
  nowMs: number;
  filter?: string;
  recentWindowMs?: number;
  perProjectLimit?: number;
  showOlder?: boolean;
  /** Projects the operator collapsed. */
  collapsed?: ReadonlySet<string>;
  /** Older projects the operator expanded (they start collapsed). */
  opened?: ReadonlySet<string>;
  /** Sessions with a terminal in this app: always shown, whatever the limits say. */
  hostedIds?: ReadonlySet<string>;
  /** Those whose terminal is still running: shown even in a hidden folder. */
  runningIds?: ReadonlySet<string>;
  /** Sessions listed somewhere else, under Waiting, Running or Idle. Terminals then are too. */
  listedIds?: ReadonlySet<string>;
  /** Archived sessions: listed under Archived only. A folder of nothing else goes, unless it was added. */
  archivedIds?: ReadonlySet<string>;
}

export function groupProjects(
  summaries: readonly SessionSummary[],
  terminals: readonly PtyInfo[],
  workspaces: readonly Workspace[],
): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  const group = (path: string): ProjectGroup => {
    const key = projectKey(path);
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        path: normalizePath(path),
        name: folderName(path),
        pinned: false,
        hidden: false,
        isWorkspace: false,
        lastActivityMs: 0,
        sessions: [],
        terminals: [],
      };
      groups.set(key, g);
    }
    return g;
  };

  for (const s of summaries) {
    const g = group(s.projectDir);
    g.sessions.push(s);
    if (s.lastActivityMs > g.lastActivityMs) g.lastActivityMs = s.lastActivityMs;
  }
  for (const t of terminals) {
    const g = group(t.cwd);
    g.terminals.push(t);
    if (t.startedAtMs > g.lastActivityMs) g.lastActivityMs = t.startedAtMs;
  }
  for (const w of workspaces) {
    const g = group(w.path);
    g.isWorkspace = true;
    g.pinned = w.pinned;
    g.hidden = w.hidden;
    if (w.name?.trim()) g.name = displayText(w.name.trim());
  }

  const list = [...groups.values()];
  for (const g of list) {
    g.sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs || (a.id < b.id ? -1 : 1));
    g.terminals.sort((a, b) => b.startedAtMs - a.startedAtMs);
  }
  list.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.lastActivityMs - a.lastActivityMs ||
      a.name.localeCompare(b.name),
  );
  return list;
}

function hasHosted(g: Shown, hostedIds: ReadonlySet<string> | undefined): boolean {
  if (g.inUse || g.terminals.length > 0) return true;
  if (!hostedIds || hostedIds.size === 0) return false;
  return g.sessions.some((s) => hostedIds.has(s.id));
}

/** A folder with what there is to show of it; `all` also has the sessions listed somewhere else. */
type Shown = ProjectGroup & { all: readonly SessionSummary[]; inUse?: boolean };

/** Without what is listed somewhere else, which still makes the folder one that is in use. */
function unlisted(g: ProjectGroup, listedIds: ReadonlySet<string>): Shown {
  const inUse = g.terminals.length > 0 || g.sessions.some((s) => listedIds.has(s.id));
  const sessions = inUse ? g.sessions.filter((s) => !listedIds.has(s.id)) : g.sessions;
  return { ...g, sessions, terminals: [], all: g.sessions, inUse };
}

function unarchived(g: ProjectGroup, archivedIds: ReadonlySet<string> | undefined): ProjectGroup | null {
  if (!archivedIds?.size || !g.sessions.some((s) => archivedIds.has(s.id))) return g;
  const sessions = g.sessions.filter((s) => !archivedIds.has(s.id));
  return sessions.length + g.terminals.length > 0 || g.isWorkspace ? { ...g, sessions } : null;
}

function runningOnly(g: ProjectGroup, runningIds: ReadonlySet<string> | undefined): ProjectGroup {
  return {
    ...g,
    sessions: runningIds?.size ? g.sessions.filter((s) => runningIds.has(s.id)) : [],
    terminals: g.terminals.filter((t) => t.alive),
  };
}

/** The first `limit` sessions, plus any hosted ones beyond it, still newest first. */
function sliceSessions(
  sessions: readonly SessionSummary[],
  limit: number,
  hostedIds: ReadonlySet<string> | undefined,
): SessionSummary[] {
  if (sessions.length <= limit) return sessions.slice();
  const shown = sessions.slice(0, limit);
  if (hostedIds && hostedIds.size > 0) {
    for (let i = limit; i < sessions.length; i++) {
      if (hostedIds.has(sessions[i].id)) shown.push(sessions[i]);
    }
  }
  return shown;
}

export function buildTree(groups: readonly ProjectGroup[], options: TreeOptions): ProjectTree {
  const words = queryWords(options.filter ?? '');
  const { listedIds } = options;
  const visible = groups
    .map((g) => unarchived(g, options.archivedIds))
    .filter((g): g is ProjectGroup => g !== null)
    .map((g) => (g.hidden ? runningOnly(g, options.runningIds) : g))
    .map((g): Shown => (listedIds ? unlisted(g, listedIds) : { ...g, all: g.sessions }))
    .filter((g) => !g.hidden || g.sessions.length + g.terminals.length > 0);
  return words.length ? filteredTree(visible, words, options) : defaultTree(visible, options);
}

function defaultTree(groups: readonly Shown[], options: TreeOptions): ProjectTree {
  const windowMs = options.recentWindowMs ?? RECENT_WINDOW_MS;
  const limit = options.perProjectLimit ?? PER_PROJECT_LIMIT;
  const cutoff = options.nowMs - windowMs;
  const projects: ProjectNode[] = [];
  let olderCount = 0;

  for (const g of groups) {
    const older = !g.pinned && g.lastActivityMs < cutoff && !hasHosted(g, options.hostedIds);
    if (older && !options.showOlder) {
      olderCount++;
      continue;
    }
    const collapsed = older
      ? !(options.opened?.has(g.key) ?? false)
      : (options.collapsed?.has(g.key) ?? false);
    const sessions = collapsed ? [] : sliceSessions(g.sessions, limit, options.hostedIds);
    projects.push({
      key: g.key,
      path: g.path,
      name: g.name,
      pinned: g.pinned,
      hidden: g.hidden,
      isWorkspace: g.isWorkspace,
      older,
      collapsed,
      lastActivityMs: g.lastActivityMs,
      count: g.sessions.length + g.terminals.length,
      sessions,
      terminals: collapsed ? [] : g.terminals,
      moreCount: collapsed ? 0 : g.sessions.length - sessions.length,
      total: g.all.length,
      query: '',
    });
  }
  return { projects, olderCount, filtering: false, truncatedCount: 0 };
}

/**
 * A filter searches everything: recency, "older" and collapsed state do not apply. Every word must
 * be found, in the session (as `SessionsStore.matchesFilter` looks for it) or in its folder's name.
 */
function filteredTree(groups: readonly Shown[], words: readonly string[], options: TreeOptions): ProjectTree {
  const projects: ProjectNode[] = [];
  let rowsLeft = FILTER_MAX_ROWS;
  let truncatedCount = 0;

  for (const g of groups) {
    const folder = `${g.name}
${displayText(g.path)}`.toLowerCase();
    // A folder that matches by name shows all its sessions; otherwise only the matching ones.
    const rest = words.filter((w) => !folder.includes(w));
    const folderMatches = rest.length === 0;
    const matching = (list: readonly SessionSummary[]) => (folderMatches ? list : list.filter((s) => sessionMatches(s, rest)));
    const all = matching(g.all);
    const sessions = g.sessions === g.all ? all : matching(g.sessions);
    const terminals = folderMatches
      ? g.terminals
      : g.terminals.filter((t) => matchesWords(terminalTitle(t).toLowerCase(), rest));
    if (!folderMatches && sessions.length === 0 && terminals.length === 0) continue;

    const limit = Math.min(FILTER_PROJECT_LIMIT, rowsLeft);
    const shown = sessions.slice(0, limit);
    // Past the row cap a project would be a bare heading; count its matches instead.
    if (shown.length === 0 && sessions.length > 0 && terminals.length === 0) {
      truncatedCount += sessions.length;
      continue;
    }
    rowsLeft -= shown.length;
    const beyondLimit = sessions.length - shown.length;
    // History shows what the per-project limit holds back; what the row cap holds back is only counted.
    const revealable = rowsLeft > 0 ? beyondLimit : 0;
    truncatedCount += beyondLimit - revealable;

    projects.push({
      key: g.key,
      path: g.path,
      name: g.name,
      pinned: g.pinned,
      hidden: g.hidden,
      isWorkspace: g.isWorkspace,
      older: false,
      collapsed: false,
      lastActivityMs: g.lastActivityMs,
      count: sessions.length + terminals.length,
      sessions: shown,
      terminals,
      moreCount: revealable,
      total: all.length,
      query: rest.join(' '),
    });
  }
  return { projects, olderCount: 0, filtering: true, truncatedCount };
}

/** Both steps at once, for callers that do not need to keep the grouping. */
export function projectTree(
  summaries: readonly SessionSummary[],
  terminals: readonly PtyInfo[],
  workspaces: readonly Workspace[],
  options: TreeOptions,
): ProjectTree {
  return buildTree(groupProjects(summaries, terminals, workspaces), options);
}
