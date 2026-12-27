// Fakes shared by the Sessions tests: a backend that records what was asked of it, a clock
// the test moves by hand, a terminal that needs no layout, and an in-memory config store.
// Test support only; nothing in the app imports this file.

import { AppConfigStore, defaultConfig } from '../config.svelte';
import type { SessionsApi } from './api';
import type { AnswerOutcome, ChatEnvelope, ChatEvent, ChatListing, ChatOpenRequest, ChatSnapshot } from './chat-types';
import { encodeBase64 } from './format';
import type { Clock } from './store.svelte';
import type { FindResult, TerminalAdapter, TerminalFactory, TerminalHooks, TerminalSize, TerminalTheme } from './terminal';
import type {
  AppConfig,
  FileDiff,
  GitChanges,
  Handoff,
  HandoffPriority,
  LiveSession,
  OpenedFile,
  PtyDataEvent,
  PtyExitEvent,
  PtyInfo,
  PtySnapshot,
  PtySpawnRequest,
  SessionAgent, SessionMetrics, SessionSummary,
  TranscriptEntry,
  WorkGraphFile,
} from './types';

/** A fixed "now" for tests: 2026-11-29T12:00:00Z. */
export const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

export function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  const lastActivityMs = over.lastActivityMs ?? T0 - 3_600_000;
  return {
    id: 'sess-1',
    source: 'claude-code',
    storeKey: 'C--work-alpha',
    projectDir: 'C:/work/alpha',
    title: 'Fix the login bug',
    lastPrompt: 'Fix the login bug',
    gitBranch: 'main',
    model: 'claude-test',
    permissionMode: 'default',
    startedAtMs: lastActivityMs - 600_000,
    lastActivityMs,
    fileMtimeMs: lastActivityMs,
    fileSizeBytes: 1000,
    lastEntry: 'assistant_text',
    lastStopReason: 'end_turn',
    cache: null,
    contextTokens: 50_000,
    totalCostUsd: 1.25,
    ...over,
  };
}

export function ptyInfo(over: Partial<PtyInfo> = {}): PtyInfo {
  return {
    ptyId: 'pty-1',
    cwd: 'C:/work/alpha',
    program: 'claude',
    args: [],
    sessionId: null,
    profileId: 'claude',
    title: null,
    startedAtMs: T0 - 60_000,
    alive: true,
    exitCode: null,
    ...over,
  };
}

/** A session an agent process reports it is running. */
export function liveSession(over: Partial<LiveSession> = {}): LiveSession {
  return { sessionId: 'sess-1', status: 'idle', statusSinceMs: T0 - 60_000, cwd: 'C:/work/alpha', entrypoint: 'cli', ptyId: null, ...over };
}

/** A brief ready to pick up, two hours old. */
export function handoff(over: Partial<Handoff> = {}): Handoff {
  return {
    id: 'owner/alpha|a.md',
    folder: 'C:/work/alpha',
    file: 'docs/handoffs/a.md',
    status: 'open',
    goal: 'Finish the login page',
    session: 'writer-1',
    claimedBy: null,
    repo: 'owner/alpha',
    branch: 'feat/login',
    updated: '2026-11-29',
    mtimeMs: T0 - 2 * 3_600_000,
    ...over,
  };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks and zero-delay timers run. */
export async function settle(turns = 3): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0));
}

export class FakeClock implements Clock {
  #now: number;
  #next = 1;
  #timers = new Map<number, { fn: () => void; every: number; at: number }>();

