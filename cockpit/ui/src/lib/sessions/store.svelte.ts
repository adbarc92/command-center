// The Sessions view's state: every session summary, the terminals this app hosts, the open
// tabs and the persisted layout. One instance per mounted view.
//
// Sessions    A full `sessions_scan` at start, then polls every 3 s (30 s hidden) asking for what
//             changed since the newest file time seen (minus 2 s of slack), merged by id. A
//             poll never overlaps itself, and a failed one leaves the data as it was. A file that
//             could not be read is asked for again, less and less often.
// Live        With each poll, what the agent processes on this machine report of themselves
//             (`sessions_live`). It decides the status of a session and which session a terminal
//             here hosts: after /clear or /resume in one, its tab and its row follow. Without it
//             (the agent does not say, the call fails) everything goes by the transcripts.
// Clock       One `now` for every countdown. It ticks each second while the view is in front
//             and the window is shown; otherwise it only moves when a poll finishes.
// Terminals   `ptys` is the registry of terminals the backend holds for this app. Their
//             output goes through a channel per pty, so bytes that arrive before the terminal
//             widget exists are kept, and a terminal that was already running (the webview
//             reloaded, the window came back from the tray) gets its snapshot before anything
//             live. Every byte has a position in the pty's stream, so live output the snapshot
//             already covers is dropped. Input and resizes go out one call at a time per pty.
// Tabs        A tab is `s:<sessionId>` or, for a plain terminal, `t:<ptyId>`. A session tab
//             shows the terminal while one hosts the session and the transcript otherwise, so
//             resuming or ending a session never changes which tab it is. Tabs are in one to
//             three groups (groups.ts); everything that moves them goes through `#arrange`.
// Attention   `standings` says where every session that is running stands, and `sections` puts
//             them in order (attention.ts). Next and Return walk those that wait (walk.ts); back,
//             forward and most-recent switching go by where the operator has been (trail.ts).
// Views       A session with a terminal here shows that or its conversation (`shownView`). It starts
//             with what the operator prefers (Settings, `prefs.showAs`): its terminal unless they
//             chose chats; then one that cannot be a chat shows its conversation. Even then a new
//             one starts with its terminal and only offers the other; one that was resumed or that this window came back to starts with its
//             conversation. Nothing but the operator's choice, kept per session, changes it while
//             there is something to choose, and that choice wins over the preference.
// Guard       Arriving by keyboard where an answer is awaited holds the keys of that terminal
//             until the operator lets them through (guard.ts). Nothing held is ever sent. Showing a
//             terminal by keyboard is such an arrival too; a conversation has no keys to hold.
// Chats       A Claude or Antigravity session shows as a chat (Settings, `prefs.showAs`) unless a
//             terminal here runs it, the operator switched it to one, or its profile or folder cannot
//             be a chat. Opening its tab starts nothing: the first send opens its channel, after
//             asking, as a resume does, when it runs elsewhere. `hostOf` says whether a terminal or a
//             chat of this app runs a session.

import { appConfig } from '../config.svelte';
import { modelFromProfile } from '../model-catalog';
import { Preferences, sharedPreferences } from '../preferences.svelte';
import { resumeProfileFor, substituteArgs, type ArgVars } from './args';
import { keyedStart } from '../providers';
import type { SessionsApi } from './api';
import { buildSections, solidAt, standingOf, staysArchived, type Sections, type SolidPlace, type Standing } from './attention';
import { badgeFor, type Badge } from './badges';
import { ChatChannel } from './chat.svelte';
import type { ChatEnvelope } from './chat-types';
import type { FileLink } from './file-links';
import {
  claimantState,
  initialPromptArgs,
  isHandoffSort,
  normalizePriority,
  pickUpArgs,
  pickUpPrompt,
  supportsPromptPickup,
  type ClaimantState,
} from './handoffs';
import {
  decodeBase64,
  displayHost,
  displayText,
  errorText,
  folderName,
  networkHost,
  normalizePath,
  projectKey,
  sessionTitle,
  terminalTitle,
} from './format';
import {
  addFirst,
  addTab,
  addTabAfter,
  allTabs,
  closeTab,
  directionOf,
  emptyLayout,
  fitLayout,
  focusGroup,
  groupOf,
  joinGroup,
  keepTab,
  layoutOf,
  maxGroups,
  moveTab,
  openTab,
  pruneTabs,
  readLayout,
  rects,
  renameTabs,
  resizeGroups,
  selectedTab,
  selectTab,
  shownTabs,
  splitWith,
  type Direction,
  type Layout,
  type Rect,
  type SplitChoice,
  type Stage,
} from './groups';
import { dropInput, hold, isMouseReport, isTerminalReply, pressKey, shouldHold, type GuardKey, type GuardState } from './guard';
import { promptAfter, promptSeen, statusHere, type Unsent } from './reply';
import { anyHistory, buildSearch, matchesWords, queryWords, sessionMatches, type HistoryFilter, type SearchIndex } from './search';
import { deriveStatus, EXTERNAL_ACTIVE_MS, quietMs, writtenElsewhere, type HostState, type StatusInfo } from './status';
import type { TerminalSize } from './terminal';
import { emptyTrail, peek, renameCycle, renameRecent, renameTrail, startCycle, stepCycle, touchRecent, visit, type Cycle, type Trail } from './trail';
import { buildTree, groupProjects, type ProjectGroup, type ProjectTree } from './tree';
import type {
  AppConfig,
  ChangedFile,
  DiffScope,
  FileDiff,
  GitChanges,
  Handoff,
  HandoffPriority,
  HandoffSort,
  LaunchProfile,
  LiveSession,
  PtyDataEvent,
  PtyExitEvent,
  PtyInfo,
  PtySpawnRequest,
  SessionSummary,
  Workspace,
} from './types';
import { advance, nextTarget, renameOrigin, type Place, type Walk } from './walk';
import { UI_PERSIST_DELAY_MS, UiPersistence, type SessionView, type SessionsUiState } from './ui-persistence';

export type { SessionView } from './ui-persistence';

interface StartOptions {
  cwd: string;
  profileId: string;
  /** The operator chose the folder in the system's own dialog. */
  picked?: boolean;
  /** Model override selected when starting the session. */
  model?: string;
  /** Open the new session beside the active tab when a tab is already open. */
  side?: boolean;
  /** Open the new session right after this tab without bringing it to front (background spinoff). */
  afterTab?: string | null;
  /** Tells this start from others in the same folder with the same profile. */
  tag?: string;
  /** The arguments, instead of the profile's own for a new session. */
  args?: (profile: LaunchProfile, vars: ArgVars) => string[];
}

export const POLL_MS = 3000;
export const HIDDEN_POLL_MS = 7_500;
export const TICK_MS = 1000;
export const SCAN_SLACK_MS = 2000;
/** Handoff briefs are looked for again at most this often while only the sessions change. */
export const HANDOFF_SCAN_MS = 30_000;
/** At most this many folders are looked in for briefs (the backend looks in no more either). */
export const HANDOFF_FOLDERS_MAX = 400;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 520;
export const SIDEBAR_DEFAULT = 300;
/** Output kept for a pty whose terminal widget has not attached yet. */
const PENDING_BYTES_MAX = 4 * 1024 * 1024;
/** Exits remembered for ptys this store does not know yet. */
const EARLY_EXITS_MAX = 256;
/** The size a pty starts with before its terminal has been measured. */
const DEFAULT_SIZE = { cols: 100, rows: 30 };
/** The width of a terminal column until one has been measured. */
const DEFAULT_COLUMN_PX = 7.8;
/** Sessions remembered as archived. Past that, the oldest archived come back. */
const ARCHIVED_MAX = 1000;
/** Sessions whose view is remembered as chosen by hand. */
const VIEWS_MAX = 200;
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
/** How long a chat that could not be attached is given to close before its session goes on in a terminal. */
export const CHAT_CLOSE_WAIT_MS = 3000;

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
  /** Resolves once every change is saved: the backend reads the saved profile at a start. */
  settled?(): Promise<void>;
}

export interface SessionsStoreOptions {
  api: SessionsApi;
  clock?: Clock;
  config?: ConfigPort;
  /** Makes session and pty ids. Defaults to `crypto.randomUUID()`. */
  newId?: () => string;
  /** Whether this platform runs chats (Windows, macOS, and Linux). Defaults to what the browser/WebView reports. */
  chatsSupported?: boolean;
  /** Alias for `chatsSupported`, kept for existing callers and tests. */
  windows?: boolean;
  /** Debounce window for transient UI persistence; defaults to 500ms on appConfig, 0 in tests. */
  persistDelayMs?: number;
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

/** A session whose turn is running, about to be switched between its chat and its terminal. */
export interface SwitchPrompt {
  sessionId: string;
  title: string;
  answer(go: boolean): void;
}

/** What of this app runs a session: a terminal (by pty id) or a chat (by channel id). */
export interface SessionHost {
  kind: 'pty' | 'chat';
  id: string;
  alive: boolean;
}

/** A session shown as a chat (Claude Code or Antigravity). It has a channel from its first send on. */
interface ChatHost {
  channel: ChatChannel | null;
  cwd: string;
  profileId: string;
  /** Model selected before opening the channel (or pinned by the profile). */
  model?: string | null;
  /** Started here and not sent to yet: there is no transcript to resume. */
  fresh: boolean;
  /** When it was started or opened, and when its channel last told its status. */
  startedAtMs: number;
  statusSinceMs: number;
}

const CARD_FIRST = 'Answer the card first.';
const CLOSING = 'Not sent: the app is closing.';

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
  views: [string, SessionView][];
  hosts: Record<string, Hosted>;
  /** Null when there is none, as in what a version without groups remembered. */
  layout: Layout | null;
}

export interface ByPointer {
  /** By mouse. Anything else is a keyboard jump, which the approval guard may hold. */
  pointer?: boolean;
}

/** How the operator came to a tab. */
export interface OpenOptions extends ByPointer {
  /** In the preview tab, which the next one replaces. For past sessions. */
  preview?: boolean;
}

/** `pick` and `start` end a walk through the waiting sessions. */
interface ArriveOptions extends OpenOptions {
  how?: 'pick' | 'start' | 'next' | 'return' | 'trail' | 'cycle' | 'side';
}

/** One group of tabs, resolved against the current data. */
export interface TabGroupView {
  id: string;
  index: number;
  /** It has the operator's attention. */
  focused: boolean;
  tabs: TabView[];
  selected: TabView | null;
  rect: Rect;
}

/** Where Next goes. */
export interface NextSession {
  key: string;
  title: string;
  standing: Standing;
  /** Its place among all that wait, from 1. */
  place: number;
  total: number;
}

/** Where Return goes. */
export interface ReturnPlace {
  title: string;
  key: string | null;
  history: HistoryFilter | null;
}

/** How many sessions of a folder are running, by section. */
export interface FolderLive {
  waiting: number;
  /** Of those waiting, how many need an answer to go on. */
  approvals: number;
  running: number;
  idle: number;
}

/** Where the operator was when something was started. */
interface Mark {
  selectedTab: string | null;
  history: HistoryFilter | null;
  focusTick: number;
  uses: number;
  browses: number;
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

/** A folder whose changes are being looked at, from the tab they were opened from. */
export interface ChangesTarget {
  key: string;
  folder: string;
  title: string;
}

const NOT_AGREED = 'This folder is on another computer, and connecting to it was not allowed.';
/** Desktop platforms whose backend supports chat channels (Windows, macOS, Linux — O18). */
const CHAT_PLATFORMS = /\b(?:Windows|Macintosh|Mac OS X|Linux)\b/;

export const sessionTab = (sessionId: string): string => `s:${sessionId}`;
export const terminalTab = (ptyId: string): string => `t:${ptyId}`;

const isTabKey = (key: string): boolean => /^[st]:./.test(key);

function asTimes(value: unknown): [string, number][] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).filter((e): e is [string, number] => Number.isFinite(e[1])).slice(-ARCHIVED_MAX);
}

