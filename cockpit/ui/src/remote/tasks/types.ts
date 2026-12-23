// Narrow Task Brain types for the Remote Control phone PWA (Slice 3: mobile executive cockpit).
// Field names mirror the host's camelCase serde wire format. The phone only ever receives the
// host's `for_remote()` projection: secrets stay off the phone.
// Security invariant: this module imports nothing from desk-only packages.

export type Domain = 'life' | 'ops' | 'code' | 'outreach';
export type Executor = 'human' | 'ai-ready' | 'ai-running' | 'blocked-human';
export type PrivacyTier = 'L0' | 'L0Secret' | 'L0Personal' | 'L1' | 'L2';
export type ApprovalKind =
  | 'emailDraft'
  | 'socialPost'
  | 'tier2Deploy'
  | 'adminPacket'
  | 'ledgerChoice'
  | 'checkoff';
export type TaskPriority = 'P0' | 'P1' | 'P2' | 'P3';

export type TaskSource =
  | 'docsHubOvernight'
  | 'docsHubRemote'
  | 'docsHubDesk'
  | 'spinoffMd'
  | 'paperIntakeStaging'
  | 'paperIntakeCheckoff'
  | 'mobileIntake';

export interface ContextBundle {
  sourcePath?: string | null;
  repo?: string | null;
  branch?: string | null;
  pillar?: string | null;
  block?: string | null;
  gates: string[];
  estMin?: number | null;
  summary?: string | null;
  notes?: string | null;
  goal?: string | null;
  doneWhen?: string | null;
  options?: Record<string, string> | null;
  defaultChoice?: string | null;
  parentId?: string | null;
  /** True when the host trimmed sensitive context before sending it to the phone. */
  redacted: boolean;
}

export interface CheckpointState {
  /** e.g. `approved-pending-execution`, `deferred`, `rejected`, `ai-running`, `split`. */
  phase: string;
  humanApproved: boolean;
  decision?: string | null;
  conversationId?: string | null;
  workerJobId?: string | null;
  childIds?: string[] | null;
  updatedAtMs?: number | null;
}

export interface ConstellationSnapshot {
  online: boolean;
  efforts: { id: string; title: string; status: string; starving: boolean; active_ai: boolean }[];
  starving_count: number;
  active_ai_count: number;
}

export interface TaskItem {
  mention_count?: number;
  ai_prep?: string | null;
  id: string;
  title: string;
  domain: Domain;
  executor: Executor;
  privacyTier: PrivacyTier;
  status: string;
  priority?: TaskPriority | null;
  order?: number | null;
  repo?: string | null;
  source: TaskSource;
  contextBundle: ContextBundle;
  checkpoint: CheckpointState | null;
  updatedAtMs?: number | null;
  approvalKind: ApprovalKind | null;
}

export interface TaskBrainStats {
  total: number;
  aiReady: number;
  human: number;
  blockedHuman: number;
  aiRunning?: number;
  approvalsPending: number;
  /** Count of secret items kept on the desk (titles are never sent to the phone). */
  l0RedactedCount: number;
}

// ── Cash & Conversion Radar ────────────────────────────────────────────────────

export interface RevenueApp {
  name: string;
  mrrCents: number;
  activeSubs?: number | null;
  updatedAtMs?: number | null;
}

export interface RevenueTelemetry {
  configured: boolean;
  mrrCents: number | null;
  stripeLast30dCents: number | null;
  source?: string | null;
  stale: boolean;
  apps: RevenueApp[];
}

export interface PipelineThread {
  pillar: string;
  target: string;
  contact?: string | null;
  stage: string;
  sentDate?: string | null;
  followUpDate?: string | null;
  daysWaiting?: number | null;
  optedOut: boolean;
}

export type KillGateUrgency = 'ok' | 'soon' | 'due' | 'overdue';

export interface KillGateCountdown {
  label: string;
  targetDate: string;
  daysRemaining: number | null;
  urgency: KillGateUrgency;
  pillar?: string | null;
}

export interface PipelineCounts {
  activeSent: number;
  awaitingReply: number;
  optedOut: number;
  queuedBatch: number;
  followUpsDueNow: number;
  draftsReady: number;
}

export interface CashRadarSnapshot {
  targetSummary: string | null;
  lastUpdated: string | null;
  threads: PipelineThread[];
  counts: PipelineCounts;
  killGates: KillGateCountdown[];
  revenue: RevenueTelemetry;
}

// ── Snapshot & actions ─────────────────────────────────────────────────────────

export interface TaskBrainSnapshot {
  generatedAtMs: number;
  items: TaskItem[];
  approvals: TaskItem[];
  radar: CashRadarSnapshot;
  stats: TaskBrainStats;
  warnings: string[];
}

export type ApprovalDecision =
  | { decision: 'approve' | 'defer' | 'reject'; note?: string }
  | { decision: 'edit'; note: string };

export type ApprovalDecisionKind = ApprovalDecision['decision'];

export interface ApprovalReceipt {
  taskId: string;
  decision: ApprovalDecisionKind;
  /** e.g. `approved-pending-execution`: approval stages execution only, nothing is sent. */
  phase: string;
  humanApproved: boolean;
  externalSendPerformed: boolean;
  updatedAtMs: number;
}

export type IntakeKind = 'note' | 'voice' | 'task' | 'life';
export type IntakeTargetQueue = 'auto' | 'life' | 'ai';

export interface IntakeSubmission {
  text: string;
  title?: string | null;
  kind: IntakeKind;
  /** `null` lets the desk classify the domain. */
  domain?: Domain | null;
  targetQueue: IntakeTargetQueue;
}

export interface IntakeReceipt {
  id: string;
  tier: PrivacyTier;
  blocked: boolean;
  queue: string;
  reasons: string[];
}

export interface AiLaunchResult {
  backend: string;
  conversationId: string | null;
  workerJobId: string | null;
  summary: string;
}

// ── Phone-only UI state (never sent on the wire) ───────────────────────────────

export interface TaskLaunchNotice {
  taskId: string;
  title: string;
  action: 'port' | 'resume';
  result: AiLaunchResult;
}