  constructor(start = T0) {
    this.#now = start;
  }
  now(): number {
    return this.#now;
  }
  setInterval(fn: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { fn, every: ms, at: this.#now + ms });
    return id;
  }
  clearInterval(handle: unknown): void {
    this.#timers.delete(handle as number);
  }
  /** Moves time forward, firing every interval that comes due, in order. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      let due: { fn: () => void; every: number; at: number } | null = null;
      for (const t of this.#timers.values()) if (t.at <= end && (!due || t.at < due.at)) due = t;
      if (!due) break;
      this.#now = due.at;
      due.at += due.every;
      due.fn();
    }
    this.#now = end;
  }
  get timerCount(): number {
    return this.#timers.size;
  }
}

export interface FakeApi extends SessionsApi {
  /** What `sessions_scan` reads from. Change it between polls to simulate new activity. */
  sessions: SessionSummary[];
  /** What `pty_list` returns at start. */
  ptys: PtyInfo[];
  /** What `sessions_live` returns. */
  live: LiveSession[];
  transcripts: Record<string, TranscriptEntry[]>;
  agents: Record<string, SessionAgent[]>;
  /** What session_metrics finds, by session id; one not here has no usage. */
  metrics: Record<string, SessionMetrics>;
  /** Replace to control session_metrics. */
  metricsImpl: (storeKey: string, id: string) => Promise<SessionMetrics>;
  snapshots: Record<string, string>;
  /** What `handoffs_scan` finds, whatever folders it is given. */
  handoffs: Handoff[];
  /** Each brief's text, by its file. */
  briefs: Record<string, string>;
  /** What `work_graph_read` finds, by folder; a folder not here has none. */
  graphs: Record<string, WorkGraphFile>;
  /** What `git_changes` finds, by folder; a folder not here is not a repository. */
  changes: Record<string, GitChanges>;
  /** What `git_diff` returns, by path, whatever the folder. */
  diffs: Record<string, FileDiff>;
  calls: { name: string; args: unknown[] }[];
  /** Replace to control a call: return a pending promise, reject, and so on. */
  scanImpl: (modifiedSinceMs?: number) => Promise<SessionSummary[]>;
  liveImpl: () => Promise<LiveSession[]>;
  spawnImpl: (req: PtySpawnRequest) => Promise<PtyInfo>;
  snapshotImpl: (ptyId: string) => Promise<PtySnapshot>;
  writeImpl: (ptyId: string, data: string) => Promise<void>;
  resizeImpl: (ptyId: string, cols: number, rows: number) => Promise<void>;
  pickImpl: () => Promise<string | null>;
  handoffsImpl: (folders: string[]) => Promise<Handoff[]>;
  handoffSetPriorityImpl: (folder: string, file: string, priority: HandoffPriority | null) => Promise<void>;
  changesImpl: (folder: string) => Promise<GitChanges>;
  diffImpl: (folder: string, path: string, untracked: boolean) => Promise<FileDiff>;
  createWorktreeImpl: (folder: string, name: string) => Promise<{ path: string; branch: string }>;
  openImpl: (path: string, line?: number, col?: number, cwd?: string) => Promise<OpenedFile>;
  chatOpenImpl: (req: ChatOpenRequest) => Promise<void>;
  chatsListImpl: () => Promise<ChatListing[]>;
  chatSendImpl: (channelId: string, uuid: string, text: string) => Promise<void>;
  chatCancelImpl: (channelId: string, uuid: string) => Promise<void>;
  chatAnswerImpl: () => Promise<AnswerOutcome>;
  attachImpl: (channelId: string) => Promise<ChatSnapshot>;
  queryImpl: () => Promise<unknown>;
  emitChat(channelId: string, seq: number, event: ChatEvent): void;
  callsTo(name: string): unknown[][];
  /** Emits output at the pty's stream position, or at `offset` to replay an earlier chunk. */
  emitData(ptyId: string, text: string, offset?: number): void;
  emitExit(ptyId: string, exitCode: number | null): void;
  /** Says the window has been shown, or hidden to the tray or minimised (`window-shown`). */
  showWindow(shown: boolean): void;
}

export function fakeApi(init: { sessions?: SessionSummary[]; ptys?: PtyInfo[]; now?: () => number } = {}): FakeApi {
  const dataHandlers = new Set<(e: PtyDataEvent) => void>();
  const exitHandlers = new Set<(e: PtyExitEvent) => void>();
  const chatHandlers = new Set<(e: ChatEnvelope) => void>();
  const shownHandlers = new Set<(shown: boolean) => void>();
  const now = init.now ?? (() => T0);
  const chatCall = (name: string, ...args: unknown[]) => void api.calls.push({ name, args });
  const b64 = (text: string) => encodeBase64(new TextEncoder().encode(text));
  const byteLength = (text: string) => new TextEncoder().encode(text).length;
  // How many bytes each pty has emitted. What a snapshot holds at first was emitted before.
  const emitted = new Map<string, number>();
  const position = (ptyId: string) => emitted.get(ptyId) ?? byteLength(api.snapshots[ptyId] ?? '');

  const api: FakeApi = {
    sessions: init.sessions ?? [],
    ptys: init.ptys ?? [],
    live: [],
    transcripts: {},
    agents: {},
    metrics: {},
    metricsImpl: async (_storeKey, id) => structuredClone(api.metrics[id] ?? { models: [], agentFiles: 0 }),
    snapshots: {},
    handoffs: [],
    briefs: {},
    graphs: {},
    changes: {},
    diffs: {},
    calls: [],
    scanImpl: async (since) =>
      structuredClone(since === undefined ? api.sessions : api.sessions.filter((s) => s.fileMtimeMs >= since)),
    liveImpl: async () => structuredClone(api.live),
    spawnImpl: async (req) => ({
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
    }),
    snapshotImpl: async (ptyId) => ({ dataB64: b64(api.snapshots[ptyId] ?? ''), endOffset: position(ptyId) }),
    writeImpl: async () => {},
    resizeImpl: async () => {},
    pickImpl: async () => 'C:/work/picked',
    handoffsImpl: async () => structuredClone(api.handoffs),
    handoffSetPriorityImpl: async (folder, file, priority) => {
      const h = api.handoffs.find((x) => x.folder === folder && x.file === file);
      if (h) {
        h.priority = priority;
        h.mtimeMs = now();
      }
    },
    changesImpl: async (folder) =>
      structuredClone(api.changes[folder] ?? { repo: false, root: '', branch: null, unborn: false, files: [], more: false }),
    diffImpl: async (_folder, path) => {
      const diff = api.diffs[path];
      if (!diff) throw new Error(`no diff for ${path}`);
      return structuredClone(diff);
    },
    createWorktreeImpl: async (folder, name) => {
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || 'lane-1';
      const clean = folder.replace(/\\/g, '/').replace(/\/+$/, '');
      const cut = clean.lastIndexOf('/');
      const parent = cut > 0 ? clean.slice(0, cut) : '';
      const repo = cut >= 0 ? clean.slice(cut + 1) : clean;
      return { path: `${parent ? `${parent}/` : ''}${repo}-wt/${slug}`, branch: `feat/${slug}` };
    },
    openImpl: async () => ({ with: 'editor', note: null }),
    chatOpenImpl: async () => {},
    chatsListImpl: async () => [],
    chatSendImpl: async () => {},
    chatCancelImpl: async () => {},
    chatAnswerImpl: async () => 'ok',
    attachImpl: async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [] }),
    queryImpl: async () => null,
    emitChat(channelId, seq, event) {
      for (const h of chatHandlers) h({ channelId, seq, event: structuredClone(event) });
    },
    callsTo: (name) => api.calls.filter((c) => c.name === name).map((c) => c.args),
    emitData(ptyId, text, offset = position(ptyId)) {
      emitted.set(ptyId, Math.max(position(ptyId), offset + byteLength(text)));
      for (const h of dataHandlers) h({ ptyId, offset, dataB64: b64(text) });
    },
    emitExit(ptyId, exitCode) {
      for (const h of exitHandlers) h({ ptyId, exitCode });
    },