function asViews(value: unknown): [string, SessionView][] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).filter((e): e is [string, SessionView] => e[1] === 'conversation' || e[1] === 'terminal');
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function without<T>(set: ReadonlySet<T>, item: T): ReadonlySet<T> {
  return set.has(item) ? new Set([...set].filter((x) => x !== item)) : set;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** The summary of a file that could not be read, or had nothing in it: only its name is known. */
function unread(s: SessionSummary): boolean {
  return !s.projectDir && s.title === null && s.startedAtMs === null && s.lastEntry === null;
}

/** Stop reasons after which the agent goes on by itself. */
const GOES_ON: readonly (string | null)[] = [null, 'tool_use', 'pause_turn'];

/** Whether the agent has ended a turn of this session, with the last thing it wrote or before that. */
function hasEndedTurn(s: SessionSummary, live: LiveSession | null): boolean {
  if (!GOES_ON.includes(s.lastStopReason)) return true;
  // An interrupted one has no reason. Idle since before it was asked anything says nothing.
  const asked = s.lastEntry !== null && s.lastEntry !== 'other';
  return asked && live?.status === 'idle' && (live.statusSinceMs ?? -Infinity) >= s.lastActivityMs;
}

function sameSessionSummary(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.fileMtimeMs === b.fileMtimeMs &&
    a.fileSizeBytes === b.fileSizeBytes &&
    a.id === b.id &&
    a.source === b.source &&
    a.storeKey === b.storeKey &&
    a.projectDir === b.projectDir &&
    a.title === b.title &&
    a.lastPrompt === b.lastPrompt &&
    a.gitBranch === b.gitBranch &&
    a.model === b.model &&
    a.permissionMode === b.permissionMode &&
    a.startedAtMs === b.startedAtMs &&
    a.lastActivityMs === b.lastActivityMs &&
    a.lastEntry === b.lastEntry &&
    a.lastStopReason === b.lastStopReason &&
    a.contextTokens === b.contextTokens &&
    a.totalCostUsd === b.totalCostUsd &&
    (a.cache === b.cache ||
      (a.cache !== null && b.cache !== null &&
        a.cache.lastTouchMs === b.cache.lastTouchMs &&
        a.cache.ttlSeconds === b.cache.ttlSeconds &&
        a.cache.cachedTokens === b.cache.cachedTokens))
  );
}

// Managed channels can also report these fields in sessions_live.
type LiveRow = LiveSession & { channelId?: string; source?: string };

