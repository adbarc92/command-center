// Node-backed Tauri v2 IPC harness for Playwright E2E tests.
// Runs the exact compiled production bundle (`dist/`) with `inTauri() === true` and survives
// `page.reload()` just like the real Rust backend.

import { test as base, expect, type Page } from '@playwright/test';
import {
  defaultGit,
  defaultHandoffs,
  defaultSeedConfig,
  defaultSeedSessions,
  defaultWorkGraph,
  PROJECT_ALPHA,
  PROJECT_BETA,
  PROJECT_SCRATCH,
  type SeedLive,
  type SeedSession,
  type SeedTranscriptEntry,
} from './fixtures';
import { changedFiles, fileDiff, restored, treeId, worktreeChanges, type Checkpoint, type GitRepo, type Tree } from './git';

export interface RecordedCall {
  cmd: string;
  args: Record<string, unknown>;
}

export interface ChatState {
  channelId: string;
  sessionId: string;
  cwd: string;
  profileId: string;
  source: string;
  status: 'idle' | 'running' | 'waiting';
  mode: string;
  model: string | null;
  seq: number;
  pending: Array<Record<string, unknown>>;
  unread: Array<{ uuid: string; text: string; delivery: string; sentAtMs: number }>;
  requeued: string[];
  activeSubagents: number;
}

export interface PtyState {
  ptyId: string;
  program: string;
  cwd: string;
  sessionId: string | null;
  profileId: string | null;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode: number | null;
  chunks: string[];
  offset: number;
}

export interface BackendState {
  config: ReturnType<typeof defaultSeedConfig>;
  sessions: SeedSession[];
  live: SeedLive[];
  transcripts: Record<string, SeedTranscriptEntry[]>;
  agents: Record<string, Array<Record<string, unknown>>>;
  metrics: Record<string, Record<string, unknown>>;
  workGraphs: Record<string, unknown>;
  /** Repositories by folder. Any other folder is in none. */
  git: Record<string, GitRepo>;
  /** The checkpoints of the turns that count, oldest first, by session id (Slice V-B). */
  gitCheckpoints: Record<string, Checkpoint[]>;
  /** The turn whose checkpoint a revert last put the worktree back to, by session id. */
  gitRevertedTo: Record<string, number>;
  handoffs: Array<Record<string, unknown>>;
  handoffBodies: Record<string, string>;
  hooksHealth: { settingsPath: string; checkedHooks: number; issues: Array<Record<string, string>> };
  externalSources: Array<Record<string, unknown>>;
  externalFeeds: Array<Record<string, unknown>>;
  /** What `plan_usage_read` answers while the saved setting is on (C7b). Made-up figures. */
  planUsage: Record<string, unknown>;
  discoveredFolders: string[];
  discoveredProviders: Array<Record<string, unknown>>;
  providerModels: Record<string, Array<Record<string, unknown>>>;
  savedKeys: Record<string, boolean>;
  /** The benchmark runner (O8b): what the operator answers in the system dialog, the one unused confirmation, and the runs. */
  benchmark: {
    operatorConfirms: boolean;
    confirmation: { id: string; plan: string } | null;
    runs: Array<Record<string, unknown>>;
  };
  /** Fenced worker quota probe response (`worker_quota`, O15a). */
  workerQuota: {
    ok: boolean;
    fiveHour: { utilization: number | null; resetsAt: number | null; status: string | null } | null;
    sevenDay: { utilization: number | null; resetsAt: number | null; status: string | null } | null;
    maxUtilization: number | null;
    rejected: boolean;
    pacing: 'burn' | 'pace' | 'stop' | 'unknown';
    exitCode: number;
    wallS: number;
    stderrTail: string;
  };
  /** Per-call override results merged into `worker_dispatch` reports in FIFO order (O15a). */
  workerDispatchQueue: Array<Record<string, unknown>>;
  /** Daily Brief (O24) mock state. */
  dailyBrief: {
    lastViewedMs: number | null;
    overnightRuns: Array<Record<string, unknown>>;
    projects: Array<Record<string, unknown>>;
    spinoffs: Array<Record<string, unknown>>;
    remote: { status: string; repos: Array<Record<string, unknown>> };
  };
  /** Zero-token Launch Radar mock state. */
  launchRadar: {
    snapshot: Record<string, unknown>;
    refreshedSnapshot?: Record<string, unknown>;
  };
  chats: Record<string, ChatState>;
  ptys: Record<string, PtyState>;
  windowShown: boolean;
  pickFolderQueue: Array<string | null>;
  answerOutcome: 'ok' | 'stale';
  failNext: Record<string, string>;
  unhandledCommands: string[];
  calls: RecordedCall[];
}

