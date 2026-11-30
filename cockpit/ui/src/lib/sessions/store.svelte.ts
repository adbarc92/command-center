// The Sessions view's state: every session summary, the terminals this app hosts, the open
// tabs and the persisted layout. One instance per mounted view.
//
// Sessions    A full `sessions_scan` at start, then a poll every 3 s asking only for what
//             changed since the newest file time seen (minus 2 s of slack), merged by id. A
//             poll never overlaps itself, and a failed one leaves the data as it was. A file that
//             could not be read is asked for again, less and less often.
// Live        With each poll, what the agent processes on this machine report of themselves
//             (`sessions_live`). It decides the status of a session and which session a terminal
//             here hosts: after /clear or /resume in one, its tab and its row follow. Without it
//             (the agent does not say, the call fails) everything goes by the transcripts.
// Clock       One `now` for every countdown. It ticks each second while the view is in front
//             and the document is visible; otherwise it only moves when a poll finishes.
// Terminals   `ptys` is the registry of terminals the backend holds for this app. Their
//             output goes through a channel per pty, so bytes that arrive before the terminal
//             widget exists are kept, and a terminal that was already running (the webview
//             reloaded, the window came back from the tray) gets its snapshot before anything
//             live. Every byte has a position in the pty's stream, so live output the snapshot
//             already covers is dropped. Input and resizes go out one call at a time per pty.
// Tabs        A tab is `s:<sessionId>` or, for a plain terminal, `t:<ptyId>`. A session tab
//             shows the terminal while one hosts the session and the transcript otherwise, so
//             resuming or ending a session never changes which tab it is.

import { appConfig } from '../config.svelte';
import { resumeProfileFor, substituteArgs } from './args';
import type { SessionsApi } from './api';
import { cacheState } from './cache';
import {
  decodeBase64,
  displayHost,
  displayText,
  errorText,
  networkHost,
  normalizePath,
  projectKey,
  sessionTitle,
  terminalTitle,
} from './format';
import { deriveStatus, EXTERNAL_ACTIVE_MS, quietMs, writtenElsewhere, type HostState, type StatusInfo } from './status';
import type { TerminalSize } from './terminal';
import {
  buildTree,
  FILTER_PROJECT_LIMIT,
  groupProjects,
  PER_PROJECT_LIMIT,
  SHOW_MORE_STEP,
  type ProjectGroup,
  type ProjectTree,
} from './tree';
import type {
  AppConfig,
  LaunchProfile,
  LiveSession,
  PtyDataEvent,
  PtyExitEvent,
  PtyInfo,
  PtySpawnRequest,
  SessionSummary,
  Workspace,
} from './types';

export const POLL_MS = 3000;
export const TICK_MS = 1000;
export const SCAN_SLACK_MS = 2000;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 520;
export const SIDEBAR_DEFAULT = 280;
/** Output kept for a pty whose terminal widget has not attached yet. */
const PENDING_BYTES_MAX = 4 * 1024 * 1024;
/** Exits remembered for ptys this store does not know yet. */
const EARLY_EXITS_MAX = 256;
/** The size a pty starts with before its terminal has been measured. */
const DEFAULT_SIZE = { cols: 100, rows: 30 };
/** Where the sizes of running terminals outlive a reload of the window. */
const SIZES_KEY = 'command-center.pty-sizes';
/** Where the sessions that terminals have moved to, and the tabs, outlive a reload of the window. */
const HOSTS_KEY = 'command-center.pty-hosts';
/** How often a file that could not be read is asked for again, and how many times. */
const UNREAD_RETRY_MAX_MS = 300_000;
const UNREAD_RETRIES = 10;
/** A session is gone from its terminal after this many polls in a row without it. */
const LIVE_MISSES = 2;
/** A call that has not answered for this long has failed. */
const LIVE_TIMEOUT_MS = 10_000;

export interface Clock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/** The part of the app's config store this store uses. `appConfig` satisfies it. */
export interface ConfigPort {
  readonly value: AppConfig;
  load(): Promise<void>;
  update(change: (draft: AppConfig) => void): void;
  /** Calls `fn` when the saved config is read after all, following a failure. */
  onRecovered?(fn: () => void): () => void;
}

export interface SessionsStoreOptions {
  api: SessionsApi;
  clock?: Clock;
  config?: ConfigPort;
  /** Makes session and pty ids. Defaults to `crypto.randomUUID()`. */
  newId?: () => string;
}

/** What this view keeps under `config.ui.sessions`. */
interface SessionsUiState {
  sidebarWidth: number;
  inspectorOpen: boolean;
  collapsed: string[];
  openTabs: string[];
  selectedTab: string | null;
}

/** `parsed`, when given, is to be called once these bytes have been processed. */
export type TerminalSink = (bytes: Uint8Array, parsed?: () => void) => void;

/** A folder on another machine that something wants to start a process in. */
export interface NetworkPrompt {
  host: string;
  folder: string;
  answer(allowed: boolean): void;
}

/** A session that seems to be running elsewhere and is about to be resumed here as well. */
export interface ResumePrompt {
  sessionId: string;
  title: string;
  answer(resume: boolean): void;
}

interface OutputChunk {
  /** The stream position of the first byte. */
  offset: number;
  bytes: Uint8Array;
}

interface Channel {
  /** live: pass bytes on. await-attach: a snapshot will cover them. snapshotting: hold them. */
  mode: 'live' | 'await-attach' | 'snapshotting';
  sink: TerminalSink | null;
  pending: Uint8Array[];
  pendingBytes: number;
  held: OutputChunk[];
  /** The stream position of the next byte to show; anything below it has been. */
  next: number;
  /** Started here, and none of its output has been given to a widget yet. */
  unseen: boolean;
  /** Counts attachments, so a snapshot asked for by an earlier one is ignored. */
  attachment: number;
}

/** What is known about the sessions running in one terminal, besides the one it hosts. */
interface Follow {
  /** A plain terminal's own title, while it hosts an agent started in it by hand. */
  plain: { title: string | null } | null;
  /** Polls in a row without the session it hosts. */
  misses: number;
  /** The session it hosted before that one. */
  left: string | null;
  /** Sessions seen beside the hosted one: those of agents that one runs itself. */
  beside: Set<string>;
}

/** What a terminal hosts now. The backend knows only what it was started for. */
interface Hosted {
  sessionId: string | null;
  title: string | null;
  plain: Follow['plain'];
  left: Follow['left'];
}

interface Remembered extends Pick<SessionsUiState, 'openTabs' | 'selectedTab'> {
  hosts: Record<string, Hosted>;
}

/** Where the operator was when something was started. */
interface Mark {
  selectedTab: string | null;
  focusTick: number;
  uses: number;
}

/** What a tab shows, resolved against the current data. */
export type TabView =
  | {
      kind: 'session';
      key: string;
      sessionId: string;
      title: string;
      /** Null until the agent has written its transcript. */
      summary: SessionSummary | null;
      /** The terminal hosting the session here, running or ended. */
      pty: PtyInfo | null;
    }
  | { kind: 'terminal'; key: string; title: string; pty: PtyInfo };

