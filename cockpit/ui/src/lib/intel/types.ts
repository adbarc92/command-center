// Strategy & Intel IPC contract. Mirrors `intel_view.rs` (serde camelCase).

/** Persisted under `appConfig.value.ui.intelView`. */
export interface IntelViewPrefs {
  charterPath?: string;
  scorecardsDir?: string;
  digestsDir?: string;
  driftRulesPath?: string;
  driftWatchPaths?: string[];
  triggerHeadingPattern?: string;
  weeklyFocusBudgetMinutes?: number;
  focusReserveMinutes?: number;
}

/** What a scan is given: the view's own paths, and two that Launch Radar keeps. */
export type IntelViewConfig = IntelViewPrefs & {
  pillarsPath?: string | null;
  docsHubDir?: string | null;
  /** Read every file again, whatever is cached. */
  force?: boolean;
};

export interface IntelCacheStats {
  hits: number;
  misses: number;
}

export interface IntelCharter {
  path: string;
  title: string | null;
  updated: string | null;
  freezeUntil: string | null;
  /** Whole UTC days; negative once the freeze is over. */
  freezeDaysRemaining: number | null;
  triggersHeading: string | null;
  triggersMarkdown: string | null;
  rawMarkdown: string;
}

/** `INDETERMINATE`: a rule could not be checked. It is never to be shown as clean. */
export type DriftStatus = 'CLEAN' | 'DRIFT' | 'INDETERMINATE';

export interface DriftCheckResult {
  id: string;
  description: string | null;
  status: DriftStatus;
  targetPath: string | null;
  message: string;
}

export interface DriftSummary {
  status: DriftStatus;
  totalRules: number;
  cleanCount: number;
  driftCount: number;
  indeterminateCount: number;
  results: DriftCheckResult[];
}

export interface IntelCard {
  schema: string;
  id: string;
  title: string;
  updated: string | null;
  stage: string | null;
  verdict: string;
  grade: string | null;
  domain: string | null;
  scores: Record<string, number>;
  /** Any JSON, as the card has it. */
  metrics: Record<string, unknown>;
  summary: string | null;
  dissent: string | null;
  nextGate: string | null;
  /** As the card states it. Never read. */
  sourcePath: string | null;
  cardPath: string;
  mtimeMs: number;
  stale: boolean;
}

export interface FunnelHealthSummary {
  totalCards: number;
  goCount: number;
  watchCount: number;
  killCount: number;
  stageCounts: Record<string, number>;
  vaultFedCount: number;
  loggedMinutesTotal: number;
  activeLoggedMinutes: number;
  budgetMinutes: number;
  reserveMinutes: number;
  budgetWarning: boolean;
  budgetExceeded: boolean;
}

export interface IntelDigest {
  filename: string;
  path: string;
  dateLabel: string | null;
  mtimeMs: number;
  ageHours: number;
  stale: boolean;
  /** Untrusted: rendered only through `renderMarkdown`. */
  markdown: string;
}

export interface IntelViewSnapshot {
  configured: boolean;
  generatedAtMs: number;
  elapsedMs: number;
  cacheStats: IntelCacheStats;
  charter: IntelCharter | null;
  drift: DriftSummary | null;
  /** Most recently updated first. */
  cards: IntelCard[];
  /** Local scans return null for no cards. Older snapshots may omit this field. */
  funnelSummary?: FunnelHealthSummary | null;
  /** Newest first. */
  digests: IntelDigest[];
  warnings: string[];
}

export interface IntelViewApi {
  /** Local files only. Never touches the network or a model. */
  scan(config: IntelViewConfig): Promise<IntelViewSnapshot>;
}
