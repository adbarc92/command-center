// Daily Brief (O24 — Work-Day Start Summary) wire contracts.
// Mirrors `cockpit/ui/src-tauri/src/daily_brief.rs`.

export type WindowPreset = 'since_last' | '24h' | '48h' | '7d';

export interface DailyBriefLocal {
  generatedAtMs: number;
  windowStartMs: number;
  lastViewedMs: number | null;
  overnightRuns: OvernightRunSummary[];
  projects: ProjectStatusSummary[];
  spinoffs: SpinoffDecisionCard[];
  learningPulse?: LearningPulse | null;
  widgetFeeds?: WidgetFeedCard[];
}

/** A `vantage.widget.v1` card left by a program outside Vantage: all of its text is untrusted. */
export interface WidgetFeedCard {
  schema: 'vantage.widget.v1' | string;
  id: string;
  source: string;
  title: string;
  generatedAtMs: number;
  staleAfterSec: number;
  stale: boolean;
  status: string;
  summary: string | null;
  primary: WidgetFeedPrimary | null;
  metrics: WidgetFeedMetric[];
  items: WidgetFeedItem[];
  sourceFile: string;
}

export interface WidgetFeedPrimary {
  label: string | null;
  title: string;
  detail: string | null;
}

export interface WidgetFeedMetric {
  label: string;
  value: string;
}

export interface WidgetFeedItem {
  title: string;
  tag: string | null;
  detail: string | null;
}

export interface LearningPulse {
  regime: 'runway' | 'sovereign' | string;
  regimeLabel: string;
  weeklyRepsDone: number;
  weeklyRunGoal: number;
  weeklyBudgetMinutes: number | null;
  slots: LearningPulseSlot[];
  sourceDir: string;
}

export interface LearningPulseSlot {
  slotId: string;
  label: string;
  bundleId: string;
  role: string;
  nextRep: string | null;
}

export interface OvernightRunSummary {
  runId: string;
  startedAtMs: number;
  finishedAtMs: number | null;
  usagePct: number | null;
  budgetPct: number | null;
  source: 'json' | 'markdown' | string;
  lanes: OvernightLane[];
}

export interface OvernightLane {
  laneId: string;
  repo: string;
  folder: string | null;
  branch: string | null;
  pr: number | null;
  prUrl: string | null;
  outcome: 'completed' | 'parked' | 'failed' | string;
  summary: string;
  checks: string | null;
  blocker: string | null;
  briefFile: string | null;
  provisionalDecisions: ProvisionalDecision[];
}

export interface ProvisionalDecision {
  id: string;
  runId: string;
  repo: string;
  folder: string | null;
  pr: number | null;
  summary: string;
  rationale: string | null;
  category: string | null;
  undo: string | null;
  acknowledged: boolean;
}

export interface ProjectStatusSummary {
  repoKey: string;
  name: string;
  folder: string;
  branch: string | null;
  commits: CommitSummary[];
  workGraph: WorkGraphSummary | null;
  openSpinoffCount: number;
  active: boolean;
}

export interface CommitSummary {
  hash: string;
  subject: string;
  timestampMs: number;
}

export interface WorkGraphSummary {
  readyCount: number;
  doingCount: number;
  openGateCount: number;
  topReady: ReadyNodeSummary[];
}

export interface ReadyNodeSummary {
  id: string;
  title: string;
}

export interface SpinoffDecisionCard {
  handoffId: string;
  folder: string;
  file: string;
  repo: string;
  branch: string | null;
  goal: string;
  status: 'open' | 'active' | string;
  claimedBy: string | null;
  kind: string | null;
  queue: string | null;
  updated: string | null;
  mtimeMs: number;
  questions: DecisionQuestion[];
  unansweredCount: number;
}

export interface DecisionQuestion {
  id: string;
  label: string;
  prompt: string;
  recommended: string | null;
  recordedAnswer: string | null;
}

export interface DailyBriefRemote {
  status: 'ok' | 'gh_unavailable' | 'partial' | string;
  repos: RemoteRepoStatus[];
}

export interface RemoteRepoStatus {
  repoKey: string;
  folder: string;
  prs: RemotePrSummary[];
  error: string | null;
}

export interface RemotePrSummary {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  checksState: 'passing' | 'failing' | 'pending' | 'unknown' | string;
}

export interface DecisionAnswerInput {
  label: string;
  prompt?: string | null;
  answer: string;
}

export interface RecordDecisionsRequest {
  folder: string;
  file: string;
  answers: DecisionAnswerInput[];
  expectedMtimeMs?: number | null;
}

export interface RecordDecisionsResult {
  updated: string;
  recordedCount: number;
  unansweredCount: number;
  mtimeMs?: number;
}

export interface DailyBriefApi {
  local(projectFolders: string[], handoffFolders: string[], sinceMs: number | null): Promise<DailyBriefLocal>;
  remote(projectFolders: string[]): Promise<DailyBriefRemote>;
  recordDecisions(req: RecordDecisionsRequest): Promise<RecordDecisionsResult>;
  ackProvisional(runId: string, decisionId: string): Promise<void>;
  markViewed(viewedAtMs: number): Promise<void>;
}