    sessionsScan(modifiedSinceMs) {
      api.calls.push({ name: 'sessionsScan', args: [modifiedSinceMs] });
      return api.scanImpl(modifiedSinceMs);
    },
    sessionsLive() {
      api.calls.push({ name: 'sessionsLive', args: [] });
      return api.liveImpl();
    },
    async sessionTranscript(storeKey, id, maxEntries, source) {
      api.calls.push({
        name: 'sessionTranscript',
        args: source === undefined ? [storeKey, id, maxEntries] : [storeKey, id, maxEntries, source],
      });
      // As Rust's validate_component does.
      if (!storeKey) throw `invalid store key: ""`;
      return api.transcripts[id] ?? [];
    },
    async sessionAgents(storeKey, id, source) {
      api.calls.push({
        name: 'sessionAgents',
        args: source === undefined ? [storeKey, id] : [storeKey, id, source],
      });
      if (!storeKey) throw `invalid store key: ""`;
      return api.agents[id] ?? [];
    },
    async sessionMetrics(storeKey, id, source) {
      api.calls.push({
        name: 'sessionMetrics',
        args: source === undefined ? [storeKey, id] : [storeKey, id, source],
      });
      if (!storeKey) throw `invalid store key: ""`;
      return api.metricsImpl(storeKey, id);
    },
    ptySpawn(req) {
      api.calls.push({ name: 'ptySpawn', args: [req] });
      return api.spawnImpl(req);
    },
    async ptyWrite(ptyId, data) {
      api.calls.push({ name: 'ptyWrite', args: [ptyId, data] });
      return api.writeImpl(ptyId, data);
    },
    async ptyResize(ptyId, cols, rows) {
      api.calls.push({ name: 'ptyResize', args: [ptyId, cols, rows] });
      return api.resizeImpl(ptyId, cols, rows);
    },
    async ptyKill(ptyId) {
      api.calls.push({ name: 'ptyKill', args: [ptyId] });
    },
    async ptyForget(ptyId) {
      api.calls.push({ name: 'ptyForget', args: [ptyId] });
    },
    async ptyList() {
      api.calls.push({ name: 'ptyList', args: [] });
      return structuredClone(api.ptys);
    },
    ptySnapshot(ptyId) {
      api.calls.push({ name: 'ptySnapshot', args: [ptyId] });
      return api.snapshotImpl(ptyId);
    },
    pickFolder(startDir) {
      api.calls.push({ name: 'pickFolder', args: [startDir] });
      return api.pickImpl();
    },
    handoffsScan(folders) {
      api.calls.push({ name: 'handoffsScan', args: [folders] });
      return api.handoffsImpl(folders);
    },
    openInEditor(path, line, col, cwd) {
      api.calls.push({ name: 'openInEditor', args: [path, line, col, cwd] });
      return api.openImpl(path, line, col, cwd);
    },
    async handoffRead(folder, file) {
      api.calls.push({ name: 'handoffRead', args: [folder, file] });
      const text = api.briefs[file];
      if (text === undefined) throw new Error(`no such brief: ${file}`);
      return text;
    },
    async handoffCreate(req) {
      api.calls.push({ name: 'handoffCreate', args: [req] });
      const slug = (req.slug || req.goal).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'task';
      const file = `docs/handoffs/spinoff-${slug}.md`;
      const created: Handoff = {
        id: `owner/repo|spinoff-${slug}.md`,
        folder: req.folder,
        file,
        status: 'open',
        goal: req.goal.trim(),
        session: null,
        claimedBy: null,
        repo: 'owner/repo',
        branch: 'main',
        updated: '2026-12-11',
        mtimeMs: now(),
        kind: 'spinoff',
        parentSession: req.parentSession ?? null,
        queue: req.queue ?? null,
        priority: req.priority ?? null,
      };
      api.handoffs = [created, ...api.handoffs];
      api.briefs[file] = `# Spinoff — ${created.goal}\n\n${req.body ?? ''}\n`;
      return structuredClone(created);
    },
    async handoffClose(folder, file) {
      api.calls.push({ name: 'handoffClose', args: [folder, file] });
      api.handoffs = api.handoffs.filter((h) => !(h.folder === folder && h.file === file));
    },
    async handoffSetPriority(folder, file, priority) {
      api.calls.push({ name: 'handoffSetPriority', args: [folder, file, priority] });
      return api.handoffSetPriorityImpl(folder, file, priority);
    },
    async workGraphRead(folder) {
      api.calls.push({ name: 'workGraphRead', args: [folder] });
      const file = api.graphs[folder];
      return file ? structuredClone(file) : null;
    },
    async gitCheckpoints(folder, sessionId) {
      api.calls.push({ name: 'gitCheckpoints', args: [folder, sessionId] });
      return [];
    },
    async gitRevertCheckpoint(folder, sessionId, turn, latest) {
      api.calls.push({ name: 'gitRevertCheckpoint', args: [folder, sessionId, turn, latest] });
    },
    gitChanges(folder, scope) {
      api.calls.push({ name: 'gitChanges', args: scope ? [folder, scope] : [folder] });
      return api.changesImpl(folder);
    },
    gitDiff(folder, path, untracked, scope) {
      api.calls.push({ name: 'gitDiff', args: scope ? [folder, path, scope] : [folder, path, untracked] });
      return api.diffImpl(folder, path, untracked);
    },
    createWorktree(folder, name) {
      api.calls.push({ name: 'createWorktree', args: [folder, name] });
      return api.createWorktreeImpl(folder, name);
    },
    onPtyData(handler) {
      dataHandlers.add(handler);
      return () => dataHandlers.delete(handler);
    },
    onPtyExit(handler) {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    chatOpen(req) {
      chatCall('chatOpen', req);
      return api.chatOpenImpl(req);
    },
    chatSend(channelId, uuid, text, delivery) {
      chatCall('chatSend', channelId, uuid, text, ...(delivery === undefined ? [] : [delivery]));
      return api.chatSendImpl(channelId, uuid, text);
    },
    chatCancel(channelId, uuid) {
      chatCall('chatCancel', channelId, uuid);
      return api.chatCancelImpl(channelId, uuid);
    },
    async chatInterrupt(channelId) {
      chatCall('chatInterrupt', channelId);
    },
    async chatSetMode(channelId, mode) {
      chatCall('chatSetMode', channelId, mode);
    },
    async chatSetModel(channelId, model) {
      chatCall('chatSetModel', channelId, model);
    },
    chatAnswer(channelId, requestId, result) {
      chatCall('chatAnswer', channelId, requestId, result);
      return api.chatAnswerImpl();
    },
    chatQuery(channelId, method, args) {
      chatCall('chatQuery', channelId, method, args);
      return api.queryImpl();
    },
    async chatClose(channelId) {
      chatCall('chatClose', channelId);
    },
    chatAttach(channelId) {
      chatCall('chatAttach', channelId);
      return api.attachImpl(channelId);
    },
    async chatsList() {
      chatCall('chatsList');
      return api.chatsListImpl();
    },
    onChatEvent(handler) {
      chatHandlers.add(handler);
      return () => chatHandlers.delete(handler);
    },
    onWindowShown(handler) {
      shownHandlers.add(handler);
      return () => shownHandlers.delete(handler);
    },
    showWindow(shown) {
      for (const h of shownHandlers) h(shown);
    },
    async ready() {},
  };
  return api;
}

