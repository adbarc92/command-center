// A stand-in backend for developing the Sessions view in a plain browser (`npm run dev`).
// Nothing here runs inside the Tauri shell: `defaultSessionsApi` imports this file only when
// `inTauri()` is false. Delete the file and that import when the mock is no longer wanted.
//
// It invents a dozen projects and about sixty sessions that cover every status and every
// stage of the cache fuse, terminals that are "already running" (to exercise re-attaching), and
// a fake pty that prints a banner, echoes what is typed and exits on `exit`. One session asks
// for an approval, which 1, 2 or 3 answers. With `big` (`?mock=big` in the address) there are
// 250 folders and 5,000 sessions. A fake agent session also writes a "transcript" a moment after it starts, so the
// provisional row can be watched turning into a real one, and starts over as another session
// on `/clear`. Typing `claude` in a plain terminal starts a fake agent in it, until `exit`. Two
// handoff briefs are ready to resume, one of them picked up by a session that is running. Every
// folder has the same few changes since its last commit, but for `scratch`, which is not a repository.
// Every folder but `scratch` has the same work graph: the graph tests' fixture.

import type { SessionsApi } from './api';
import type { ChatEnvelope, ChatSnapshot } from './chat-types';
import { encodeBase64, normalizePath } from './format';
import { mockAgents, mockTranscript, type MockEnding } from './mock-transcript';
import type {
  FileDiff,
  GitChanges,
  Handoff,
  LastEntryKind,
  LiveSession,
  PtyDataEvent,
  PtyExitEvent,
  PtyInfo,
  PtySpawnRequest,
  SessionMetrics,
  SessionSummary,
  TranscriptEntry,
} from './types';

const ROOT = 'C:/Users/dev/code';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Resuming anything in this folder fails, to show the missing-folder error. */
const MISSING_FOLDER = `${ROOT}/spike-vector-search`;

const PROJECTS: { name: string; ageMs: number; count: number }[] = [
  { name: 'atlas-api', ageMs: 0, count: 9 },
  { name: 'billing-service', ageMs: 0, count: 7 },
  { name: 'docs-site', ageMs: 0, count: 6 },
  { name: 'mobile-app', ageMs: 0, count: 8 },
  { name: 'ml-pipeline', ageMs: 0, count: 4 },
  { name: 'infra-terraform', ageMs: 9 * HOUR, count: 6 },
  { name: 'data-pipeline', ageMs: 2 * DAY, count: 5 },
  { name: 'search-indexer', ageMs: 5 * DAY, count: 4 },
  { name: 'spike-vector-search', ageMs: 11 * DAY, count: 2 },
  { name: 'legacy-importer', ageMs: 24 * DAY, count: 4 },
  { name: 'hackweek-2025', ageMs: 71 * DAY, count: 3 },
  { name: 'old-marketing-site', ageMs: 190 * DAY, count: 2 },
];

const TITLES = [
  'Add rate limiting to the public endpoints',
  'Fix flaky websocket reconnect test',
  'Migrate invoices table to a partitioned layout',
  'Rewrite the getting-started guide',
  'Investigate crash on cold start',
  'Bump dependencies and regenerate the lockfile',
  'Extract the retry policy into its own module',
  'Why is the nightly build twice as slow?',
  'Add structured logging to the worker',
  'Review the pull request for the cache layer',
  'Port the date helpers to Temporal',
  'Make the importer resumable after a failure',
  'Tighten the types on the event bus',
  'Draft the changelog for 4.2',
  'Remove the feature flag for the new editor',
  'Profile memory use in the indexer',
  'Split the monolith config file per environment',
  'Write a migration for nullable due dates',
  'Add keyboard shortcuts to the command palette',
  'Explain how the auth middleware decides scopes',
  'Replace moment with date-fns in the reports module',
  'Reproduce the timezone bug in the scheduler',
  'Set up preview deployments for pull requests',
  'Clean up dead code in the payments webhook handler with a very long title that should truncate',
];

const MODELS = ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'];
const BRANCHES = ['main', 'feat/rate-limit', 'fix/reconnect', 'chore/deps', 'docs/guide', 'spike/partitioning'];

/** Deterministic pseudo-random numbers, so the mock looks the same on every reload. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidFrom(rand: () => number): string {
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
}

interface Scripted {
  project: string;
  title: string;
  lastEntry: LastEntryKind;
  /** How long ago the transcript was last written. */
  quietMs: number;
  ttlSeconds: number;
  /** How long ago the cache was last touched. */
  touchedMs: number;
  /** Has a running terminal in the mock backend from the start. */
  hosted?: 'alive' | 'exited';
  /** What the agent in that terminal says it is doing. Without it, it says nothing. */
  here?: LiveSession['status'];
  /** It waits for an approval, which is on its screen. */
  asks?: boolean;
  /** The launch profile it was started with, which is also the source of its history. */
  tool?: 'codex' | 'local';
  /** The transcript keeps being written, as if a session were running in another window. */
  external?: boolean;
  /** It is open in another window, whose agent says it is doing this. */
  live?: LiveSession['status'];
}