function sameLiveMap(a: ReadonlyMap<string, LiveRow>, b: ReadonlyMap<string, LiveRow>): boolean {
  if (a.size !== b.size) return false;
  for (const row of a.values()) {
    const prev = b.get(row.sessionId);
    if (
      !prev ||
      row.sessionId !== prev.sessionId ||
      row.status !== prev.status ||
      row.statusSinceMs !== prev.statusSinceMs ||
      row.cwd !== prev.cwd ||
      row.entrypoint !== prev.entrypoint ||
      row.ptyId !== prev.ptyId ||
      row.hostKind !== prev.hostKind ||
      row.channelId !== prev.channelId ||
      row.source !== prev.source
    ) return false;
  }
  return true;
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
  const remembered: Remembered = { hosts: {}, openTabs: [], selectedTab: null, layout: null, views: [] };
  const textOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
  try {
    const saved = JSON.parse(sessionStorage.getItem(HOSTS_KEY) ?? '{}') as Partial<Record<keyof Remembered, unknown>>;
    remembered.openTabs = asStringArray(saved.openTabs);
    if (typeof saved.selectedTab === 'string') remembered.selectedTab = saved.selectedTab;
    remembered.layout = readLayout(saved.layout, isTabKey);
    remembered.views = Array.isArray(saved.views) ? asViews(Object.fromEntries(saved.views.filter(Array.isArray))) : [];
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
  /** Theme, keys and the approval guard's setting. */
  readonly prefs: Preferences;
  #clock: Clock;
  #config: ConfigPort;
  #uiPersistence: UiPersistence;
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

  /** The open tabs, in their groups. */
  layout = $state.raw<Layout>(emptyLayout);
  /** The space the groups are laid out in. */
  stage = $state.raw<Stage>({ widthPx: 0, heightPx: 0, columnPx: DEFAULT_COLUMN_PX });
  /** Every open tab, group by group. */
  readonly tabs: string[] = $derived.by(() => allTabs(this.layout));
  /** The tab in front in the group that has the operator's attention. */
  readonly selectedTab: string | null = $derived.by(() => selectedTab(this.layout));
  /** What the History view is showing; null while it is closed. */
  history = $state.raw<HistoryFilter | null>(null);
  /** The tab whose details are open. */
  detailsFor = $state<string | null>(null);
  /** Terminals whose keys are held, by pty id. */
  guards = $state.raw<ReadonlyMap<string, GuardState>>(new Map());
  /** A round of most-recent switching under way. */
  cycling = $state.raw<Cycle | null>(null);
  /** Bumped whenever a tab is chosen, so its terminal takes focus even if already in front. */
  focusTick = $state(0);
  /** The `focusTick` at which something came to the front without the keyboard. */
  focusWithheld = $state<number | null>(null);
  /** Why a tab's last resume failed, by tab key. */
  tabErrors = $state.raw<Record<string, string>>({});
  /** The question to put to the operator before a process starts in a network folder. */
  readonly networkPrompt = $derived.by((): NetworkPrompt | null => this.#networkPrompts[0] ?? null);
  /** The question to put to the operator before a second process starts on a session. */
  readonly resumePrompt = $derived.by((): ResumePrompt | null => this.#resumePrompts[0] ?? null);
  /** The question to put to the operator before a running turn is stopped to switch hosts. */
  readonly switchPrompt = $derived.by((): SwitchPrompt | null => this.#switchPrompts[0] ?? null);
  /** The folder whose changes are open over the groups, and the tab they were opened from. */
  changes = $state.raw<ChangesTarget | null>(null);
  /** What agent processes report of themselves, by session id. Empty when nothing is known. */
  live = $state.raw<ReadonlyMap<string, LiveSession>>(new Map());

  filter = $state('');
  showOlder = $state(false);
  sidebarWidth = $state(SIDEBAR_DEFAULT);
  explorerOpen = $state(true);
  /** Sections of the explorer that are folded, by id. */
  collapsedSections = $state.raw<ReadonlySet<string>>(new Set());
  /** Ordering mode for Ready to resume. */
  handoffSort = $state<HandoffSort>('priority');
  collapsed = $state.raw<ReadonlySet<string>>(new Set());
  opened = $state.raw<ReadonlySet<string>>(new Set());

  #walk = $state.raw<Walk<HistoryFilter> | null>(null);
  #trail = $state.raw<Trail>(emptyTrail);
  #recent = $state.raw<readonly string[]>([]);
  /** When the operator archived each session. Some may have gone on since. */
  #archived = $state.raw<ReadonlyMap<string, number>>(new Map());
  /** What was chosen by hand for each session, the latest choice last. */
  #views = $state.raw<ReadonlyMap<string, SessionView>>(new Map());
  /** Terminals that show themselves until the operator chooses, whatever is kept for their session. */
  #terminalFirst = $state.raw<ReadonlySet<string>>(new Set());
  /** Terminals whose session is new and has not ended its first turn. */
  #firstTurn = $state.raw<ReadonlySet<string>>(new Set());
  /** What may be in the prompts of terminals, by pty id. Never saved. */
  #unsent = $state.raw<ReadonlyMap<string, Unsent>>(new Map());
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
  /** Counts what the operator does with the keyboard elsewhere, and `focusTick` when it was last. */
  #browses = { n: 0, focusTick: 0 };
  #sizes = readSizes();
  /** From before a reload of the window. Its `hosts` go once the terminals have been listed. */
  #remembered = readRemembered();
  #pollHandle: unknown = null;
  #pollIntervalMs: number | null = null;
  #tickHandle: unknown = null;
  #active = $state(true);
  /** What the backend last said of the window (`onWindowShown`). See `windowShown`. */
  #windowShown = $state(true);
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
  /** New sessions being started right now, by folder and profile (and brief), with their session ids. */
  #starting = new Map<string, Promise<string | null>>();
  /** Open and active handoff briefs, as the last look found them. */
  handoffs = $state.raw<Handoff[]>([]);
  /** Briefs picked up here, with the session started for each, until a look shows a claim. */
  #pickedUp = $state.raw<ReadonlyMap<string, string>>(new Map());
  #handoffLook = { at: -Infinity, folders: '', data: -1, busy: false, again: false, gen: 0 };
  /** Hosts the operator has agreed to contact. Never saved. */
  #allowedHosts = $state.raw<ReadonlySet<string>>(new Set());
  #lastSize = DEFAULT_SIZE;
  readonly #chatsSupported: boolean;
  /** Sessions shown as chats, by session id. */
  #chatHosts = $state.raw<ReadonlyMap<string, ChatHost>>(new Map());
  /** O(1) index from active chat channelId to sessionId. */
  #channelToSession = new Map<string, string>();
  /** Model overrides chosen for past chat sessions before their channel opens, by session id. */
  #pendingModels = $state.raw<ReadonlyMap<string, string>>(new Map());
  /** Sessions whose chat could not be opened, and why. They are terminals until the app restarts. */
  #noChat = $state.raw<ReadonlyMap<string, string>>(new Map());
  /** Sessions the operator switched to their terminal. */
  #inTerminal = $state.raw<ReadonlySet<string>>(new Set());
  #switchPrompts = $state.raw<SwitchPrompt[]>([]);

  constructor(options: SessionsStoreOptions) {
    this.api = options.api;
    this.#clock = options.clock ?? systemClock;
    this.#config = options.config ?? appConfig;
    this.#newId = options.newId ?? (() => crypto.randomUUID());
    this.#chatsSupported =
      options.chatsSupported ??
      options.windows ??
      (typeof navigator !== 'undefined' && CHAT_PLATFORMS.test(navigator.userAgent));
    this.prefs = this.#config === appConfig ? sharedPreferences(this.#config) : new Preferences(this.#config);
    const persistDelayMs = options.persistDelayMs ?? (this.#config === appConfig ? UI_PERSIST_DELAY_MS : 0);
    this.#uiPersistence = new UiPersistence(this.#config, persistDelayMs);
    this.now = this.#clock.now();
    this.dataNow = this.now;
  }

  get clock(): Clock {
    return this.#clock;
  }

  /** The Sessions view is in front, and not another one. */
  get active(): boolean {
    return this.#active;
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

  /** The chats with a channel, by session id. */
  readonly chats: ReadonlyMap<string, ChatChannel> = $derived.by(
    () => new Map([...this.#chatHosts].flatMap(([id, chat]) => (chat.channel ? [[id, chat.channel] as const] : []))),
  );

  readonly hostedIds = $derived.by(() => new Set([...this.hostBySession.keys(), ...this.chats.keys()]));
  readonly runningIds = $derived.by(
    () =>
      new Set([
        ...[...this.hostBySession].filter(([, pty]) => pty.alive).map(([sessionId]) => sessionId),
        ...this.chats.keys(),
      ]),
  );

  /** Rows for sessions started here that no scan has returned yet, built from their terminal or chat. */
  readonly provisional = $derived.by(() => {
    const rows: SessionSummary[] = [];
    const row = (id: string, profileId: string | null, projectDir: string, title: string | null, startedAtMs: number) =>
      rows.push({
        id,
        source: this.profiles.find((p) => p.id === profileId)?.source ?? '',
        storeKey: '',
        projectDir,
        title,
        lastPrompt: null,
        gitBranch: null,
        model: null,
        permissionMode: null,
        startedAtMs,
        lastActivityMs: startedAtMs,
        fileMtimeMs: startedAtMs,
        fileSizeBytes: 0,
        lastEntry: null,
        lastStopReason: null,
        cache: null,
        contextTokens: null,
        totalCostUsd: null,
      });
    for (const [sessionId, pty] of this.hostBySession) {
      if (this.byId.has(sessionId)) continue;
      row(sessionId, pty.profileId, this.live.get(sessionId)?.cwd || pty.cwd, pty.title, pty.startedAtMs);
    }
    for (const [sessionId, chat] of this.#chatHosts) {
      if (this.byId.has(sessionId) || this.hostBySession.has(sessionId)) continue;
      row(sessionId, chat.profileId, chat.cwd, 'New session', chat.startedAtMs);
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

  readonly tabViews: TabView[] = $derived.by(() => this.#resolveTabs(this.tabs));

  readonly selected: TabView | null = $derived.by(
    () => this.tabViews.find((t) => t.key === this.selectedTab) ?? null,
  );

  /** How the groups are laid out on the stage there is. */
  readonly direction: Direction = $derived.by(() => directionOf(this.layout, this.stage));
  /** How many groups the stage has room for. */
  readonly maxGroups: number = $derived.by(() => maxGroups(this.stage));

  readonly tabGroups: TabGroupView[] = $derived.by(() => {
    const at = rects(this.layout, this.direction);
    return this.layout.groups.map((g, index) => {
      const tabs = this.#resolveTabs(g.tabs);
      const selected = tabs.find((t) => t.key === g.selected) ?? null;
      return { id: g.id, index, focused: index === this.layout.focus, tabs, selected, rect: at[index] };
    });
  });

  /** The tab that the next past session replaces. */
  readonly previewTab: string | null = $derived.by(() => this.layout.preview);

  /** The tab the operator is at: null while none is open, or History covers it. */
  readonly inFront: string | null = $derived.by(() => (this.history ? null : this.selectedTab));

  // ── attention ──────────────────────────────────────────────────────────────

  /** Every session that is running, here or elsewhere, or that has a terminal here. */
  readonly standings: ReadonlyMap<string, Standing> = $derived.by(() => {
    const standings = new Map<string, Standing>();
    for (const s of this.sessions) {
      const quiet = quietMs(s, this.now) >= EXTERNAL_ACTIVE_MS;
      if (quiet && !this.hostOf(s.id) && !this.live.has(s.id)) continue;
      standings.set(s.id, this.#standing(s.id));
    }
    for (const s of this.provisional) standings.set(s.id, this.#standing(s.id));
    return standings;
  });

  /** Those that are running, in the explorer's sections and in order, with the plain terminals. */
  readonly sections: Sections = $derived.by(() => buildSections(this.standings.values(), this.terminals));

  // As text first, so that what depends on it is worked out again only when it really changes.
  readonly #listed: string = $derived.by(() =>
    [...this.standings.values()].filter((s) => s.section).map((s) => s.id).sort().join('\n'),
  );
  /** Sessions listed under Waiting on you, Running or Idle, and so not under their folder. */
  readonly listedIds: ReadonlySet<string> = $derived.by(() => new Set(this.#listed.split('\n').filter(Boolean)));

  /** The folder tree, without what the sections list. */
  readonly folders: ProjectTree = $derived.by(() =>
    buildTree(this.groups, {
      nowMs: this.dataNow,
      filter: this.filter,
      showOlder: this.showOlder,
      collapsed: this.collapsed,
      opened: this.opened,
      hostedIds: this.hostedIds,
      runningIds: this.runningIds,
      listedIds: this.listedIds,
      archivedIds: this.archivedIds,
    }),
  );

  // As text first, as `#listed` is: it is worked out with the time, and changes far less often.
  // It runs each tick, so it works out few standings of its own: a scanned session not in `standings`
  // has no terminal or chat here, no process reporting on it anywhere, and has written nothing for a
  // while, so it is not working, and it has gone on since it was archived only if its transcript
  // says so. That is what `standing(id)` says of it.
  readonly #archivedText: string = $derived.by(() => {
    const { standings, byId } = this;
    return [...this.#archived]
      .filter(([id, atMs]) => {
        const listed = standings.get(id);
        if (listed) return listed.archived;
        const summary = byId.get(id);
        return summary ? summary.lastActivityMs <= atMs : this.standing(id).archived;
      })
      .map(([id]) => id)
      .sort()
      .join('\n');
  });
  /** Sessions archived and not gone on since: under Archived in the explorer, and nowhere else there. */
  readonly archivedIds: ReadonlySet<string> = $derived.by(() => new Set(this.#archivedText.split('\n').filter(Boolean)));
  /** Their rows, newest first: one started here and not yet scanned has its provisional row. */
  readonly archived: SessionSummary[] = $derived.by(() =>
    [...this.sessions, ...this.provisional].filter((s) => this.archivedIds.has(s.id)).sort((a, b) => b.lastActivityMs - a.lastActivityMs),
  );

  /** What is running in each folder, by project key. Folders with nothing running are not in it. */
  readonly folderLive: ReadonlyMap<string, FolderLive> = $derived.by(() => {
    const folders = new Map<string, FolderLive>();
    const at = (path: string) => {
      const key = projectKey(path);
      let f = folders.get(key);
      if (!f) folders.set(key, (f = { waiting: 0, approvals: 0, running: 0, idle: 0 }));
      return f;
    };
    for (const s of this.standings.values()) {
      if (!s.section) continue;
      const f = at(this.folderOf(s.id));
      f[s.section]++;
      if (s.section === 'waiting' && (s.need === 'approval' || s.need === 'question')) f.approvals++;
    }
    for (const t of this.terminals) if (t.alive) at(t.cwd).idle++;
    return folders;
  });

  /** The one solid fill on screen: the mark of the waiting session that goes cold next. */
  readonly solid: { id: string; where: SolidPlace } | null = $derived.by(() =>
    solidAt(this.sections.waiting, {
      isShown: (id) => this.isShown(id),
      isListed: (id) =>
        this.#active && this.explorerOpen && !this.collapsedSections.has('waiting') && this.matchesFilter(id),
    }),
  );

  /** Where Next goes; null when nothing else is waiting. */
  readonly next: NextSession | null = $derived.by(() => {
    const target = nextTarget(this.sections.waiting, this.#currentSession, this.#walk);
    if (!target) return null;
    const { id, place, total } = target;
    return { key: sessionTab(id), title: this.titleOf(id), standing: this.standing(id), place, total };
  });

  /** Where Return goes; null unless Next was used, and while that place is in front. */
  readonly returnPlace: ReturnPlace | null = $derived.by(() => {
    const origin = this.#walk?.origin;
    if (!origin) return null;
    if (origin.history) return this.history ? null : { ...origin, title: 'History' };
    const view = origin.key === null || origin.key === this.inFront ? null : this.#resolveTab(origin.key);
    return view && { ...origin, title: view.title };
  });

  readonly canGoBack: boolean = $derived.by(() => this.history !== null || this.#along(-1) !== null);
  readonly canGoForward: boolean = $derived.by(() => this.#along(1) !== null);

  /** The tabs used most recently, newest first, the one in front among them. */
  readonly recent: TabView[] = $derived.by(() => this.#resolveTabs(this.#recent));

  /** Finds sessions and folders. Built when first used after the data changes. */
  readonly search: SearchIndex = $derived.by(() => buildSearch(this.sessions, this.groups));

  // ── lookups ────────────────────────────────────────────────────────────────

  /** The session in front; none while another view is. */
  get #currentSession(): string | null {
    return this.#active && this.inFront?.startsWith('s:') ? this.inFront.slice(2) : null;
  }

  #standing(sessionId: string): Standing {
    const pty = this.hostBySession.get(sessionId) ?? null;
    const live = this.#liveOf(sessionId, pty);
    const summary = this.byId.get(sessionId) ?? null;
    const chat = this.#chatOf(sessionId);
    const activeSubagents = chat?.channel?.activeSubagents ?? 0;
    const status = deriveStatus(summary, this.#host(sessionId, pty), this.now, live, activeSubagents);
    const archivedAt = this.#archived.get(sessionId);
    return standingOf({
      id: sessionId,
      summary,
      // A chat runs here as a terminal does.
      pty: chat ? { alive: true, startedAtMs: chat.startedAtMs } : pty,
      live,
      question: chat?.channel?.pending[0]?.kind === 'question',
      activeSubagents,
      status,
      elsewhere: this.runningElsewhere(sessionId),
      archivedAtMs: archivedAt !== undefined && staysArchived(archivedAt, status.status, summary, live) ? archivedAt : null,
      nowMs: this.now,
    });
  }

  /** Whether a session is in front in one of the groups, with the Sessions view in front and nothing over it. */
  isShown(sessionId: string): boolean {
    return this.#active && !this.history && !this.changes && shownTabs(this.layout).includes(sessionTab(sessionId));
  }

  /** Where a session stands, running or not. */
  standing(sessionId: string): Standing {
    return this.standings.get(sessionId) ?? this.#standing(sessionId);
  }

  titleOf(sessionId: string): string {
    const summary = this.byId.get(sessionId);
    const title = this.hostBySession.get(sessionId)?.title ?? (this.#chatHosts.has(sessionId) ? 'New session' : null);
    return sessionTitle(summary ?? { title, lastPrompt: null });
  }

  /** The folder a session runs in; '' when that is not recorded. */
  folderOf(sessionId: string): string {
    const recorded = this.byId.get(sessionId)?.projectDir || this.live.get(sessionId)?.cwd;
    return recorded || (this.hostBySession.get(sessionId)?.cwd ?? this.#chatHosts.get(sessionId)?.cwd ?? '');
  }

  readonly #folderNames = $derived.by(() => new Map(this.groups.map((g) => [g.key, g.name])));

  /** A folder as the operator knows it: by the name given to it, or its own. */
  nameOfFolder(path: string): string {
    return this.#folderNames.get(projectKey(path)) ?? folderName(path);
  }

  /** Whether the explorer's filter lets a session through. */
  matchesFilter(sessionId: string): boolean {
    const words = queryWords(this.filter);
    return words.length === 0 || this.matches(sessionId, words);
  }

  /** Whether every word is found in a session or, as in the folder tree, in the name of its folder. */
  matches(sessionId: string, words: readonly string[]): boolean {
    const summary = this.byId.get(sessionId);
    if (summary && sessionMatches(summary, words)) return true;
    const folder = this.folderOf(sessionId);
    const also = [this.titleOf(sessionId), this.nameOfFolder(folder), ...[folder, summary?.gitBranch, summary?.model].map((t) => displayText(t ?? ''))];
    return matchesWords(also.join('\n').toLowerCase(), words);
  }

  /** The launch profile a session runs with, or would be resumed with. */
  profileOf(sessionId: string): LaunchProfile | null {
    const summary = this.byId.get(sessionId);
    const pty = this.hostBySession.get(sessionId);
    // A chat here runs with the profile it was started or opened with, as long as no terminal here runs it.
    const chat = pty?.alive ? undefined : this.#chatHosts.get(sessionId);
    return this.profile(chat?.profileId) ?? this.profile(pty?.profileId) ?? (summary ? this.resumeProfile(summary) : null);
  }

  /** The profile's mark on a session; null for the default profile. */
  badgeOf(sessionId: string): Badge | null {
    return badgeFor(this.profileOf(sessionId), this.config.defaultProfileId);
  }

  /** What a tab would show, open or not; null when there is nothing. */
  viewOf(key: string): TabView | null {
    return this.#resolveTab(key);
  }

  // ── conversation or terminal ───────────────────────────────────────────────

  /** Whether a session has a conversation to show: it can be read, and a new one has ended a turn. */
  canConverse(key: string): boolean {
    const tab = this.#resolveTab(key);
    if (tab?.kind !== 'session' || !tab.summary || unread(tab.summary)) return false;
    return !tab.pty?.alive || !this.#firstTurn.has(tab.pty.ptyId);
  }

  /** Which of the two a tab shows. A session without a terminal here has only its conversation. */
  shownView(key: string): SessionView {
    const tab = this.#resolveTab(key);
    if (tab?.kind !== 'session') return 'terminal';
    if (!tab.pty) return 'conversation';
    const chosen = this.#views.get(tab.sessionId);
    if (this.#terminalFirst.has(tab.pty.ptyId) || chosen === 'terminal') return 'terminal';
    if (chosen === undefined && this.prefs.showAs === 'terminal') return 'terminal';
    // Before the first scan there is nothing to read yet, and no terminal that would give way to it.
    return this.canConverse(key) || !this.ready ? 'conversation' : 'terminal';
  }

  /** Whether to point out that a session showing its terminal has a conversation now. */
  offersConversation(key: string): boolean {
    const tab = this.#resolveTab(key);
    if (tab?.kind !== 'session' || !tab.pty || !this.#terminalFirst.has(tab.pty.ptyId)) return false;
    const chosen = this.#views.get(tab.sessionId);
    // Who prefers terminals is not pointed elsewhere, unless they chose this one's conversation.
    if (this.prefs.showAs === 'terminal' && chosen !== 'conversation') return false;
    return chosen !== 'terminal' && this.canConverse(key);
  }

  /**
   * The operator's choice for a session with a terminal here. If it is on screen, the keyboard goes
   * to what is shown; to a terminal, unless by mouse, that is an arrival like any other.
   */
  setView(key: string, view: SessionView, { pointer = false }: ByPointer = {}): void {
    const tab = this.#resolveTab(key);
    if (tab?.kind !== 'session' || !tab.pty) return;
    if (view === 'conversation' && !this.canConverse(key)) return;
    const { ptyId } = tab.pty;
    const before = this.shownView(key);
    this.#terminalFirst = without(this.#terminalFirst, ptyId);
    const views = new Map(this.#views);
    views.delete(tab.sessionId);
    this.#views = new Map([...views, [tab.sessionId, view] as const].slice(-VIEWS_MAX));
    this.#persist();
    if (this.history || !shownTabs(this.layout).includes(key)) return;
    this.#arrive(selectTab(this.layout, key), { how: 'side', pointer });
    if (view === 'terminal' && before !== view && !pointer && this.#alive(ptyId)) {
      // Keys that are held stay so, whatever has been answered since.
      if (this.guards.has(ptyId)) this.#setGuard(ptyId, hold(this.#clock.now()));
      else this.#holdIfAsked(tab.sessionId, tab.pty);
    }
  }

  /** After each poll: the new sessions here that have ended their first turn. */
  #settleTurns(): void {
    for (const ptyId of this.#firstTurn) {
      const pty = this.ptys.find((p) => p.ptyId === ptyId);
      const summary = pty?.sessionId ? this.byId.get(pty.sessionId) : undefined;
      if (summary && !hasEndedTurn(summary, this.#liveOf(summary.id, pty))) continue;
      if (summary || !pty) this.#firstTurn = without(this.#firstTurn, ptyId);
    }
  }

  /**
   * At the first scan: what was running here and cannot be read shows its terminal from now on. A
   * session in front that shows its terminal came there by itself, as the app opened; now that what
   * it waits on is known, its keys are held as on any arrival.
   */
  #settleAttached(): void {
    const front = this.inFront;
    const silent = this.ptys.filter((p) => p.sessionId && !this.canConverse(sessionTab(p.sessionId)));
    this.#terminalFirst = new Set([...this.#terminalFirst, ...silent.map((p) => p.ptyId)]);
    this.ready = true;
    if (front === null || this.#resolveTab(front)?.kind !== 'session') return;
    if (this.shownView(front) === 'terminal') this.#guardArrival(null, false);
  }

  #resolveTabs(keys: readonly string[]): TabView[] {
    return keys.map((key) => this.#resolveTab(key)).filter((t): t is TabView => t !== null);
  }

  #host(sessionId: string, pty: PtyInfo | null | undefined): HostState {
    const chat = this.#chatOf(sessionId);
    if (chat) {
      return {
        hostedHere: true,
        alive: true,
        startedAtMs: chat.startedAtMs,
        activeSubagents: chat.channel?.activeSubagents ?? 0,
      };
    }
    return {
      hostedHere: !!pty,
      alive: !!pty?.alive,
      startedAtMs: pty?.startedAtMs,
      endedAtMs: this.#endedAt.get(sessionId),
    };
  }

  /**
   * What the process running a session reports, unless that process has ended here since. A chat's
   * channel says it itself: a card pending is waiting for the operator, as a terminal's prompt is.
   */
  #liveOf(sessionId: string, pty: PtyInfo | null | undefined): LiveSession | null {
    const chat = this.#chatOf(sessionId);
    if (chat?.channel) {
      const { channel, cwd, statusSinceMs } = chat;
      const status = channel.pending.length > 0 ? 'waiting' : channel.status === 'running' ? 'busy' : 'idle';
      return { sessionId, status, statusSinceMs, cwd, entrypoint: null, ptyId: null, hostKind: 'chat' };
    }
    const live = this.live.get(sessionId);
    if (!live) return null;
    // A chat of this app's that it no longer holds has been closed.
    if (live.hostKind === 'chat') return null;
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

  /** True while a session that no terminal or chat here is running seems to be running all the same. */
  runningElsewhere(sessionId: string): boolean {
    const pty = this.hostBySession.get(sessionId);
    if (this.hostOf(sessionId)?.alive) return false;
    if (this.#liveOf(sessionId, pty)) return true;
    const summary = this.byId.get(sessionId);
    return !!summary && writtenElsewhere(summary, this.#host(sessionId, pty), this.now);
  }

  /** What of this app runs a session: its running terminal, its chat, or the terminal it ended in. */
  hostOf(sessionId: string): SessionHost | null {
    const pty = this.hostBySession.get(sessionId);
    if (pty?.alive) return { kind: 'pty', id: pty.ptyId, alive: true };
    const channel = this.#chatHosts.get(sessionId)?.channel;
    if (channel) return { kind: 'chat', id: channel.channelId, alive: !channel.closed };
    return pty ? { kind: 'pty', id: pty.ptyId, alive: false } : null;
  }

  /**
   * The chat that runs a session here; none while a terminal here does, or once its process has gone.
   * A new one is open here from the start, though its process starts with its first message.
   */
  #chatOf(sessionId: string): ChatHost | null {
    const chat = this.#chatHosts.get(sessionId);
    if (!chat || this.hostBySession.get(sessionId)?.alive) return null;
    return (chat.channel ? !chat.channel.closed : chat.fresh) ? chat : null;
  }

  /** A session's chat channel, once its first message has opened one. */
  chatFor(sessionId: string): ChatChannel | null {
    return this.#chatHosts.get(sessionId)?.channel ?? null;
  }

  /** Whether a tab shows its session as a chat. */
  showsChat(key: string): boolean {
    if (!key.startsWith('s:')) return false;
    const sessionId = key.slice(2);
    if (this.hostBySession.get(sessionId)?.alive) return false;
    if (this.#chatHosts.has(sessionId)) return true;
    if (this.#inTerminal.has(sessionId) || this.#noChat.has(sessionId)) return false;
    const summary = this.byId.get(sessionId);
    const profile = summary ? this.resumeProfile(summary) : null;
    return !!summary && this.#wantsChat(profile) && this.#chatRefusal(profile!, summary.projectDir) === null;
  }

  /** Sessions of this profile are to be chats, as far as the operator and the platform go. */
  #wantsChat(profile: LaunchProfile | null): boolean {
    return (
      this.#chatsSupported &&
      this.prefs.showAs === 'chat' &&
      ['claude-code', 'antigravity', 'local-native'].includes(profile?.source ?? '')
    );
  }

  /** Why a chat cannot be opened with this profile in this folder; null when nothing here says so. */
  #chatRefusal(profile: LaunchProfile, cwd: string): string | null {
    if (profile.source === 'antigravity') {
      const other = extraAcpArg(profile.newArgs) ?? extraAcpArg(profile.resumeArgs ?? []);
      if (other !== undefined) return `The profile ${profile.label} passes \`${other}\`, so it opens in the terminal.`;
    } else {
      // As the backend's `chat_args`: the chat sets the session's id itself, and takes no other argument.
      const own = ['--session-id', '--resume', '{sessionId}'];
      const other = [...profile.newArgs, ...(profile.resumeArgs ?? [])].find((arg) => !own.includes(arg));
      if (other !== undefined) return `The profile ${profile.label} passes \`${other}\`, so it opens in the terminal.`;
    }
    if (networkHost(cwd) !== null) return 'This folder is on another computer, so it opens in the terminal.';
    return null;
  }

  /** Model currently active or pre-selected for a session. */
  activeModelOf(sessionId: string): string | null {
    const chat = this.#chatHosts.get(sessionId);
    if (chat?.channel?.activeModel) return chat.channel.activeModel;
    if (chat?.model) return chat.model;
    const pending = this.#pendingModels.get(sessionId);
    if (pending) return pending;
    const summary = this.byId.get(sessionId);
    if (summary?.model) return summary.model;
    return modelFromProfile(this.profileOf(sessionId));
  }

  /** Sets a model before the chat channel opens (or updates it live if already open). */
  setPendingModel(sessionId: string, model: string): void {
    const channel = this.chatFor(sessionId);
    const chat = this.#chatHosts.get(sessionId);
    if (chat && chat.model !== model) {
      this.#setChat(sessionId, { ...chat, model });
    }
    if (channel) {
      // ModelPicker already calls channel.setModel before firing onselect; avoid a duplicate IPC call.
      if (channel.activeModel !== model) void channel.setModel(model);
      return;
    }
    if (!chat) {
      this.#pendingModels = new Map([...this.#pendingModels, [sessionId, model]]);
    }
  }

  /** Ensures a built-in provider profile exists in config, adding it once if missing, and returns its id. */
  ensureProfile(template: LaunchProfile): string {
    const existing = this.profiles.find(
      (p) => p.id === template.id || (template.source !== null && p.source === template.source),
    );
    if (existing) return existing.id;
    this.#config.update((draft) => {
      if (!draft.profiles.some((p) => p.id === template.id)) {
        draft.profiles.push(structuredClone(template));
      }
    });
    return template.id;
  }

  profile(id: string | null | undefined): LaunchProfile | null {
    return this.profiles.find((p) => p.id === id) ?? null;
  }

  /** The profile that would resume this session, or null when none can. `preferred` comes first if it can. */
  resumeProfile(summary: SessionSummary, preferred?: string): LaunchProfile | null {
    const pty = this.hostBySession.get(summary.id);
    return resumeProfileFor(this.profiles, summary.source, [preferred, pty?.profileId, this.config.defaultProfileId]);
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
    let pty = this.hostBySession.get(sessionId) ?? null;
    // A terminal that has ended gives way to the chat the session now is.
    if (pty && !pty.alive && this.showsChat(key)) pty = null;
    const chat = this.#chatHosts.has(sessionId);
    // Before the first scan a restored tab has neither; keep it, with a neutral title.
    if (!summary && !pty && !chat && this.ready) return null;
    const title = summary
      ? sessionTitle(summary)
      : pty
        ? sessionTitle({ title: pty.title, lastPrompt: null })
        : chat
          ? 'New session'
          : 'Session';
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
      this.api.onChatEvent((e) => this.#onChat(e)),
    );
    const onVisibility = () => {
      this.#syncTick();
      this.#syncPoll();
      if (this.windowShown) this.#lookForHandoffs(true);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
      this.#unsubs.push(() => document.removeEventListener('visibilitychange', onVisibility));
    }
    const offShown = this.api.onWindowShown?.((shown) => {
      if (shown === this.#windowShown) return;
      this.#windowShown = shown;
      onVisibility();
    });
    if (offShown) this.#unsubs.push(offShown);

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
    await this.#adoptChats();
    if (this.#stopped) return;

    this.#syncPoll(true);
    this.#syncTick();
    await this.poll();
    this.#pruneTabs();
  }

  /**
   * Whether the operator can see the window: not hidden to the tray, not minimised, and the
   * document not hidden. The first two the backend says; the page is not told of them.
   */
  get windowShown(): boolean {
    return this.#windowShown && (typeof document === 'undefined' || !document.hidden);
  }

  stop(): void {
    this.#stopped = true;
    this.#uiPersistence.stop();
    if (this.#pollHandle !== null) this.#clock.clearInterval(this.#pollHandle);
    if (this.#tickHandle !== null) this.#clock.clearInterval(this.#tickHandle);
    this.#pollHandle = this.#tickHandle = null;
    this.#pollIntervalMs = null;
    for (const off of this.#unsubs) off();
    this.#unsubs = [];
    for (const chat of this.#chatHosts.values()) chat.channel?.detach();
    for (const prompt of [...this.#networkPrompts, ...this.#resumePrompts, ...this.#switchPrompts]) prompt.answer(false);
  }

  /**
   * The shell says whether this view is in front. Countdowns stop ticking while it is not. Coming
   * back to it by key is a jump into what is in front there, like any other.
   */
  setActive(active: boolean, opts: ByPointer = {}): void {
    const back = active && !this.#active;
    this.#active = active;
    this.#syncTick();
    this.#syncPoll();
    if (!back) return;
    this.focusWithheld = null;
    this.#guardArrival(null, opts.pointer ?? false);
  }

  #syncPoll(starting = false): void {
    // Visibility events can arrive while start() is still restoring the session.
    if (this.#stopped || (!starting && this.#pollIntervalMs === null)) return;
    const ms = this.windowShown ? POLL_MS : HIDDEN_POLL_MS;
    if (ms === this.#pollIntervalMs) return;
    const catchUp = this.#pollIntervalMs === HIDDEN_POLL_MS;
    if (this.#pollHandle !== null) this.#clock.clearInterval(this.#pollHandle);
    this.#pollIntervalMs = ms;
    this.#pollHandle = this.#clock.setInterval(() => void this.poll(), ms);
    if (catchUp) void this.poll();
  }

  #syncTick(): void {
    if (!this.#started || this.#stopped) return;
    const shouldTick = this.#active && this.windowShown;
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
      this.#settleTurns();
      if (!this.ready) this.#settleAttached();
      this.now = this.#clock.now();
      this.#settleArchived();
      this.#lookForHandoffs();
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
      if (prev && sameSessionSummary(prev, s)) continue;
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
    const live = new Map<string, LiveSession>();
    if (list) for (const row of list) live.set(row.sessionId, row);
    if (!sameLiveMap(live, this.live)) this.live = live;
    if (list) this.#followLive(list);
    for (const [ptyId, unsent] of this.#unsent) this.#setUnsent(ptyId, promptSeen(unsent, this.#statusIn(ptyId)));
    this.#settleTurns();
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
    const front = this.inFront;
    const covered = front !== null && this.shownView(front) === 'conversation';
    const views = shown.map(({ pty, sessionId }) => ({ pty, sessionId, was: this.shownView(this.#tabOf(pty)) }));
    this.ptys = this.ptys.map((p) => (byPty.has(p.ptyId) ? { ...p, ...byPty.get(p.ptyId) } : p));
    this.#moveViews(views);
    this.#moveTabs(new Map(shown.map(({ pty, sessionId }) => [this.#tabOf(pty), this.#tabOf({ ...pty, sessionId })])));
    // A past session that a terminal here has gone on with is not for the next one to replace.
    const { previewTab } = this;
    if (previewTab !== null && this.#resolveTab(previewTab)?.pty) this.#arrange(keepTab(this.layout, previewTab));
    // A terminal that comes to the front by itself, from under a conversation, is sent nothing.
    const pty = covered && this.inFront !== null && this.shownView(this.inFront) === 'terminal' ? this.#resolveTab(this.inFront)?.pty : null;
    if (pty?.alive && shouldHold({ mode: this.prefs.guard, pointer: false, awaitsAnswer: true })) {
      this.#setGuard(pty.ptyId, hold(this.#clock.now()));
    }
    this.#persist();
    this.#remember();
  }

  /** Choices go with the terminals. What each shows stays, as far as its new session has that. */
  #moveViews(moves: readonly { pty: PtyInfo; sessionId: string | null; was: SessionView }[]): void {
    const chosen = moves.map(({ pty }) => (pty.sessionId ? this.#views.get(pty.sessionId) : undefined));
    const views = new Map(this.#views);
    for (const { pty } of moves) if (pty.sessionId) views.delete(pty.sessionId);
    for (const [i, { pty, sessionId, was }] of moves.entries()) {
      const summary = sessionId ? this.byId.get(sessionId) : undefined;
      const old = !!summary && (hasEndedTurn(summary, this.#liveOf(summary.id, pty)) || (summary.startedAtMs ?? Infinity) < pty.startedAtMs);
      this.#firstTurn = sessionId && !old ? new Set([...this.#firstTurn, pty.ptyId]) : without(this.#firstTurn, pty.ptyId);
      if (!sessionId) {
        this.#terminalFirst = without(this.#terminalFirst, pty.ptyId);
      } else if (was === 'conversation' && this.canConverse(sessionTab(sessionId))) {
        this.#terminalFirst = without(this.#terminalFirst, pty.ptyId);
        views.delete(sessionId);
        if (chosen[i] === 'conversation') views.set(sessionId, 'conversation');
      } else {
        this.#terminalFirst = new Set([...this.#terminalFirst, pty.ptyId]);
        if (chosen[i] === 'terminal') views.set(sessionId, 'terminal');
      }
    }
    this.#views = new Map([...views].slice(-VIEWS_MAX));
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
    this.#setGuard(event.ptyId, null);
    this.#setUnsent(event.ptyId, null);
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

  /**
   * What a terminal widget sends. Dropped once the process has ended, and, but for what the
   * terminal answers by itself, while its keys are held: whichever way it came in. False when it
   * was dropped.
   */
  write(ptyId: string, data: string): boolean {
    if (!this.#alive(ptyId)) return false;
    const guard = this.guards.get(ptyId);
    if (guard && !isTerminalReply(data)) {
      if (!isMouseReport(data)) this.#setGuard(ptyId, dropInput(guard, this.#clock.now()));
      return false;
    }
    this.#inOrder(ptyId, this.#input(ptyId, data));
    return true;
  }

  /** The call for what goes to a terminal. What it may leave in the prompt is there from now on. */
  #input(ptyId: string, data: string): () => Promise<void> {
    const before = this.unsentOf(ptyId);
    const after = promptAfter(before, data, { nowMs: this.#clock.now(), status: this.#statusIn(ptyId).status });
    if (after) this.#setUnsent(ptyId, after);
    return async () => {
      await this.api.ptyWrite(ptyId, data);
      // What empties it has only once it has got there, and not of what has been typed since.
      if (!after && this.unsentOf(ptyId) === before) this.#setUnsent(ptyId, null);
    };
  }

  #statusIn(ptyId: string): ReturnType<typeof statusHere> {
    const sessionId = this.ptys.find((p) => p.ptyId === ptyId)?.sessionId ?? null;
    return statusHere([...this.live.values()], { ptyId, sessionId });
  }

  #setUnsent(ptyId: string, unsent: Unsent | null): void {
    if (this.unsentOf(ptyId) === unsent) return;
    const all = new Map(this.#unsent);
    if (unsent) all.set(ptyId, unsent);
    else all.delete(ptyId);
    this.#unsent = all;
  }

  /** What may be in a terminal's prompt; null as well where that is not known, as after a reload of the window. */
  unsentOf(ptyId: string): Unsent | null {
    return this.#unsent.get(ptyId) ?? null;
  }

  /** Whether a terminal was started for an agent, and is not a shell in which one was started by hand. */
  runsOwnAgent(ptyId: string): boolean {
    const pty = this.ptys.find((p) => p.ptyId === ptyId);
    return !!this.profile(pty?.profileId)?.source && !this.#follows.get(ptyId)?.plain;
  }

  /**
   * For what must not come late or go unnoticed: sent at once or, when something else is being sent,
   * keys are held or the process has ended, not at all ('refused'). Says once the terminal has it.
   */
  async writeNow(ptyId: string, data: string): Promise<'sent' | 'refused' | 'failed'> {
    if (!this.#alive(ptyId) || this.guards.has(ptyId) || this.#calls.has(ptyId)) return 'refused';
    const input = this.#input(ptyId, data);
    return new Promise((resolve) => {
      this.#inOrder(ptyId, async () => {
        try {
          await input();
          resolve('sent');
        } catch {
          resolve('failed');
        }
      });
    });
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
      await this.#config.settled?.();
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
          if (allowed) this.#allowedHosts = new Set([...this.#allowedHosts, host]);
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
  startSession(opts: { cwd: string; profileId: string; picked?: boolean; model?: string; side?: boolean }): Promise<void> {
    return this.#startOnce(opts).then(() => undefined);
  }

  /** One start per folder, profile and `tag` at a time. Resolves to the new session's id, if it has one. */
  #startOnce(opts: StartOptions): Promise<string | null> {
    const key = [opts.profileId, projectKey(opts.cwd), ...(opts.tag ? [opts.tag] : [])].join('\n');
    let starting = this.#starting.get(key);
    if (!starting) {
      starting = this.#startSession(opts).finally(() => this.#starting.delete(key));
      this.#starting.set(key, starting);
    }
    return starting;
  }

  async #startSession(opts: StartOptions): Promise<string | null> {
    const profile = this.profile(opts.profileId);
    if (!profile) throw new Error('That launch profile no longer exists. Pick another one.');
    const cwd = normalizePath(opts.cwd);
    const at = this.#mark();
    const refused = this.#wantsChat(profile) ? this.#chatRefusal(profile, cwd) : null;
    if (this.#wantsChat(profile) && refused === null) {
      // A chat: nothing starts until its first message.
      const sessionId = this.#newId();
      const now = this.#clock.now();
      const model = opts.model ?? modelFromProfile(profile);
      this.#setChat(sessionId, { channel: null, cwd, profileId: profile.id, model, fresh: true, startedAtMs: now, statusSinceMs: now });
      this.#unhide(cwd);
      const tabKey = sessionTab(sessionId);
      if (opts.afterTab !== undefined) this.#arrange(addTabAfter(this.layout, tabKey, opts.afterTab));
      else if (opts.side && this.tabs.length > 0) this.openToSide(tabKey);
      else this.#openStarted(tabKey, at);
      return sessionId;
    }
    if (!opts.picked && !(await this.#mayUseFolder(cwd))) {
      throw new Error(`the folder is on ${displayHost(networkHost(cwd) ?? cwd)}, and connecting to it was not allowed.`);
    }
    const sessionId = profile.source ? this.#newId() : null;
    const info = await this.#spawnNew(profile, cwd, sessionId, opts.args, at, opts.afterTab);
    if (opts.afterTab === undefined && opts.side && this.tabs.length > 1) this.openToSide(this.#tabOf(info));
    if (refused !== null) this.tabErrors = { ...this.tabErrors, [this.#tabOf(info)]: refused };
    return sessionId;
  }

  /** Starts a new session, or a plain terminal, in a terminal here and opens its tab. */
  async #spawnNew(
    profile: LaunchProfile,
    cwd: string,
    sessionId: string | null,
    args: StartOptions['args'],
    at: Mark,
    afterTab?: string | null,
  ): Promise<PtyInfo> {
    if (sessionId) this.#launching.add(sessionId);
    let info: PtyInfo;
    this.#markUses(at);
    try {
      const vars = { sessionId: sessionId ?? '', cwd };
      const argv = (args ?? ((p, v) => substituteArgs(p.newArgs, v)))(profile, vars);
      info = await this.#spawn({
        cwd,
        program: profile.program,
        args: argv,
        env: profile.env,
        sessionId,
        profileId: profile.id,
        title: sessionId ? 'New session' : profile.label,
        ...keyedStart(profile, false, argv, substituteArgs(profile.newArgs, vars)),
      });
    } finally {
      if (sessionId) this.#launching.delete(sessionId);
    }
    this.#terminalFirst = new Set([...this.#terminalFirst, info.ptyId]);
    if (sessionId) this.#firstTurn = new Set([...this.#firstTurn, info.ptyId]);
    this.#unhide(cwd);
    if (afterTab !== undefined) this.#arrange(addTabAfter(this.layout, this.#tabOf(info), afterTab));
    else this.#openStarted(this.#tabOf(info), at);
    return info;
  }

  // ── chats ──────────────────────────────────────────────────────────────────

  /**
   * Sends a message from a chat tab. The first one opens the session's channel: after asking, as a
   * resume does, when its process says it runs elsewhere. Rejects when the message was not sent.
   * Where no chat can be opened, the session is a terminal from then on, with the reason in its tab.
   */
  async sendFromChat(sessionId: string, text: string): Promise<void> {
    const summary = this.byId.get(sessionId);
    const open = this.chatFor(sessionId);
    if (open) {
      // A closed channel resumes its session on this send: ask first, as a first send does.
      if (open.closed && summary && this.#liveOf(sessionId, this.hostBySession.get(sessionId)) && !(await this.#askToResume(summary))) {
        throw new Error('Not sent: the session is running in another window.');
      }
      return open.send(text);
    }
    const at = this.#mark();
    const chat = this.#chatHosts.get(sessionId);
    const profile = chat ? this.profile(chat.profileId) : summary ? this.resumeProfile(summary) : null;
    const cwd = chat?.cwd || normalizePath(summary?.projectDir ?? '');
    if (!profile || !cwd) throw new Error('This session cannot be opened as a chat.');
    if (summary && this.#liveOf(sessionId, this.hostBySession.get(sessionId)) && !(await this.#askToResume(summary))) {
      throw new Error('Not sent: the session is running in another window.');
    }
    const fresh = !!chat?.fresh;
    const channelId = this.#newId();
    const chosenModel = chat?.model ?? this.#pendingModels.get(sessionId) ?? modelFromProfile(profile) ?? undefined;
    try {
      const permissionMode = this.prefs.startMode;
      await this.#config.settled?.();
      await this.api.chatOpen({
        channelId,
        sessionId,
        resume: !fresh,
        cwd,
        profileId: profile.id,
        permissionMode,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
    } catch (err) {
      if (this.#stopped) throw new Error(CLOSING);
      return this.#refuseChat(sessionId, errorText(err), { profile, cwd, fresh, text, at });
    }
    // Stopped while it opened: nothing more starts, and an open channel is the next page's to take back.
    if (this.#stopped) throw new Error(CLOSING);
    const adapter = profile.source === 'antigravity' ? 'acp' : 'claude';
    const channel = new ChatChannel(this.api, sessionId, channelId, { adapter, model: chosenModel ?? null });
    try {
      await channel.attach();
    } catch (err) {
      // Its process is ended before another is started on the session, unless that takes too long.
      await this.#within(this.api.chatClose(channelId), CHAT_CLOSE_WAIT_MS);
      if (this.#stopped) throw new Error(CLOSING);
      // A new one would stand as ready with nothing to run it: it goes on in a terminal instead.
      if (fresh) return this.#refuseChat(sessionId, errorText(err), { profile, cwd, fresh, text, at });
      throw err;
    }
    if (this.#stopped) {
      channel.detach();
      throw new Error(CLOSING);
    }
    const now = this.#clock.now();
    this.#setChat(sessionId, { channel, cwd, profileId: profile.id, model: chosenModel ?? null, fresh: false, startedAtMs: now, statusSinceMs: now });
    if (this.#pendingModels.has(sessionId)) {
      const next = new Map(this.#pendingModels);
      next.delete(sessionId);
      this.#pendingModels = next;
    }
    this.#keepArchived(sessionId, null);
    await channel.send(text);
  }

  /** Resolves when `promise` settles, or after `ms` by the store's clock, whichever is first. */
  #within(promise: Promise<unknown>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.#clock.clearInterval(timer);
        resolve();
      };
      const timer = this.#clock.setInterval(done, ms);
      promise.then(done, done);
    });
  }

  /** No chat could be opened: the session is a terminal. A new one starts in one, told what was written. */
  async #refuseChat(
    sessionId: string,
    reason: string,
    { profile, cwd, fresh, text, at }: { profile: LaunchProfile; cwd: string; fresh: boolean; text: string; at: Mark },
  ): Promise<void> {
    // A new one closed while its first message was under way was never a session: nothing starts.
    if (fresh && !this.#chatHosts.get(sessionId)?.fresh) throw new Error('Not sent: the chat was closed.');
    this.#noChat = new Map([...this.#noChat, [sessionId, reason]]);
    this.#dropChat(sessionId);
    this.tabErrors = { ...this.tabErrors, [sessionTab(sessionId)]: reason };
    if (!fresh) throw new Error(reason);
    const told = (p: LaunchProfile, vars: ArgVars) => [...substituteArgs(p.newArgs, vars), ...initialPromptArgs(p, text)];
    const keepInPlace = this.selectedTab !== sessionTab(sessionId) ? null : undefined;
    await this.#spawnNew(profile, cwd, sessionId, told, at, keepInPlace);
  }

  /** Whether Ctrl+Shift+T can switch this session between its chat and its terminal. */
  canSwitchHost(sessionId: string): boolean {
    const summary = this.byId.get(sessionId);
    const profile = this.profileOf(sessionId);
    if (!summary || !this.#wantsChat(profile) || this.#noChat.has(sessionId)) return false;
    if (this.hostOf(sessionId)?.alive) return this.#chatRefusal(profile!, summary.projectDir) === null;
    return this.showsChat(sessionTab(sessionId));
  }

  /**
   * Switches a session between its chat and its terminal: closes the one, and resumes in the other.
   * A chat resumes with its next message. Refused while a card waits for an answer, and asked about
   * while a turn runs. Resolves to what to tell the operator, or null.
   */
  async toggleHost(sessionId: string): Promise<string | null> {
    if (!this.canSwitchHost(sessionId)) return null;
    const host = this.hostOf(sessionId);
    const channel = this.chatFor(sessionId);
    if (channel && channel.pending.length > 0) return CARD_FIRST;
    const running = channel ? channel.status === 'running' : this.statusOf(sessionId).status === 'working';
    if (running && !(await this.#askToSwitch(sessionId))) return null;
    if (host?.kind === 'pty' && host.alive) {
      this.#inTerminal = without(this.#inTerminal, sessionId);
      await this.endSession(host.id);
      return null;
    }
    // It goes on in the terminal with the profile it ran with as a chat.
    const profileId = this.#chatHosts.get(sessionId)?.profileId;
    if (channel) await channel.close();
    this.#dropChat(sessionId);
    this.#inTerminal = new Set([...this.#inTerminal, sessionId]);
    const views = new Map(this.#views);
    views.delete(sessionId);
    this.#views = new Map([...views, [sessionId, 'terminal'] as const].slice(-VIEWS_MAX));
    await this.resume(sessionId, profileId);
    return null;
  }

  #askToSwitch(sessionId: string): Promise<boolean> {
    return new Promise((resolve) => {
      const prompt: SwitchPrompt = {
        sessionId,
        title: this.titleOf(sessionId),
        answer: (go) => {
          this.#switchPrompts = this.#switchPrompts.filter((p) => p !== prompt);
          resolve(go);
        },
      };
      this.#switchPrompts = [...this.#switchPrompts, prompt];
    });
  }

  #setChat(sessionId: string, chat: ChatHost): void {
    const prev = this.#chatHosts.get(sessionId)?.channel?.channelId;
    const next = chat.channel?.channelId;
    if (prev && prev !== next) this.#channelToSession.delete(prev);
    if (next) this.#channelToSession.set(next, sessionId);
    this.#chatHosts = new Map([...this.#chatHosts, [sessionId, chat]]);
  }

  #dropChat(sessionId: string): void {
    const existing = this.#chatHosts.get(sessionId);
    if (!existing) return;
    if (existing.channel) this.#channelToSession.delete(existing.channel.channelId);
    const hosts = new Map(this.#chatHosts);
    hosts.delete(sessionId);
    this.#chatHosts = hosts;
  }

  /** What the store follows of a chat's events: since when its status is, and the session it is on. */
  #onChat({ channelId, event }: ChatEnvelope): void {
    if (event.type !== 'status' && event.type !== 'sessionChanged') return;
    const sessionId = this.#channelToSession.get(channelId);
    if (!sessionId) return;
    const chat = this.#chatHosts.get(sessionId);
    if (!chat) return;
    if (event.type === 'status') {
      this.#setChat(sessionId, { ...chat, statusSinceMs: this.#clock.now() });
      // Rescan handoffs/spinoffs when a turn settles so skill-created briefs show up right away.
      if (event.status === 'idle') this.#lookForHandoffs(true);
      return;
    }
    if (event.sessionId === sessionId) return;
    // After /clear the chat goes on in a new session; its tab goes with it. The one it left ended
    // here now: what was written to it before does not make it seem to run in another window.
    this.#endedAt = new Map(this.#endedAt).set(sessionId, this.#clock.now());
    this.#dropChat(sessionId);
    this.#setChat(event.sessionId, chat);
    this.#moveTabs(new Map([[sessionTab(sessionId), sessionTab(event.sessionId)]]));
    if ([...this.#pickedUp.values()].includes(sessionId)) {
      const next = new Map(this.#pickedUp);
      for (const [id, by] of next) if (by === sessionId) next.set(id, event.sessionId);
      this.#pickedUp = next;
    }
  }

  /** Takes back the chats that were open before the window was reloaded. */
  async #adoptChats(): Promise<void> {
    if (!this.#chatsSupported) return;
    try {
      for (const { channelId, sessionId, profileId } of await this.api.chatsList()) {
        if (this.#chatHosts.has(sessionId)) continue;
        const channel = new ChatChannel(this.api, sessionId, channelId);
        await channel.attach();
        if (this.#stopped) {
          channel.detach();
          return;
        }
        const now = this.#clock.now();
        this.#setChat(sessionId, { channel, cwd: '', profileId, fresh: false, startedAtMs: now, statusSinceMs: now });
      }
    } catch {
      // Those not taken back are opened again by their next message.
    }
  }

  // ── handoffs ───────────────────────────────────────────────────────────────

  /**
   * Where briefs are looked for: the operator's workspaces, then the folders of running sessions, then
   * those of the rest, most recently used first, up to `HANDOFF_FOLDERS_MAX`. A folder on another
   * machine is left out unless the operator pinned it or agreed to contact that machine, as looking
   * in it would make the system connect there (and the folder may come from a transcript). `key`
   * changes only when the set of folders does.
   */
  readonly #handoffFolders: { list: string[]; key: string } = $derived.by(() => {
    const running = this.runningIds;
    const sessions = [...this.sessions].sort(
      (a, b) => Number(running.has(b.id)) - Number(running.has(a.id)) || b.lastActivityMs - a.lastActivityMs,
    );
    const folders = new Map<string, string>();
    const add = (path: string, chosen: boolean) => {
      if (!path || folders.size >= HANDOFF_FOLDERS_MAX) return;
      const host = networkHost(path);
      if (host !== null && !chosen && !this.#allowedHosts.has(host)) return;
      const key = projectKey(path);
      if (!folders.has(key)) folders.set(key, normalizePath(path));
    };
    for (const w of this.workspaces) add(w.path, w.pinned);
    for (const s of sessions) add(s.projectDir, false);
    const list = [...folders.values()];
    return { list, key: [...list].sort().join('\n') };
  });

  /** The folder paths currently scanned for handoff and spinoff briefs (read-only view). */
  get handoffFolders(): readonly string[] {
    return this.#handoffFolders.list;
  }

  /** The briefs to show: as the last look found them, with those picked up here counted as taken. */
  readonly resumable: Handoff[] = $derived.by(() =>
    this.handoffs.map((h) => {
      const by = this.#pickedUp.get(h.id);
      return by && !h.claimedBy ? { ...h, status: 'active' as const, claimedBy: by } : h;
    }),
  );

  /** How the session with this id is doing, for a brief it has claimed. */
  claimantOf(sessionId: string): ClaimantState {
    return claimantState(this.standings.get(sessionId)?.section);
  }

  /**
   * Looks for briefs when there are new folders, when asked to (`now`), or when the sessions have
   * changed and the last look is old enough. Never two at once; a failed look keeps what was found.
   */
  #lookForHandoffs(now = false): void {
    const look = this.#handoffLook;
    const { list, key: folders } = this.#handoffFolders;
    const at = this.#clock.now();
    const due = now || folders !== look.folders || (this.dataNow !== look.data && at - look.at >= HANDOFF_SCAN_MS);
    if (!due || this.#stopped || !this.#started) return;
    if (look.busy) {
      if (now) look.again = true;
      return;
    }
    Object.assign(look, { at, folders, data: this.dataNow, again: false });
    if (!folders) {
      this.#tookHandoffs([]);
      return;
    }
    look.busy = true;
    const gen = look.gen;
    this.api
      .handoffsScan(list)
      .then(
        (list) => {
          if (!this.#stopped && Array.isArray(list)) {
            if (gen === look.gen) this.#tookHandoffs(list);
            else look.again = true;
          }
        },
        () => undefined,
      )
      .finally(() => {
        look.busy = false;
        if (look.again && !this.#stopped) {
          look.again = false;
          this.#lookForHandoffs(true);
        }
      });
  }

  #tookHandoffs(list: readonly Handoff[]): void {
    const valid = list.filter(
      (h) => typeof h?.id === 'string' && typeof h.folder === 'string' && typeof h.file === 'string' && (h.status === 'open' || h.status === 'active'),
    );
    if (JSON.stringify(valid) !== JSON.stringify(this.handoffs)) this.handoffs = valid;
    const byId = new Map(valid.map((h) => [h.id, h]));
    const kept = [...this.#pickedUp].filter(([id]) => byId.has(id) && !byId.get(id)!.claimedBy);
    if (kept.length !== this.#pickedUp.size) this.#pickedUp = new Map(kept);
  }

  /** The profile a brief is picked up with: the default one. */
  readonly #pickUpProfile: LaunchProfile | undefined = $derived.by(
    () => this.profile(this.config.defaultProfileId) ?? this.profiles[0],
  );

  /** Whether picking up a brief tells the agent about it (Claude Code and Antigravity). */
  readonly pickUpTells: boolean = $derived.by(() => !!this.#pickUpProfile && supportsPromptPickup(this.#pickUpProfile));

  /**
   * Starts a successor on a brief: the chosen profile (or default) in the brief's folder, told
   * (when supported) to read the brief and claim it. Only then is the brief counted as picked up.
   * Rejects with what went wrong.
   */
  async pickUp(id: string, opts: { profileId?: string; afterTab?: string | null } = {}): Promise<void> {
    const h = this.resumable.find((x) => x.id === id);
    if (!h) throw new Error('that brief is no longer there. Someone may have finished or closed it.');
    const profile = (opts.profileId ? this.profile(opts.profileId) : undefined) ?? this.#pickUpProfile;
    if (!profile) throw new Error('there is no launch profile to start it with. Add one in Settings.');
    const sessionId = await this.#startOnce({
      cwd: h.folder,
      profileId: profile.id,
      tag: `handoff:${h.id}`,
      afterTab: opts.afterTab,
      args: (p, vars) => pickUpArgs(p, vars, h.file),
    });
    const tells = supportsPromptPickup(profile);
    if (sessionId && tells) this.#pickedUp = new Map([...this.#pickedUp, [h.id, sessionId]]);
    const promptSessionId = profile.source === 'antigravity' ? null : sessionId;
    if (sessionId && this.#chatHosts.get(sessionId)?.fresh) {
      try {
        await this.sendFromChat(sessionId, pickUpPrompt(h.file, promptSessionId));
      } catch (err) {
        if (tells && this.#pickedUp.has(h.id)) {
          const next = new Map(this.#pickedUp);
          next.delete(h.id);
          this.#pickedUp = next;
        }
        throw err;
      }
    }
  }

  /**
   * Provider-agnostic Spinoff (O17b / O21): writes a brief to `<repo>/docs/handoffs/spinoff-<slug>.md`,
   * adds it immediately to Vantage's registry, and optionally starts it right away in a background tab
   * beside the current one without stealing focus.
   */
  async createSpinoff(opts: {
    folder: string;
    goal: string;
    body?: string;
    parentSession?: string | null;
    queue?: 'overnight' | null;
    priority?: HandoffPriority | null;
    startNow?: boolean;
    profileId?: string;
    afterTab?: string | null;
  }): Promise<Handoff> {
    if (!this.api.handoffCreate) throw new Error('Creating spinoffs is not supported in this build.');
    const created = await this.api.handoffCreate({
      folder: opts.folder,
      goal: opts.goal,
      body: opts.body,
      parentSession: opts.parentSession ?? null,
      queue: opts.queue ?? null,
      priority: normalizePriority(opts.priority),
    });
    this.#handoffLook.gen++;
    this.handoffs = [created, ...this.handoffs.filter((h) => h.id !== created.id)];
    if (opts.startNow) {
      await this.pickUp(created.id, {
        profileId: opts.profileId,
        afterTab: opts.afterTab !== undefined ? opts.afterTab : this.selectedTab,
      });
    }
    return created;
  }

  /** Per-brief promise tail so rapid priority edits serialize cleanly instead of racing on disk. */
  #priorityOps = new Map<string, Promise<void>>();

  /** Updates or clears `priority` (`P0`..`P3`) on a handoff/spinoff brief on disk. */
  async setHandoffPriority(id: string, priority: HandoffPriority | null): Promise<void> {
    const prev = this.#priorityOps.get(id) ?? Promise.resolve();
    const next = normalizePriority(priority);
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        const h = this.resumable.find((x) => x.id === id);
        if (!h) throw new Error('that brief is no longer there. Someone may have finished or closed it.');
        if (!this.api.handoffSetPriority) throw new Error('Updating brief priority is not supported in this build.');
        await this.api.handoffSetPriority(h.folder, h.file, next);
        const now = this.#clock.now();
        const today = new Date(now).toISOString().slice(0, 10);
        this.#handoffLook.gen++;
        this.handoffs = this.handoffs.map((x) => {
          if (x.id !== id) return x;
          const updated = x.updated && x.updated >= today ? x.updated : today;
          return { ...x, priority: next, updated, mtimeMs: now };
        });
      });
    this.#priorityOps.set(id, run);
    try {
      await run;
    } finally {
      if (this.#priorityOps.get(id) === run) this.#priorityOps.delete(id);
    }
  }

  /** Marks a handoff or spinoff brief closed on disk and removes it from Ready to resume. */
  async closeHandoff(id: string): Promise<void> {
    const h = this.resumable.find((x) => x.id === id);
    if (!h) return;
    if (!this.api.handoffClose) throw new Error('Closing briefs is not supported in this build.');
    await this.api.handoffClose(h.folder, h.file);
    this.#handoffLook.gen++;
    this.handoffs = this.handoffs.filter((x) => x.id !== id);
    if (this.#pickedUp.has(id)) {
      const next = new Map(this.#pickedUp);
      next.delete(id);
      this.#pickedUp = next;
    }
  }

  /** Immediately rescans known folders for handoffs and spinoffs. */
  refreshHandoffs(): void {
    this.#lookForHandoffs(true);
  }

  /** A brief's text. */
  readHandoff(h: Pick<Handoff, 'folder' | 'file'>): Promise<string> {
    return this.api.handoffRead(h.folder, h.file);
  }

  // ── changes ────────────────────────────────────────────────────────────────

  /** The folder a tab's session or terminal runs in; '' when that is not known. */
  folderOfTab(key: string): string {
    const view = this.#resolveTab(key);
    if (!view) return '';
    return view.kind === 'session' ? this.folderOf(view.sessionId) : view.pty.cwd;
  }

  /**
   * Opens what has changed in a tab's folder since the last commit. A folder on another computer is
   * looked at only once the operator has agreed to connect to it, as running git there would.
   */
  async openChanges(key: string): Promise<void> {
    const folder = normalizePath(this.folderOfTab(key));
    if (!folder || !(await this.#mayUseFolder(folder))) return;
    this.changes = { key, folder, title: this.#resolveTab(key)?.title ?? this.nameOfFolder(folder) };
  }

  closeChanges(): void {
    this.changes = null;
  }

  /** The work graph of the repository `folder` is in. Never asks: a network folder must have been agreed to. */
  readWorkGraph(folder: string): ReturnType<SessionsApi['workGraphRead']> {
    return this.#mayLookIn(folder) ? this.api.workGraphRead(folder) : Promise.reject(new Error(NOT_AGREED));
  }

  /** What git says has changed in `folder`. Never asks: a network folder must have been agreed to. */
  readChanges(folder: string, scope?: DiffScope): Promise<GitChanges> {
    return this.#mayLookIn(folder) ? this.api.gitChanges(folder, scope) : Promise.reject(new Error(NOT_AGREED));
  }

  /** One file's diff in `folder`, as `readChanges` listed it. */
  readDiff(folder: string, file: Pick<ChangedFile, 'path' | 'status'>, scope?: DiffScope): Promise<FileDiff> {
    if (!this.#mayLookIn(folder)) return Promise.reject(new Error(NOT_AGREED));
    return this.api.gitDiff(folder, file.path, file.status === 'untracked', scope);
  }

  checkpoints(folder: string, sessionId: string): Promise<number[]> {
    if (!this.#mayLookIn(folder)) return Promise.reject(new Error(NOT_AGREED));
    return this.api.gitCheckpoints(folder, sessionId);
  }

  revertCheckpoint(folder: string, sessionId: string, turn: number, latest: number): Promise<void> {
    if (!this.#mayLookIn(folder)) return Promise.reject(new Error(NOT_AGREED));
    return this.api.gitRevertCheckpoint(folder, sessionId, turn, latest);
  }

  #mayLookIn(folder: string): boolean {
    const host = networkHost(folder);
    return host === null || this.#allowedHosts.has(host);
  }

  /**
   * Opens a file named in a terminal or a conversation in the operator's editor; a relative path
   * is found in `cwd`, the session's folder. What to tell the operator, or null when it opened as
   * they chose.
   */
  async openFile(link: FileLink, cwd: string): Promise<string | null> {
    try {
      return (await this.api.openInEditor(link.path, link.line, link.col, cwd || undefined)).note;
    } catch (err) {
      return errorText(err);
    }
  }

  /** Starting work in a folder the operator had hidden brings it back. */
  #unhide(cwd: string): void {
    if (this.workspaceFor(cwd)?.hidden) this.#editWorkspace(cwd, (w) => (w.hidden = false));
  }

  /**
   * Resumes a past session in its own folder, with `profileId` if that can resume it. A failure is
   * shown in the session's tab.
   */
  async resume(sessionId: string, profileId?: string): Promise<void> {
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
    // A chat resumes with its next message.
    if (this.hostBySession.get(sessionId)?.alive || this.showsChat(key)) return this.#openTab(key);
    const profile = this.resumeProfile(summary, profileId);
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
        ...keyedStart(profile, true, [], []),
      });
      for (const old of ended) void this.forget(old.ptyId);
      this.#unhide(cwd);
      this.#keepArchived(sessionId, null);
      this.#openStarted(key, at);
      const refused = this.#wantsChat(profile) ? this.#chatRefusal(profile, cwd) : null;
      if (refused !== null) fail(refused);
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
    this.#terminalFirst = without(this.#terminalFirst, ptyId);
    this.#firstTurn = without(this.#firstTurn, ptyId);
    this.#setGuard(ptyId, null);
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

  openSession(sessionId: string, opts: OpenOptions = {}): void {
    this.#openTab(sessionTab(sessionId), opts);
  }

  openTerminal(ptyId: string, opts: OpenOptions = {}): void {
    this.#openTab(terminalTab(ptyId), opts);
  }

  selectTab(key: string, opts: ByPointer = {}): void {
    if (this.tabs.includes(key)) this.#arrive(selectTab(this.layout, key), opts);
  }

  /** A preview becomes a tab that stays. */
  keepTab(key: string): void {
    this.#arrange(keepTab(this.layout, key));
  }

  /** The next or previous tab in order, on into the next group at the end of one, round and round. */
  stepTab(by: 1 | -1, opts: ByPointer = {}): void {
    const tabs = this.tabGroups.flatMap((g) => g.tabs);
    if (tabs.length === 0) return;
    const at = tabs.findIndex((t) => t.key === this.selectedTab);
    const to = at < 0 ? (this.tabGroups[this.layout.focus].tabs[0] ?? tabs[0]) : tabs[(at + by + tabs.length) % tabs.length];
    this.selectTab(to.key, opts);
  }

  /** Closes a tab. A running session stays running and listed; an ended terminal is forgotten. */
  closeTab(key: string, opts: ByPointer = {}): void {
    const view = this.tabViews.find((t) => t.key === key);
    // A chat that was never sent to was never a session.
    if (key.startsWith('s:') && this.#chatHosts.get(key.slice(2))?.fresh) this.#dropChat(key.slice(2));
    this.#removeTab(key, opts);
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

  /** The operator has taken the keyboard to the explorer or the tabs, or uses it there. */
  noteBrowsing(): void {
    this.#browses = { n: this.#browses.n + 1, focusTick: this.focusTick };
  }

  #mark(): Mark {
    const { selectedTab, history, focusTick } = this;
    return { selectedTab, history, focusTick, uses: this.#uses, browses: this.#browses.n };
  }

  /** A menu or question that has just closed gives the keyboard back first; that is not a use. */
  #markUses(at: Mark): void {
    queueMicrotask(() => (at.uses = this.#uses));
  }

  /**
   * Opens the tab of something that has just started. A start can take a while; if the operator
   * has since chosen a tab, gone on in a running terminal, opened or searched History, or moved
   * about in the explorer, that stays in front and keeps the keyboard.
   */
  #openStarted(key: string, at: Mark): void {
    const undisturbed =
      this.selectedTab === at.selectedTab && this.focusTick === at.focusTick && this.#uses === at.uses;
    const browsing = this.#browses.n !== at.browses && this.#browses.focusTick === this.focusTick;
    const elsewhere = browsing || (this.history !== null && this.history !== at.history);
    if (!elsewhere && (undisturbed || this.selectedTab === key)) return this.#openTab(key, { how: 'start' });
    // It is in front all the same if its tab was.
    if (this.selectedTab === key) this.focusWithheld = this.focusTick;
    this.#arrange(addTab(keepTab(this.layout, key), key));
  }

  /** What these tabs show has become another session: each stays where it is, under its new key. */
  #moveTabs(moves: Map<string, string>): void {
    this.#walk = renameOrigin(this.#walk, moves);
    this.#trail = renameTrail(this.#trail, moves);
    this.#recent = renameRecent(this.#recent, moves);
    if (this.cycling) this.cycling = renameCycle(this.cycling, moves);
    if (this.detailsFor !== null) this.detailsFor = moves.get(this.detailsFor) ?? this.detailsFor;
    // Else it would show, and revert, the turns of the session that was left.
    const changesTo = this.changes && moves.get(this.changes.key);
    if (this.changes && changesTo && changesTo !== this.changes.key) this.changes = { ...this.changes, key: changesTo };
    for (const from of [...moves.keys()]) if (!this.tabs.includes(from)) moves.delete(from);
    if (moves.size === 0) return;
    this.#arrange(renameTabs(this.layout, moves));
    for (const from of moves.keys()) this.#clearTabError(from);
  }

  #openTab(key: string, opts: ArriveOptions = {}): void {
    // Only what no terminal here shows has nothing to lose by being replaced.
    const preview = !!opts.preview && this.#resolveTab(key)?.pty === null;
    this.#arrive(openTab(this.layout, key, { preview }), opts);
  }

  #removeTab(key: string, opts: ByPointer = {}): void {
    const before = this.inFront;
    this.#arrange(closeTab(this.layout, key));
    if (this.inFront === before) return;
    this.focusWithheld = null;
    this.#guardArrival(before, opts.pointer ?? false);
  }

  /** Goes to what is in front in this layout, and gives it the keyboard. */
  #arrive(layout: Layout, { how = 'pick', pointer = false }: ArriveOptions = {}): void {
    const before = this.inFront;
    this.history = null;
    this.cycling = null;
    this.#arrange(layout, how !== 'trail');
    if ((how === 'pick' || how === 'start') && this.inFront !== before) this.#walk = null;
    this.focusTick++;
    // What has just been started cannot have asked anything yet.
    if (how !== 'start') this.#guardArrival(before, pointer);
  }

  /** Every change to which tabs are open, where, and in front. */
  #arrange(layout: Layout, remember = true): void {
    if (layout === this.layout) return;
    this.layout = layout;
    this.#noteFront(remember);
    this.#persist();
  }

  #noteFront(remember: boolean): void {
    const key = this.selectedTab;
    if (key === null) return;
    if (remember) this.#trail = visit(this.#trail, key);
    if (this.#recent[0] !== key) this.#recent = touchRecent(this.#recent, key);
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
    this.#arrange(pruneTabs(this.layout, (key) => live.has(key)));
  }

  // ── groups ─────────────────────────────────────────────────────────────────

  /** The space for the groups, as measured. With less of it, groups that no longer fit are joined. */
  setStage(widthPx: number, heightPx: number, columnPx = this.stage.columnPx): void {
    if (!(widthPx > 0) || !(heightPx > 0)) return; // out of sight
    const { stage } = this;
    if (stage.widthPx === widthPx && stage.heightPx === heightPx && stage.columnPx === columnPx) return;
    this.stage = { widthPx, heightPx, columnPx };
    if (this.#restored) this.#arrange(fitLayout(this.layout, this.maxGroups));
  }

  /** Where the keyboard goes, when a group is clicked or stepped into. */
  focusGroup(index: number, opts: ByPointer = {}): void {
    if (index === this.layout.focus || !this.layout.groups[index]) return;
    this.#arrive(focusGroup(this.layout, index), { how: 'side', ...opts });
  }

  stepGroup(by: 1 | -1 = 1, opts: ByPointer = {}): void {
    const n = this.layout.groups.length;
    this.focusGroup((this.layout.focus + by + n) % n, opts);
  }

  /** What `split` would show: the session that matters most and is not on screen. */
  get splitCandidate(): string | null {
    const shown = new Set(shownTabs(this.layout));
    const { waiting, running, idle, terminals } = this.sections;
    const keys = [
      ...[...waiting, ...running, ...idle].filter((s) => s.here).map((s) => sessionTab(s.id)),
      ...terminals.filter((t) => t.alive).map((t) => terminalTab(t.ptyId)),
      ...this.tabs,
    ];
    return keys.find((key) => !shown.has(key)) ?? null;
  }

  /** Shows another terminal beside this one, which keeps the keyboard. False when nothing could be. */
  split(key: string | null = this.splitCandidate): boolean {
    const front = this.selectedTab;
    const layout = key === null || front === null ? this.layout : splitWith(this.layout, key, this.maxGroups);
    if (front === null || layout === this.layout) return false;
    this.#arrange(groupOf(layout, front) < 0 ? layout : selectTab(layout, front));
    if (this.history) this.closeHistory();
    else this.focusTick++;
    return true;
  }

  /** Opens a session or terminal beside what is in front: where it is, in a new group, or in the next one. */
  openToSide(key: string, opts: ByPointer = {}): void {
    const { layout } = this;
    const at = groupOf(layout, key);
    let opened = at >= 0 && at !== layout.focus ? selectTab(layout, key) : splitWith(layout, key, this.maxGroups);
    if (opened === layout) opened = openTab(layout, key, { group: at < 0 ? (layout.focus + 1) % layout.groups.length : undefined });
    this.#arrive(opened, { how: 'side', ...opts });
  }

  /** Moves a group's tabs into its neighbour. */
  join(index: number = this.layout.focus): void {
    this.#arrange(joinGroup(this.layout, index));
    this.focusTick++;
  }

  /** Splits while there is room, else joins the group in focus. */
  splitOrJoin(): void {
    if (this.layout.groups.length >= this.maxGroups || !this.split()) this.join();
  }

  /** Moves a tab into another group, or along its own. */
  moveTab(key: string, group: number, at?: number, opts: ByPointer = {}): void {
    this.#arrive(moveTab(this.layout, key, group, at), { how: 'side', ...opts });
  }

  /** The share of the space of two neighbouring groups that the first one, `index - 1`, gets. */
  resizeGroups(index: number, share: number): void {
    this.#arrange(resizeGroups(this.layout, index, share));
  }

  setSplitChoice(split: SplitChoice): void {
    if (split !== this.layout.split) this.#arrange({ ...this.layout, split });
  }

  toggleDetails(key: string | null = this.inFront): void {
    this.detailsFor = this.detailsFor === key ? null : key;
  }

  // ── going places ───────────────────────────────────────────────────────────

  /** A past session that is not open comes back as a preview. One that is open stays what it is. */
  #openAgain(key: string, opts: ArriveOptions): void {
    this.#openTab(key, { preview: true, ...opts });
  }

  /** Opens the waiting session that `next` names. The first time, this place is pinned for Return. */
  goNext(opts: ByPointer = {}): boolean {
    const { next } = this;
    if (!next) return false;
    const from: Place<HistoryFilter> = { key: this.selectedTab, history: this.history };
    const walk = advance(this.#walk, this.sections.waiting, this.#currentSession, next.standing.id, from);
    this.#openAgain(next.key, { how: 'next', ...opts });
    this.#walk = walk;
    return true;
  }

  /** Back to where the first Next was pressed, which ends the walk. */
  goReturn(opts: ByPointer = {}): boolean {
    const place = this.returnPlace;
    if (!place) return false;
    if (place.key !== null) this.#openAgain(place.key, { how: 'return', ...opts });
    this.history = place.history;
    this.#walk = null;
    return true;
  }

  #along(by: 1 | -1) {
    return peek(this.#trail, by, (key) => this.#resolveTab(key) !== null, this.inFront);
  }

  /** Where the operator was before, or (by 1) after. From History, back goes to what it covers. */
  goAlong(by: 1 | -1, opts: ByPointer = {}): boolean {
    if (by === -1 && this.history) {
      this.closeHistory(opts);
      return true;
    }
    const step = this.#along(by);
    if (!step) return false;
    this.#openAgain(step.key, { how: 'trail', ...opts });
    this.#trail = step.trail;
    return true;
  }

  /** Starts a round through the most recent tabs, or moves on in it. Nothing opens until it ends. */
  cycle(by: 1 | -1): void {
    this.cycling = this.cycling
      ? stepCycle(this.cycling, by)
      : startCycle(this.recent.map((t) => t.key), this.inFront, by);
  }

  /** Ends the round at what is chosen, or, cancelled, where it began. */
  endCycle(open: boolean, opts: ByPointer = {}): void {
    const { cycling } = this;
    this.cycling = null;
    const key = open ? cycling?.keys[cycling.at] : undefined;
    if (key && key !== this.inFront && this.#resolveTab(key)) this.#openAgain(key, { how: 'cycle', ...opts });
  }

  /** The History view covers the groups; the terminals in them go on as they are. */
  openHistory(filter: Partial<HistoryFilter> = {}): void {
    this.history = { ...anyHistory, ...filter };
  }

  closeHistory(opts: ByPointer = {}): void {
    if (!this.history) return;
    this.history = null;
    this.focusTick++;
    this.#guardArrival(null, opts.pointer ?? false);
  }

  // ── archiving ──────────────────────────────────────────────────────────────

  /**
   * An archived session is listed under Archived only, until it goes on or is unarchived. Nothing of it
   * is deleted. One that is working cannot be.
   */
  setArchived(sessionId: string, archived: boolean): void {
    if (archived && this.standing(sessionId).status === 'working') return;
    this.#keepArchived(sessionId, archived ? this.#clock.now() : null);
  }

  #keepArchived(sessionId: string, atMs: number | null): void {
    if (atMs === null && !this.#archived.has(sessionId)) return;
    const archived = new Map(this.#archived);
    archived.delete(sessionId);
    if (atMs !== null) archived.set(sessionId, atMs);
    this.#archived = new Map([...archived].slice(-ARCHIVED_MAX));
    this.#persist();
  }

  /** Forgets that a session was archived once it has gone on. */
  #settleArchived(): void {
    for (const id of [...this.#archived.keys()]) if (!this.standing(id).archived) this.#keepArchived(id, null);
  }

  // ── the approval guard ─────────────────────────────────────────────────────

  /** Holds the keys of the terminal the keyboard has come to, if that is called for. */
  #guardArrival(before: string | null, pointer: boolean): void {
    const key = this.inFront;
    const view = key === null ? null : this.#resolveTab(key);
    const pty = view?.pty;
    if (!view || !pty?.alive) return;
    if (pointer) return this.#setGuard(pty.ptyId, null);
    if (key === before || this.shownView(view.key) === 'conversation') return;
    this.#holdIfAsked(view.kind === 'session' ? view.sessionId : null, pty);
  }

  #holdIfAsked(sessionId: string | null, pty: PtyInfo): void {
    const awaitsAnswer = sessionId !== null && this.#liveOf(sessionId, pty)?.status === 'waiting';
    const pointer = false;
    if (shouldHold({ mode: this.prefs.guard, pointer, awaitsAnswer })) this.#setGuard(pty.ptyId, hold(this.#clock.now()));
  }

  #setGuard(ptyId: string, guard: GuardState | null): void {
    if (guard === null && !this.guards.has(ptyId)) return;
    const guards = new Map(this.guards);
    if (guard) guards.set(ptyId, guard);
    else guards.delete(ptyId);
    this.guards = guards;
  }

  /** Holds its keys, whatever is chosen for jumps: it comes to the front when nobody asked for it. */
  holdKeys(ptyId: string): void {
    if (this.#alive(ptyId)) this.#setGuard(ptyId, hold(this.#clock.now()));
  }

  /** Set while the keys of a terminal are held. */
  guardOf(ptyId: string): GuardState | null {
    return this.guards.get(ptyId) ?? null;
  }

  /** A key pressed while they are held. It is never sent; it may let the ones after it through. */
  guardKey(ptyId: string, key: GuardKey): void {
    const guard = this.guards.get(ptyId);
    if (!guard) return;
    const next = pressKey(guard, key, this.#clock.now());
    if (next === null) this.releaseGuard(ptyId);
    else if (next !== guard) this.#setGuard(ptyId, next);
  }

  /** Text that came without keys while they are held, and has been kept from the terminal. */
  guardDrop(ptyId: string): void {
    const guard = this.guards.get(ptyId);
    if (guard) this.#setGuard(ptyId, dropInput(guard, this.#clock.now()));
  }

  /** The operator has clicked the terminal, or released it with the keyboard. */
  releaseGuard(ptyId: string): void {
    if (!this.guards.has(ptyId)) return;
    this.#setGuard(ptyId, null);
    this.focusTick++;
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

  setSidebarWidth(px: number, persist = true): void {
    this.sidebarWidth = clamp(Math.round(px), SIDEBAR_MIN, SIDEBAR_MAX);
    if (persist) this.#persist();
  }

  setExplorerOpen(open: boolean): void {
    this.explorerOpen = open;
    this.#persist();
  }

  /** Folds or unfolds a section of the explorer: a `SectionId`, or an id of the explorer's own. */
  toggleSection(id: string): void {
    const sections = new Set(this.collapsedSections);
    if (!sections.delete(id)) sections.add(id);
    this.collapsedSections = sections;
    this.#persist();
  }

  /** Sets and persists the ordering mode for Ready to resume. */
  setHandoffSort(sort: HandoffSort): void {
    if (!isHandoffSort(sort) || this.handoffSort === sort) return;
    this.handoffSort = sort;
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
    this.#uiPersistence.cancel();
    const saved = (this.#config.value.ui?.sessions ?? {}) as Partial<Record<keyof SessionsUiState, unknown>>;
    // A reload can come before the last change was saved. The tabs then still are as remembered.
    const remembered = this.#restored ? null : this.#remembered;
    if (typeof saved.sidebarWidth === 'number') {
      this.sidebarWidth = clamp(saved.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX);
    }
    if (typeof saved.explorerOpen === 'boolean') this.explorerOpen = saved.explorerOpen;
    this.collapsed = new Set(asStringArray(saved.collapsed));
    this.collapsedSections = new Set(asStringArray(saved.collapsedSections));
    this.handoffSort = isHandoffSort(saved.handoffSort) ? saved.handoffSort : 'priority';
    this.#archived = new Map([...asTimes(saved.archived), ...this.#archived]);
    const views = new Map(asViews(saved.views).slice(-VIEWS_MAX));
    // Later choices are kept for longer.
    for (const [id, view] of [...(remembered?.views ?? []), ...this.#views]) {
      views.delete(id);
      views.set(id, view);
    }
    this.#views = new Map([...views].slice(-VIEWS_MAX));

    const savedTabs = asStringArray(saved.openTabs).filter(isTabKey);
    const rememberedTabs = (remembered?.openTabs ?? []).filter(isTabKey);
    const savedSelected = typeof saved.selectedTab === 'string' ? saved.selectedTab : null;
    let layout =
      remembered?.layout ??
      (rememberedTabs.length ? layoutOf(rememberedTabs, null) : null) ??
      readLayout(saved.layout, isTabKey) ??
      layoutOf(savedTabs, null);
    // Tabs opened before the saved layout arrived stay, and so does what the operator has in front.
    // Read late, the saved tabs join those there are: the groups on screen are not rearranged.
    const front = this.selectedTab ?? remembered?.selectedTab ?? savedSelected;
    const late = this.#restored && this.tabs.length > 0;
    const { preview } = this.layout;
    const saving = [...rememberedTabs, ...savedTabs];
    if (late) layout = addFirst(this.layout, [...allTabs(layout), ...saving]);
    else for (const key of [...saving, ...this.tabs]) layout = addTab(layout, key);
    if (preview !== null) layout = { ...layout, preview };
    if (front !== null) layout = selectTab(layout, front);
    this.layout = this.stage.widthPx > 0 ? fitLayout(layout, this.maxGroups) : layout;
    this.#noteFront(true);
    this.#restored = true;
  }

  #persist(): void {
    if (!this.#restored) return;
    const ui: SessionsUiState = {
      sidebarWidth: this.sidebarWidth,
      explorerOpen: this.explorerOpen,
      collapsed: [...this.collapsed],
      collapsedSections: [...this.collapsedSections],
      ...(this.handoffSort !== 'priority' ? { handoffSort: this.handoffSort } : {}),
      archived: Object.fromEntries(this.#archived),
      views: Object.fromEntries(this.#views),
      layout: this.layout,
      openTabs: this.tabs,
      selectedTab: this.selectedTab,
    };
    this.#uiPersistence.save(ui);
    this.#remember();
  }

  /** Keeps what a reload of the window would lose. */
  #remember(): void {
    const hosts = { ...this.#remembered.hosts };
    for (const { ptyId, sessionId, title } of this.ptys) {
      const follow = this.#follows.get(ptyId);
      hosts[ptyId] = { sessionId, title, plain: follow?.plain ?? null, left: follow?.left ?? null };
    }
    const { tabs: openTabs, selectedTab, layout } = this;
    const remembered: Remembered = { hosts, openTabs, selectedTab, layout, views: [...this.#views] };
    try {
      sessionStorage.setItem(HOSTS_KEY, JSON.stringify(remembered));
    } catch {
      // Only a reload of the window would have used it.
    }
  }
}

/** First argument in an Antigravity profile that cannot be passed through the ACP chat adapter. */
function extraAcpArg(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--model' || arg === '-m') {
      if (args[i + 1] === undefined) return arg;
      i += 2;
      continue;
    }
    if (
      arg.startsWith('--model=') ||
      arg === '--conversation' ||
      arg === '-r' ||
      arg === '--resume' ||
      arg === '{sessionId}'
    ) {
      i += 1;
      continue;
    }
    return arg;
  }
  return undefined;
}