/** A config store that keeps its document in memory. `saved()` is what was last written. */
export function memoryConfig(initial: Partial<AppConfig> = {}): { store: AppConfigStore; saved: () => AppConfig } {
  let doc: AppConfig = { ...defaultConfig(), ...initial };
  const store = new AppConfigStore(
    {
      get: async () => structuredClone(doc),
      set: async (config) => {
        doc = structuredClone(config);
      },
    },
    0,
  );
  return { store, saved: () => doc };
}

export class FakeTerminal implements TerminalAdapter {
  container: HTMLElement | null = null;
  written: Uint8Array[] = [];
  fits = 0;
  focuses = 0;
  disposed = false;
  size: TerminalSize = { cols: 90, rows: 28 };
  /** The size it was made at, and what it was given to call. */
  initialSize: TerminalSize | undefined;
  hooks: TerminalHooks | undefined;
  /** What it was asked to find, in order. */
  finds: { query: string; direction: 'next' | 'previous'; incremental: boolean }[] = [];
  findsEnded = 0;
  /** Each look it was given after it was made. */
  themes: TerminalTheme[] = [];
  #handlers = new Set<(data: string) => void>();
  #found = new Set<(found: FindResult) => void>();

  find(query: string, direction: 'next' | 'previous', incremental = false): void {
    this.finds.push({ query, direction, incremental });
  }
  onFound(handler: (found: FindResult) => void): () => void {
    this.#found.add(handler);
    return () => this.#found.delete(handler);
  }
  endFind(): void {
    this.findsEnded++;
  }
  setTheme(theme: TerminalTheme): void {
    this.themes.push(theme);
  }
  /** What looking found. */
  found(result: FindResult): void {
    for (const h of this.#found) h(result);
  }

  open(container: HTMLElement): void {
    this.container = container;
  }
  /** Parses at once. Like a real terminal, it answers "what are you?" through its input. */
  write(bytes: Uint8Array, parsed?: () => void): void {
    this.written.push(bytes);
    if (new TextDecoder().decode(bytes).includes('\x1b[c')) this.type('\x1b[?1;2c');
    parsed?.();
  }
  onInput(handler: (data: string) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }
  fit(): TerminalSize | null {
    this.fits++;
    return this.container ? this.size : null;
  }
  focus(): void {
    this.focuses++;
  }
  dispose(): void {
    this.disposed = true;
  }
  /** Everything written so far, as text. */
  get text(): string {
    const decoder = new TextDecoder();
    return this.written.map((b) => decoder.decode(b, { stream: true })).join('');
  }
  /** The operator types. */
  type(data: string): void {
    for (const h of this.#handlers) h(data);
  }
  /** What was pasted into it, in order. Pasted text arrives as typed. */
  pasted: string[] = [];
  paste(text: string): void {
    this.pasted.push(text);
    this.type(text);
  }
}

export function fakeTerminals(): { made: FakeTerminal[]; factory: TerminalFactory } {
  const made: FakeTerminal[] = [];
  return {
    made,
    factory: async (_theme, hooks, size) => {
      const term = new FakeTerminal();
      term.hooks = hooks;
      term.initialSize = size;
      made.push(term);
      return term;
    },
  };
}
