// What the explorer lists and in what order, as plain data: the briefs ready to resume, the three
// sections of what is running, the folder tree as blocks of equal rows, which of those are in view, and
// the words on a row. Pure.
//
// Everything the arrow keys walk has a key: a section or fold, a brief, a session or terminal (its tab
// key), a folder, or one of the lines under the folders.

import { isColdTurn, stateWords, type SectionId, type Sections, type Standing } from './attention';
import { relativeTime } from './format';
import { claimWords, handoffAgeMs, handoffGoal, normalizePriority, priorityRank, type ClaimantState } from './handoffs';
import type { FolderLive } from './store.svelte';
import { RECENT_WINDOW_MS, type ProjectNode, type ProjectTree } from './tree';
import type { Handoff, HandoffPriority, HandoffSort, PtyInfo, SessionSummary } from './types';

// ── ready to resume ──────────────────────────────────────────────────────────

/** In `collapsedSections` while Ready to resume is folded. */
export const HANDOFFS_SECTION = 'handoffs';
export const HANDOFFS_KEY = 'sec:handoffs';
export const handoffKey = (id: string) => `h:${id}`;

export interface ResumeRow {
  key: string;
  handoff: Handoff;
  /** The folder's name. */
  project: string;
  goal: string;
  /** "2 h ago". */
  age: string;
  /** Someone has picked it up. */
  active: boolean;
  /** How that session is doing, when it is active. */
  claimant: ClaimantState | null;
  /** What the row says about that, or ''. */
  claim: string;
  pickLabel: string;
  /** True when the brief is a spinoff (`kind: spinoff` or `spinoff-*.md`). */
  isSpinoff: boolean;
  /** Optional queue lane such as `'overnight'`. */
  queue: string | null;
  /** Optional leverage / priority tier (`P0`..`P3`). */
  priority: HandoffPriority | null;
}

export interface ResumeSection {
  label: string;
  open: boolean;
  count: number;
  sort: HandoffSort;
  rows: ResumeRow[];
}

export interface ResumeOptions {
  matches: (h: Handoff) => boolean;
  collapsed: ReadonlySet<string>;
  project: (folder: string) => string;
  /** How the session with this id is doing. */
  claimant: (sessionId: string) => ClaimantState;
  nowMs: number;
  /** Ordering mode (`'priority'` by default). */
  sort?: HandoffSort;
}

function compareRecency(a: Handoff, b: Handoff): number {
  const ua = a.updated ?? '';
  const ub = b.updated ?? '';
  if (ua !== ub) return ub.localeCompare(ua);
  return b.mtimeMs - a.mtimeMs;
}

function compareId(a: Handoff, b: Handoff): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Briefs that are open, or were picked up by a session that has since stopped, ordered by `sort`;
 * null when there are none to show. One that a session here still works on is not ready to resume:
 * that session is listed with the others.
 */
export function resumeSection(
  handoffs: readonly Handoff[],
  { matches, collapsed, project, claimant, nowMs, sort = 'priority' }: ResumeOptions,
): ResumeSection | null {
  const stateOf = (h: Handoff): ClaimantState | null => (h.status !== 'active' ? null : h.claimedBy ? claimant(h.claimedBy) : 'gone');
  const ready = handoffs.filter((h) => {
    const state = stateOf(h);
    return state === null || state === 'gone';
  });
  const indexed = ready.filter(matches).map((h, index): { row: ResumeRow; index: number } => {
    const active = h.status === 'active';
    const state = stateOf(h);
    return {
      index,
      row: {
        key: handoffKey(h.id),
        handoff: h,
        project: project(h.folder),
        goal: handoffGoal(h),
        age: relativeTime(handoffAgeMs(h), nowMs),
        active,
        claimant: state,
        claim: state ? claimWords(state) : '',
        pickLabel: active ? 'Pick up anyway' : 'Pick up',
        isSpinoff: h.kind === 'spinoff' || /(?:^|\/)spinoff-/i.test(h.file),
        queue: h.queue ?? null,
        priority: normalizePriority(h.priority),
      },
    };
  });
  if (indexed.length === 0) return null;
  indexed.sort((a, b) => {
    if (sort === 'project') {
      return (
        a.row.project.localeCompare(b.row.project, undefined, { sensitivity: 'base' }) ||
        priorityRank(a.row.priority) - priorityRank(b.row.priority) ||
        compareRecency(a.row.handoff, b.row.handoff) ||
        compareId(a.row.handoff, b.row.handoff) ||
        a.index - b.index
      );
    }
    if (sort === 'priority') {
      return (
        priorityRank(a.row.priority) - priorityRank(b.row.priority) ||
        compareRecency(a.row.handoff, b.row.handoff) ||
        compareId(a.row.handoff, b.row.handoff) ||
        a.index - b.index
      );
    }
    return compareRecency(a.row.handoff, b.row.handoff) || compareId(a.row.handoff, b.row.handoff) || a.index - b.index;
  });
  const rows = indexed.map((item) => item.row);
  return { label: 'Ready to resume', open: !collapsed.has(HANDOFFS_SECTION), count: rows.length, sort, rows };
}

