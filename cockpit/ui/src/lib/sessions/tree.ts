// The sidebar's project tree, derived from session summaries, plain terminals and the
// operator's workspaces. Pure, so the rules (what is shown, in what order, how much of it)
// can be tested without a component.
//
// It is two steps so the expensive one runs only when the data changes:
//   groupProjects  buckets and sorts everything by project folder
//   buildTree      applies the view options (filter, recency window, per-project limit)
// The view renders only what `buildTree` returns, so thousands of sessions in the store cost
// nothing on screen.

import { displayText, folderName, normalizePath, projectKey, sessionTitle, terminalTitle } from './format';
import type { PtyInfo, SessionSummary, Workspace } from './types';

export const RECENT_WINDOW_MS = 14 * 86_400_000;
export const PER_PROJECT_LIMIT = 5;
/** How many more sessions one "Show more" click reveals. */
export const SHOW_MORE_STEP = 50;
/** Per-project limit while a filter is active. */
export const FILTER_PROJECT_LIMIT = 25;
/** Most session rows a filtered tree returns in total; the rest are counted, not rendered. */
export const FILTER_MAX_ROWS = 300;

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
  /** Outside the recency window and not pinned: shown only under "Older projects". */
  older: boolean;
  collapsed: boolean;
  lastActivityMs: number;
  /** Sessions and terminals in the project (those matching, while filtering). */
  count: number;
  /** The slice to render; empty while collapsed. */
  sessions: SessionSummary[];
  terminals: PtyInfo[];
  /** Sessions held back behind "Show N more". */
  moreCount: number;
}

export interface ProjectTree {
  projects: ProjectNode[];
  /** Projects held back behind "Older projects". 0 while they are shown or a filter is on. */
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
  /** Per-project limits raised by "Show more", keyed by project key. */
  limits?: Readonly<Record<string, number>>;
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

function hasHosted(g: ProjectGroup & { inUse?: boolean }, hostedIds: ReadonlySet<string> | undefined): boolean {
  if (g.inUse || g.terminals.length > 0) return true;
  if (!hostedIds || hostedIds.size === 0) return false;
  return g.sessions.some((s) => hostedIds.has(s.id));
}

/** Without what is listed somewhere else, which still makes the folder one that is in use. */
function unlisted(g: ProjectGroup, listedIds: ReadonlySet<string>): ProjectGroup & { inUse: boolean } {
  const inUse = g.terminals.length > 0 || g.sessions.some((s) => listedIds.has(s.id));
  return { ...g, sessions: inUse ? g.sessions.filter((s) => !listedIds.has(s.id)) : g.sessions, terminals: [], inUse };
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
  const needle = (options.filter ?? '').trim().toLowerCase();
  const { listedIds } = options;
  const visible = groups
    .map((g) => (g.hidden ? runningOnly(g, options.runningIds) : g))
    .map((g) => (listedIds ? unlisted(g, listedIds) : g))
    .filter((g) => !g.hidden || g.sessions.length + g.terminals.length > 0);
  return needle ? filteredTree(visible, needle, options) : defaultTree(visible, options);
}

function defaultTree(groups: readonly ProjectGroup[], options: TreeOptions): ProjectTree {
  const windowMs = options.recentWindowMs ?? RECENT_WINDOW_MS;
  const baseLimit = options.perProjectLimit ?? PER_PROJECT_LIMIT;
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
    const limit = options.limits?.[g.key] ?? baseLimit;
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
    });
  }
  return { projects, olderCount, filtering: false, truncatedCount: 0 };
}

/** A filter searches everything: recency, "older" and collapsed state do not apply. */
function filteredTree(groups: readonly ProjectGroup[], needle: string, options: TreeOptions): ProjectTree {
  const projects: ProjectNode[] = [];
  let rowsLeft = FILTER_MAX_ROWS;
  let truncatedCount = 0;
  // Names are shown with what is invisible in them written out; match the filter like that too.
  const written = displayText(needle);
  const matches = (text: string) => [needle, written].some((n) => text.toLowerCase().includes(n));

  for (const g of groups) {
    const folderMatches = matches(g.name) || matches(g.path);
    // A folder that matches by name shows all its sessions; otherwise only the matching ones.
    const sessions = folderMatches
      ? g.sessions
      : g.sessions.filter((s) => matches(sessionTitle(s)));
    const terminals = folderMatches
      ? g.terminals
      : g.terminals.filter((t) => matches(terminalTitle(t)));
    if (!folderMatches && sessions.length === 0 && terminals.length === 0) continue;

    const limit = Math.min(options.limits?.[g.key] ?? FILTER_PROJECT_LIMIT, rowsLeft);
    const shown = sessions.slice(0, limit);
    // Past the row cap a project would be a bare heading; count its matches instead.
    if (shown.length === 0 && sessions.length > 0 && terminals.length === 0) {
      truncatedCount += sessions.length;
      continue;
    }
    rowsLeft -= shown.length;
    const beyondLimit = sessions.length - shown.length;
    // What the per-project limit holds back can be revealed; what the row cap holds back cannot.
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