// One of everything the view has to show. The rest of the sessions are generated.
const SCRIPTED: Scripted[] = [
  { project: 'atlas-api', title: TITLES[1], lastEntry: 'tool_use', quietMs: 4 * MIN + 13_000, ttlSeconds: 300, touchedMs: 4 * MIN + 13_000, hosted: 'alive', here: 'waiting', asks: true },
  { project: 'billing-service', title: 'Migrate invoices table', lastEntry: 'assistant_text', quietMs: 42 * MIN + 36_000, ttlSeconds: 3600, touchedMs: 42 * MIN + 36_000, hosted: 'alive', here: 'idle' },
  { project: 'atlas-api', title: 'Add rate limiting to public endpoints', lastEntry: 'tool_result', quietMs: 4_000, ttlSeconds: 3600, touchedMs: 4 * MIN + 40_000, hosted: 'alive', here: 'busy' },
  { project: 'docs-site', title: 'Rewrite getting started', lastEntry: 'user', quietMs: 41_000, ttlSeconds: 0, touchedMs: 0, hosted: 'alive', tool: 'codex' },
  { project: 'ml-pipeline', title: 'Tune the dedupe threshold', lastEntry: 'user', quietMs: 78_000, ttlSeconds: 0, touchedMs: 0, hosted: 'alive', tool: 'local' },
  { project: 'mobile-app', title: TITLES[4], lastEntry: 'tool_use', quietMs: 1_000, ttlSeconds: 300, touchedMs: 1_000, external: true, live: 'busy' },
  { project: 'infra-terraform', title: 'Split state by environment', lastEntry: 'tool_use', quietMs: 2 * MIN, ttlSeconds: 3600, touchedMs: 10 * MIN, hosted: 'alive' },
  { project: 'ml-pipeline', title: 'Write tests for the dedupe step', lastEntry: 'assistant_text', quietMs: 31 * MIN, ttlSeconds: 300, touchedMs: 31 * MIN, hosted: 'alive', here: 'idle' },
  { project: 'mobile-app', title: TITLES[6], lastEntry: 'assistant_text', quietMs: 3 * MIN, ttlSeconds: 300, touchedMs: 3 * MIN, live: 'idle' },
  { project: 'docs-site', title: TITLES[7], lastEntry: 'assistant_text', quietMs: 53 * MIN, ttlSeconds: 3600, touchedMs: 53 * MIN, live: 'waiting' },
  { project: 'billing-service', title: 'Bump dependencies', lastEntry: 'assistant_text', quietMs: 82 * MIN, ttlSeconds: 3600, touchedMs: 82 * MIN, hosted: 'exited' },
  { project: 'atlas-api', title: TITLES[8], lastEntry: 'assistant_text', quietMs: 35 * MIN, ttlSeconds: 300, touchedMs: 35 * MIN },
];

interface MockPty {
  info: PtyInfo;
  output: Uint8Array[];
  line: string;
  /** The session running in it since `/clear`, or since an agent was started in it by hand. */
  running?: string;
  /** What the agent in it says it is doing, if it says anything. */
  status?: LiveSession['status'];
  statusSinceMs?: number;
  /** An approval is on its screen. */
  asks?: boolean;
}

/** An approval prompt, as agents draw them. */
const APPROVAL =
  '\x1b[33mBash command\x1b[0m\r\n\r\n  npm test -- ws-reconnect --repeat 100 --bail\r\n' +
  '  \x1b[2mRun the reconnect test 100 times to confirm it is stable\x1b[0m\r\n\r\nDo you want to proceed?\r\n' +
  "\x1b[36m❯ 1. Yes\x1b[0m\r\n  2. Yes, and don't ask again for npm test in this project\r\n  3. No, and say what to do differently\r\n";

/** How the turns of past sessions ended, over and over. */
const ENDINGS: readonly MockEnding[] = ['finished', 'interrupted', 'finished', 'cut', 'finished', 'failed', 'finished', 'refused', 'stopped'];

export interface MockOptions {
  now?: () => number;
  /** 250 folders and 5,000 sessions. */
  big?: boolean;
}

export const BIG_FOLDERS = 250;
export const BIG_SESSIONS = 5000;

