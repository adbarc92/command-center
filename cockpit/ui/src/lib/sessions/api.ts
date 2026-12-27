// The Sessions view's only door to the backend. One method per command in ./types and
// ./chat-types, plus the pty and chat events. The view and the store take a `SessionsApi`; nothing else calls `invoke`.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inTauri } from '../config.svelte';
import { mockFlags } from './mock-flags';
import type {
  AnswerOutcome,
  ChatEnvelope,
  ChatListing,
  ChatOpenRequest,
  ChatSnapshot,
  Delivery,
  PermissionMode,
  PermissionResult,
  QueryMethod,
} from './chat-types';
import type {
  CreateHandoffRequest,
  DiffScope,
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
  SessionAgent,
  SessionMetrics,
  SessionSummary,
  TranscriptEntry,
  WorkGraphFile,
} from './types';

export interface SessionsApi {
  sessionsScan(modifiedSinceMs?: number): Promise<SessionSummary[]>;
  sessionsLive(): Promise<LiveSession[]>;
  sessionTranscript(storeKey: string, id: string, maxEntries?: number, source?: string): Promise<TranscriptEntry[]>;
  sessionAgents(storeKey: string, id: string, source?: string): Promise<SessionAgent[]>;
  /** Tokens per model over the session's saved transcripts. Reads whole files: only on request. */
  sessionMetrics(storeKey: string, id: string, source?: string): Promise<SessionMetrics>;
  ptySpawn(req: PtySpawnRequest): Promise<PtyInfo>;
  ptyWrite(ptyId: string, data: string): Promise<void>;
  ptyResize(ptyId: string, cols: number, rows: number): Promise<void>;
  ptyKill(ptyId: string): Promise<void>;
  ptyForget(ptyId: string): Promise<void>;
  ptyList(): Promise<PtyInfo[]>;
  ptySnapshot(ptyId: string): Promise<PtySnapshot>;
  /** `startDir`: where the picker opens, if it exists; else where the system chooses. */
  pickFolder(startDir?: string): Promise<string | null>;
  /** Open and active handoff briefs in these folders' repos, newest first. */
  handoffsScan(folders: string[]): Promise<Handoff[]>;
  /** A brief's text. `file` is `docs/handoffs/<name>.md` under `folder`. */
  handoffRead(folder: string, file: string): Promise<string>;
  /** Writes a new open spinoff brief under `docs/handoffs/spinoff-<slug>.md`. */
  handoffCreate?(req: CreateHandoffRequest): Promise<Handoff>;
  /** Marks a brief `status: closed` in its YAML front matter. */
  handoffClose?(folder: string, file: string): Promise<void>;
  /** Sets or clears `priority` (`P0`..`P3`) in a brief's YAML front matter. */
  handoffSetPriority?(folder: string, file: string, priority: HandoffPriority | null): Promise<void>;
  /** The `docs/work-graph.json` of the repository `folder` is in, read now; null when it has none. Never writes it. */
  workGraphRead(folder: string): Promise<WorkGraphFile | null>;
  /** What has changed in the repository `folder` is in, since its last commit. */
  gitChanges(folder: string, scope?: DiffScope): Promise<GitChanges>;
  gitCheckpoints(folder: string, sessionId: string): Promise<number[]>;
  gitRevertCheckpoint(folder: string, sessionId: string, turn: number, latest: number): Promise<void>;
  /** One file's diff; `path` as `gitChanges` lists it. */
  gitDiff(folder: string, path: string, untracked: boolean, scope?: DiffScope): Promise<FileDiff>;
  /** Creates a new sibling git worktree outside the repository on a new `feat/` branch. */
  createWorktree?(folder: string, name: string): Promise<{ path: string; branch: string }>;
  /** Opens a file in the operator's editor. A relative `path` is found in `cwd`. Rejects with a sentence. */
  openInEditor(path: string, line?: number, col?: number, cwd?: string): Promise<OpenedFile>;
  /** Subscribes to `pty://data` for every pty. Returns the unsubscribe function. */
  onPtyData(handler: (event: PtyDataEvent) => void): () => void;
  /** Subscribes to `pty://exit` for every pty. Returns the unsubscribe function. */
  onPtyExit(handler: (event: PtyExitEvent) => void): () => void;
  chatOpen(req: ChatOpenRequest): Promise<void>;
  /** With no delivery, `steer`. */
  chatSend(channelId: string, uuid: string, text: string, delivery?: Delivery): Promise<void>;
  /** Cancels a steer/queued message before the agent reads it. */
  chatCancel?(channelId: string, uuid: string): Promise<void>;
  chatInterrupt(channelId: string): Promise<void>;
  chatSetMode(channelId: string, mode: PermissionMode): Promise<void>;
  chatSetModel(channelId: string, model: string): Promise<void>;
  chatAnswer(channelId: string, requestId: string, result: PermissionResult): Promise<AnswerOutcome>;
  /** Asks the chat's SDK session something. */
  chatQuery(channelId: string, method: QueryMethod, args: unknown[]): Promise<unknown>;
  chatClose(channelId: string): Promise<void>;
  chatAttach(channelId: string): Promise<ChatSnapshot>;
  chatsList(): Promise<ChatListing[]>;
  /** Subscribes to `chat://event` for every chat. Returns the unsubscribe function. */
  onChatEvent(handler: (envelope: ChatEnvelope) => void): () => void;
  /**
   * Calls back with whether the app window is shown: once, and on `window-shown` whenever it is
   * hidden to the tray, shown, minimised or restored. WebView2 is not told of those, so
   * `document.hidden` stays false. Without this the window is taken to be shown. Returns the
   * unsubscribe function.
   */
  onWindowShown?(handler: (shown: boolean) => void): () => void;
  /** Resolves once the subscriptions made so far are live, so no event is missed after it. */
  ready(): Promise<void>;
}

