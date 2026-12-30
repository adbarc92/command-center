// Launch Radar IPC contract. Mirrors `launch_radar.rs` (serde camelCase).

export type OperatingRegime = 'runway' | 'sovereign';

export interface RadarCacheStats {
  hits: number;
  misses: number;
  gitSkipped: number;
  gitRan: number;
}

export interface BackpressureStatus {
  maxOpenDeskP1: number;
  openDeskP1: number;
  throttled: boolean;
  quarantinedRepos: number;
  quarantinedItems: number;
}

export interface RadarPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  checksState: string;
  headRefName?: string | null;
}

export interface RadarBlocker {
  kind: string;
  id: string | null;
  title: string;
  sourcePath: string | null;
}

export interface RadarProject {
  burnTokens?: number;
  burnUsd?: number;
  burnRuns?: number;
  repoKey: string;
  name: string;
  path: string;
  exists: boolean;
  pillarClass: string;
  weight: number;
  program: string | null;
  freeze: string | null;
  quarantined: boolean;
  launchReadinessPct: number | null;
  doneNodes: number;
  totalNodes: number;
  doingNodes: number;
  readyNodes: number;
  openGates: number;
  distanceToLaunch: number;
  branch: string | null;
  ahead: number;
  behind: number;
  dirtyCount: number;
  untrackedCount: number;
  stagedCount: number;
  gitError: string | null;
  openPrs: RadarPr[];
  prError: string | null;
  openDeskCount: number;
  openRemoteCount: number;
  openOvernightCount: number;
  nextBlocker: RadarBlocker;
  leverageScore: number;
}

export interface RadarQueueItem {
  id: string;
  source: string;
  title: string;
  repoKey: string | null;
  folder: string | null;
  pillarClass: string;
  weight: number;
  status: string;
  kind: string;
  gates: string[];
  estMin: number | null;
  priority: string | null;
  quarantined: boolean;
  leverageScore: number;
  sourcePath: string | null;
  url: string | null;
  summary: string | null;
}

export interface LaunchRadarSnapshot {
  regime?: OperatingRegime;
  totalBurnTokens?: number;
  totalBurnUsd?: number;
  configured: boolean;
  pillarsPath: string | null;
  docsHubDir: string | null;
  generatedAtMs: number;
  elapsedMs: number;
  cacheStats: RadarCacheStats;
  weights: Record<string, number>;
  backpressure: BackpressureStatus;
  prCacheUpdatedAtMs: number | null;
  projects: RadarProject[];
  queue: RadarQueueItem[];
  warnings: string[];
}

/** Persisted under `appConfig.value.ui.launchRadar`. */
export interface LaunchRadarPrefs {
  regime?: OperatingRegime;
  pillarsPath?: string;
  docsHubDir?: string;
  hideQuarantined?: boolean;
}

export interface RadarPaths {
  regime?: OperatingRegime;
  pillarsPath: string | null;
  docsHubDir: string | null;
}

export interface LaunchRadarApi {
  /** Local files + git only. Never touches the network. */
  scan(paths: RadarPaths, force: boolean): Promise<LaunchRadarSnapshot>;
  /** Explicit opt-in: the only call that may reach the network. */
  refreshPrs(paths: RadarPaths): Promise<LaunchRadarSnapshot>;
}

/** Shape accepted by `workbench.spinoff`. */
export interface RadarSpinoffPayload {
  folder: string;
  repo: string;
  goal: string;
  body: string;
}
