// Display helpers for the phone Task Brain, Approval Swipe Deck, and Cash Radar.
// Pure functions only: no DOM access, no storage, no network.

import type {
  ApprovalDecisionKind,
  ApprovalKind,
  Domain,
  Executor,
  KillGateCountdown,
  KillGateUrgency,
  PipelineThread,
  TaskItem,
  TaskSource,
} from './types';

export const DOMAINS: readonly Domain[] = ['life', 'ops', 'code', 'outreach'];
export const EXECUTORS: readonly Executor[] = ['human', 'ai-ready', 'ai-running', 'blocked-human'];

const DOMAIN_LABEL: Record<Domain, string> = {
  life: 'Life',
  ops: 'Ops',
  code: 'Code',
  outreach: 'Outreach',
};

const EXECUTOR_LABEL: Record<Executor, string> = {
  human: 'Human',
  'ai-ready': 'AI ready',
  'ai-running': 'AI running',
  'blocked-human': 'Needs you',
};

const APPROVAL_KIND_LABEL: Record<ApprovalKind, string> = {
  emailDraft: 'Email Draft',
  socialPost: 'Social Post',
  tier2Deploy: 'Tier-2 Deploy',
  adminPacket: 'Admin Packet',
  ledgerChoice: 'Decision',
  checkoff: 'Checkoff',
};

const SOURCE_LABEL: Record<TaskSource, string> = {
  docsHubOvernight: 'Overnight queue',
  docsHubRemote: 'Remote queue',
  docsHubDesk: 'Desk queue',
  spinoffMd: 'Spinoff brief',
  paperIntakeStaging: 'Paper intake',
  paperIntakeCheckoff: 'Paper checkoff',
  mobileIntake: 'Phone capture',
};

const PHASE_LABEL: Record<string, string> = {
  'approved-pending-execution': 'Approved · pending execution',
  'ai-running': 'AI running',
  split: 'Split',
  deferred: 'Deferred',
  rejected: 'Rejected',
  'edit-requested': 'Edits requested',
};

const DECISION_LABEL: Record<ApprovalDecisionKind, string> = {
  approve: 'Approved',
  defer: 'Deferred',
  reject: 'Rejected',
  edit: 'Edits requested',
};

const URGENCY_LABEL: Record<KillGateUrgency, string> = {
  ok: 'On track',
  soon: 'Due soon',
  due: 'Due now',
  overdue: 'Overdue',
};

// The host may add enum values before the phone bundle is updated; fall back to the raw value.
export const domainLabel = (d: Domain): string => DOMAIN_LABEL[d] ?? String(d);
export const executorLabel = (e: Executor): string => EXECUTOR_LABEL[e] ?? String(e);
export const approvalKindLabel = (k: ApprovalKind): string => APPROVAL_KIND_LABEL[k] ?? String(k);
export const sourceLabel = (s: TaskSource): string => SOURCE_LABEL[s] ?? String(s);
export const phaseLabel = (phase: string): string => PHASE_LABEL[phase] ?? phase;
export const decisionLabel = (d: ApprovalDecisionKind): string => DECISION_LABEL[d] ?? String(d);
export const urgencyLabel = (u: KillGateUrgency): string => URGENCY_LABEL[u] ?? String(u);

/** Approval kinds that leave the desk (send or deploy) and therefore need a passkey re-check. */
const EXTERNAL_APPROVAL_KINDS: readonly ApprovalKind[] = ['emailDraft', 'socialPost', 'tier2Deploy'];

export function approvalNeedsPasskey(kind: ApprovalKind | null | undefined): boolean {
  return kind != null && EXTERNAL_APPROVAL_KINDS.includes(kind);
}

/** Whole-dollar amounts render without cents (`$1,250`); others keep two decimals. */
export function formatUsd(cents: number): string {
  const digits = cents % 100 === 0 ? 0 : 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(cents / 100);
}

export function gateBadge(g: KillGateCountdown): string {
  if (g.daysRemaining == null) return '—';
  if (g.daysRemaining < 0) return `${Math.abs(g.daysRemaining)}d over`;
  return `${g.daysRemaining}d`;
}

/** Soonest deadline first; gates without a date go last. */
export function sortKillGates(gates: readonly KillGateCountdown[]): KillGateCountdown[] {
  return [...gates].sort(
    (a, b) => (a.daysRemaining ?? Number.MAX_SAFE_INTEGER) - (b.daysRemaining ?? Number.MAX_SAFE_INTEGER),
  );
}

export interface ThreadGroup {
  pillar: string;
  threads: PipelineThread[];
}

/** Group threads by pillar, preserving the ledger's first-seen order. */
export function groupThreads(threads: readonly PipelineThread[]): ThreadGroup[] {
  const groups: ThreadGroup[] = [];
  const byPillar = new Map<string, ThreadGroup>();
  for (const t of threads) {
    const key = t.pillar || 'Other';
    let group = byPillar.get(key);
    if (!group) {
      group = { pillar: key, threads: [] };
      byPillar.set(key, group);
      groups.push(group);
    }
    group.threads.push(t);
  }
  return groups;
}

function priorityRank(p: TaskItem['priority']): number {
  if (!p) return 9;
  const n = Number.parseInt(p.slice(1), 10);
  return Number.isFinite(n) ? n : 9;
}

/** Highest priority first, then the host's ordering. */
export function sortTasks(items: readonly TaskItem[]): TaskItem[] {
  return [...items].sort(
    (a, b) =>
      priorityRank(a.priority) - priorityRank(b.priority) ||
      (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER),
  );
}

export function canResume(item: TaskItem): boolean {
  const cp = item.checkpoint;
  return Boolean(cp?.conversationId) || cp?.phase === 'ai-running' || cp?.phase === 'split';
}

export const MAX_SUBTASKS = 8;
export const MAX_SUBTASK_LEN = 200;

/** Parse the Split drawer: one subtask per line, at least two. */
export function parseSubtasks(text: string): { subtasks: string[]; error: string | null } {
  const subtasks = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (subtasks.length < 2) return { subtasks, error: 'Enter at least two subtasks, one per line.' };
  if (subtasks.length > MAX_SUBTASKS) {
    return { subtasks, error: `Split into at most ${MAX_SUBTASKS} subtasks.` };
  }
  if (subtasks.some((s) => s.length > MAX_SUBTASK_LEN)) {
    return { subtasks, error: `Keep each subtask under ${MAX_SUBTASK_LEN} characters.` };
  }
  return { subtasks, error: null };
}