export function createTauriApi(): SessionsApi {
  const pending: Promise<unknown>[] = [];

  function subscribe<T>(event: string, handler: (payload: T) => void): () => void {
    let cancelled = false;
    const registration = listen<T>(event, (e) => {
      if (!cancelled) handler(e.payload);
    });
    // A failed registration must not reject `ready()`; the view still works without events.
    pending.push(registration.catch(() => undefined));
    return () => {
      cancelled = true;
      void registration.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }

  return {
    sessionsScan: (modifiedSinceMs) =>
      invoke<SessionSummary[]>('sessions_scan', modifiedSinceMs === undefined ? {} : { modifiedSinceMs }),
    sessionsLive: () => invoke<LiveSession[]>('sessions_live'),
    sessionTranscript: (storeKey, id, maxEntries, source) =>
      invoke<TranscriptEntry[]>('session_transcript', { storeKey, id, maxEntries, ...(source ? { source } : {}) }),
    sessionAgents: (storeKey, id, source) =>
      invoke<SessionAgent[]>('session_agents', { storeKey, id, ...(source ? { source } : {}) }),
    sessionMetrics: (storeKey, id, source) =>
      invoke<SessionMetrics>('session_metrics', { storeKey, id, ...(source ? { source } : {}) }),
    ptySpawn: (req) => invoke<PtyInfo>('pty_spawn', { req }),
    ptyWrite: (ptyId, data) => invoke<void>('pty_write', { ptyId, data }),
    ptyResize: (ptyId, cols, rows) => invoke<void>('pty_resize', { ptyId, cols, rows }),
    ptyKill: (ptyId) => invoke<void>('pty_kill', { ptyId }),
    ptyForget: (ptyId) => invoke<void>('pty_forget', { ptyId }),
    ptyList: () => invoke<PtyInfo[]>('pty_list'),
    ptySnapshot: (ptyId) => invoke<PtySnapshot>('pty_snapshot', { ptyId }),
    pickFolder: (startDir) => invoke<string | null>('pick_folder', startDir ? { startDir } : {}),
    handoffsScan: (folders) => invoke<Handoff[]>('handoffs_scan', { folders }),
    handoffRead: (folder, file) => invoke<string>('handoff_read', { folder, file }),
    handoffCreate: (req) => invoke<Handoff>('handoff_create', { req }),
    handoffClose: (folder, file) => invoke<void>('handoff_close', { folder, file }),
    handoffSetPriority: (folder, file, priority) => invoke<void>('handoff_set_priority', { folder, file, priority }),
    workGraphRead: (folder) => invoke<WorkGraphFile | null>('work_graph_read', { folder }),
    gitChanges: (folder, scope) => scope
      ? invoke<GitChanges>('git_scoped_changes', { folder, scope })
      : invoke<GitChanges>('git_changes', { folder }),
    gitDiff: (folder, path, untracked, scope) => scope
      ? invoke<FileDiff>('git_scoped_diff', { folder, path, scope })
      : invoke<FileDiff>('git_diff', { folder, path, untracked }),
    gitCheckpoints: (folder, sessionId) => invoke<number[]>('git_checkpoints', { folder, sessionId }),
    gitRevertCheckpoint: (folder, sessionId, turn, latest) =>
      invoke<void>('git_revert_checkpoint', { folder, sessionId, turn, latest }),
    createWorktree: (folder, name) => invoke<{ path: string; branch: string }>('git_worktree_create', { folder, name }),
    openInEditor: (path, line, col, cwd) => invoke<OpenedFile>('open_in_editor', { path, line, col, cwd }),
    onPtyData: (handler) => subscribe<PtyDataEvent>('pty://data', handler),
    onPtyExit: (handler) => subscribe<PtyExitEvent>('pty://exit', handler),
    chatOpen: (req) => invoke<void>('chat_open', { ...req }),
    chatSend: (channelId, uuid, text, delivery) => invoke<void>('chat_send', { channelId, uuid, text, delivery }),
    chatCancel: (channelId, uuid) => invoke<void>('chat_cancel', { channelId, uuid }),
    chatInterrupt: (channelId) => invoke<void>('chat_interrupt', { channelId }),
    chatSetMode: (channelId, mode) => invoke<void>('chat_set_mode', { channelId, mode }),
    chatSetModel: (channelId, model) => invoke<void>('chat_set_model', { channelId, model }),
    chatAnswer: (channelId, requestId, result) => invoke<AnswerOutcome>('chat_answer', { channelId, requestId, result }),
    chatQuery: (channelId, method, args) => invoke<unknown>('chat_query', { channelId, method, args }),
    chatClose: (channelId) => invoke<void>('chat_close', { channelId }),
    chatAttach: (channelId) => invoke<ChatSnapshot>('chat_attach', { channelId }),
    chatsList: () => invoke<ChatListing[]>('chats_list'),
    onChatEvent: (handler) => subscribe<ChatEnvelope>('chat://event', handler),
    onWindowShown: (handler) => {
      let heard = false;
      let off = false;
      const stop = subscribe<boolean>('window-shown', (shown) => {
        heard = true;
        handler(shown);
      });
      // Asked once the event is listened to, so no change falls between the answer and the event.
      void pending[pending.length - 1]
        .then(() => invoke<boolean>('window_is_shown'))
        .then((shown) => {
          if (!heard && !off) handler(shown);
        })
        .catch(() => undefined);
      return () => {
        off = true;
        stop();
      };
    },
    ready: async () => {
      await Promise.all(pending);
    },
  };
}

/** The real backend inside the Tauri shell; the mock (loaded on demand) in a plain browser. */
export async function defaultSessionsApi(): Promise<SessionsApi> {
  if (inTauri()) return createTauriApi();
  const { createMockApi } = await import('./mock');
  return createMockApi({ big: mockFlags().big });
}

/**
 * Opens a link outside the app window. Inside the desktop app it asks the backend
 * (`open_external`) and reports whether that worked; the caller falls back to copying the
 * address.
 */
export async function openExternal(url: string): Promise<boolean> {
  if (!/^(https?:|mailto:)/i.test(url)) return false;
  if (!inTauri()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }
  try {
    await invoke('open_external', { url });
    return true;
  } catch {
    return false;
  }
}

/** Tells the tray how many sessions wait for the operator (`tray_set_waiting`). Nothing outside the desktop app. */
export async function setTrayWaiting(count: number): Promise<void> {
  if (inTauri()) await invoke('tray_set_waiting', { count });
}
