// The Sessions view's state: every session summary, the terminals this app hosts, the open
// tabs and the persisted layout. One instance per mounted view.
//
// Sessions    A full `sessions_scan` at start, then a poll every 3 s asking only for what
//             changed since the newest file time seen (minus 2 s of slack), merged by id. A
//             poll never overlaps itself, and a failed one leaves the data as it was.
// Clock       One `now` for every countdown. It ticks each second while the view is in front
//             and the document is visible; otherwise it only moves when a poll finishes.
// Terminals   `ptys` is the registry of terminals the backend holds for this app. Their
//             output goes through a channel per pty, so bytes that arrive before the terminal
//             widget exists are kept, and a terminal that was already running (the webview
//             reloaded, the window came back from the tray) gets its snapshot before anything
//             live.
// Tabs        A tab is `s:<sessionId>` or, for a plain terminal, `t:<ptyId>`. A session tab
//             shows the terminal while one hosts the session and the transcript otherwise, so
//             resuming or ending a session never changes which tab it is.

import { appConfig } from '../config.svelte';
import { resumeProfileFor, substituteArgs } from './args';
import type { SessionsApi } from './api';
import { cacheState } from './cache';
import { decodeBase64, errorText, normalizePath, projectKey, sessionTitle, terminalTitle } from './format';
import { deriveStatus, EXTERNAL_ACTIVE_MS, quietMs, type StatusInfo } from './status';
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
/** The size a pty starts with before its terminal has been measured. */
const DEFAULT_SIZE = { cols: 100, rows: 30 };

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

export type TerminalSink = (bytes: Uint8Array) => void;

interface Channel {
  /** live: pass bytes on. await-attach: a snapshot will cover them. snapshotting: hold them. */
  mode: 'live' | 'await-attach' | 'snapshotting';
  sink: TerminalSink | null;
  pending: Uint8Array[];
  pendingBytes: number;
  held: Uint8Array[];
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

  filter = $state('');
  showOlder = $state(false);
  sidebarWidth = $state(SIDEBAR_DEFAULT);
  inspectorOpen = $state(true);
  collapsed = $state.raw<ReadonlySet<string>>(new Set());
  opened = $state.raw<ReadonlySet<string>>(new Set());
  limits = $state.raw<Readonly<Record<string, number>>>({});

  #index = new Map<string, SessionSummary>();
  #newestMtimeMs = 0;
  #polling = false;
  #pollHandle: unknown = null;
  #tickHandle: unknown = null;
  #active = true;
  #started = false;
  #stopped = false;
  #restored = false;
  #unsubs: (() => void)[] = [];
  #channels = new Map<string, Channel>();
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