export function resumeKeys(section: ResumeSection | null): string[] {
  if (!section) return [];
  return section.open ? [HANDOFFS_KEY, ...section.rows.map((r) => r.key)] : [HANDOFFS_KEY];
}

// ── what is running ──────────────────────────────────────────────────────────

/** Finished turns whose cache is gone fold away once there are more than this many. */
export const COLD_SHOWN = 2;
/** In `collapsedSections` while the operator has that fold open: unlike a section it starts closed. */
export const COLD_OPEN = 'cold:open';
export const COLD_KEY = 'cold';

export const sectionKey = (id: SectionId) => `sec:${id}`;
export const folderKey = (projectKey: string) => `f:${projectKey}`;
export const allKey = (projectKey: string) => `all:${projectKey}`;
/** The heading over the folders, and its place in `collapsedSections`. */
export const FOLDERS_KEY = 'sec:folders';
export const FOLDERS_SECTION = 'folders';
export const OLDER_KEY = 'older';
export const HISTORY_KEY = 'history';
/** The fold of archived sessions, and its place in `collapsedSections` while it is open: it starts closed. */
export const ARCHIVED_KEY = 'archived';
export const ARCHIVED_OPEN = 'archived:open';

export interface LiveSection {
  id: SectionId;
  label: string;
  open: boolean;
  count: number;
  sessions: Standing[];
  /** Finished turns that have gone cold, when they fold away; those `shown` are listed all the same. */
  cold: { count: number; open: boolean; shown: Standing[] } | null;
  terminals: PtyInfo[];
}

export interface LiveOptions {
  matches: (id: string) => boolean;
  filtering: boolean;
  collapsed: ReadonlySet<string>;
  /** Keys that stay listed in a closed fold: what is in front, and what has the keyboard. */
  keep: ReadonlySet<string | null>;
}

const LABELS: Record<SectionId, string> = { waiting: 'Waiting on you', running: 'Running', idle: 'Idle' };

export function liveSections(sections: Sections, { matches, filtering, collapsed, keep }: LiveOptions): LiveSection[] {
  const list: LiveSection[] = [];
  for (const id of ['waiting', 'running', 'idle'] as const) {
    let sessions = sections[id].filter((s) => matches(s.id));
    const terminals = id === 'idle' && !filtering ? sections.terminals : [];
    const count = sessions.length + terminals.length;
    if (count === 0) continue;
    const gone = id === 'waiting' && !filtering ? sessions.filter(isColdTurn) : [];
    let cold: LiveSection['cold'] = null;
    if (gone.length > COLD_SHOWN) {
      const open = collapsed.has(COLD_OPEN);
      sessions = sessions.filter((s) => !isColdTurn(s));
      cold = { count: gone.length, open, shown: open ? gone : gone.filter((s) => keep.has(`s:${s.id}`)) };
    }
    list.push({ id, label: LABELS[id], open: !collapsed.has(id), count, sessions, cold, terminals });
  }
  return list;
}

export function liveKeys(sections: readonly LiveSection[]): string[] {
  return sections.flatMap((s) =>
    s.open
      ? [
          sectionKey(s.id),
          ...s.sessions.map((x) => `s:${x.id}`),
          ...(s.cold ? [COLD_KEY, ...s.cold.shown.map((x) => `s:${x.id}`)] : []),
          ...s.terminals.map((t) => `t:${t.ptyId}`),
        ]
      : [sectionKey(s.id)],
  );
}

// ── folders ──────────────────────────────────────────────────────────────────

/** A folder with its past sessions, or a single line. Every row is as high as any other. */
export type Block = { key: string; rows: number; top: number } & (
  | { kind: 'folder'; node: ProjectNode; open: boolean; /** It says that there are none. */ note: boolean }
  | { kind: 'older'; count: number; open: boolean }
  | { kind: 'archived'; count: number; open: boolean; sessions: readonly SessionSummary[] }
  | { kind: 'history' }
);

export interface BlockOptions {
  showOlder: boolean;
  /** Folded while filtering, when what the operator folded otherwise does not apply. */
  folded: ReadonlySet<string>;
  /** Whether something is running in a folder, which is not listed under it. */
  inUse: (projectKey: string) => boolean;
  /** There is something to look through in History. */
  history: boolean;
  /** Archived sessions, newest first, and whether their fold is open. */
  archived?: { sessions: readonly SessionSummary[]; open: boolean };
}