export interface Attention {
  working: SessionSummary[];
  waiting: SessionSummary[];
  /** Among sessions hosted here with a live cache, the one that goes cold soonest. */
  soonest: { summary: SessionSummary; label: string; remainingMs: number } | null;
}

export const sessionTab = (sessionId: string): string => `s:${sessionId}`;
export const terminalTab = (ptyId: string): string => `t:${ptyId}`;

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** The summary of a file that could not be read, or had nothing in it: only its name is known. */
function unread(s: SessionSummary): boolean {
  return !s.projectDir && s.title === null && s.startedAtMs === null && s.lastEntry === null;
}

/** Which of two transcripts of one session to show. Total, so the scan order does not matter. */
function newerCopy(a: SessionSummary, b: SessionSummary): boolean {
  if (unread(a) !== unread(b)) return unread(b);
  if (a.lastActivityMs !== b.lastActivityMs) return a.lastActivityMs > b.lastActivityMs;
  if (a.fileMtimeMs !== b.fileMtimeMs) return a.fileMtimeMs > b.fileMtimeMs;
  return `${a.source}\n${a.storeKey}` <= `${b.source}\n${b.storeKey}`;
}

function readSizes(): Map<string, TerminalSize> {
  const sizes = new Map<string, TerminalSize>();
  const valid = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
  try {
    const saved = JSON.parse(sessionStorage.getItem(SIZES_KEY) ?? '{}') as Record<string, unknown>;
    for (const [ptyId, size] of Object.entries(saved)) {
      const [cols, rows] = Array.isArray(size) ? size : [];
      if (valid(cols) && valid(rows)) sizes.set(ptyId, { cols, rows });
    }
  } catch {
    // Nothing remembered: a terminal not shown yet is laid out at the default size.
  }
  return sizes;
}

function readRemembered(): Remembered {
  const remembered: Remembered = { hosts: {}, openTabs: [], selectedTab: null };
  const textOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
  try {
    const saved = JSON.parse(sessionStorage.getItem(HOSTS_KEY) ?? '{}') as Partial<Record<keyof Remembered, unknown>>;
    remembered.openTabs = asStringArray(saved.openTabs);
    if (typeof saved.selectedTab === 'string') remembered.selectedTab = saved.selectedTab;
    for (const [ptyId, h] of Object.entries((saved.hosts ?? {}) as Record<string, Hosted | null>)) {
      const valid = h && textOrNull(h.sessionId) && textOrNull(h.title) && textOrNull(h.left);
      if (valid && (h.plain === null || textOrNull(h.plain?.title))) remembered.hosts[ptyId] = h;
    }
  } catch {
    // Nothing remembered: the sessions are the ones the backend knows, and the tabs the saved ones.
  }
  return remembered;
}

export class SessionsStore {
  readonly api: SessionsApi;
  #clock: Clock;
  #config: ConfigPort;
  #newId: () => string;

  /** Every session the scans have returned, in no particular order. */
  sessions = $state.raw<SessionSummary[]>([]);
  /** Terminals the backend holds for this app, running or ended and not yet forgotten. */
  ptys = $state.raw<PtyInfo[]>([]);
  /** The shared clock for countdowns and status. */
  now = $state(0);
  /** When the data last changed; the tree's recency window is measured from it. */
  dataNow = $state(0);
  /** True once the first scan has finished, whether or not it worked. */
  ready = $state(false);
  /** The last scan failure in words; null while scans are working. */
  scanError = $state<string | null>(null);

