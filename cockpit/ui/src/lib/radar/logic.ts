// Pure Launch Radar logic: no IPC, no runes, no clock.

import type {
  LaunchRadarSnapshot,
  RadarBlocker,
  RadarPr,
  RadarProject,
  RadarQueueItem,
  RadarSpinoffPayload,
} from './types';

export interface ProjectFilter {
  query?: string;
  /** Empty or omitted means every pillar. */
  pillarClass?: string;
  hideQuarantined?: boolean;
}

export interface QueueFilter extends ProjectFilter {
  /** Empty or omitted means every source. */
  source?: string;
}

/** Every whitespace-separated term must appear somewhere in the fields. */
function matchesQuery(query: string | undefined, fields: (string | null | undefined)[]): boolean {
  const terms = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** Keeps the backend's ordering. */
export function filterProjects(projects: RadarProject[], filter: ProjectFilter): RadarProject[] {
  return projects.filter(
    (p) =>
      !(filter.hideQuarantined && p.quarantined) &&
      (!filter.pillarClass || p.pillarClass === filter.pillarClass) &&
      matchesQuery(filter.query, [
        p.repoKey,
        p.name,
        p.pillarClass,
        p.program,
        p.branch,
        p.nextBlocker.id,
        p.nextBlocker.title,
      ]),
  );
}

/** Highest leverage first; ties keep the backend's ordering. */
export function filterQueue(items: RadarQueueItem[], filter: QueueFilter): RadarQueueItem[] {
  return items
    .filter(
      (item) =>
        !(filter.hideQuarantined && item.quarantined) &&
        (!filter.pillarClass || item.pillarClass === filter.pillarClass) &&
        (!filter.source || item.source === filter.source) &&
        matchesQuery(filter.query, [
          item.id,
          item.title,
          item.repoKey,
          item.source,
          item.pillarClass,
          item.summary,
          ...item.gates,
        ]),
    )
    .sort((a, b) => b.leverageScore - a.leverageScore);
}

export function formatBlockerLabel(blocker: RadarBlocker): string {
  const kind = blocker.kind.trim().replace(/[_-]+/g, ' ');
  const detail = [blocker.id, blocker.title.trim()].filter(Boolean).join(' · ');
  if (!kind || kind.toLowerCase() === 'none') return detail || 'No open blocker';
  return detail ? `${kind}: ${detail}` : kind;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/** A project without readiness data has no meaningful distance, even if it reports 0. */
export function formatDistance(
  project: Pick<RadarProject, 'distanceToLaunch' | 'launchReadinessPct'>,
): string {
  const { distanceToLaunch, launchReadinessPct } = project;
  if (launchReadinessPct === null || !Number.isFinite(distanceToLaunch)) return '—';
  if (distanceToLaunch <= 0) return 'At launch';
  return `${Number(distanceToLaunch.toFixed(1))} to launch`;
}

export function isRedCi(pr: Pick<RadarPr, 'checksState'>): boolean {
  return /fail|error|timed_out|^red$/i.test(pr.checksState);
}

function bodyLines(lines: (string | null | false | undefined)[]): string {
  return lines.filter(Boolean).join('\n');
}

export function spinoffPayloadForProject(project: RadarProject): RadarSpinoffPayload {
  const blocker = formatBlockerLabel(project.nextBlocker);
  return {
    folder: project.path,
    repo: project.repoKey,
    goal: `${project.name}: ${project.nextBlocker.title.trim() || 'advance to launch'}`,
    body: bodyLines([
      `Repo: ${project.repoKey}`,
      `Pillar: ${project.pillarClass} (weight ${project.weight})`,
      project.launchReadinessPct !== null &&
        `Readiness: ${Math.round(project.launchReadinessPct)}% (${project.doneNodes}/${project.totalNodes} nodes)`,
      `Next blocker: ${blocker}`,
      project.nextBlocker.sourcePath && `Source: ${project.nextBlocker.sourcePath}`,
      project.openGates > 0 && `Open gates: ${project.openGates}`,
      project.freeze && `Freeze: ${project.freeze}`,
      project.quarantined && 'Quarantined: POST-10K',
    ]),
  };
}

/** Folder for an item, falling back to its project's checkout. */
export function folderForItem(item: RadarQueueItem, projects: RadarProject[]): string | null {
  if (item.folder) return item.folder;
  if (!item.repoKey) return null;
  return projects.find((p) => p.repoKey === item.repoKey && p.exists)?.path || null;
}

/** Null when no local folder is known, because a spinoff needs somewhere to run. */
export function spinoffPayloadForItem(
  item: RadarQueueItem,
  projects: RadarProject[] = [],
): RadarSpinoffPayload | null {
  const folder = folderForItem(item, projects);
  if (!folder) return null;
  return {
    folder,
    repo: item.repoKey ?? '',
    goal: item.title,
    body: bodyLines([
      `Item: ${item.id} (${item.source})`,
      item.repoKey && `Repo: ${item.repoKey}`,
      `Pillar: ${item.pillarClass} (weight ${item.weight})`,
      item.priority && `Priority: ${item.priority}`,
      item.gates.length > 0 && `Gates: ${item.gates.join(', ')}`,
      item.estMin !== null && `Estimate: ${item.estMin} min`,
      item.sourcePath && `Source: ${item.sourcePath}`,
      item.url && `URL: ${item.url}`,
      item.quarantined && 'Quarantined: POST-10K',
      item.summary && `\n${item.summary}`,
    ]),
  };
}

/** Active projects with an open gate or red CI, plus one when the desk is throttled. */
export function attentionCount(snapshot: LaunchRadarSnapshot | null): number {
  if (!snapshot?.configured) return 0;
  const projects = snapshot.projects.filter(
    (p) => !p.quarantined && (p.openGates > 0 || p.openPrs.some(isRedCi)),
  ).length;
  return projects + (snapshot.backpressure.throttled ? 1 : 0);
}

function normalizePath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  // Drive-letter and UNC paths are case-insensitive.
  return /^([a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

export type RadarTierId = 'p1' | 'p2-p4' | 'force-internal' | 'low-burn';

export interface RadarProjectTier {
  id: RadarTierId;
  label: string;
  projects: RadarProject[];
  openGates: number;
  redCiCount: number;
  burnUsd: number;
  burnTokens: number;
}

const TIER_META: readonly { id: RadarTierId; label: string }[] = [
  { id: 'p1', label: 'P1 · Launch & Cash Gate' },
  { id: 'p2-p4', label: 'P2–P4 & Bridge' },
  { id: 'force-internal', label: 'Force-Multiplier & Internal' },
  { id: 'low-burn', label: 'Low-Burn & Quarantined' },
];

export function tierIdForProject(
  project: Pick<RadarProject, 'pillarClass' | 'quarantined'>,
): RadarTierId {
  const cls = project.pillarClass.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (
    project.quarantined ||
    cls === 'low-burn' ||
    cls === 'paused' ||
    cls === 'archived' ||
    cls === 'retired'
  ) {
    return 'low-burn';
  }
  if (cls === 'p1' || cls.startsWith('p1-') || cls.startsWith('p1:')) return 'p1';
  if (/^p[234]($|[-:])/.test(cls) || cls === 'runway-bridge') return 'p2-p4';
  return 'force-internal';
}

/** Groups projects into canonical pillar tiers while preserving within-tier order. */
export function groupProjectsByTier(projects: RadarProject[]): RadarProjectTier[] {
  const buckets = new Map<RadarTierId, RadarProjectTier>();
  for (const project of projects) {
    const id = tierIdForProject(project);
    let tier = buckets.get(id);
    if (!tier) {
      const meta = TIER_META.find((m) => m.id === id)!;
      tier = {
        id,
        label: meta.label,
        projects: [],
        openGates: 0,
        redCiCount: 0,
        burnUsd: 0,
        burnTokens: 0,
      };
      buckets.set(id, tier);
    }
    tier.projects.push(project);
    tier.openGates += Number.isFinite(project.openGates) ? project.openGates : 0;
    tier.redCiCount += project.openPrs.filter(isRedCi).length;
    if (typeof project.burnUsd === 'number' && Number.isFinite(project.burnUsd)) {
      tier.burnUsd += project.burnUsd;
    }
    if (typeof project.burnTokens === 'number' && Number.isFinite(project.burnTokens)) {
      tier.burnTokens += project.burnTokens;
    }
  }
  return TIER_META.map((m) => buckets.get(m.id)).filter((t): t is RadarProjectTier => Boolean(t));
}

export function samePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}