export function createInitialBackendState(now = Date.now()): BackendState {
  const { sessions, live, transcripts } = defaultSeedSessions(now);
  const { repos, checkpoints } = defaultGit();
  const nowSec = Math.floor(now / 1000);
  return {
    config: defaultSeedConfig(),
    sessions,
    live,
    transcripts,
    agents: {},
    metrics: {
      'sess-past-alpha': {
        models: [
          {
            model: 'claude-opus-4-6',
            requests: 4,
            inputTokens: 1200,
            cacheWriteTokens: 18_000,
            cacheReadTokens: 40_000,
            outputTokens: 2100,
          },
        ],
        totalCostUsd: 0.31,
      },
    },
    workGraphs: {
      [PROJECT_ALPHA]: defaultWorkGraph(),
      [PROJECT_BETA]: null,
      [PROJECT_SCRATCH]: null,
    },
    git: repos,
    gitCheckpoints: checkpoints,
    gitRevertedTo: {},
    handoffs: defaultHandoffs(now),
    handoffBodies: {
      'docs/handoffs/e2e-handoff.md':
        '---\nstatus: open\ngoal: Finish token refresh hardening\nbranch: fix/token-race\n---\n\n# Handoff — Token Refresh\n\nComplete the backoff unit tests and run `cargo test`.\n',
    },
    hooksHealth: {
      settingsPath: '~/.claude/settings.json',
      checkedHooks: 3,
      issues: [],
    },
    externalSources: [],
    externalFeeds: [],
    planUsage: {
      state: 'windows',
      readAtMs: now,
      windows: [
        { kind: 'fiveHour', label: null, utilization: 42, utilizationPrecise: 41.6, resetsAtMs: now + 2 * 3600_000 },
        { kind: 'sevenDay', label: null, utilization: 61, utilizationPrecise: null, resetsAtMs: now + 3 * 86_400_000 },
      ],
    },
    discoveredFolders: ['/work/discovered-gamma'],
    discoveredProviders: [
      {
        id: 'claude',
        label: 'Claude Code',
        program: 'claude',
        source: 'claude-code',
        available: true,
        resolvedPath: '/usr/local/bin/claude',
        supportsChat: true,
        defaultModel: 'claude-sonnet-4-6',
      },
      {
        id: 'antigravity',
        label: 'Antigravity (Neon)',
        program: 'agy',
        source: 'antigravity',
        available: true,
        resolvedPath: '/usr/local/bin/agy',
        supportsChat: true,
        defaultModel: 'gemini-4-neon-high',
      },
    ],
    providerModels: {
      'claude-code': [
        { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Deep reasoning' },
        { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: 'Balanced' },
        { value: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', description: 'Fast' },
      ],
      antigravity: [
        { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', description: 'Max reasoning' },
        { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: 'Default Neon' },
        { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', description: 'Fast coding' },
      ],
    },
    savedKeys: {},
    benchmark: { operatorConfirms: true, confirmation: null, runs: [] },
    workerQuota: {
      ok: true,
      fiveHour: { utilization: 0.22, resetsAt: nowSec + 10800, status: 'allowed' },
      sevenDay: { utilization: 0.35, resetsAt: nowSec + 345600, status: 'allowed' },
      maxUtilization: 0.35,
      rejected: false,
      pacing: 'burn',
      exitCode: 0,
      wallS: 0.2,
      stderrTail: '',
    },
    workerDispatchQueue: [],
    launchRadar: {
      snapshot: {
        configured: true,
        pillarsPath: '/work/pillars.json',
        docsHubDir: '/work/docs-hub',
        generatedAtMs: now,
        elapsedMs: 12,
        cacheStats: { hits: 8, misses: 1, gitSkipped: 2, gitRan: 0 },
        weights: { P1: 45, P2: 25, 'low-burn': 3 },
        backpressure: {
          maxOpenDeskP1: 10,
          openDeskP1: 12,
          throttled: true,
          quarantinedRepos: 1,
          quarantinedItems: 1,
        },
        prCacheUpdatedAtMs: now - 600_000,
        projects: [
          {
            repoKey: 'acme/alpha',
            name: 'alpha',
            path: PROJECT_ALPHA,
            exists: true,
            pillarClass: 'P1',
            weight: 45,
            program: 'core',
            freeze: null,
            quarantined: false,
            launchReadinessPct: 75,
            doneNodes: 9,
            totalNodes: 12,
            doingNodes: 1,
            readyNodes: 2,
            openGates: 1,
            distanceToLaunch: 5,
            branch: 'main',
            ahead: 1,
            behind: 0,
            dirtyCount: 2,
            untrackedCount: 1,
            stagedCount: 0,
            gitError: null,
            openPrs: [
              { number: 42, title: 'Fix billing retry', url: 'https://github.com/acme/alpha/pull/42', isDraft: false, checksState: 'failing', headRefName: 'fix/retry' },
            ],
            prError: null,
            openDeskCount: 1,
            openRemoteCount: 0,
            openOvernightCount: 0,
            nextBlocker: { kind: 'pr-ci', id: '#42', title: 'Fix billing retry', sourcePath: null },
            leverageScore: 100.5,
          },
          {
            repoKey: 'acme/beta',
            name: 'beta',
            path: PROJECT_BETA,
            exists: true,
            pillarClass: 'low-burn',
            weight: 3,
            program: 'sandbox',
            freeze: null,
            quarantined: true,
            launchReadinessPct: 20,
            doneNodes: 1,
            totalNodes: 5,
            doingNodes: 0,
            readyNodes: 1,
            openGates: 0,
            distanceToLaunch: 4,
            branch: 'main',
            ahead: 0,
            behind: 0,
            dirtyCount: 0,
            untrackedCount: 0,
            stagedCount: 0,
            gitError: null,
            openPrs: [],
            prError: null,
            openDeskCount: 0,
            openRemoteCount: 0,
            openOvernightCount: 0,
            nextBlocker: { kind: 'work-node', id: 'B1', title: 'Polish demo', sourcePath: 'docs/work-graph.json' },
            leverageScore: 13.0,
          },
        ],
        queue: [
          {
            id: 'desk-alpha-launch',
            source: 'desk',
            title: 'Verify live checkout webhook',
            repoKey: 'acme/alpha',
            folder: PROJECT_ALPHA,
            pillarClass: 'P1',
            weight: 45,
            status: 'open',
            kind: 'desk',
            gates: ['tier2-owner'],
            estMin: 15,
            priority: 'P1',
            quarantined: false,
            leverageScore: 65,
            sourcePath: 'desk/desk-alpha-launch.json',
            url: null,
            summary: 'Check live webhook signature validation',
          },
          {
            id: 'desk-beta-post10k',
            source: 'desk',
            title: 'Add theme picker',
            repoKey: 'acme/beta',
            folder: PROJECT_BETA,
            pillarClass: 'low-burn',
            weight: 3,
            status: 'open',
            kind: 'desk',
            gates: [],
            estMin: 30,
            priority: 'P3',
            quarantined: true,
            leverageScore: 13,
            sourcePath: 'desk/desk-beta-post10k.json',
            url: null,
            summary: 'Deferred behind POST-10K',
          },
        ],
        warnings: [],
      },
    },
    dailyBrief: {
      lastViewedMs: now - 12 * 3600_000,
      overnightRuns: [
        {
          runId: 'run-2026-12-12-01',
          startedAtMs: now - 6 * 3600_000,
          finishedAtMs: now - 4 * 3600_000,
          usagePct: 6.4,
          budgetPct: 11.4,
          source: 'json',
          lanes: [
            {
              laneId: 'lane-alpha',
              repo: 'acme/alpha',
              folder: PROJECT_ALPHA,
              branch: 'feat/watcher-debounce',
              pr: 205,
              prUrl: 'https://github.com/acme/alpha/pull/205',
              outcome: 'completed',
              summary: 'Tightened file-watcher debounce and added unit tests',
              checks: 'CI ✓ · S1 ✓ · S2 ✓',
              blocker: null,
              briefFile: null,
              provisionalDecisions: [
                {
                  id: 'prov-001',
                  runId: 'run-2026-12-12-01',
                  repo: 'acme/alpha',
                  folder: PROJECT_ALPHA,
                  pr: 205,
                  summary: 'Placed debounce toggle under Sessions tab',
                  rationale: 'Matches Notification & Guard controls; 1-line move if undesired',
                  category: 'ux',
                  undo: 'cheap',
                  acknowledged: false,
                },
              ],
            },
            {
              laneId: 'lane-retry',
              repo: 'acme/alpha',
              folder: PROJECT_ALPHA,
              branch: 'feat/api-retry',
              pr: null,
              prUrl: null,
              outcome: 'parked',
              summary: 'Retry policy needs API key budget ruling',
              checks: null,
              blocker: 'Waiting on owner decision for paid API retries',
              briefFile: 'docs/handoffs/e2e-handoff.md',
              provisionalDecisions: [],
            },
          ],
        },
      ],
      projects: [
        {
          repoKey: 'acme/alpha',
          name: 'alpha',
          folder: PROJECT_ALPHA,
          branch: 'main',
          commits: [{ hash: 'a1b2c3d', subject: 'feat: native spinoff registry', timestampMs: now - 3 * 3600_000 }],
          workGraph: {
            readyCount: 1,
            doingCount: 0,
            openGateCount: 1,
            topReady: [{ id: 'O24', title: 'Work-Day Start Summary viewer' }],
          },
          openSpinoffCount: 1,
          active: true,
        },
        {
          repoKey: 'acme/beta',
          name: 'beta',
          folder: PROJECT_BETA,
          branch: 'main',
          commits: [],
          workGraph: { readyCount: 2, doingCount: 0, openGateCount: 0, topReady: [] },
          openSpinoffCount: 0,
          active: false,
        },
      ],
      spinoffs: [
        {
          handoffId: 'alpha-repo:e2e-handoff.md',
          folder: PROJECT_ALPHA,
          file: 'docs/handoffs/e2e-handoff.md',
          repo: 'acme/alpha',
          branch: 'fix/token-race',
          goal: 'Finish token refresh hardening',
          status: 'open',
          claimedBy: null,
          kind: 'spinoff',
          queue: 'overnight',
          updated: '2026-12-12',
          mtimeMs: now - 2 * 3600_000,
          questions: [
            {
              id: 'q1',
              label: 'Retry cap',
              prompt: 'Max backoff retries before parking?',
              recommended: '3 retries',
              recordedAnswer: null,
            },
          ],
          unansweredCount: 1,
        },
      ],
      remote: {
        status: 'ok',
        repos: [
          {
            repoKey: 'acme/alpha',
            folder: PROJECT_ALPHA,
            prs: [
              {
                number: 205,
                title: 'feat: watcher debounce',
                url: 'https://github.com/acme/alpha/pull/205',
                isDraft: false,
                checksState: 'failing',
              },
            ],
            error: null,
          },
        ],
      },
    },
    chats: {},
    ptys: {},
    windowShown: true,
    pickFolderQueue: [],
    answerOutcome: 'ok',
    failNext: {},
    unhandledCommands: [],
    calls: [],
  };
}

/** `DiffScope` as it comes over the wire (src/lib/sessions/types.ts). */
interface DiffScope {
  kind?: string;
  sessionId?: string;
  turn?: number;
  trees?: string[];
}

const NOT_A_REPO = "This folder isn't in a git repository.";

function norm(p: unknown): string {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
}

export class VantageHarness {
  readonly state: BackendState;
  readonly page: Page;
  private pageErrors: string[] = [];
  private consoleErrors: string[] = [];
  private allowConsoleErrors = false;
  /** The trees that base comparisons were made of, by id: a file is then read from the same two. */
  private pinned = new Map<string, Tree>();

  constructor(page: Page, state: BackendState) {
    this.page = page;
    this.state = state;
  }

  allowErrors() {
    this.allowConsoleErrors = true;
  }

  async install() {
    this.page.on('pageerror', (err) => this.pageErrors.push(String(err)));
    this.page.on('console', (msg) => {
      if (msg.type() === 'error') this.consoleErrors.push(msg.text());
    });

    await this.page.exposeFunction('__vantageBackendInvoke', async (cmd: string, args: Record<string, unknown> = {}) => {
      return this.handleInvoke(cmd, args);
    });

    await this.page.addInitScript(() => {
      let nextCbId = 1;
      const callbacks = new Map<number, { fn: (val: unknown) => void; once: boolean }>();
      const listeners = new Map<string, Map<number, number>>();
      let nextEventId = 1;

      const emitEvent = (event: string, payload: unknown) => {
        const map = listeners.get(event);
        if (!map) return;
        for (const [id, cbId] of [...map.entries()]) {
          const entry = callbacks.get(cbId);
          if (!entry) continue;
          if (entry.once) {
            callbacks.delete(cbId);
            map.delete(id);
          }
          entry.fn({ event, id, payload });
        }
      };

      (window as unknown as Record<string, unknown>).__vantageEmit = emitEvent;

      (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener(event: string, eventId: number) {
          const map = listeners.get(event);
          if (!map) return;
          const cbId = map.get(eventId);
          map.delete(eventId);
          if (cbId !== undefined) callbacks.delete(cbId);
        },
      };

      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: 'main', windowLabel: 'main' },
        },
        transformCallback(callback: (val: unknown) => void, once = false) {
          const id = nextCbId++;
          callbacks.set(id, { fn: callback, once });
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        convertFileSrc(filePath: string) {
          return filePath;
        },
        async invoke(cmd: string, args: Record<string, unknown> = {}) {
          if (cmd === 'plugin:event|listen') {
            const ev = String(args.event ?? '');
            const cbId = Number(args.handler);
            const eventId = nextEventId++;
            if (!listeners.has(ev)) listeners.set(ev, new Map());
            listeners.get(ev)!.set(eventId, cbId);
            return eventId;
          }
          if (cmd === 'plugin:event|unlisten') {
            const ev = String(args.event ?? '');
            const eventId = Number(args.eventId);
            listeners.get(ev)?.delete(eventId);
            return null;
          }
          if (cmd === 'plugin:event|emit') {
            emitEvent(String(args.event ?? ''), args.payload);
            return null;
          }
          const fn = (window as unknown as Record<string, (c: string, a: Record<string, unknown>) => Promise<{ ok: boolean; value?: unknown; error?: string }>>)
            .__vantageBackendInvoke;
          const res = await fn(cmd, args ?? {});
          if (!res.ok) throw new Error(res.error ?? `Command ${cmd} failed`);
          return res.value;
        },
      };
    });
  }

  private async handleInvoke(cmd: string, args: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    this.state.calls.push({ cmd, args });

    if (cmd in this.state.failNext) {
      const msg = this.state.failNext[cmd];
      delete this.state.failNext[cmd];
      return { ok: false, error: msg };
    }

    const ok = (value: unknown = null) => ({ ok: true, value });

    switch (cmd) {
      // Tauri plugin commands
      case 'plugin:notification|is_permission_granted':
        return ok(true);
      case 'plugin:notification|request_permission':
        return ok('granted');
      case 'plugin:notification|notify':
      case 'plugin:window|request_user_attention':
      case 'plugin:window|set_focus':
      case 'plugin:window|show':
      case 'plugin:window|unminimize':
        return ok(null);
      case 'plugin:window|is_visible':
        return ok(this.state.windowShown);
      case 'plugin:window|is_minimized':
        return ok(!this.state.windowShown);

      // Config
      case 'config_get':
        return ok(structuredClone(this.state.config));
      case 'config_set': {
        this.state.config = structuredClone(args.config as BackendState['config']);
        return ok(structuredClone(this.state.config));
      }
      case 'pick_folder':
        return ok(this.state.pickFolderQueue.length ? this.state.pickFolderQueue.shift() : null);

      // Sessions & transcripts
      case 'sessions_scan':
        return ok(structuredClone(this.state.sessions));
      case 'sessions_live': {
        const liveList = [...this.state.live];
        for (const ch of Object.values(this.state.chats)) {
          if (!liveList.some((l) => l.sessionId === ch.sessionId)) {
            liveList.push({
              sessionId: ch.sessionId,
              status: ch.status === 'running' ? 'busy' : ch.status === 'waiting' ? 'waiting' : 'idle',
              statusSinceMs: Date.now(),
              cwd: ch.cwd,
              entrypoint: 'sdk-ts',
              ptyId: null,
              hostKind: 'chat',
              channelId: ch.channelId,
              source: ch.source,
            });
          }
        }
        return ok(liveList);
      }
      case 'session_transcript': {
        const id = String(args.id ?? '');
        const list = this.state.transcripts[id] ?? [];
        const max = typeof args.maxEntries === 'number' ? args.maxEntries : undefined;
        return ok(structuredClone(max !== undefined ? list.slice(-max) : list));
      }
      case 'session_agents': {
        const id = String(args.id ?? '');
        return ok(structuredClone(this.state.agents[id] ?? []));
      }
      case 'session_metrics': {
        const id = String(args.id ?? '');
        return ok(structuredClone(this.state.metrics[id] ?? { models: [], totalCostUsd: 0 }));
      }

      // Handoffs & Work Graph
      case 'handoffs_scan':
        return ok(structuredClone(this.state.handoffs));
      case 'handoff_read': {
        const file = String(args.file ?? '');
        return ok(this.state.handoffBodies[file] ?? '# Handoff\n');
      }
      case 'handoff_create': {
        const req = (args.req ?? {}) as Record<string, unknown>;
        const folder = norm(req.folder);
        const goal = String(req.goal ?? '').trim();
        const body = String(req.body ?? '');
        const slugRaw = String(req.slug ?? goal);
        const slug = slugRaw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'task';
        const file = `docs/handoffs/spinoff-${slug}.md`;
        const created = {
          id: `${folder}|spinoff-${slug}.md`,
          folder,
          file,
          status: 'open' as const,
          goal,
          session: null,
          claimedBy: null,
          repo: 'demo/vantage',
          branch: 'main',
          updated: '2026-12-11',
          mtimeMs: Date.now(),
          kind: 'spinoff',
          parentSession: typeof req.parentSession === 'string' ? req.parentSession : null,
          queue: req.queue === 'overnight' ? 'overnight' : null,
          priority:
            typeof req.priority === 'string' && /^P[0-3]$/i.test(req.priority)
              ? (req.priority.toUpperCase() as 'P0' | 'P1' | 'P2' | 'P3')
              : null,
        };
        this.state.handoffs = [created, ...this.state.handoffs];
        this.state.handoffBodies[file] = `# Spinoff — ${goal}\n\n${body || 'Spun off for separate attention.'}\n`;
        return ok(structuredClone(created));
      }
      case 'handoff_close': {
        const folder = norm(args.folder);
        const file = String(args.file ?? '');
        this.state.handoffs = this.state.handoffs.filter((h) => !(norm(h.folder) === folder && h.file === file));
        return ok(null);
      }
      case 'handoff_set_priority': {
        const folder = norm(args.folder);
        const file = String(args.file ?? '');
        const raw = args.priority;
        let priority: 'P0' | 'P1' | 'P2' | 'P3' | null = null;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          if (!/^P[0-3]$/i.test(raw.trim())) {
            return { ok: false, error: 'priority must be P0, P1, P2, or P3' };
          }
          priority = raw.trim().toUpperCase() as 'P0' | 'P1' | 'P2' | 'P3';
        }
        this.state.handoffs = this.state.handoffs.map((h) =>
          norm(h.folder) === folder && h.file === file
            ? { ...h, priority, updated: new Date().toISOString().slice(0, 10), mtimeMs: Date.now() }
            : h,
        );
        return ok(null);
      }
      case 'daily_brief_local': {
        const sinceMs = typeof args.sinceMs === 'number' ? args.sinceMs : null;
        const now = Date.now();
        return ok(
          structuredClone({
            generatedAtMs: now,
            windowStartMs: sinceMs ?? this.state.dailyBrief.lastViewedMs ?? now - 24 * 3600_000,
            lastViewedMs: this.state.dailyBrief.lastViewedMs,
            overnightRuns: this.state.dailyBrief.overnightRuns,
            projects: this.state.dailyBrief.projects,
            spinoffs: this.state.dailyBrief.spinoffs,
          }),
        );
      }
      case 'daily_brief_remote': {
        return ok(structuredClone(this.state.dailyBrief.remote));
      }
      case 'daily_brief_record_decisions': {
        const req = (args.req ?? {}) as {
          folder?: string;
          file?: string;
          answers?: Array<{ label: string; answer: string }>;
        };
        const folder = norm(req.folder);
        const file = String(req.file ?? '');
        const answers = Array.isArray(req.answers) ? req.answers : [];
        const today = new Date().toISOString().slice(0, 10);
        let unansweredCount = 0;
        this.state.dailyBrief.spinoffs = this.state.dailyBrief.spinoffs.map((card) => {
          if (norm(card.folder) !== folder || card.file !== file) return card;
          const byNorm = new Map(answers.map((a) => [a.label.trim().toLowerCase(), a.answer.trim()]));
          const qs = (card.questions as Array<Record<string, unknown>>).map((q) => {
            const matched = byNorm.get(String(q.label ?? '').trim().toLowerCase());
            return matched !== undefined ? { ...q, recordedAnswer: matched } : q;
          });
          unansweredCount = qs.filter((q) => !q.recordedAnswer).length;
          return { ...card, updated: today, questions: qs, unansweredCount };
        });
        return ok({ updated: today, recordedCount: answers.length, unansweredCount });
      }
      case 'daily_brief_ack_provisional': {
        const runId = String(args.runId ?? '');
        const decisionId = String(args.decisionId ?? '');
        this.state.dailyBrief.overnightRuns = this.state.dailyBrief.overnightRuns.map((run) => {
          if (run.runId !== runId) return run;
          const lanes = (run.lanes as Array<Record<string, unknown>>).map((lane) => ({
            ...lane,
            provisionalDecisions: (lane.provisionalDecisions as Array<Record<string, unknown>>).map((p) =>
              p.id === decisionId ? { ...p, acknowledged: true } : p,
            ),
          }));
          return { ...run, lanes };
        });
        return ok(null);
      }
      case 'daily_brief_mark_viewed': {
        const ts = typeof args.viewedAtMs === 'number' ? args.viewedAtMs : Date.now();
        this.state.dailyBrief.lastViewedMs = ts;
        return ok(null);
      }
      case 'launch_radar_scan': {
        return ok(structuredClone(this.state.launchRadar.snapshot));
      }
      case 'launch_radar_refresh_prs': {
        const snap = this.state.launchRadar.refreshedSnapshot ?? {
          ...this.state.launchRadar.snapshot,
          prCacheUpdatedAtMs: Date.now(),
        };
        this.state.launchRadar.snapshot = snap;
        return ok(structuredClone(snap));
      }
      case 'work_graph_read': {
        const folder = norm(args.folder);
        if (folder in this.state.workGraphs) {
          const val = this.state.workGraphs[folder];
          if (val instanceof Error) return { ok: false, error: val.message };
          return ok(structuredClone(val));
        }
        return ok(null);
      }

      // Git Changes & Worktrees
      case 'git_changes': {
        const folder = norm(args.folder);
        const repo = this.state.git[folder];
        const files = repo ? worktreeChanges(repo) : [];
        return ok({ repo: Boolean(repo), root: folder, branch: repo?.branch ?? null, unborn: false, more: false, files });
      }
      case 'git_diff': {
        const repo = this.state.git[norm(args.folder)];
        if (!repo) return { ok: false, error: NOT_A_REPO };
        return ok(fileDiff(repo.head, repo.worktree, String(args.path ?? '')));
      }
      // Turn checkpoints & diff scopes (Slice V-B), refusing what the backend refuses.
      case 'git_checkpoints':
        return ok((this.state.gitCheckpoints[String(args.sessionId ?? '')] ?? []).map((c) => c.turn));
      case 'git_scoped_changes':
      case 'git_scoped_diff': {
        const folder = norm(args.folder);
        const repo = this.state.git[folder];
        if (!repo) return { ok: false, error: NOT_A_REPO };
        const scope = (args.scope ?? {}) as DiffScope;
        const pair = this.compared(repo, scope);
        if (typeof pair === 'string') return { ok: false, error: pair };
        if (cmd === 'git_scoped_diff') return ok(fileDiff(...pair, String(args.path ?? '')));
        const files = changedFiles(...pair);
        const found = { repo: true, root: folder, branch: repo.branch, unborn: false, more: false, files };
        if (scope.kind !== 'base') return ok(found);
        const trees = pair.map(treeId);
        trees.forEach((id, side) => this.pinned.set(id, { ...pair[side] }));
        return ok({ ...found, trees });
      }
      case 'git_revert_checkpoint': {
        const repo = this.state.git[norm(args.folder)];
        const sessionId = String(args.sessionId ?? '');
        const saved = this.state.gitCheckpoints[sessionId] ?? [];
        const latest = saved.at(-1);
        const to = saved.slice(0, -1).find((c) => c.turn === args.turn);
        if (!repo || !to || latest?.turn !== args.latest) {
          return { ok: false, error: 'Refresh and choose an earlier checkpoint.' };
        }
        // A second revert starts where the last one left the worktree.
        const from = saved.find((c) => c.turn === this.state.gitRevertedTo[sessionId]) ?? latest!;
        try {
          repo.worktree = restored(repo.worktree, from.files, to.files);
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
        this.state.gitRevertedTo[sessionId] = to.turn;
        return ok(null);
      }
      case 'git_worktree_create': {
        const folder = norm(args.folder);
        const name = String(args.name ?? 'lane').replace(/[^a-zA-Z0-9._-]+/g, '-');
        const base = folder.split('/').pop() || 'repo';
        const parent = folder.split('/').slice(0, -1).join('/') || '/work';
        const wtPath = `${parent}/${base}-wt/${name}`;
        return ok({ path: wtPath, branch: `feat/${name}` });
      }

      // Folders & Editor & External
      case 'folders_discover':
        return ok(structuredClone(this.state.discoveredFolders));
      case 'open_in_editor':
        return ok({ path: String(args.path ?? ''), editor: 'code' });
      case 'open_external':
        return ok(null);

      // Hooks & Providers
      case 'hooks_health_check':
        return ok(structuredClone(this.state.hooksHealth));
      case 'providers_discover':
        return ok(structuredClone(this.state.discoveredProviders));
      case 'provider_models': {
        const source = String(args.provider ?? args.source ?? 'claude-code');
        return ok(structuredClone(this.state.providerModels[source] ?? []));
      }
      case 'local_endpoint_health':
        return ok({ online: false, reportsLoaded: false, models: [], detail: 'The local server could not be reached.' });
      case 'provider_key_status': {
        const key = `${args.profileId}:${args.variable}`;
        return ok({ saved: Boolean(this.state.savedKeys[key]), store: 'mock-keystore' });
      }
      case 'provider_key_set': {
        const profileId = String(args.profileId ?? '');
        const variable = String(args.variable ?? '');
        this.state.savedKeys[`${profileId}:${variable}`] = true;
        const prof = this.state.config.profiles.find((p) => p.id === profileId) as Record<string, unknown> | undefined;
        if (prof) {
          const sec = (prof.secretEnv as Record<string, string> | undefined) ?? {};
          sec[variable] = `key:${profileId}:${variable}`;
          prof.secretEnv = sec;
        }
        return ok(structuredClone(this.state.config));
      }
      case 'provider_key_delete': {
        const profileId = String(args.profileId ?? '');
        const variable = String(args.variable ?? '');
        delete this.state.savedKeys[`${profileId}:${variable}`];
        const prof = this.state.config.profiles.find((p) => p.id === profileId) as Record<string, unknown> | undefined;
        if (prof && prof.secretEnv) {
          delete (prof.secretEnv as Record<string, string>)[variable];
        }
        return ok(structuredClone(this.state.config));
      }
      case 'profile_keyed_set': {
        const incoming = args.profile as Record<string, unknown>;
        const idx = this.state.config.profiles.findIndex((p) => p.id === incoming.id);
        if (idx >= 0) this.state.config.profiles[idx] = structuredClone(incoming) as never;
        else this.state.config.profiles.push(structuredClone(incoming) as never);
        return ok(structuredClone(this.state.config));
      }

      // External sources (O5b)
      case 'external_sources_list':
        return ok(structuredClone(this.state.externalSources));
      case 'external_source_add': {
        const entry = {
          key: `ext-${this.state.externalSources.length + 1}`,
          label: 'Build Watch',
          path: '/work/feeds/build-watch.json',
          enabled: true,
          attention: true,
        };
        this.state.externalSources.push(entry);
        return ok(structuredClone(entry));
      }
      case 'external_source_set': {
        const entry = this.state.externalSources.find((s) => s.key === args.key);
        if (!entry) return { ok: false, error: 'source not found' };
        if ('enabled' in args) entry.enabled = args.enabled;
        if ('attention' in args) entry.attention = args.attention;
        if ('label' in args) entry.label = args.label;
        return ok(structuredClone(entry));
      }
      case 'external_source_remove': {
        this.state.externalSources = this.state.externalSources.filter((s) => s.key !== args.key);
        this.state.externalFeeds = this.state.externalFeeds.filter((f) => f.key !== args.key);
        return ok(null);
      }
      case 'external_sources_read':
        return ok(structuredClone(this.state.externalFeeds));

      // Authenticated approval write-back & local seal bridge (A2; provisional ADR 0017).
      case 'approvals_list_pending':
        return ok({
          cards: [],
          killSwitchLevel: 0,
          chainValid: true,
          receiptCount: 0,
        });
      case 'approvals_list_receipts':
        return ok([]);
      case 'approvals_verify_chain':
        return ok({
          valid: true,
          count: 0,
          headHash: '0'.repeat(64),
        });
      case 'approvals_decide': {
        const input = (args as { input?: Record<string, unknown> }).input ?? {};
        return ok({
          schemaVersion: 1,
          receiptId: `appr_e2e_${String(input.cardId ?? 'card')}`,
          sourceId: String(input.sourceId ?? 'fixture'),
          cardId: String(input.cardId ?? 'card'),
          decision: String(input.decision ?? 'approve'),
          note: String(input.note ?? ''),
          childIds: Array.isArray(input.childIds) ? input.childIds : [],
          actor: { kind: 'desktopOwner' },
          decidedAtMs: Date.now(),
          nonce: `e2e_${Date.now()}`,
          prevHash: '0'.repeat(64),
          payloadHash: 'a'.repeat(64),
          mac: 'b'.repeat(64),
          externalSendPerformed: false,
        });
      }
      case 'approvals_decide_batch': {
        const inputs = Array.isArray((args as { inputs?: unknown[] }).inputs)
          ? ((args as { inputs: Record<string, unknown>[] }).inputs)
          : [];
        return ok(
          inputs.map((input, i) => ({
            schemaVersion: 1,
            receiptId: `appr_e2e_${i}_${String(input.cardId ?? 'card')}`,
            sourceId: String(input.sourceId ?? 'fixture'),
            cardId: String(input.cardId ?? 'card'),
            decision: String(input.decision ?? 'approve'),
            note: String(input.note ?? ''),
            childIds: Array.isArray(input.childIds) ? input.childIds : [],
            actor: { kind: 'desktopOwner' },
            decidedAtMs: Date.now(),
            nonce: `e2e_${Date.now()}_${i}`,
            prevHash: '0'.repeat(64),
            payloadHash: 'a'.repeat(64),
            mac: 'b'.repeat(64),
            externalSendPerformed: false,
          })),
        );
      }

      // Plan usage (C7b — off by default). As the backend does, it goes by the saved setting.
      case 'plan_usage_read': {
        const saved = (this.state.config.ui as Record<string, unknown>).workbench as Record<string, unknown> | undefined;
        return ok(saved?.planUsage === true ? structuredClone(this.state.planUsage) : { state: 'off' });
      }

      // Tray & Window
      case 'tray_set_waiting':
        return ok(null);
      case 'window_is_shown':
        return ok(this.state.windowShown);

      // PTY
      case 'pty_spawn': {
        const req = (args.req ?? args) as Record<string, unknown>;
        const ptyId = String(req.ptyId ?? `pty-${Object.keys(this.state.ptys).length + 1}`);
        const pty: PtyState = {
          ptyId,
          program: String(req.program ?? 'pwsh'),
          cwd: String(req.cwd ?? PROJECT_ALPHA),
          sessionId: (req.sessionId as string | null) ?? null,
          profileId: (req.profileId as string | null) ?? null,
          cols: Number(req.cols ?? 80),
          rows: Number(req.rows ?? 24),
          alive: true,
          exitCode: null,
          chunks: [],
          offset: 0,
        };
        this.state.ptys[ptyId] = pty;
        return ok({
          ptyId: pty.ptyId,
          program: pty.program,
          args: [],
          cwd: pty.cwd,
          sessionId: pty.sessionId,
          profileId: pty.profileId,
          title: 'Terminal',
          startedAtMs: Date.now(),
          alive: pty.alive,
          exitCode: pty.exitCode,
        });
      }
      case 'pty_write': {
        const pty = this.state.ptys[String(args.ptyId ?? '')];
        if (pty && pty.alive) {
          const data = String(args.data ?? '');
          pty.chunks.push(data);
          pty.offset += data.length;
          // Echo back asynchronously so xterm renders it
          setTimeout(() => {
            void this.emitPtyData(pty.ptyId, data);
          }, 10);
        }
        return ok(null);
      }
      case 'pty_resize': {
        const pty = this.state.ptys[String(args.ptyId ?? '')];
        if (pty) {
          pty.cols = Number(args.cols ?? pty.cols);
          pty.rows = Number(args.rows ?? pty.rows);
        }
        return ok(null);
      }
      case 'pty_kill': {
        const pty = this.state.ptys[String(args.ptyId ?? '')];
        if (pty) {
          pty.alive = false;
          pty.exitCode = 0;
          setTimeout(() => {
            void this.emitPtyExit(pty.ptyId, 0);
          }, 10);
        }
        return ok(null);
      }
      case 'pty_forget': {
        delete this.state.ptys[String(args.ptyId ?? '')];
        return ok(null);
      }
      case 'pty_list':
        return ok(
          Object.values(this.state.ptys).map((p) => ({
            ptyId: p.ptyId,
            program: p.program,
            args: [],
            cwd: p.cwd,
            sessionId: p.sessionId,
            profileId: p.profileId,
            title: 'Terminal',
            startedAtMs: Date.now(),
            alive: p.alive,
            exitCode: p.exitCode,
          })),
        );
      case 'pty_snapshot': {
        const pty = this.state.ptys[String(args.ptyId ?? '')];
        const data = pty ? pty.chunks.join('') : '';
        return ok({
          dataB64: Buffer.from(data, 'utf8').toString('base64'),
          endOffset: pty?.offset ?? 0,
        });
      }

      // Chat View
      case 'chat_open': {
        const channelId = String(args.channelId ?? '');
        const sessionId = String(args.sessionId ?? '');
        const profileId = String(args.profileId ?? 'claude');
        const prof = this.state.config.profiles.find((p) => p.id === profileId);
        const source = prof?.source ?? 'claude-code';
        const mode = String(args.permissionMode ?? 'auto');
        const model = (args.model as string | null) ?? null;
        const cwd = String(args.cwd ?? PROJECT_ALPHA);
        this.state.chats[channelId] = {
          channelId,
          sessionId,
          cwd,
          profileId,
          source,
          status: 'idle',
          mode,
          model,
          seq: 0,
          pending: [],
          unread: [],
          requeued: [],
          activeSubagents: 0,
        };
        if (!this.state.sessions.some((s) => s.id === sessionId)) {
          const now = Date.now();
          this.state.sessions.push({
            id: sessionId,
            source,
            storeKey: source === 'antigravity' ? 'ag-alpha' : 'alpha-repo',
            projectDir: cwd,
            title: null,
            lastPrompt: null,
            gitBranch: 'main',
            model: model ?? (source === 'antigravity' ? 'gemini-4-neon-high' : 'claude-sonnet-4-6'),
            permissionMode: mode,
            startedAtMs: now,
            lastActivityMs: now,
            fileMtimeMs: now,
            fileSizeBytes: 0,
            lastEntry: null,
            lastStopReason: null,
            cache: null,
            contextTokens: null,
            totalCostUsd: null,
          });
        }
        return ok(null);
      }
      case 'chat_attach': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        if (!ch) return { ok: false, error: 'chat not found' };
        return ok({
          seq: ch.seq,
          sessionId: ch.sessionId,
          status: ch.status,
          mode: ch.mode,
          model: ch.model,
          pending: structuredClone(ch.pending),
          unread: structuredClone(ch.unread),
          requeued: structuredClone(ch.requeued),
          activeSubagents: ch.activeSubagents,
        });
      }
      case 'chats_list':
        return ok(
          Object.values(this.state.chats).map((ch) => ({
            channelId: ch.channelId,
            sessionId: ch.sessionId,
            cwd: ch.cwd,
            profileId: ch.profileId,
            source: ch.source,
            status: ch.status,
            mode: ch.mode,
            model: ch.model,
          })),
        );
      case 'chat_send': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        if (ch) {
          const uuid = String(args.uuid ?? '');
          const text = String(args.text ?? '');
          const delivery = String(args.delivery ?? 'steer');
          if (ch.status === 'running') {
            ch.unread.push({ uuid, text, delivery, sentAtMs: Date.now() });
          } else {
            ch.status = 'running';
          }
        }
        return ok(null);
      }
      case 'chat_cancel': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        const uuid = String(args.uuid ?? '');
        if (ch) {
          const idx = ch.unread.findIndex((u) => u.uuid === uuid);
          if (idx >= 0) {
            const [removed] = ch.unread.splice(idx, 1);
            ch.requeued.push(removed.text);
            setTimeout(() => {
              void this.emitChat(ch.channelId, {
                type: 'requeue',
                uuids: [removed.uuid],
                texts: [removed.text],
              });
            }, 10);
          }
        }
        return ok(null);
      }
      case 'chat_interrupt': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        if (ch) {
          const unread = ch.unread.splice(0);
          ch.status = 'idle';
          if (unread.length) {
            setTimeout(() => {
              void this.emitChat(ch.channelId, {
                type: 'requeue',
                uuids: unread.map((u) => u.uuid),
                texts: unread.map((u) => u.text),
              });
              void this.emitChat(ch.channelId, { type: 'status', status: 'idle', mode: ch.mode });
            }, 10);
          } else {
            setTimeout(() => {
              void this.emitChat(ch.channelId, { type: 'status', status: 'idle', mode: ch.mode });
            }, 10);
          }
        }
        return ok(null);
      }
      case 'chat_set_mode': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        if (ch) {
          ch.mode = String(args.mode ?? ch.mode);
          setTimeout(() => {
            void this.emitChat(ch.channelId, { type: 'status', status: ch.status, mode: ch.mode });
          }, 10);
        }
        return ok(null);
      }
      case 'chat_set_model': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        if (ch) ch.model = String(args.model ?? '');
        return ok(null);
      }
      case 'chat_answer': {
        const ch = this.state.chats[String(args.channelId ?? '')];
        const requestId = String(args.requestId ?? '');
        const outcome = this.state.answerOutcome;
        if (ch && outcome === 'ok') {
          ch.pending = ch.pending.filter((p) => p.requestId !== requestId);
          ch.status = 'running';
        }
        return ok(outcome);
      }
      case 'chat_query': {
        const method = String(args.method ?? '');
        if (method === 'supportedModels') {
          const ch = this.state.chats[String(args.channelId ?? '')];
          return ok(this.state.providerModels[ch?.source ?? 'claude-code'] ?? []);
        }
        if (method === 'supportedCommands') {
          return ok([
            { name: 'compact', description: 'Compact conversation history' },
            { name: 'clear', description: 'Clear conversation' },
          ]);
        }
        if (method === 'mcpServerStatus') {
          return ok([{ name: 'context7', status: 'connected' }]);
        }
        if (method === 'getContextUsage') {
          return ok({
            categories: [{ name: 'System', tokens: 12000 }],
            totalTokens: 32000,
            maxTokens: 200000,
            percentage: 16,
            model: 'claude-sonnet-4-6',
          });
        }
        return ok([]);
      }
      case 'chat_close': {
        delete this.state.chats[String(args.channelId ?? '')];
        return ok(null);
      }

      // Benchmark runner (O8b): nothing starts without the operator's confirmation for that plan.
      case 'benchmark_plan': {
        const profileId = String(args.profileId ?? '');
        const prof = this.state.config.profiles.find((p) => p.id === profileId);
        if (!prof) return { ok: false, error: 'That launch profile no longer exists.' };
        return ok({
          profileId,
          profileLabel: prof.label,
          program: '/usr/local/bin/claude',
          model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null,
          keyed: false,
          sendsTo: "the provider's own address (no base URL set)",
          suite: 'vantage-basic-v1',
          prompts: ['Reply with exactly one word: ready', 'What is 17 multiplied by 23? Reply with the number only.', 'In one sentence, say what a prompt cache is.'],
          cwd: '/app-data/benchmarks',
          costNote: 'Cost unknown. Each prompt starts a full agent turn, and Vantage sets no spending limit.',
        });
      }
      case 'benchmark_confirm': {
        this.state.benchmark.confirmation = null;
        if (!this.state.benchmark.operatorConfirms) return { ok: false, error: 'Not started: the benchmark was not confirmed.' };
        const id = `confirmation-${this.state.calls.length}`;
        this.state.benchmark.confirmation = { id, plan: JSON.stringify(args.plan) };
        return ok(id);
      }
      case 'benchmark_start': {
        const confirmed = this.state.benchmark.confirmation;
        this.state.benchmark.confirmation = null;
        if (!confirmed || confirmed.id !== args.confirmation || confirmed.plan !== JSON.stringify(args.plan)) {
          return { ok: false, error: 'Not started: the benchmark was not confirmed.' };
        }
        const n = this.state.benchmark.runs.length + 1;
        const run = {
          id: `bench-run-${n}`,
          plan: structuredClone(args.plan),
          status: 'running',
          promptsDone: 0,
          sessionId: `bench-session-${n}`,
          storeKey: null,
          error: null,
          startedAtMs: Date.now(),
          endedAtMs: null,
        };
        this.state.benchmark.runs.unshift(run);
        return ok(structuredClone(run));
      }
      case 'benchmark_stop': {
        const run = this.state.benchmark.runs.find((r) => r.id === args.runId);
        if (!run) return { ok: false, error: 'There is no such benchmark run.' };
        if (run.status === 'running') Object.assign(run, { status: 'stopped', endedAtMs: Date.now() });
        return ok(structuredClone(run));
      }
      case 'benchmark_runs': {
        // A run is listed as running once, then has finished and saved its transcript.
        for (const run of this.state.benchmark.runs) {
          if (run.status !== 'running') continue;
          if (run.polled) {
            const plan = run.plan as { prompts: unknown[] };
            Object.assign(run, { status: 'finished', promptsDone: plan.prompts.length, storeKey: 'benchmarks', endedAtMs: Date.now() });
          }
          run.polled = true;
        }
        return ok(
          this.state.benchmark.runs.map((run) => {
            const listed = structuredClone(run);
            delete listed.polled;
            return listed;
          }),
        );
      }

      // Remote Control (PR #175 — off by default)
      case 'remote_status':
      case 'remote_turn_off':
      case 'remote_pair_cancel':
      case 'remote_device_revoke':
      case 'remote_set_push_project_names':
        return ok({
          enabled: false,
          listening: false,
          problem: null,
          name: null,
          address: null,
          port: null,
          certPath: null,
          keyPath: null,
          certExpires: null,
          certExpiresSoon: false,
          pushProjectNames: Boolean(args.enabled ?? false),
          devices: [],
          signedIn: [],
          pairing: null,
          addresses: ['100.64.0.1'],
          log: [],
        });
      case 'remote_turn_on':
        return ok({
          enabled: true,
          listening: true,
          problem: null,
          name: String(args.name ?? 'desk.tailnet.ts.net'),
          address: String(args.address ?? '100.64.0.1'),
          port: Number(args.port ?? 8443),
          certPath: '/certs/desk.crt',
          keyPath: '/certs/desk.key',
          certExpires: Math.floor(Date.now() / 1000) + 86400 * 60,
          certExpiresSoon: false,
          pushProjectNames: false,
          devices: [],
          signedIn: [],
          pairing: null,
          addresses: ['100.64.0.1'],
          log: [],
        });
      case 'remote_pair_start':
        return ok({
          enabled: true,
          listening: true,
          problem: null,
          name: 'desk.tailnet.ts.net',
          address: '100.64.0.1',
          port: 8443,
          certPath: '/certs/desk.crt',
          keyPath: '/certs/desk.key',
          certExpires: Math.floor(Date.now() / 1000) + 86400 * 60,
          certExpiresSoon: false,
          pushProjectNames: false,
          devices: [],
          signedIn: [],
          pairing: { url: 'https://desk.tailnet.ts.net:8443/#pair=test', qrSvg: '<svg></svg>', expiresInSeconds: 300 },
          addresses: ['100.64.0.1'],
          log: [],
        });
      case 'remote_publish_sessions':
        return ok(null);
      case 'remote_intake_token_status':
        return ok(false);
      case 'remote_create_intake_token':
        return ok({
          token: 'e2e-test-intake-token',
          url: 'https://desk.tailnet.ts.net:8443/api/intake',
          snippet: 'curl -X POST https://desk.tailnet.ts.net:8443/api/intake -H "Authorization: Bearer e2e-test-intake-token"',
        });
      case 'remote_revoke_intake_token':
        return ok(null);
      case 'constellation_status':
        return ok({ online: false, url: null, detail: 'constellation-server binary not found' });

      // Fenced worker lanes & quota pacing (O15a)
      case 'worker_quota': {
        const q = structuredClone(this.state.workerQuota);
        const paceAt = typeof args.paceAt === 'number' && Number.isFinite(args.paceAt) ? args.paceAt : undefined;
        const stopAt = typeof args.stopAt === 'number' && Number.isFinite(args.stopAt) ? args.stopAt : undefined;
        if (q.rejected || q.exitCode === 75) {
          q.pacing = 'stop';
        } else if (typeof q.maxUtilization === 'number' && Number.isFinite(q.maxUtilization)) {
          if (stopAt !== undefined && q.maxUtilization >= stopAt) {
            q.pacing = 'stop';
          } else if (paceAt !== undefined && q.maxUtilization >= paceAt && q.pacing === 'burn') {
            q.pacing = 'pace';
          }
        }
        if (!q.ok && q.pacing !== 'stop') {
          q.pacing = 'unknown';
        }
        return ok(q);
      }
      case 'worker_dispatch': {
        const req = (args.req ?? args) as Record<string, unknown>;
        const freeze = Array.isArray(req.freeze) ? req.freeze.map(String) : [];
        const allow = Array.isArray(req.allow) ? req.allow.map(String) : [];
        const checks = Array.isArray(req.checks) ? req.checks.map(String) : [];
        const model = typeof req.model === 'string' && req.model.trim() ? req.model.trim() : 'claude-opus-5-5';
        const baseReport: Record<string, unknown> = {
          schema: 'claude-worker.report.v1',
          verdict: 'PASS',
          exitCode: 0,
          mode: String(req.mode ?? 'restricted'),
          cwd: String(req.cwd ?? PROJECT_ALPHA),
          model,
          effort: typeof req.effort === 'string' ? req.effort : '',
          wallS: 0.4,
          timedOut: false,
          changedFiles: allow.length ? [`${allow[0]}/example.ts`] : [],
          headMoved: false,
          freeze: { ok: true, frozenFileCount: freeze.length, violations: [] },
          scope: { ok: true, disallowed: [] },
          checks: checks.map((command) => ({
            command,
            exitCode: 0,
            timedOut: false,
            durationMs: 120,
            stdoutTail: 'ok',
            stderrTail: '',
          })),
          usage: null,
          untrustedWorkerOutput: 'Worker completed cleanly.',
          stderrTail: '',
        };
        const override = this.state.workerDispatchQueue.shift() ?? {};
        return ok({ ...baseReport, ...override });
      }
      default:
        this.state.unhandledCommands.push(cmd);
        return { ok: false, error: `Unhandled Tauri command in E2E harness: ${cmd}` };
    }
  }

  /** The two trees that a scope compares, or why the backend would not. */
  private compared(repo: GitRepo, scope: DiffScope): [Tree, Tree] | string {
    if (scope.kind === 'base') {
      const [base, worktree] = scope.trees?.map((id) => this.pinned.get(id)) ?? [repo.base, repo.worktree];
      return base && worktree ? [base, worktree] : 'Invalid comparison.';
    }
    const saved = this.state.gitCheckpoints[scope.sessionId ?? ''] ?? [];
    const at = saved.findIndex((c) => c.turn === scope.turn);
    // A turn began at the checkpoint before it in the list, whatever its number.
    const from = scope.kind === 'turn' ? saved[at - 1] : saved.find((c) => c.turn === 0);
    return at > 0 && from ? [from.files, saved[at].files] : 'Select a completed turn.';
  }

  async boot(url = '/') {
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    await expect(this.page.getByTestId('explorer')).toBeVisible();
  }

  ipcCalls(cmd?: string): RecordedCall[] {
    return cmd ? this.state.calls.filter((c) => c.cmd === cmd) : [...this.state.calls];
  }

  clearIpcCalls() {
    this.state.calls.length = 0;
  }

  async emit(event: string, payload: unknown) {
    await this.page.evaluate(
      ([ev, data]) => {
        const fn = (window as unknown as Record<string, (e: string, p: unknown) => void>).__vantageEmit;
        fn?.(ev, data);
      },
      [event, payload] as const,
    );
  }

  async emitChat(channelId: string, event: Record<string, unknown>) {
    const ch = this.state.chats[channelId];
    const seq = ch ? ++ch.seq : 1;
    if (ch) {
      if (event.type === 'status') {
        ch.status = event.status as ChatState['status'];
        if (typeof event.mode === 'string') ch.mode = event.mode;
      } else if (event.type === 'permission' || event.type === 'question') {
        if (event.request && typeof event.request === 'object') {
          ch.pending.push(event.request as Record<string, unknown>);
        }
        ch.status = 'waiting';
      } else if (event.type === 'withdrawn') {
        ch.pending = ch.pending.filter((p) => p.requestId !== event.requestId);
      }
    }
    await this.emit('chat://event', { channelId, seq, event });
  }

  async emitPtyData(ptyId: string, text: string) {
    const pty = this.state.ptys[ptyId];
    const bytes = Buffer.from(text, 'utf8');
    const offset = pty ? Math.max(0, pty.offset - bytes.length) : 0;
    await this.emit('pty://data', { ptyId, dataB64: bytes.toString('base64'), offset });
  }

  async emitPtyExit(ptyId: string, exitCode: number | null) {
    await this.emit('pty://exit', { ptyId, exitCode });
  }

  async emitWindowShown(shown: boolean) {
    this.state.windowShown = shown;
    await this.emit('window-shown', shown);
  }

  async emitTrayWaiting() {
    await this.emit('tray-waiting', null);
  }

  async emitFileDrop(paths: string[], x: number, y: number) {
    await this.emit('tauri://drag-drop', { paths, position: { x, y } });
  }

  assertClean() {
    expect(this.state.unhandledCommands, 'unhandled Tauri IPC commands').toEqual([]);
    expect(this.pageErrors, 'uncaught page errors').toEqual([]);
    if (!this.allowConsoleErrors) {
      expect(this.consoleErrors, 'console.error messages').toEqual([]);
    }
  }
}

export const test = base.extend<{ vantage: VantageHarness }>({
  vantage: async ({ page }, use) => {
    const harness = new VantageHarness(page, createInitialBackendState());
    await harness.install();
    await use(harness);
    harness.assertClean();
  },
});

export { expect };
