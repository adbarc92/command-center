// What the History view draws: past sessions under the dates they were last used, as rows of one
// height, so that only those in sight have to be in the page. Pure.

import { displayText, normalizePath } from './format';
import type { SessionsStore } from './store.svelte';
import type { ProjectGroup } from './tree';
import type { LaunchProfile, SessionSummary } from './types';

export type HistoryRow =
  | { kind: 'date'; label: string }
  /** `index` counts sessions only. */
  | { kind: 'session'; session: SessionSummary; index: number };

const monthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

/** The first moment of the day that is `days` before the one `nowMs` is in, in the operator's time. */
function daysBack(nowMs: number, days: number): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime();
}

/**
 * Names the date a session was last used: "Today", "Yesterday", "Past 7 days", "Past 30 days", then
 * the month. Asked thousands of times on a keystroke, so nothing is formatted twice.
 */
export function dateGroups(nowMs: number): (ms: number) => string {
  const since: [string, number][] = [
    ['Today', daysBack(nowMs, 0)],
    ['Yesterday', daysBack(nowMs, 1)],
    ['Past 7 days', daysBack(nowMs, 6)],
    ['Past 30 days', daysBack(nowMs, 29)],
  ];
  const months = new Map<number, string>();
  return (ms) => {
    for (const [label, from] of since) if (ms >= from) return label;
    const d = new Date(ms);
    const month = d.getFullYear() * 12 + d.getMonth();
    let name = months.get(month);
    if (name === undefined) months.set(month, (name = monthName.format(d)));
    return name;
  };
}

/** `sessions` are newest first. */
export function historyRows(sessions: readonly SessionSummary[], nowMs: number): HistoryRow[] {
  const dateGroup = dateGroups(nowMs);
  const rows: HistoryRow[] = [];
  let last = '';
  sessions.forEach((session, index) => {
    const label = dateGroup(session.lastActivityMs);
    if (label !== last) rows.push({ kind: 'date', label });
    last = label;
    rows.push({ kind: 'session', session, index });
  });
  return rows;
}

/** The rows from `from` up to `to` that are in sight, with some more at either end. */
export function slice(total: number, scrollPx: number, heightPx: number, rowPx: number, spare = 10): { from: number; to: number } {
  const from = Math.max(0, Math.min(Math.floor(scrollPx / rowPx), total) - spare);
  const to = Math.min(total, Math.ceil((scrollPx + heightPx) / rowPx) + spare);
  return { from, to };
}

export interface FolderChoice {
  key: string;
  label: string;
}

/** Folders to choose from, in the order given. Those that share a name say where they are. */
export function folderChoices(groups: readonly ProjectGroup[]): FolderChoice[] {
  const named = groups.filter((g) => g.path);
  const counts = new Map<string, number>();
  for (const g of named) counts.set(g.name, (counts.get(g.name) ?? 0) + 1);
  return named.map((g) => ({
    key: g.key,
    label: counts.get(g.name)! > 1 ? `${g.name} (${displayText(normalizePath(g.path))})` : g.name,
  }));
}

export interface SourceChoice {
  id: string;
  label: string;
}

/** The tools whose sessions there are, by the names of the profiles that resume them. */
export function sourceChoices(sessions: readonly SessionSummary[], profiles: readonly LaunchProfile[]): SourceChoice[] {
  const ids = [...new Set(sessions.map((s) => s.source))].filter(Boolean);
  return ids
    .map((id) => ({ id, label: sourceLabel(id, profiles) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** A tool's name: that of the first profile that resumes its sessions, else the tool's own id. */
export function sourceLabel(source: string, profiles: readonly LaunchProfile[]): string {
  return displayText(profiles.find((p) => p.source === source)?.label ?? source);
}

/** A folder for a row: its name, or words when it is not recorded. */
export function rowFolder(store: Pick<SessionsStore, 'nameOfFolder'>, session: SessionSummary): string {
  return session.projectDir ? store.nameOfFolder(session.projectDir) : 'No folder';
}