export function folderBlocks(tree: ProjectTree, { showOlder, folded, inUse, history, archived }: BlockOptions): Block[] {
  const blocks: Block[] = [];
  let top = 0;
  const add = (block: Block) => {
    blocks.push(block);
    top += block.rows;
  };
  const addFolder = (node: ProjectNode) => {
    const open = !node.collapsed && !(tree.filtering && folded.has(node.key));
    const note = open && node.sessions.length === 0 && node.moreCount === 0 && !inUse(node.key);
    const rows = 1 + (open ? node.sessions.length + Number(node.moreCount > 0) + Number(note) : 0);
    add({ kind: 'folder', key: folderKey(node.key), node, open, note, rows, top });
  };
  const older = tree.projects.filter((p) => p.older);
  for (const node of tree.projects) if (!node.older) addFolder(node);
  const count = tree.olderCount + older.length;
  if (count > 0) add({ kind: 'older', key: OLDER_KEY, count, open: showOlder, rows: 1, top });
  older.forEach(addFolder);
  if (archived && archived.sessions.length > 0) {
    const { sessions, open } = archived;
    add({ kind: 'archived', key: ARCHIVED_KEY, count: sessions.length, open, sessions, rows: 1 + (open ? sessions.length : 0), top });
  }
  if (history) add({ kind: 'history', key: HISTORY_KEY, rows: 1, top });
  return blocks;
}

export function totalRows(blocks: readonly Block[]): number {
  const last = blocks.at(-1);
  return last ? last.top + last.rows : 0;
}

function keysOf(b: Block): string[] {
  if (b.kind === 'archived' && b.open) return [b.key, ...b.sessions.map((s) => `s:${s.id}`)];
  if (b.kind !== 'folder' || !b.open) return [b.key];
  return [b.key, ...b.node.sessions.map((s) => `s:${s.id}`), ...(b.node.moreCount > 0 ? [allKey(b.node.key)] : [])];
}

export function folderKeys(blocks: readonly Block[]): string[] {
  return blocks.flatMap(keysOf);
}

/** The blocks with a row in `from` up to `to`, and those that a key to keep is in. */
export function blocksInView(blocks: readonly Block[], from: number, to: number, keep: readonly (string | null)[]): Block[] {
  const kept = new Set(keep.filter((key) => key !== null));
  return blocks.filter((b) => (b.top < to && b.top + b.rows > from) || (kept.size > 0 && keysOf(b).some((key) => kept.has(key))));
}

/** The row that Left goes to from one that is not open itself. */
export function parentKey(keys: readonly string[], key: string): string | null {
  if (key.startsWith('sec:') || key.startsWith('xs:') || key === OLDER_KEY || key === HISTORY_KEY || key === ARCHIVED_KEY) return null;
  // An external source's rows sit under its heading (`xs:`) or its Older fold (`xo:`).
  const isParent = (k: string) =>
    key.startsWith('f:')
      ? k === OLDER_KEY || k === FOLDERS_KEY
      : k.startsWith('f:') || k.startsWith('sec:') || k === COLD_KEY || k === ARCHIVED_KEY || k.startsWith('xs:') || (k.startsWith('xo:') && !key.startsWith('xo:'));
  for (let at = keys.indexOf(key) - 1; at >= 0; at--) if (isParent(keys[at])) return keys[at];
  return null;
}

// ── words ────────────────────────────────────────────────────────────────────

export interface RowWords {
  /** What it wants or does. */
  state: string;
  /** It is shown, rather than left to the section and the mark. */
  said: boolean;
  /** What else there is to say after the folder. A waiting row has marks for it, to leave room. */
  extra: string;
}

export function rowWords(s: Standing, profile: string | null): RowWords {
  const state = stateWords({ ...s, elsewhere: false });
  const own = s.section === 'idle' && s.ready ? `${state.charAt(0).toLowerCase()}${state.slice(1)}` : '';
  const said = s.section === 'waiting';
  const extra = said ? '' : [own, s.elsewhere ? 'in another window' : '', profile ?? ''].filter(Boolean).join(', ');
  return { state, said, extra };
}

/** What is running in a folder, else when something last happened there. */
export function folderMeta(live: FolderLive | undefined, lastActivityMs: number, nowMs: number): string {
  if (live && (live.waiting || live.running)) {
    return [live.waiting && `${live.waiting} waiting`, live.running && `${live.running} working`].filter(Boolean).join(', ');
  }
  if (live?.idle) return `${live.idle} idle`;
  return lastActivityMs > 0 ? relativeTime(lastActivityMs, nowMs) : '';
}

export const OLDER_META = `over ${RECENT_WINDOW_MS / 86_400_000} d ago`;

export const countOf = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