export function createMockApi(options: MockOptions = {}): SessionsApi {
  const now = options.now ?? (() => Date.now());
  const t0 = now();
  const rand = rng(20261129);
  const encoder = new TextEncoder();

  const sessions = new Map<string, SessionSummary>();
  const external = new Set<string>();
  /** How the last turn of each one ended, or is going. */
  const endings = new Map<string, MockEnding>();
  /** What was said in its terminal here. */
  const extra = new Map<string, TranscriptEntry[]>();
  const live = new Map<string, LiveSession>();
  const ptys = new Map<string, MockPty>();
  const dataHandlers = new Set<(e: PtyDataEvent) => void>();
  const exitHandlers = new Set<(e: PtyExitEvent) => void>();
  /** Open chats. The mock has no agent behind them: nothing ever answers. */
  const chats = new Map<string, ChatSnapshot>();
  const chatProfiles = new Map<string, string>();
  const chatHandlers = new Set<(e: ChatEnvelope) => void>();
  let picked = 0;

  function chat(channelId: string): ChatSnapshot {
    const found = chats.get(channelId);
    if (!found) throw `There is no chat ${channelId}.`;
    return found;
  }

  function setChatMode(channelId: string, mode: ChatSnapshot['mode']): void {
    const state = chat(channelId);
    state.mode = mode;
    state.seq++;
    for (const h of chatHandlers) h({ channelId, seq: state.seq, event: { type: 'status', status: state.status, mode } });
  }

  function addSession(project: string, fields: Partial<SessionSummary> & { lastActivityMs: number }): SessionSummary {
    const id = uuidFrom(rand);
    const contextTokens = 20_000 + Math.floor(rand() * 160_000);
    const summary: SessionSummary = {
      id,
      source: 'claude-code',
      storeKey: `C--Users-dev-code-${project}`,
      projectDir: `${ROOT}/${project}`,
      title: null,
      lastPrompt: null,
      gitBranch: BRANCHES[Math.floor(rand() * BRANCHES.length)],
      model: MODELS[Math.floor(rand() * MODELS.length)],
      permissionMode: rand() < 0.3 ? 'acceptEdits' : 'default',
      startedAtMs: fields.lastActivityMs - Math.floor(rand() * 3 * HOUR) - 5 * MIN,
      fileMtimeMs: fields.lastActivityMs,
      fileSizeBytes: 40_000 + Math.floor(rand() * 900_000),
      lastEntry: 'assistant_text',
      lastStopReason: 'end_turn',
      cache: null,
      contextTokens,
      totalCostUsd: Math.round(rand() * 900) / 100,
      ...fields,
    };
    sessions.set(id, summary);
    return summary;
  }

  for (const s of SCRIPTED) {
    const summary = addSession(s.project, {
      title: s.title,
      lastPrompt: s.title,
      lastActivityMs: t0 - s.quietMs,
      lastEntry: s.lastEntry,
      lastStopReason: s.lastEntry === 'assistant_text' ? 'end_turn' : 'tool_use',
    });
    if (s.ttlSeconds) {
      summary.cache = {
        lastTouchMs: t0 - s.touchedMs,
        ttlSeconds: s.ttlSeconds,
        cachedTokens: Math.round((summary.contextTokens ?? 0) * 0.95),
      };
    }
    if (s.tool) {
      summary.source = s.tool === 'codex' ? 'codex' : 'local-agent';
      summary.model = s.tool === 'codex' ? null : 'local-coder';
      summary.totalCostUsd = null;
    }
    if (s.external) external.add(summary.id);
    if (s.asks) endings.set(summary.id, 'approval');
    else if (s.live === 'waiting') endings.set(summary.id, 'question');
    else if (s.external || s.here === 'busy') endings.set(summary.id, 'working');
    else if (s.lastEntry !== 'assistant_text') endings.set(summary.id, 'stopped');
    if (s.live) {
      live.set(summary.id, {
        sessionId: summary.id,
        status: s.live,
        statusSinceMs: t0 - s.quietMs,
        cwd: summary.projectDir,
        entrypoint: 'claude-vscode',
        ptyId: null,
      });
    }
    if (s.hosted) {
      const ptyId = `mock-pty-${ptys.size + 1}`;
      const alive = s.hosted === 'alive';
      ptys.set(ptyId, {
        info: {
          ptyId,
          cwd: summary.projectDir,
          program: s.tool ?? 'claude',
          args: ['--resume', summary.id],
          sessionId: summary.id,
          profileId: s.tool ?? 'claude',
          title: s.title,
          startedAtMs: summary.startedAtMs ?? t0,
          alive,
          exitCode: alive ? null : 0,
        },
        output: [
          encoder.encode(
            `\x1b[2mMock terminal: this session was already running when the window opened.\x1b[0m\r\n` +
              `${s.title}\r\n\r\n` +
              (s.asks ? APPROVAL : alive ? '> ' : 'Session ended.\r\n'),
          ),
        ],
        line: '',
        status: s.here,
        statusSinceMs: t0 - s.quietMs,
        asks: s.asks,
      });
    }
  }

  // A plain terminal that was already open.
  ptys.set('mock-pty-shell', {
    info: {
      ptyId: 'mock-pty-shell',
      cwd: `${ROOT}/infra-terraform`,
      program: '',
      args: [],
      sessionId: null,
      profileId: 'shell',
      title: 'Terminal',
      startedAtMs: t0 - 18 * MIN,
      alive: true,
      exitCode: null,
    },
    output: [encoder.encode(`Mock terminal in ${ROOT}/infra-terraform\r\n$ `)],
    line: '',
  });

  let ended = 0;
  // The generated rest: idle sessions spread back in time behind each project's newest.
  for (const p of PROJECTS) {
    const scripted = SCRIPTED.filter((s) => s.project === p.name).length;
    for (let i = scripted; i < p.count; i++) {
      const lastActivityMs = t0 - p.ageMs - (i + 1) * (3 * HOUR + Math.floor(rand() * 20 * HOUR));
      const title = TITLES[Math.floor(rand() * TITLES.length)];
      const roll = rand();
      const summary = addSession(p.name, {
        // Mostly titled; some fall back to the last prompt, a few have neither.
        title: roll < 0.75 ? title : null,
        lastPrompt: roll < 0.93 ? title : null,
        lastActivityMs,
        cache: { lastTouchMs: lastActivityMs, ttlSeconds: rand() < 0.5 ? 300 : 3600, cachedTokens: 30_000 + Math.floor(rand() * 120_000) },
      });
      const ending = ENDINGS[ended++ % ENDINGS.length];
      if (ending !== 'finished') endings.set(summary.id, ending);
    }
  }

  if (options.big) {
    const folders = BIG_FOLDERS - PROJECTS.length;
    const left = BIG_SESSIONS - sessions.size;
    for (let i = 0; i < left; i++) {
      const folder = i % folders;
      // A few are recent; most go back over two years.
      const lastActivityMs = t0 - (folder + 1) * 2.4 * DAY - Math.floor(i / folders) * 9 * DAY - Math.floor(rand() * DAY);
      const title = `${TITLES[Math.floor(rand() * TITLES.length)]} (${i + 1})`;
      addSession(`folder-${String(folder + 1).padStart(3, '0')}`, { title, lastPrompt: title, lastActivityMs });
    }
  }

  // Two briefs ready to resume: one nobody has, and one a session that is running here picked up.
  const claimant = [...live.keys()][0] ?? null;
  const handoffs: Handoff[] = [
    {
      id: 'dev/billing-service|2026-12-02-invoice-retries.md',
      folder: `${ROOT}/billing-service`,
      file: 'docs/handoffs/2026-12-02-invoice-retries.md',
      status: 'open',
      goal: 'Finish retrying failed invoice webhooks, then run the whole suite',
      session: 'mock-writer-1',
      claimedBy: null,
      repo: 'dev/billing-service',
      branch: 'feat/invoice-retries',
      updated: new Date(t0 - 3 * HOUR).toISOString().slice(0, 10),
      mtimeMs: t0 - 3 * HOUR,
    },
    {
      id: 'dev/docs-site|search-box.md',
      folder: `${ROOT}/docs-site`,
      file: 'docs/handoffs/search-box.md',
      status: 'active',
      goal: 'Ship the search box on the docs home page',
      session: 'mock-writer-2',
      claimedBy: claimant,
      repo: 'dev/docs-site',
      branch: 'feat/search-box',
      updated: new Date(t0 - DAY).toISOString().slice(0, 10),
      mtimeMs: t0 - DAY,
    },
  ];
  const customBriefs = new Map<string, string>();
  const briefText = (h: Handoff) =>
    customBriefs.get(`${h.folder}\n${h.file}`) ??
    `---\ntype: handoff\nstatus: ${h.status}\nrepo: ${h.repo}\nbranch: ${h.branch}\ngoal: "${h.goal}"\nupdated: ${h.updated}\n---\n\n` +
    `# Handoff — ${h.goal}\n\n**Branch:** \`${h.branch}\`\n\n## State\n\n- The happy path works and has tests.\n- Retries back off, but the limit is not settled.\n\n` +
    `## Successor next action\n\n1. Read the open questions below.\n2. Run \`npm test\` and fix what fails.\n\n## Open questions\n\n- Should a retry give up after five tries or ten?\n`;

  /** The mock keeps everything, so the stream position is what it holds. */
  function emitted(pty: MockPty): number {
    return pty.output.reduce((n, b) => n + b.length, 0);
  }

  function emit(pty: MockPty, text: string): void {
    const bytes = encoder.encode(text);
    const offset = emitted(pty);
    pty.output.push(bytes);
    const event: PtyDataEvent = { ptyId: pty.info.ptyId, offset, dataB64: encodeBase64(bytes) };
    for (const h of dataHandlers) h(event);
  }

  function exit(pty: MockPty, exitCode: number | null): void {
    if (!pty.info.alive) return;
    pty.info = { ...pty.info, alive: false, exitCode };
    for (const h of exitHandlers) h({ ptyId: pty.info.ptyId, exitCode });
  }

  function sessionIn(pty: MockPty): string | null {
    return pty.running ?? pty.info.sessionId;
  }

  /** The fake agent "writes its transcript": the session shows up in the next scan. */
  function touchSession(pty: MockPty, change: (s: SessionSummary) => void): void {
    const id = sessionIn(pty);
    if (!id) return;
    const t = now();
    const s: SessionSummary = sessions.get(id) ?? {
      id,
      source: 'claude-code',
      storeKey: 'mock-new',
      projectDir: pty.info.cwd,
      title: null,
      lastPrompt: null,
      gitBranch: 'main',
      model: MODELS[0],
      permissionMode: 'default',
      startedAtMs: pty.info.startedAtMs,
      lastActivityMs: t,
      fileMtimeMs: t,
      fileSizeBytes: 0,
      lastEntry: 'other',
      lastStopReason: null,
      cache: null,
      contextTokens: null,
      totalCostUsd: 0,
    };
    const next = { ...s, lastActivityMs: t, fileMtimeMs: t, fileSizeBytes: s.fileSizeBytes + 2048 };
    change(next);
    sessions.set(id, next);
  }

  function record(pty: MockPty, role: 'user' | 'assistant', text: string): void {
    const id = sessionIn(pty);
    if (!id) return;
    const list = extra.get(id) ?? [];
    list.push({
      uuid: `${id}-extra-${list.length}`,
      timestampMs: now(),
      role,
      model: role === 'assistant' ? MODELS[0] : null,
      blocks: [{ kind: 'text', text }],
      userKind: role === 'user' ? 'operator' : null,
      stopReason: role === 'assistant' ? 'end_turn' : null,
    });
    extra.set(id, list);
  }

  function say(pty: MockPty, status: LiveSession['status']): void {
    if (pty.status) Object.assign(pty, { status, statusSinceMs: now() });
  }

  /** The agent goes on for a while, and then it is the operator's turn. */
  function goOn(pty: MockPty, ms: number, reply: string, says?: string): void {
    say(pty, 'busy');
    setTimeout(() => {
      if (!pty.info.alive) return;
      emit(pty, reply);
      say(pty, 'idle');
      if (says) record(pty, 'assistant', says);
      touchSession(pty, (s) => {
        s.lastEntry = 'assistant_text';
        s.lastStopReason = 'end_turn';
        s.contextTokens = (s.contextTokens ?? 18_000) + 1200;
        s.cache = { lastTouchMs: now(), ttlSeconds: s.cache?.ttlSeconds ?? 300, cachedTokens: s.contextTokens };
        s.totalCostUsd = Math.round(((s.totalCostUsd ?? 0) + 0.04) * 100) / 100;
      });
    }, ms);
  }

  function runLine(pty: MockPty, line: string): void {
    if (line.trim() === '/clear' && sessionIn(pty)) {
      pty.running = uuidFrom(rand);
      say(pty, 'idle');
      emit(pty, '(no content)\r\n> ');
      return;
    }
    if (line.trim() === 'claude' && !sessionIn(pty)) {
      pty.running = uuidFrom(rand);
      emit(pty, '\x1b[2m(mock agent started)\x1b[0m\r\n> ');
      return;
    }
    if (line.trim() === 'exit' && !pty.info.sessionId && pty.running) {
      pty.running = undefined;
      emit(pty, '$ ');
      return;
    }
    const prompt = sessionIn(pty) ? '> ' : '$ ';
    if (line.trim() === 'exit') {
      emit(pty, 'Session ended.\r\n');
      exit(pty, 0);
      return;
    }
    if (!line.trim()) {
      emit(pty, prompt);
      return;
    }
    if (!sessionIn(pty)) {
      emit(pty, `mock: ${line}: nothing runs here\r\n${prompt}`);
      return;
    }
    record(pty, 'user', line);
    touchSession(pty, (s) => {
      s.title ??= line.slice(0, 120);
      s.lastPrompt = line;
      s.lastEntry = 'user';
    });
    goOn(pty, 2500, `\x1b[2m(mock agent)\x1b[0m I would now work on: ${line}\r\n${prompt}`, `I would now work on this.\n\n> ${line}\n\nAnything else?`);
  }

  return {
    async sessionsScan(modifiedSinceMs) {
      const t = now();
      for (const id of external) {
        const s = sessions.get(id);
        if (s) {
          sessions.set(id, {
            ...s,
            lastActivityMs: t,
            fileMtimeMs: t,
            cache: s.cache && { ...s.cache, lastTouchMs: t },
          });
        }
      }
      const all = [...sessions.values()];
      return structuredClone(
        modifiedSinceMs === undefined ? all : all.filter((s) => s.fileMtimeMs >= modifiedSinceMs),
      );
    },

    // Some terminals here say nothing of what they are doing, so the transcript rules still show.
    async sessionsLive() {
      const inside = [...ptys.values()].flatMap((pty): LiveSession[] => {
        const sessionId = sessionIn(pty);
        if (!pty.info.alive || !sessionId) return [];
        const { status = 'unknown', statusSinceMs = null } = pty;
        return [{ sessionId, status, statusSinceMs, cwd: pty.info.cwd, entrypoint: 'cli', ptyId: pty.info.ptyId }];
      });
      return structuredClone([...inside, ...live.values()]);
    },

    async sessionTranscript(storeKey, id, maxEntries) {
      // As Rust's validate_component does.
      if (!storeKey) throw `invalid store key: ""`;
      const s = sessions.get(id);
      if (!s) throw `No transcript found for session ${id}`;
      const all = [...(s.storeKey === 'mock-new' ? [] : mockTranscript(s, endings.get(id) ?? 'finished')), ...(extra.get(id) ?? [])];
      if (maxEntries !== undefined) return all.slice(-maxEntries);
      return all.slice(Math.max(0, all.findLastIndex((e) => e.userKind === 'operator')));
    },

    async sessionAgents(storeKey, id) {
      if (!storeKey) throw `invalid store key: ""`;
      const s = sessions.get(id);
      if (!s || s.storeKey === 'mock-new') return [];
      return mockAgents(s, endings.get(id) ?? 'finished', now());
    },

    // Figures made up from the session's context size: the session's own model, and a cheap one
    // for its agents.
    async sessionMetrics(storeKey, id): Promise<SessionMetrics> {
      if (!storeKey) throw `invalid store key: ""`;
      const s = sessions.get(id);
      if (!s || s.storeKey === 'mock-new') return { models: [], agentFiles: 0 };
      const context = s.contextTokens ?? 20_000;
      const usage = (model: string, requests: number, scale: number) => ({
        model,
        fast: false,
        requests,
        inputTokens: Math.round(40 * requests * scale),
        outputTokens: Math.round(900 * requests * scale),
        cacheReadTokens: Math.round(context * requests * 0.9 * scale),
        cacheWriteTokens: Math.round(context * 0.4 * scale),
        cacheWrite5mTokens: Math.round(context * 0.4 * scale),
        cacheWrite1hTokens: 0,
      });
      const own = s.model ?? '';
      const agents = own === 'claude-haiku-4-5' ? 'claude-sonnet-4-6' : 'claude-haiku-4-5';
      return { models: [usage(own, 24, 1), usage(agents, 6, 0.2)], agentFiles: 2 };
    },

    async ptySpawn(req: PtySpawnRequest) {
      if (req.cwd === MISSING_FOLDER) throw `The folder does not exist: ${req.cwd}`;
      const pty: MockPty = {
        info: {
          ptyId: req.ptyId,
          cwd: req.cwd,
          program: req.program,
          args: req.args,
          sessionId: req.sessionId ?? null,
          profileId: req.profileId ?? null,
          title: req.title ?? null,
          startedAtMs: now(),
          alive: true,
          exitCode: null,
        },
        output: [],
        line: '',
      };
      ptys.set(req.ptyId, pty);
      const command = [req.program || 'shell', ...req.args].join(' ');
      setTimeout(() => {
        emit(
          pty,
          `\x1b[2mMock terminal: no real process is running.\x1b[0m\r\n` +
            `${command}\r\n` +
            `in ${req.cwd}\r\n\r\n` +
            `Type and press Enter. Type \x1b[1mexit\x1b[0m to end.\r\n` +
            (req.sessionId ? '> ' : '$ '),
        );
      }, 30);
      if (req.sessionId) setTimeout(() => pty.info.alive && touchSession(pty, () => {}), 2000);
      return { ...pty.info };
    },

    async ptyWrite(ptyId, data) {
      const pty = ptys.get(ptyId);
      if (!pty?.info.alive) return;
      // Without the marks around what is pasted.
      for (const ch of data.replace(/\x1b\[20[01]~/g, '')) {
        if (pty.asks && /[123]/.test(ch)) {
          pty.asks = false;
          emit(pty, ch === '3' ? '\r\nWhat should it do instead?\r\n> ' : '\r\nRunning...\r\n');
          touchSession(pty, (s) => (s.lastEntry = 'tool_result'));
          if (ch === '3') say(pty, 'idle');
          else goOn(pty, 7000, '  100 passed\r\n\r\nStable across 100 runs. Commit it?\r\n> ', '100 runs passed.\n\nStable across all of them. Commit it?');
        } else if (ch === '\r' || ch === '\n') {
          emit(pty, '\r\n');
          const line = pty.line;
          pty.line = '';
          runLine(pty, line);
        } else if (ch === '\x7f' || ch === '\b') {
          if (pty.line) {
            pty.line = pty.line.slice(0, -1);
            emit(pty, '\b \b');
          }
        } else if (ch === '\x03') {
          pty.line = '';
          emit(pty, `^C\r\n${sessionIn(pty) ? '> ' : '$ '}`);
        } else if (ch >= ' ') {
          pty.line += ch;
          emit(pty, ch);
        }
      }
    },

    async ptyResize() {},

    async ptyKill(ptyId) {
      const pty = ptys.get(ptyId);
      if (pty) exit(pty, null);
    },

    async ptyForget(ptyId) {
      ptys.delete(ptyId);
    },

    async ptyList() {
      return [...ptys.values()].map((p) => ({ ...p.info }));
    },

    async ptySnapshot(ptyId) {
      const pty = ptys.get(ptyId);
      if (!pty) throw `No terminal with id ${ptyId}`;
      const total = emitted(pty);
      const all = new Uint8Array(total);
      let at = 0;
      for (const b of pty.output) {
        all.set(b, at);
        at += b.length;
      }
      return { dataB64: encodeBase64(all), endOffset: total };
    },

    async handoffsScan(folders) {
      const known = new Set(folders);
      return structuredClone(handoffs.filter((h) => known.has(h.folder)));
    },

    async handoffRead(folder, file) {
      const h = handoffs.find((x) => x.folder === folder && x.file === file);
      if (!h) throw `No such brief: ${file}`;
      return briefText(h);
    },

    async handoffCreate(req) {
      const slug = (req.slug || req.goal).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'task';
      const file = `docs/handoffs/spinoff-${slug}.md`;
      const created: Handoff = {
        id: `${req.folder}|spinoff-${slug}.md`,
        folder: req.folder,
        file,
        status: 'open',
        goal: req.goal.trim(),
        session: null,
        claimedBy: null,
        repo: null,
        branch: null,
        updated: new Date().toISOString().slice(0, 10),
        mtimeMs: Date.now(),
        kind: 'spinoff',
        parentSession: req.parentSession ?? null,
        queue: req.queue ?? null,
        priority: req.priority ?? null,
      };
      handoffs.unshift(created);
      customBriefs.set(`${created.folder}\n${created.file}`, `# Spinoff — ${created.goal}\n\n${req.body ?? ''}\n`);
      return structuredClone(created);
    },

    async handoffClose(folder, file) {
      const i = handoffs.findIndex((x) => x.folder === folder && x.file === file);
      if (i >= 0) handoffs.splice(i, 1);
    },

    async handoffSetPriority(folder, file, priority) {
      const h = handoffs.find((x) => x.folder === folder && x.file === file);
      if (h) {
        h.priority = priority;
        h.updated = new Date().toISOString().slice(0, 10);
        h.mtimeMs = Date.now();
      }
    },

    async workGraphRead(folder) {
      if (folder.endsWith('/scratch')) return null;
      const { default: text } = await import('../graph/fixture.work-graph.json?raw');
      return { path: `${folder}/docs/work-graph.json`, text };
    },

    async gitCheckpoints() { return []; },
    async gitRevertCheckpoint() { throw new Error('No checkpoints in the demo.'); },
    async gitChanges(folder) {
      return mockChanges(folder);
    },

    async gitDiff(_folder, path) {
      const diff = MOCK_DIFFS[path];
      if (diff === undefined) throw `No changes in ${path}`;
      return structuredClone(diff);
    },

    async createWorktree(folder, name) {
      const clean = normalizePath(folder);
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || `lane-${Math.floor(now() / 1000)}`;
      const parts = clean.split('/');
      const repo = parts.pop() || 'repo';
      const parent = parts.join('/');
      return { path: `${parent ? `${parent}/` : ''}${repo}-wt/${slug}`, branch: `feat/${slug}` };
    },

    // In a plain browser there is no editor to start: it says so, as the app does when one is missing.
    async openInEditor(path, line) {
      const place = line === undefined ? path : `${path}, line ${line}`;
      return { with: 'folder', note: `This is a preview without the app, so ${place} was not opened.` };
    },

    async pickFolder() {
      picked++;
      return `${ROOT}/picked-folder-${picked}`;
    },

    onPtyData(handler) {
      dataHandlers.add(handler);
      return () => dataHandlers.delete(handler);
    },

    onPtyExit(handler) {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },

    async chatOpen({ channelId, sessionId, permissionMode, profileId }) {
      if (chats.has(channelId)) return;
      chats.set(channelId, { seq: 0, sessionId, status: 'idle', mode: permissionMode, pending: [] });
      chatProfiles.set(channelId, profileId);
    },
    async chatSend(channelId) {
      chat(channelId);
    },
    async chatCancel(channelId) {
      chat(channelId);
    },
    async chatInterrupt(channelId) {
      chat(channelId);
    },
    async chatSetMode(channelId, mode) {
      setChatMode(channelId, mode);
    },
    async chatSetModel(channelId) {
      chat(channelId);
    },
    async chatAnswer(channelId) {
      chat(channelId);
      return 'stale';
    },
    async chatQuery(channelId) {
      chat(channelId);
      return null;
    },
    async chatClose(channelId) {
      chats.delete(channelId);
      chatProfiles.delete(channelId);
    },
    async chatAttach(channelId) {
      return structuredClone(chat(channelId));
    },
    async chatsList() {
      return [...chats].map(([channelId, { sessionId, status }]) => ({ channelId, sessionId, status, profileId: chatProfiles.get(channelId) ?? '' }));
    },
    onChatEvent(handler) {
      chatHandlers.add(handler);
      return () => chatHandlers.delete(handler);
    },

    async ready() {},
  };
}

// ── changes ─────────────────────────────────────────────────────────────────

function mockChanges(folder: string): GitChanges {
  if (/scratch\/?$/i.test(folder)) return { repo: false, root: '', branch: null, unborn: false, files: [], more: false };
  const file = (path: string, status: GitChanges['files'][number]['status'], added: number | null, removed: number | null) => ({
    path,
    status,
    staged: status === 'added',
    unstaged: status !== 'added',
    added,
    removed,
    binary: added === null,
  });
  return {
    repo: true,
    root: folder,
    branch: 'feat/rate-limits',
    unborn: false,
    files: [
      file('docs/limits.md', 'untracked', 3, 0),
      file('src/limits.ts', 'added', 6, 0),
      file('src/logo.png', 'modified', null, null),
      file('src/server.ts', 'modified', 3, 2),
    ],
    more: false,
  };
}

const lines = (...all: string[]) => all.map((l) => `${l}\n`).join('');

const MOCK_DIFFS: Record<string, FileDiff> = {
  'docs/limits.md': {
    path: 'docs/limits.md',
    text: lines('--- /dev/null', '+++ b/docs/limits.md', '@@ -0,0 +1,3 @@', '+# Rate limits', '+', '+Each client may make 100 requests a minute.'),
    binary: false,
    truncated: false,
  },
  'src/limits.ts': {
    path: 'src/limits.ts',
    text: lines(
      'diff --git a/src/limits.ts b/src/limits.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/limits.ts',
      '@@ -0,0 +1,6 @@',
      '+export const PER_MINUTE = 100;',
      '+',
      '+export function allowed(count: number): boolean {',
      '+  return count < PER_MINUTE;',
      '+}',
      '+',
    ),
    binary: false,
    truncated: false,
  },
  'src/logo.png': { path: 'src/logo.png', text: '', binary: true, truncated: false },
  'src/server.ts': {
    path: 'src/server.ts',
    text: lines(
      'diff --git a/src/server.ts b/src/server.ts',
      '--- a/src/server.ts',
      '+++ b/src/server.ts',
      '@@ -1,6 +1,7 @@',
      " import { createServer } from 'node:http';",
      "+import { allowed } from './limits';",
      ' ',
      ' const counts = new Map<string, number>();',
      '-const server = createServer((req, res) => {',
      "-  res.end('ok');",
      '+const server = createServer((req, res) => {',
      "+  res.end(allowed(counts.size) ? 'ok' : 'slow down');",
      ' });',
    ),
    binary: false,
    truncated: false,
  },
};