  tabs = $state.raw<string[]>([]);
  selectedTab = $state<string | null>(null);
  /** Bumped whenever a tab is chosen, so its terminal takes focus even if already in front. */
  focusTick = $state(0);
  /** Why a tab's last resume failed, by tab key. */
  tabErrors = $state.raw<Record<string, string>>({});
  /** The question to put to the operator before a process starts in a network folder. */
  readonly networkPrompt = $derived.by((): NetworkPrompt | null => this.#networkPrompts[0] ?? null);
  /** The question to put to the operator before a second process starts on a session. */
  readonly resumePrompt = $derived.by((): ResumePrompt | null => this.#resumePrompts[0] ?? null);
  /** What agent processes report of themselves, by session id. Empty when nothing is known. */
  live = $state.raw<ReadonlyMap<string, LiveSession>>(new Map());

  filter = $state('');
  showOlder = $state(false);
  sidebarWidth = $state(SIDEBAR_DEFAULT);
  inspectorOpen = $state(true);
  collapsed = $state.raw<ReadonlySet<string>>(new Set());
  opened = $state.raw<ReadonlySet<string>>(new Set());
  limits = $state.raw<Readonly<Record<string, number>>>({});

  #networkPrompts = $state.raw<NetworkPrompt[]>([]);
  #resumePrompts = $state.raw<ResumePrompt[]>([]);
  /** When the last terminal here that ran a session ended, or moved on to another session. */
  #endedAt = $state.raw<ReadonlyMap<string, number>>(new Map());

  #index = new Map<string, SessionSummary>();
  /** Every transcript found for a session id, by store folder: the same id can be in several. */
  #copies = new Map<string, Map<string, SessionSummary>>();
  #newestMtimeMs = 0;
  #polling = false;
  /** When the `sessions_live` call now out was made. */
  #liveAskedAt: number | null = null;
  /** Files that could not be read, by copy: which, when to ask for each again, how often yet. */
  #unread = new Map<string, { mtimeMs: number; dueAt: number; delayMs: number; tries: number }>();
  #follows = new Map<string, Follow>();
  /** Ended terminals that have been dropped. What was reported about them may outlast them. */
  #gone = new Set<string>();
  /** Counts what the operator does in running terminals. */
  #uses = 0;
  #sizes = readSizes();
  /** From before a reload of the window. Its `hosts` go once the terminals have been listed. */
  #remembered = readRemembered();
  #pollHandle: unknown = null;
  #tickHandle: unknown = null;
  #active = true;
  #started = false;
  #stopped = false;
  #restored = false;
  #unsubs: (() => void)[] = [];
  #channels = new Map<string, Channel>();
  /** Calls waiting behind the one in progress, per pty. Absent when none is. */
  #calls = new Map<string, (() => Promise<void>)[]>();
  #earlyExits = new Map<string, number | null>();
  /** Sessions being started or resumed right now. */
  #launching = new Set<string>();
  /** New sessions being started right now, by folder and profile. */
  #starting = new Map<string, Promise<void>>();
  /** Hosts the operator has agreed to contact. Never saved. */
  #allowedHosts = new Set<string>();
  #lastSize = DEFAULT_SIZE;

  constructor(options: SessionsStoreOptions) {
    this.api = options.api;
    this.#clock = options.clock ?? systemClock;
    this.#config = options.config ?? appConfig;
    this.#newId = options.newId ?? (() => crypto.randomUUID());
    this.now = this.#clock.now();
    this.dataNow = this.now;
  }

  // ── derived ────────────────────────────────────────────────────────────────

  readonly config = $derived.by(() => this.#config.value);
  readonly profiles = $derived(this.config.profiles);
  readonly workspaces = $derived(this.config.workspaces);

  readonly byId = $derived.by(() => new Map(this.sessions.map((s) => [s.id, s])));

  /** The terminal hosting each session here: the running one if there is one, else the newest. */
  readonly hostBySession = $derived.by(() => {
    const hosts = new Map<string, PtyInfo>();
    for (const p of this.ptys) {
      if (!p.sessionId) continue;
      const cur = hosts.get(p.sessionId);
      if (!cur || (p.alive && !cur.alive) || (p.alive === cur.alive && p.startedAtMs > cur.startedAtMs)) {
        hosts.set(p.sessionId, p);
      }
    }
    return hosts;
  });

  readonly hostedIds = $derived.by(() => new Set(this.hostBySession.keys()));
  readonly runningIds = $derived.by(
    () => new Set([...this.hostBySession].filter(([, pty]) => pty.alive).map(([sessionId]) => sessionId)),
  );

  /** Rows for sessions started here that no scan has returned yet, built from their terminal. */
  readonly provisional = $derived.by(() => {
    const rows: SessionSummary[] = [];
    for (const [sessionId, pty] of this.hostBySession) {
      if (this.byId.has(sessionId)) continue;
      rows.push({
        id: sessionId,
        source: this.profiles.find((p) => p.id === pty.profileId)?.source ?? '',
        storeKey: '',
        projectDir: this.live.get(sessionId)?.cwd || pty.cwd,
        title: pty.title,
        lastPrompt: null,
        gitBranch: null,
        model: null,
        permissionMode: null,
        startedAtMs: pty.startedAtMs,
        lastActivityMs: pty.startedAtMs,
        fileMtimeMs: pty.startedAtMs,
        fileSizeBytes: 0,
        lastEntry: null,
        lastStopReason: null,
        cache: null,
        contextTokens: null,
        totalCostUsd: null,
      });
    }
    return rows;
  });

  /** Plain terminals: ptys that host no session. */
  readonly terminals = $derived(this.ptys.filter((p) => !p.sessionId));

  readonly groups: ProjectGroup[] = $derived.by(() =>
    groupProjects(
      this.provisional.length ? [...this.sessions, ...this.provisional] : this.sessions,
      this.terminals,
      this.workspaces,
    ),
  );

  readonly tree: ProjectTree = $derived.by(() =>
    buildTree(this.groups, {
      nowMs: this.dataNow,
      filter: this.filter,
      limits: this.limits,
      showOlder: this.showOlder,
      collapsed: this.collapsed,
      opened: this.opened,
      hostedIds: this.hostedIds,
      runningIds: this.runningIds,
    }),
  );

  readonly tabViews: TabView[] = $derived.by(() =>
    this.tabs.map((key) => this.#resolveTab(key)).filter((t): t is TabView => t !== null),
  );

  readonly selected: TabView | null = $derived.by(
    () => this.tabViews.find((t) => t.key === this.selectedTab) ?? null,
  );

  /** What the status bar reports. Only hosted, live or recently written sessions can be non-idle. */
  readonly attention: Attention = $derived.by(() => {
    const now = this.now;
    const working: SessionSummary[] = [];
    const waiting: SessionSummary[] = [];
    let soonest: Attention['soonest'] = null;
    const consider = (s: SessionSummary, provisional: boolean) => {
      const pty = this.hostBySession.get(s.id);
      const live = this.#liveOf(s.id, pty);
      if (!pty && !live && quietMs(s, now) >= EXTERNAL_ACTIVE_MS) return;
      const { status } = deriveStatus(provisional ? null : s, this.#host(s.id, pty), now, live);
      if (status === 'working') working.push(s);
      else if (status === 'waiting') waiting.push(s);
      if (pty?.alive) {
        const cache = cacheState(s.cache, now);
        if (cache && cache.remainingMs > 0 && (!soonest || cache.remainingMs < soonest.remainingMs)) {
          soonest = { summary: s, label: cache.label, remainingMs: cache.remainingMs };
        }
      }
    };
    for (const s of this.sessions) consider(s, false);
    for (const s of this.provisional) consider(s, true);
    return { working, waiting, soonest };
  });

  // ── lookups ────────────────────────────────────────────────────────────────

  #host(sessionId: string, pty: PtyInfo | null | undefined): HostState {
    return {
      hostedHere: !!pty,
      alive: !!pty?.alive,
      startedAtMs: pty?.startedAtMs,
      endedAtMs: this.#endedAt.get(sessionId),
    };
  }

  /** What the process running a session reports, unless that process has ended here since. */
  #liveOf(sessionId: string, pty: PtyInfo | null | undefined): LiveSession | null {
    const live = this.live.get(sessionId);
    if (!live) return null;
    if (pty?.alive || live.ptyId === null) return live;
    const ended = this.ptys.some((p) => p.ptyId === live.ptyId && !p.alive) || this.#gone.has(live.ptyId);
    return ended ? null : live;
  }

  /** The status of a session. A provisional row has no summary yet and reads as "Started". */
  statusOf(sessionId: string): StatusInfo {
    const pty = this.hostBySession.get(sessionId);
    return deriveStatus(
      this.byId.get(sessionId) ?? null,
      this.#host(sessionId, pty),
      this.now,
      this.#liveOf(sessionId, pty),
    );
  }

  /** True while a session that no terminal here is running seems to be running all the same. */
  runningElsewhere(sessionId: string): boolean {
    const pty = this.hostBySession.get(sessionId);
    if (pty?.alive) return false;
    if (this.#liveOf(sessionId, pty)) return true;
    const summary = this.byId.get(sessionId);
    return !!summary && writtenElsewhere(summary, this.#host(sessionId, pty), this.now);
  }

  profile(id: string | null | undefined): LaunchProfile | null {
    return this.profiles.find((p) => p.id === id) ?? null;
  }

  /** The profile that would resume this session, or null when none can. */
  resumeProfile(summary: SessionSummary): LaunchProfile | null {
    const pty = this.hostBySession.get(summary.id);
    return resumeProfileFor(this.profiles, summary.source, [pty?.profileId, this.config.defaultProfileId]);
  }

  workspaceFor(path: string): Workspace | null {
    const key = projectKey(path);
    return this.workspaces.find((w) => projectKey(w.path) === key) ?? null;
  }

  #resolveTab(key: string): TabView | null {
    if (key.startsWith('t:')) {
      const pty = this.ptys.find((p) => p.ptyId === key.slice(2));
      return pty ? { kind: 'terminal', key, title: terminalTitle(pty), pty } : null;
    }
    const sessionId = key.slice(2);
    const summary = this.byId.get(sessionId) ?? null;
    const pty = this.hostBySession.get(sessionId) ?? null;
    // Before the first scan a restored tab has neither; keep it, with a neutral title.
    if (!summary && !pty && this.ready) return null;
    const title = summary ? sessionTitle(summary) : pty ? sessionTitle({ title: pty.title, lastPrompt: null }) : 'Session';
    return { kind: 'session', key, sessionId, title, summary, pty };
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** Restores the saved layout, re-attaches running terminals, scans, and starts polling. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#unsubs.push(
      this.api.onPtyData((e) => this.#onData(e)),
      this.api.onPtyExit((e) => this.#onExit(e)),
    );
    if (typeof document !== 'undefined') {
      const onVisibility = () => this.#syncTick();
      document.addEventListener('visibilitychange', onVisibility);
      this.#unsubs.push(() => document.removeEventListener('visibilitychange', onVisibility));
    }

    await this.#config.load();
    if (this.#stopped) return;
    this.#restoreUi();
    const off = this.#config.onRecovered?.(() => {
      this.#restoreUi();
      if (this.ready) this.#pruneTabs();
    });
    if (off) this.#unsubs.push(off);

    try {
      await this.api.ready();
      this.#adopt(await this.api.ptyList());
    } catch (err) {
      this.scanError = `Could not list this app's terminals: ${errorText(err)}`;
    }
    if (this.#stopped) return;

    this.#pollHandle = this.#clock.setInterval(() => void this.poll(), POLL_MS);
    this.#syncTick();
    await this.poll();
    this.#pruneTabs();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#pollHandle !== null) this.#clock.clearInterval(this.#pollHandle);
    if (this.#tickHandle !== null) this.#clock.clearInterval(this.#tickHandle);
    this.#pollHandle = this.#tickHandle = null;
    for (const off of this.#unsubs) off();
    this.#unsubs = [];
    for (const prompt of [...this.#networkPrompts, ...this.#resumePrompts]) prompt.answer(false);
  }

  /** The shell says whether this view is in front. Countdowns stop ticking while it is not. */
  setActive(active: boolean): void {
    this.#active = active;
    this.#syncTick();
  }

  #syncTick(): void {
    if (!this.#started || this.#stopped) return;
    const visible = typeof document === 'undefined' || !document.hidden;
    const shouldTick = this.#active && visible;
    if (shouldTick && this.#tickHandle === null) {
      this.now = this.#clock.now();
      this.#tickHandle = this.#clock.setInterval(() => {
        this.now = this.#clock.now();
      }, TICK_MS);
    } else if (!shouldTick && this.#tickHandle !== null) {
      this.#clock.clearInterval(this.#tickHandle);
      this.#tickHandle = null;
    }
  }

  // ── scanning ───────────────────────────────────────────────────────────────

  /** One scan: full the first time (and after a failed first scan), incremental after. */
  async poll(): Promise<void> {
    void this.#pollLive();
    if (this.#polling || this.#stopped) return;
    this.#polling = true;
    // A file time later than this says nothing about what has been seen: a clock was wrong, or
    // the file changed during the scan. Trusting it would skip every change made before it.
    const startedAt = this.#clock.now();
    this.#newestMtimeMs = Math.min(this.#newestMtimeMs, startedAt);
    try {
      const due = [...this.#unread].filter(([, u]) => u.dueAt <= startedAt);
      const from = Math.min(this.#newestMtimeMs, ...due.map(([, u]) => u.mtimeMs));
      const since = this.#newestMtimeMs > 0 ? Math.max(0, from - SCAN_SLACK_MS) : undefined;
      const list = await this.api.sessionsScan(since);
      for (const [key, u] of due) {
        const delayMs = Math.min(u.delayMs * 2, UNREAD_RETRY_MAX_MS);
        if (u.tries + 1 >= UNREAD_RETRIES) this.#unread.set(key, { ...u, dueAt: Infinity });
        else this.#unread.set(key, { ...u, tries: u.tries + 1, delayMs, dueAt: startedAt + delayMs });
      }
      this.#merge(list, startedAt);
      this.scanError = null;
    } catch (err) {
      this.scanError = `Could not read sessions: ${errorText(err)}`;
    } finally {
      this.#polling = false;
      this.ready = true;
      this.now = this.#clock.now();
    }
  }

  #merge(list: readonly SessionSummary[], startedAt: number): void {
    let changed = false;
    for (const s of list) {
      this.#newestMtimeMs = Math.max(this.#newestMtimeMs, Math.min(s.fileMtimeMs, startedAt));
      const copyKey = `${s.source}\n${s.storeKey}`;
      let copies = this.#copies.get(s.id);
      if (!copies) this.#copies.set(s.id, (copies = new Map()));
      const prev = copies.get(copyKey);
      const unreadKey = `${s.id}\n${copyKey}`;
      if (unread(s)) {
        // Ask again later, and meanwhile keep what is known.
        if (this.#unread.get(unreadKey)?.mtimeMs !== s.fileMtimeMs) {
          this.#unread.set(unreadKey, { mtimeMs: s.fileMtimeMs, dueAt: startedAt + POLL_MS, delayMs: POLL_MS, tries: 0 });
        }
        if (prev && !unread(prev)) continue;
      } else this.#unread.delete(unreadKey);
      // The slack window returns the same rows again; only a real difference is a change.
      if (prev && JSON.stringify(prev) === JSON.stringify(s)) continue;
      copies.set(copyKey, s);
      const newest = [...copies.values()].reduce((a, b) => (newerCopy(a, b) ? a : b));
      if (this.#index.get(s.id) === newest) continue;
      this.#index.set(s.id, newest);
      changed = true;
    }
    if (changed) {
      this.sessions = [...this.#index.values()];
      this.dataNow = this.#clock.now();
    }
  }

  // ── live sessions ──────────────────────────────────────────────────────────

  /** Asks which sessions are running and what they are doing. Any failure means nothing is known. */
  async #pollLive(): Promise<void> {
    if (this.#stopped) return;
    const askedAt = this.#clock.now();
    if (this.#liveAskedAt !== null) {
      if (askedAt - this.#liveAskedAt >= LIVE_TIMEOUT_MS && this.live.size) this.live = new Map();
      return;
    }
    this.#liveAskedAt = askedAt;
    let list: LiveSession[] | null = null;
    try {
      const answer: unknown = await this.api.sessionsLive();
      if (Array.isArray(answer)) list = answer.filter((r) => typeof r?.sessionId === 'string');
    } catch {
      // Silently: the transcripts say enough to go on with.
    } finally {
      this.#liveAskedAt = null;
    }
    if (this.#stopped) return;
    if (this.#clock.now() - askedAt >= LIVE_TIMEOUT_MS) list = null;
    const live = new Map((list ?? []).map((r) => [r.sessionId, r]));
    if (JSON.stringify([...live]) !== JSON.stringify([...this.live])) this.live = live;
    if (list) this.#followLive(list);
  }

  /** Moves each running terminal to the session that is now running in it. */
  #followLive(list: readonly LiveSession[]): void {
    const moves = new Map<string, string>();
    for (const pty of this.ptys) {
      if (!pty.alive) continue;
      const inside = list.filter((r) => r.ptyId === pty.ptyId);
      const follow = this.#follow(pty.ptyId);
      if (inside.some((r) => r.sessionId === pty.sessionId)) {
        follow.misses = 0;
        // Where the one before it runs as well, that one was there first and runs this one.
        const viaCli = inside.some((r) => r.sessionId === pty.sessionId && r.entrypoint === 'cli');
        const first = inside.find((r) => r.sessionId === follow.left && (r.entrypoint === 'cli' || !viaCli));
        if (first) moves.set(pty.ptyId, first.sessionId);
        for (const r of inside) if (r.sessionId !== (first?.sessionId ?? pty.sessionId)) follow.beside.add(r.sessionId);
        continue;
      }
      // One poll without it could be a record caught half written.
      if (inside.length === 0) {
        if (follow.plain && ++follow.misses >= LIVE_MISSES) this.#giveBack(pty, follow.plain.title);
        continue;
      }
      const gone = pty.sessionId === null || ++follow.misses >= LIVE_MISSES;
      // An agent may run others. The one the operator talks to is started from the command line
      // (which those it runs may claim too) and is new here when it takes the place of another.
      const fresh = inside.filter((r) => !follow.beside.has(r.sessionId));
      let found = fresh.filter((r) => r.entrypoint === 'cli');
      if (found.length === 0 && gone) found = fresh.length ? fresh : inside;
      if (found.length > 1) found = found.filter((r) => r.entrypoint === 'cli');
      if (found.length === 1) moves.set(pty.ptyId, found[0].sessionId);
    }
    this.#rehost(moves);
  }

  #follow(ptyId: string): Follow {
    let follow = this.#follows.get(ptyId);
    if (!follow) this.#follows.set(ptyId, (follow = { plain: null, misses: 0, left: null, beside: new Set() }));
    return follow;
  }

  /** Makes these terminals the hosts of these sessions, all at once: they may exchange them. */
  #rehost(moves: Map<string, string>): void {
    // Two terminals on one session would share a tab, and one would be out of reach.
    const refused = ([, sessionId]: [string, string]) => {
      const host = this.hostBySession.get(sessionId);
      return this.#launching.has(sessionId) || (!!host?.alive && !moves.has(host.ptyId));
    };
    for (let no; (no = [...moves].find(refused)); ) moves.delete(no[0]);
    if (moves.size === 0) return;
    const taken = new Set(moves.values());
    const ended = this.ptys.filter((p) => !p.alive && p.sessionId !== null && taken.has(p.sessionId));
    const changes = this.ptys.flatMap((pty) => {
      const sessionId = moves.get(pty.ptyId);
      if (sessionId === undefined) return [];
      const follow = this.#follow(pty.ptyId);
      if (pty.sessionId === null) follow.plain = { title: pty.title };
      follow.left = follow.left === sessionId ? null : pty.sessionId;
      follow.misses = 0;
      follow.beside.delete(sessionId);
      const summary = this.byId.get(sessionId);
      return [{ pty, sessionId, title: summary ? sessionTitle(summary) : 'New session' }];
    });
    this.#setHosted(changes);
    for (const old of ended) void this.forget(old.ptyId);
  }

  /** The agent started by hand has ended; the terminal is a plain one again. */
  #giveBack(pty: PtyInfo, title: string | null): void {
    this.#follows.delete(pty.ptyId);
    this.#setHosted([{ pty, sessionId: null, title }]);
  }

  #setHosted(changes: readonly { pty: PtyInfo; sessionId: string | null; title: string | null }[]): void {
    const byPty = new Map(changes.map(({ pty, sessionId, title }) => [pty.ptyId, { sessionId, title }]));
    // Of several terminals claiming one session, the tab shows one; the others take no tab with them.
    const shown = changes.filter(({ pty }) => !pty.sessionId || this.hostBySession.get(pty.sessionId)?.ptyId === pty.ptyId);
    for (const { pty } of changes) this.#noteEnded(pty);
    this.ptys = this.ptys.map((p) => (byPty.has(p.ptyId) ? { ...p, ...byPty.get(p.ptyId) } : p));
    this.#moveTabs(new Map(shown.map(({ pty, sessionId }) => [this.#tabOf(pty), this.#tabOf({ ...pty, sessionId })])));
    this.#remember();
  }
  /** No terminal here runs its session any more. What it wrote until now was its own. */
  #noteEnded(pty: PtyInfo): void {
    if (pty.sessionId) this.#endedAt = new Map(this.#endedAt).set(pty.sessionId, this.#clock.now());
  }

  // ── terminals ──────────────────────────────────────────────────────────────

  #channel(ptyId: string): Channel {
    let ch = this.#channels.get(ptyId);
    if (!ch) {
      ch = { mode: 'live', sink: null, pending: [], pendingBytes: 0, held: [], next: 0, unseen: false, attachment: 0 };
      this.#channels.set(ptyId, ch);
    }
    return ch;
  }

  #deliver(ch: Channel, bytes: Uint8Array): void {
    if (ch.sink) {
      ch.sink(bytes);
      return;
    }
    ch.pending.push(bytes);
    ch.pendingBytes += bytes.length;
    while (ch.pendingBytes > PENDING_BYTES_MAX && ch.pending.length > 1) {
      ch.pendingBytes -= ch.pending.shift()!.length;
    }
  }

  #onData(event: PtyDataEvent): void {
    const ch = this.#channel(event.ptyId);
    // Output from before the snapshot is asked for is in the snapshot; do not show it twice.
    if (ch.mode === 'await-attach') return;
    const chunk = { offset: event.offset, bytes: decodeBase64(event.dataB64) };
    if (ch.mode === 'snapshotting') ch.held.push(chunk);
    else this.#deliverNew(ch, chunk);
  }

  /** Delivers the part of a chunk that lies past what has been shown. */
  #deliverNew(ch: Channel, { offset, bytes }: OutputChunk): void {
    const fresh = ch.next > offset ? bytes.subarray(ch.next - offset) : bytes;
    if (fresh.length === 0) return;
    ch.next = offset + bytes.length;
    this.#deliver(ch, fresh);
  }

  #onExit(event: PtyExitEvent): void {
    if (!this.ptys.some((p) => p.ptyId === event.ptyId)) {
      // The process ended before the call that started or listed it came back.
      this.#earlyExits.set(event.ptyId, event.exitCode);
      if (this.#earlyExits.size > EARLY_EXITS_MAX) {
        for (const oldest of this.#earlyExits.keys()) {
          this.#earlyExits.delete(oldest);
          break;
        }
      }
      return;
    }
    const pty = this.ptys.find((p) => p.ptyId === event.ptyId && p.alive);
    if (!pty) return;
    this.#noteEnded(pty);
    this.ptys = this.ptys.map((p) =>
      p.ptyId === event.ptyId ? { ...p, alive: false, exitCode: event.exitCode } : p,
    );
  }

  /** A pty as the backend described it, ended if its exit has been announced since. */
  #withExit(info: PtyInfo): PtyInfo {
    const known = this.ptys.find((p) => p.ptyId === info.ptyId);
    if (known && !known.alive) return { ...info, alive: false, exitCode: known.exitCode };
    if (!this.#earlyExits.has(info.ptyId)) return info;
    const exitCode = this.#earlyExits.get(info.ptyId) ?? null;
    this.#earlyExits.delete(info.ptyId);
    return info.alive ? { ...info, alive: false, exitCode } : info;
  }

  /** Takes over terminals that were already running in the backend. */
  #adopt(list: readonly PtyInfo[]): void {
    const known = new Set(this.ptys.map((p) => p.ptyId));
    const fresh = list.filter((p) => !known.has(p.ptyId)).map((p) => this.#withExit(this.#asRemembered(p)));
    this.#remembered.hosts = {};
    for (const p of fresh) {
      if (!p.alive) this.#noteEnded(p);
      const ch = this.#channel(p.ptyId);
      ch.mode = 'await-attach';
      ch.pending = [];
      ch.pendingBytes = 0;
    }
    if (fresh.length) this.ptys = [...this.ptys, ...fresh];
  }

  /** A pty as the backend described it, hosting what it did before the window was reloaded. */
  #asRemembered(info: PtyInfo): PtyInfo {
    const host = this.#remembered.hosts[info.ptyId];
    if (!host) return info;
    const { sessionId, title, plain, left } = host;
    Object.assign(this.#follow(info.ptyId), { plain, left });
    return { ...info, sessionId, title };
  }

  /**
   * Connects a terminal widget to a pty's output and returns the function that disconnects
   * it. Kept output is written first; an adopted pty gets its snapshot, then whatever arrived
   * while the snapshot was on its way and is not in it. `onInputReady` is called once the
   * widget's input may be passed on: after a snapshot has been parsed (a terminal answers the
   * queries in it, and they were answered, or given up on, long ago), else before any output.
   * The snapshot of a pty started here that no widget has shown yet is not a replay.
   */
  attachTerminal(ptyId: string, sink: TerminalSink, onInputReady: () => void = () => {}): () => void {
    const ch = this.#channel(ptyId);
    // Another widget has been given the output so far; this one needs it from the snapshot.
    if (ch.sink) this.#awaitAttach(ch);
    ch.sink = sink;
    const attachment = ++ch.attachment;
    if (ch.mode === 'await-attach') {
      ch.mode = 'snapshotting';
      void this.#replaySnapshot(ptyId, ch, onInputReady);
    } else {
      ch.unseen = false;
      onInputReady();
      const pending = ch.pending;
      ch.pending = [];
      ch.pendingBytes = 0;
      for (const bytes of pending) sink(bytes);
    }
    return () => {
      if (ch.attachment !== attachment) return;
      ch.sink = null;
      // A widget that attaches later starts empty, so it needs the snapshot again.
      if (this.#channels.get(ptyId) === ch) this.#awaitAttach(ch);
    };
  }

  #awaitAttach(ch: Channel): void {
    ch.mode = 'await-attach';
    ch.pending = [];
    ch.pendingBytes = 0;
    ch.held = [];
  }

  async #replaySnapshot(ptyId: string, ch: Channel, onInputReady: () => void): Promise<void> {
    const attachment = ch.attachment;
    let snapshot: { bytes: Uint8Array; endOffset: number } | null = null;
    try {
      const { dataB64, endOffset } = await this.api.ptySnapshot(ptyId);
      snapshot = { bytes: decodeBase64(dataB64), endOffset };
    } catch {
      // No snapshot: the terminal starts from the live output alone.
    }
    // The widget went away, or another one took over, while the snapshot was on its way.
    if (ch.attachment !== attachment || ch.mode !== 'snapshotting' || !ch.sink) return;
    if (snapshot) ch.next = snapshot.endOffset;
    const replay = !ch.unseen && !!snapshot?.bytes.length;
    ch.unseen = false;
    if (!replay) onInputReady();
    if (snapshot?.bytes.length) ch.sink(snapshot.bytes, replay ? onInputReady : undefined);
    const held = ch.held;
    ch.held = [];
    ch.mode = 'live';
    for (const chunk of held) this.#deliverNew(ch, chunk);
  }

  /**
   * Makes a call about a pty after the ones before it have finished, well or badly. With none
   * in progress it goes out at once. Calls still waiting when the process ends are dropped.
   */
  #inOrder(ptyId: string, call: () => Promise<void>): void {
    const waiting = this.#calls.get(ptyId);
    if (waiting) {
      waiting.push(call);
      return;
    }
    const queue: (() => Promise<void>)[] = [];
    this.#calls.set(ptyId, queue);
    void (async () => {
      for (let next: (() => Promise<void>) | undefined = call; next; next = queue.shift()) {
        if (!this.#alive(ptyId)) continue;
        try {
          await next();
        } catch {
          // A failed write or resize must not hold up the next.
        }
      }
      this.#calls.delete(ptyId);
    })();
  }

  #alive(ptyId: string): boolean {
    return this.ptys.some((p) => p.ptyId === ptyId && p.alive);
  }

  /** Keystrokes from a terminal widget. Dropped once the process has ended. */
  write(ptyId: string, data: string): void {
    if (!this.#alive(ptyId)) return;
    this.#inOrder(ptyId, () => this.api.ptyWrite(ptyId, data));
  }

  /** A terminal widget was measured. Remembered as the size the next pty starts with. */
  resize(ptyId: string, cols: number, rows: number): void {
    this.#lastSize = { cols, rows };
    this.#setSize(ptyId, { cols, rows });
    if (!this.#alive(ptyId)) return;
    this.#inOrder(ptyId, () => this.api.ptyResize(ptyId, cols, rows));
  }

  /** The size a pty's output is laid out for, when known. */
  sizeOf(ptyId: string): TerminalSize | undefined {
    return this.#sizes.get(ptyId);
  }

  #setSize(ptyId: string, size: TerminalSize): void {
    this.#sizes.set(ptyId, size);
    try {
      const known = [...this.#sizes].filter(([id]) => id === ptyId || this.ptys.some((p) => p.ptyId === id));
      sessionStorage.setItem(SIZES_KEY, JSON.stringify(Object.fromEntries(known.map(([id, s]) => [id, [s.cols, s.rows]]))));
    } catch {
      // Only a reload of the window would have used it.
    }
  }

  async #spawn(req: Omit<PtySpawnRequest, 'ptyId' | 'cols' | 'rows'>): Promise<PtyInfo> {
    const ptyId = this.#newId();
    this.#setSize(ptyId, this.#lastSize);
    // The channel exists before the process does, so its first output has somewhere to go.
    this.#channel(ptyId).unseen = true;
    try {
      const info = this.#withExit(await this.api.ptySpawn({ ...req, ptyId, ...this.#lastSize }));
      this.ptys = [...this.ptys.filter((p) => p.ptyId !== info.ptyId), info];
      return info;
    } catch (err) {
      this.#channels.delete(ptyId);
      this.#sizes.delete(ptyId);
      throw err;
    }
  }

  /**
   * True once it is all right to start a process in `cwd`. Starting one in a network folder
   * makes the system contact that machine (and on Windows sign in to it), and the folder may
   * come from a transcript, so the operator is asked first, once per machine.
   */
  #mayUseFolder(cwd: string): Promise<boolean> {
    const host = networkHost(cwd);
    if (host === null || this.#allowedHosts.has(host)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const prompt: NetworkPrompt = {
        host,
        folder: cwd,
        answer: (allowed) => {
          this.#networkPrompts = this.#networkPrompts.filter((p) => p !== prompt);
          if (allowed) this.#allowedHosts.add(host);
          resolve(allowed);
        },
      };
      this.#networkPrompts = [...this.#networkPrompts, prompt];
    });
  }

  /** Whether the operator wants a second process on a session that seems to be running elsewhere. */
  #askToResume(summary: SessionSummary): Promise<boolean> {
    return new Promise((resolve) => {
      const prompt: ResumePrompt = {
        sessionId: summary.id,
        title: sessionTitle(summary),
        answer: (resume) => {
          this.#resumePrompts = this.#resumePrompts.filter((p) => p !== prompt);
          resolve(resume);
        },
      };
      this.#resumePrompts = [...this.#resumePrompts, prompt];
    });
  }

  /**
   * Starts a profile in a folder and opens its tab. Rejects with the backend's error. Asked
   * again while that is still under way, it starts nothing more and shares the outcome.
   * `picked` says the operator chose the folder in the system's own dialog.
   */
  startSession(opts: { cwd: string; profileId: string; picked?: boolean }): Promise<void> {
    const key = `${opts.profileId}\n${projectKey(opts.cwd)}`;
    let starting = this.#starting.get(key);
    if (!starting) {
      starting = this.#startSession(opts).finally(() => this.#starting.delete(key));
      this.#starting.set(key, starting);
    }
    return starting;
  }

  async #startSession(opts: { cwd: string; profileId: string; picked?: boolean }): Promise<void> {
    const profile = this.profile(opts.profileId);
    if (!profile) throw new Error('That launch profile no longer exists. Pick another one.');
    const cwd = normalizePath(opts.cwd);
    const at = this.#mark();
    if (!opts.picked && !(await this.#mayUseFolder(cwd))) {
      throw new Error(`the folder is on ${displayHost(networkHost(cwd) ?? cwd)}, and connecting to it was not allowed.`);
    }
    const sessionId = profile.source ? this.#newId() : null;
    if (sessionId) this.#launching.add(sessionId);
    let info: PtyInfo;
    this.#markUses(at);
    try {
      info = await this.#spawn({
        cwd,
        program: profile.program,
        args: substituteArgs(profile.newArgs, { sessionId: sessionId ?? '', cwd }),
        env: profile.env,
        sessionId,
        profileId: profile.id,
        title: sessionId ? 'New session' : profile.label,
      });
    } finally {
      if (sessionId) this.#launching.delete(sessionId);
    }
    this.#unhide(cwd);
    this.#openStarted(this.#tabOf(info), at);
  }

  /** Starting work in a folder the operator had hidden brings it back. */
  #unhide(cwd: string): void {
    if (this.workspaceFor(cwd)?.hidden) this.#editWorkspace(cwd, (w) => (w.hidden = false));
  }

  /** Resumes a past session in its own folder. A failure is shown in the session's tab. */
  async resume(sessionId: string): Promise<void> {
    const key = sessionTab(sessionId);
    // Two agents on one session would both write its transcript.
    if (this.#launching.has(sessionId)) return;
    const summary = this.byId.get(sessionId);
    const fail = (message: string) => {
      this.tabErrors = { ...this.tabErrors, [key]: message.split('\n').map(displayText).join('\n') };
    };
    const at = this.#mark();
    this.#clearTabError(key);
    if (!summary) return fail('This session has no transcript yet, so there is nothing to resume.');
    if (this.hostBySession.get(sessionId)?.alive) return this.#openTab(key);
    const profile = this.resumeProfile(summary);
    if (!profile?.resumeArgs) {
      return fail('No launch profile can resume this session. Add one with resume arguments in Settings.');
    }
    if (!summary.projectDir) {
      return fail('The transcript does not record which folder this session ran in, so it cannot be resumed here.');
    }
    const ended = this.ptys.filter((p) => p.sessionId === sessionId && !p.alive);
    this.#launching.add(sessionId);
    try {
      const cwd = normalizePath(summary.projectDir);
      // Its process says it is running. (What only the transcript suggests is shown, not asked about.)
      const live = this.#liveOf(sessionId, this.hostBySession.get(sessionId));
      if (live && !(await this.#askToResume(summary))) return;
      if (!(await this.#mayUseFolder(cwd))) return;
      this.#markUses(at);
      await this.#spawn({
        cwd,
        program: profile.program,
        args: substituteArgs(profile.resumeArgs, { sessionId, cwd }),
        env: profile.env,
        sessionId,
        profileId: profile.id,
        title: sessionTitle(summary),
      });
      for (const old of ended) void this.forget(old.ptyId);
      this.#unhide(cwd);
      this.#openStarted(key, at);
    } catch (err) {
      fail(errorText(err));
    } finally {
      this.#launching.delete(sessionId);
    }
  }

  /** Stops a terminal's process. The backend answers with `pty://exit`. */
  async endSession(ptyId: string): Promise<void> {
    await this.api.ptyKill(ptyId);
  }

  /** Drops an ended terminal's record and scrollback. */
  async forget(ptyId: string): Promise<void> {
    const pty = this.ptys.find((p) => p.ptyId === ptyId);
    if (!pty) return;
    if (!pty.alive) this.#gone.add(ptyId);
    this.ptys = this.ptys.filter((p) => p.ptyId !== ptyId);
    this.#channels.delete(ptyId);
    this.#sizes.delete(ptyId);
    this.#follows.delete(ptyId);
    // A tab with nothing left to show closes: a plain terminal, or a session never written.
    const key = this.#tabOf(pty);
    const stillShown = pty.sessionId && (this.byId.has(pty.sessionId) || this.hostBySession.has(pty.sessionId));
    if (!stillShown) this.#removeTab(key);
    try {
      await this.api.ptyForget(ptyId);
    } catch {
      // The record is gone from the view either way; the backend drops it when the app exits.
    }
  }

  // ── tabs ───────────────────────────────────────────────────────────────────

  openSession(sessionId: string): void {
    this.#openTab(sessionTab(sessionId));
  }

  openTerminal(ptyId: string): void {
    this.#openTab(terminalTab(ptyId));
  }

  selectTab(key: string): void {
    if (!this.tabs.includes(key)) return;
    this.selectedTab = key;
    this.focusTick++;
    this.#persist();
  }

  /** Closes a tab. A running session stays running and listed; an ended terminal is forgotten. */
  closeTab(key: string): void {
    const view = this.tabViews.find((t) => t.key === key);
    this.#removeTab(key);
    this.#clearTabError(key);
    if (view?.pty && !view.pty.alive) void this.forget(view.pty.ptyId);
  }

  #tabOf(pty: PtyInfo): string {
    return pty.sessionId ? sessionTab(pty.sessionId) : terminalTab(pty.ptyId);
  }

  /** The operator has gone into a terminal, or typed, clicked or pasted there. */
  noteUse(ptyId: string): void {
    if (this.#alive(ptyId)) this.#uses++;
  }

  #mark(): Mark {
    return { selectedTab: this.selectedTab, focusTick: this.focusTick, uses: this.#uses };
  }

  /** A menu or question that has just closed gives the keyboard back first; that is not a use. */
  #markUses(at: Mark): void {
    queueMicrotask(() => (at.uses = this.#uses));
  }

  /**
   * Opens the tab of something that has just started. A start can take a while; if the operator
   * has since chosen a tab, or gone on in a running terminal, that stays in front and keeps the
   * keyboard.
   */
  #openStarted(key: string, at: Mark): void {
    const undisturbed =
      this.selectedTab === at.selectedTab && this.focusTick === at.focusTick && this.#uses === at.uses;
    if (undisturbed || this.selectedTab === key) return this.#openTab(key);
    if (this.tabs.includes(key)) return;
    this.tabs = [...this.tabs, key];
    this.#persist();
  }

  /** What these tabs show has become another session: each stays where it is, under its new key. */
  #moveTabs(moves: Map<string, string>): void {
    for (const from of [...moves.keys()]) if (!this.tabs.includes(from)) moves.delete(from);
    if (moves.size === 0) return;
    const taken = new Set(moves.values());
    this.tabs = this.tabs.filter((k) => moves.has(k) || !taken.has(k)).map((k) => moves.get(k) ?? k);
    if (this.selectedTab) this.selectedTab = moves.get(this.selectedTab) ?? this.selectedTab;
    for (const from of moves.keys()) this.#clearTabError(from);
    this.#persist();
  }
  #openTab(key: string): void {
    if (!this.tabs.includes(key)) this.tabs = [...this.tabs, key];
    this.selectedTab = key;
    this.focusTick++;
    this.#persist();
  }

  #removeTab(key: string): void {
    const at = this.tabs.indexOf(key);
    if (at < 0) return;
    this.tabs = this.tabs.filter((k) => k !== key);
    if (this.selectedTab === key) this.selectedTab = this.tabs[at] ?? this.tabs[at - 1] ?? null;
    this.#persist();
  }

  #clearTabError(key: string): void {
    if (!(key in this.tabErrors)) return;
    const { [key]: _dropped, ...rest } = this.tabErrors;
    this.tabErrors = rest;
  }

  /** After the first scan: drop restored tabs whose session or terminal no longer exists. */
  #pruneTabs(): void {
    if (this.scanError) return;
    const live = new Set(this.tabViews.map((t) => t.key));
    const kept = this.tabs.filter((k) => live.has(k));
    if (kept.length === this.tabs.length) return;
    this.tabs = kept;
    if (this.selectedTab && !live.has(this.selectedTab)) this.selectedTab = kept[0] ?? null;
    this.#persist();
  }

  // ── sidebar ────────────────────────────────────────────────────────────────

  toggleCollapsed(key: string, currentlyCollapsed: boolean): void {
    const collapsed = new Set(this.collapsed);
    const opened = new Set(this.opened);
    if (currentlyCollapsed) {
      collapsed.delete(key);
      opened.add(key);
    } else {
      collapsed.add(key);
      opened.delete(key);
    }
    this.collapsed = collapsed;
    this.opened = opened;
    this.#persist();
  }

  showMore(key: string): void {
    const current = this.limits[key] ?? (this.filter.trim() ? FILTER_PROJECT_LIMIT : PER_PROJECT_LIMIT);
    this.limits = { ...this.limits, [key]: current + SHOW_MORE_STEP };
  }

  setSidebarWidth(px: number, persist = true): void {
    this.sidebarWidth = clamp(Math.round(px), SIDEBAR_MIN, SIDEBAR_MAX);
    if (persist) this.#persist();
  }

  setInspectorOpen(open: boolean): void {
    this.inspectorOpen = open;
    this.#persist();
  }

  // ── workspaces ─────────────────────────────────────────────────────────────

  /** Asks for a folder and pins it. Returns the path, or null when the operator cancelled. */
  async addFolder(): Promise<string | null> {
    const picked = await this.api.pickFolder();
    if (!picked) return null;
    const path = normalizePath(picked);
    this.#editWorkspace(path, (w) => {
      w.pinned = true;
      w.hidden = false;
    });
    return path;
  }

  setPinned(path: string, pinned: boolean): void {
    this.#editWorkspace(path, (w) => {
      w.pinned = pinned;
      if (pinned) w.hidden = false;
    });
  }

  hideFolder(path: string): void {
    this.#editWorkspace(path, (w) => {
      w.hidden = true;
      w.pinned = false;
    });
  }

  #editWorkspace(path: string, change: (w: Workspace) => void): void {
    const key = projectKey(path);
    this.#config.update((draft) => {
      let w = draft.workspaces.find((x) => projectKey(x.path) === key);
      if (!w) {
        w = { path: normalizePath(path), name: null, pinned: false, hidden: false };
        draft.workspaces.push(w);
      }
      change(w);
    });
  }

  // ── persistence ────────────────────────────────────────────────────────────

  #restoreUi(): void {
    const saved = (this.#config.value.ui?.sessions ?? {}) as Partial<Record<keyof SessionsUiState, unknown>>;
    // A reload can come before the last change was saved. The tabs then still are as remembered.
    const remembered = this.#restored ? null : this.#remembered;
    if (typeof saved.sidebarWidth === 'number') {
      this.sidebarWidth = clamp(saved.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX);
    }
    if (typeof saved.inspectorOpen === 'boolean') this.inspectorOpen = saved.inspectorOpen;
    this.collapsed = new Set(asStringArray(saved.collapsed));
    // Tabs opened before the saved layout arrived stay, after the restored ones.
    const open = [...(remembered?.openTabs ?? []), ...asStringArray(saved.openTabs)];
    const restored = open.filter((k) => k.startsWith('s:') || k.startsWith('t:'));
    this.tabs = [...new Set([...restored, ...this.tabs])];
    if (!this.selectedTab) {
      const wanted = remembered?.selectedTab ?? (typeof saved.selectedTab === 'string' ? saved.selectedTab : null);
      this.selectedTab = wanted && this.tabs.includes(wanted) ? wanted : (this.tabs[0] ?? null);
    }
    this.#restored = true;
  }

  #persist(): void {
    if (!this.#restored) return;
    const ui: SessionsUiState = {
      sidebarWidth: this.sidebarWidth,
      inspectorOpen: this.inspectorOpen,
      collapsed: [...this.collapsed],
      openTabs: this.tabs,
      selectedTab: this.selectedTab,
    };
    this.#config.update((draft) => {
      draft.ui = { ...draft.ui, sessions: ui };
    });
    this.#remember();
  }

  /** Keeps what a reload of the window would lose. */
  #remember(): void {
    const hosts = { ...this.#remembered.hosts };
    for (const { ptyId, sessionId, title } of this.ptys) {
      const follow = this.#follows.get(ptyId);
      hosts[ptyId] = { sessionId, title, plain: follow?.plain ?? null, left: follow?.left ?? null };
    }
    const remembered: Remembered = { hosts, openTabs: this.tabs, selectedTab: this.selectedTab };
    try {
      sessionStorage.setItem(HOSTS_KEY, JSON.stringify(remembered));
    } catch {
      // Only a reload of the window would have used it.
    }
  }
}