  /** Rows for sessions started here that no scan has returned yet, built from their terminal. */
  readonly provisional = $derived.by(() => {
    const rows: SessionSummary[] = [];
    for (const [sessionId, pty] of this.hostBySession) {
      if (this.byId.has(sessionId)) continue;
      rows.push({
        id: sessionId,
        source: this.profiles.find((p) => p.id === pty.profileId)?.source ?? '',
        storeKey: '',
        projectDir: pty.cwd,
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
    }),
  );

  readonly tabViews: TabView[] = $derived.by(() =>
    this.tabs.map((key) => this.#resolveTab(key)).filter((t): t is TabView => t !== null),
  );

  readonly selected: TabView | null = $derived.by(
    () => this.tabViews.find((t) => t.key === this.selectedTab) ?? null,
  );

  /** What the status bar reports. Only hosted or recently written sessions can be non-idle. */
  readonly attention: Attention = $derived.by(() => {
    const now = this.now;
    const working: SessionSummary[] = [];
    const waiting: SessionSummary[] = [];
    let soonest: Attention['soonest'] = null;
    const consider = (s: SessionSummary, provisional: boolean) => {
      const pty = this.hostBySession.get(s.id);
      if (!pty && quietMs(s, now) >= EXTERNAL_ACTIVE_MS) return;
      const { status } = deriveStatus(provisional ? null : s, this.#host(pty), now);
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

  #host(pty: PtyInfo | null | undefined): { hostedHere: boolean; alive: boolean } {
    return { hostedHere: !!pty, alive: !!pty?.alive };
  }

  /** The status of a session. A provisional row has no summary yet and reads as "Started". */
  statusOf(sessionId: string): StatusInfo {
    return deriveStatus(this.byId.get(sessionId) ?? null, this.#host(this.hostBySession.get(sessionId)), this.now);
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
    if (this.#polling || this.#stopped) return;
    this.#polling = true;
    try {
      const since = this.#newestMtimeMs > 0 ? Math.max(0, this.#newestMtimeMs - SCAN_SLACK_MS) : undefined;
      const list = await this.api.sessionsScan(since);
      this.#merge(list);
      this.scanError = null;
    } catch (err) {
      this.scanError = `Could not read sessions: ${errorText(err)}`;
    } finally {
      this.#polling = false;
      this.ready = true;
      this.now = this.#clock.now();
    }
  }

  #merge(list: readonly SessionSummary[]): void {
    let changed = false;
    for (const s of list) {
      if (s.fileMtimeMs > this.#newestMtimeMs) this.#newestMtimeMs = s.fileMtimeMs;
      const prev = this.#index.get(s.id);
      // The slack window returns the same rows again; only a real difference is a change.
      if (prev && JSON.stringify(prev) === JSON.stringify(s)) continue;
      this.#index.set(s.id, s);
      changed = true;
    }
    if (changed) {
      this.sessions = [...this.#index.values()];
      this.dataNow = this.#clock.now();
    }
  }

  // ── terminals ──────────────────────────────────────────────────────────────

  #channel(ptyId: string): Channel {
    let ch = this.#channels.get(ptyId);
    if (!ch) {
      ch = { mode: 'live', sink: null, pending: [], pendingBytes: 0, held: [] };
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
    const bytes = decodeBase64(event.dataB64);
    if (ch.mode === 'snapshotting') ch.held.push(bytes);
    else this.#deliver(ch, bytes);
  }

  #onExit(event: PtyExitEvent): void {
    if (!this.ptys.some((p) => p.ptyId === event.ptyId && p.alive)) return;
    this.ptys = this.ptys.map((p) =>
      p.ptyId === event.ptyId ? { ...p, alive: false, exitCode: event.exitCode } : p,
    );
  }

  /** Takes over terminals that were already running in the backend. */
  #adopt(list: readonly PtyInfo[]): void {
    const known = new Set(this.ptys.map((p) => p.ptyId));
    const fresh = list.filter((p) => !known.has(p.ptyId));
    for (const p of fresh) {
      const ch = this.#channel(p.ptyId);
      ch.mode = 'await-attach';
      ch.pending = [];
      ch.pendingBytes = 0;
    }
    if (fresh.length) this.ptys = [...this.ptys, ...fresh];
  }

  /**
   * Connects a terminal widget to a pty's output and returns the function that disconnects
   * it. Kept output is written first; an adopted pty gets its snapshot, then whatever arrived
   * while the snapshot was on its way.
   */
  attachTerminal(ptyId: string, sink: TerminalSink): () => void {
    const ch = this.#channel(ptyId);
    ch.sink = sink;
    if (ch.mode === 'await-attach') {
      ch.mode = 'snapshotting';
      void this.#replaySnapshot(ptyId, ch);
    } else if (ch.mode === 'live') {
      const pending = ch.pending;
      ch.pending = [];
      ch.pendingBytes = 0;
      for (const bytes of pending) sink(bytes);
    }
    return () => {
      if (ch.sink !== sink) return;
      ch.sink = null;
      // A widget that attaches later starts empty, so it needs the snapshot again.
      if (this.#channels.get(ptyId) === ch) {
        ch.mode = 'await-attach';
        ch.pending = [];
        ch.pendingBytes = 0;
        ch.held = [];
      }
    };
  }

  async #replaySnapshot(ptyId: string, ch: Channel): Promise<void> {
    const sink = ch.sink;
    let snapshot: Uint8Array | null = null;
    try {
      snapshot = decodeBase64(await this.api.ptySnapshot(ptyId));
    } catch {
      // No snapshot: the terminal starts from the live output alone.
    }
    // The widget went away, or another one took over, while the snapshot was on its way.
    if (ch.sink !== sink || ch.mode !== 'snapshotting') return;
    if (snapshot && snapshot.length) this.#deliver(ch, snapshot);
    const held = ch.held;
    ch.held = [];
    ch.mode = 'live';
    for (const bytes of held) this.#deliver(ch, bytes);
  }

  /** Keystrokes from a terminal widget. Dropped once the process has ended. */
  write(ptyId: string, data: string): void {
    if (!this.ptys.some((p) => p.ptyId === ptyId && p.alive)) return;
    void this.api.ptyWrite(ptyId, data).catch(() => undefined);
  }

  /** A terminal widget was measured. Remembered as the size the next pty starts with. */
  resize(ptyId: string, cols: number, rows: number): void {
    this.#lastSize = { cols, rows };
    if (!this.ptys.some((p) => p.ptyId === ptyId && p.alive)) return;
    void this.api.ptyResize(ptyId, cols, rows).catch(() => undefined);
  }

  async #spawn(req: Omit<PtySpawnRequest, 'ptyId' | 'cols' | 'rows'>): Promise<PtyInfo> {
    const ptyId = this.#newId();
    // The channel exists before the process does, so its first output has somewhere to go.
    this.#channel(ptyId);
    try {
      const info = await this.api.ptySpawn({ ...req, ptyId, ...this.#lastSize });
      this.ptys = [...this.ptys.filter((p) => p.ptyId !== info.ptyId), info];
      return info;
    } catch (err) {
      this.#channels.delete(ptyId);
      throw err;
    }
  }

  /** Starts a profile in a folder and opens its tab. Rejects with the backend's error. */
  async startSession(opts: { cwd: string; profileId: string }): Promise<void> {
    const profile = this.profile(opts.profileId);
    if (!profile) throw new Error('That launch profile no longer exists. Pick another one.');
    const cwd = normalizePath(opts.cwd);
    const sessionId = profile.source ? this.#newId() : null;
    const info = await this.#spawn({
      cwd,
      program: profile.program,
      args: substituteArgs(profile.newArgs, { sessionId: sessionId ?? '', cwd }),
      env: profile.env,
      sessionId,
      profileId: profile.id,
      title: sessionId ? 'New session' : profile.label,
    });
    // Starting work in a folder the operator had hidden brings it back.
    if (this.workspaceFor(cwd)?.hidden) this.#editWorkspace(cwd, (w) => (w.hidden = false));
    this.#openTab(info.sessionId ? sessionTab(info.sessionId) : terminalTab(info.ptyId));
  }

  /** Resumes a past session in its own folder. A failure is shown in the session's tab. */
  async resume(sessionId: string): Promise<void> {
    const key = sessionTab(sessionId);
    const summary = this.byId.get(sessionId);
    const fail = (message: string) => {
      this.tabErrors = { ...this.tabErrors, [key]: message };
    };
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
    try {
      const cwd = normalizePath(summary.projectDir);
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
      this.#openTab(key);
    } catch (err) {
      fail(errorText(err));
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
    this.ptys = this.ptys.filter((p) => p.ptyId !== ptyId);
    this.#channels.delete(ptyId);
    // A tab with nothing left to show closes: a plain terminal, or a session never written.
    const key = pty.sessionId ? sessionTab(pty.sessionId) : terminalTab(ptyId);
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
    this.#editWorkspace(path, (w) => (w.pinned = pinned));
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
    if (typeof saved.sidebarWidth === 'number') {
      this.sidebarWidth = clamp(saved.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX);
    }
    if (typeof saved.inspectorOpen === 'boolean') this.inspectorOpen = saved.inspectorOpen;
    this.collapsed = new Set(asStringArray(saved.collapsed));
    // Tabs opened before the saved layout arrived stay, after the restored ones.
    const restored = asStringArray(saved.openTabs).filter((k) => k.startsWith('s:') || k.startsWith('t:'));
    this.tabs = [...new Set([...restored, ...this.tabs])];
    if (!this.selectedTab) {
      const wanted = typeof saved.selectedTab === 'string' ? saved.selectedTab : null;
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
  }
}
