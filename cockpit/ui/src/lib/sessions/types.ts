// Contract of record between the Tauri backend (`src-tauri/src/{sessions,pty,config,handoffs,changes,tray,editor}`) and the UI.
//
// Every command below is called with `invoke(name, args)` from `@tauri-apps/api/core`; every event
// is received with `listen(name, handler)` from `@tauri-apps/api/event`. All JSON is camelCase.
// Times are Unix epoch milliseconds. Paths use forward slashes, whatever the platform.
//
// Commands
//   sessions_scan      { modifiedSinceMs?: number }                 -> SessionSummary[]
//   sessions_live      {}                                           -> LiveSession[]
//   session_transcript { storeKey: string, id: string, maxEntries?: number } -> TranscriptEntry[]
//                      (without maxEntries: back to the last operator line, up to the hard limits)
//   session_agents     { storeKey: string, id: string } -> SessionAgent[]
//   session_metrics    { storeKey: string, id: string } -> SessionMetrics (reads whole files: on request only)
//   pty_spawn          { req: PtySpawnRequest }                     -> PtyInfo
//   pty_write          { ptyId: string, data: string }              -> void   (data is UTF-8 text)
//   pty_resize         { ptyId: string, cols: number, rows: number } -> void
//   pty_kill           { ptyId: string }                            -> void
//   pty_forget         { ptyId: string }                            -> void   (drop an exited pty's record)
//   pty_list           {}                                           -> PtyInfo[]
//   pty_snapshot       { ptyId: string }                            -> PtySnapshot (the retained output)
//   config_get         {}                                           -> AppConfig
//   config_set         { config: AppConfig }                        -> AppConfig (as saved: a keyed
//                      profile keeps its saved program, args, env, source and secretEnv)
//   provider_key_set    { profileId, variable, value }              -> AppConfig (native confirmation)
//   provider_key_status { profileId, variable }                     -> { saved: boolean, store: string }
//   provider_key_delete { profileId, variable }                     -> AppConfig
//   profile_keyed_set   { profile: LaunchProfile }                  -> AppConfig (native confirmation)
//   pick_folder        { startDir? }                                -> string | null
//   open_external      { url: string }                              -> void   (http, https, mailto only)
//   open_in_editor     { path: string, line?: number, col?: number, cwd?: string } -> OpenedFile
//                      (an existing regular file only, in the editor of `AppConfig.editor`; a
//                      relative path is found in `cwd`; never the system's default handler)
//   handoffs_scan      { folders: string[] }                        -> Handoff[] (open and active, newest first)
//   handoff_read       { folder: string, file: string }             -> string (a brief's text; docs/handoffs/*.md only)
//   handoff_create     { req: CreateHandoffRequest }                -> Handoff (writes docs/handoffs/spinoff-<slug>.md)
//   handoff_close      { folder: string, file: string }             -> void (sets status: closed in front matter)
//   handoff_set_priority { folder: string, file: string, priority: HandoffPriority | null } -> void (updates priority in front matter)
//   git_checkpoints    { folder, sessionId }                      -> number[] (0 is session start; a turn
//                      that a revert undid is left out once another has run, so numbers can be missing)
//   git_scoped_changes { folder, scope }                          -> GitChanges
//   git_scoped_diff    { folder, scope, path }                    -> FileDiff
//   git_revert_checkpoint { folder, sessionId, turn, latest }      -> void (refused, with nothing changed,
//                      when a file is newer than the last checkpoint and would be lost)
//   git_changes        { folder: string }                           -> GitChanges (since the last commit)
//   git_diff           { folder: string, path: string, untracked: boolean } -> FileDiff (one file's unified diff)
//   tray_set_waiting   { count: number }                            -> void   (sessions waiting on you, for the tray)
//
// Events
//   pty://data  PtyDataEvent
//   pty://exit  PtyExitEvent

/** Where a session's history comes from. `claude-code` is the only source today. */
export type SourceId = string;

/**
 * The kind of the last conversation entry on the session's main chain (sidechain entries and
 * bookkeeping lines are ignored). It is what the status rule reads:
 *   user           a prompt the agent has not answered yet
 *   tool_use       the agent asked to run a tool and no result is recorded yet
 *   tool_result    a tool finished and the agent has not replied yet
 *   assistant_text the agent's turn ended with text
 */
export type LastEntryKind = 'user' | 'assistant_text' | 'tool_use' | 'tool_result' | 'other';

/** What is known about the provider's prompt cache for a session. Always an estimate. */
export interface CacheInfo {
  /** When the cache was last read or written: the last API request's time if the transcript
   *  records it, else the last assistant entry's time. */
  lastTouchMs: number;
  /** The cache lifetime the session is using: 300 or 3600. */
  ttlSeconds: number;
  /** Tokens that were served from or written to the cache on the last request: what a cold
   *  restart would have to write again. */
  cachedTokens: number;
}

/** One session, as cheap to produce as possible: read from the head and tail of its transcript. */
export interface SessionSummary {
  id: string;
  source: SourceId;
  /** The directory name under the source's store that holds this session's transcript. */
  storeKey: string;
  /** The working directory the session ran in, or '' when the transcript does not say. */
  projectDir: string;
  /** The source's own title for the session, else the first prompt, cut to 120 characters. */
  title: string | null;
  lastPrompt: string | null;
  gitBranch: string | null;
  /** The model of the last assistant entry. */
  model: string | null;
  permissionMode: string | null;
  startedAtMs: number | null;
  /** The time of the last transcript entry, else the file's modification time. */
  lastActivityMs: number;
  fileMtimeMs: number;
  fileSizeBytes: number;
  lastEntry: LastEntryKind | null;
  lastStopReason: string | null;
  cache: CacheInfo | null;
  /** Input, cache-read and cache-write tokens of the last request: the context size. */
  contextTokens: number | null;
  totalCostUsd: number | null;
}

export type LiveStatus = 'busy' | 'idle' | 'waiting' | 'unknown';

/**
 * A session some agent process on this machine is running right now, in this app or outside it,
 * as that process reports it. Undocumented by the agent, so it is extra: without it (the command
 * fails, or the list is empty) status comes from the transcripts alone.
 */
export interface LiveSession {
  sessionId: string;
  status: LiveStatus;
  /** Since when it has had this status. */
  statusSinceMs: number | null;
  cwd: string;
  /** How it was started: `cli`, `claude-vscode` and so on. */
  entrypoint: string | null;
  /** The terminal of this app it runs in, whatever session that terminal was started for. */
  ptyId: string | null;
  /** What of this app runs it: one of its terminals, or one of its chats. Null: runs elsewhere. */
  hostKind?: 'pty' | 'chat' | null;
}

export type TranscriptBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool_use';
      name: string;
      inputPreview: string;
      id?: string | null;
      tool?: ToolKind;
      /** What it is about: a file's name, the first line of a command, a pattern. */
      target?: string | null;
      /** What an agent asks the operator, when the transcript has it whole. */
      questions?: ToolQuestion[];
    }
  | { kind: 'tool_result'; preview: string; isError: boolean; toolUseId?: string | null };

export type ToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'question' | 'other';

export interface ToolQuestion {
  text: string;
  choices: string[];
}

/** Whose words a user line is. Only `operator` ones start a turn; `queued` ones were sent while the agent worked. */
export type UserLineKind = 'operator' | 'queued' | 'command' | 'shell' | 'compaction' | 'interruption' | 'notification' | 'other';

/** One main-chain conversation entry, reduced for read-only display. */
export interface TranscriptEntry {
  uuid: string;
  timestampMs: number | null;
  role: 'user' | 'assistant' | 'system';
  model: string | null;
  blocks: TranscriptBlock[];
  /** Why the agent stopped here, as it says. */
  stopReason?: string | null;
  /** For a user or system line. */
  userKind?: UserLineKind | null;
  /** The agent's program wrote this in place of an answer. */
  apiError?: boolean;
  /** What tells the entry apart, the same from the transcript file and the live stream. */
  key?: string;
}

/** An agent that the session's own agent started. All of it is undocumented, so any part may be missing. */
export interface SessionAgent {
  id: string;
  /** The agent that started it, when that was not the session's own. */
  parentId: string | null;
  /** The call that started it. */
  toolUseId: string | null;
  type: string | null;
  description: string | null;
  startedMs: number | null;
  lastMs: number | null;
  /** Null when it cannot be told. */
  finished: boolean | null;
  report: string | null;
  /** The report is longer than what is here. */
  reportCut: boolean;
}

/**
 * One model's share of what a session used, added up from the `usage` of every request in its
 * saved transcripts (its own and its agents'), each request once.
 */
export interface ModelUsage {
  /** As the transcript names it; '' when a reply names none. */
  model: string;
  /** Requests that ran in fast mode, which is priced differently, are counted apart. */
  fast: boolean;
  requests: number;
  /** Input neither read from the cache nor written to it. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Everything written to the cache, of either lifetime. */
  cacheWriteTokens: number;
  /** Of `cacheWriteTokens`, what the usage says was written for five minutes, and for an hour. */
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

export interface SessionMetrics {
  /** Most tokens first. */
  models: ModelUsage[];
  /** How many transcripts of agents the session started were read as well. */
  agentFiles: number;
}

export interface PtySpawnRequest {
  /** Chosen by the UI; any unique string. */
  ptyId: string;
  cwd: string;
  /** '' means the platform's default shell. */
  program: string;
  args: string[];
  env?: Record<string, string>;
  cols: number;
  rows: number;
  /** The session this terminal hosts, when it hosts one. */
  sessionId?: string | null;
  profileId?: string | null;
  title?: string | null;
  /** For a profile that holds a key, which run it is; the backend then ignores `program`, `args`
   *  and `env` and starts the saved profile. */
  resume?: boolean;
  /** For a profile that holds a key, the one argument the UI adds after the profile's own. */
  prompt?: string | null;
}

export interface PtyInfo {
  ptyId: string;
  cwd: string;
  program: string;
  args: string[];
  sessionId: string | null;
  profileId: string | null;
  title: string | null;
  startedAtMs: number;
  alive: boolean;
  exitCode: number | null;
}

/** The output the backend retains for a pty, and how far into its stream that reaches. */
export interface PtySnapshot {
  /** Base64 of raw terminal bytes. The oldest output may have been dropped. */
  dataB64: string;
  /** Raw output bytes emitted as `pty://data` so far, all covered by this snapshot. After
   *  showing it, drop every live byte whose stream position is below this. */
  endOffset: number;
}

export interface PtyDataEvent {
  ptyId: string;
  /** The stream position of the chunk's first byte: it covers [offset, offset + byte length). */
  offset: number;
  /** Base64 of raw terminal bytes; a chunk may end inside a UTF-8 sequence. */
  dataB64: string;
}

export interface PtyExitEvent {
  ptyId: string;
  exitCode: number | null;
}

/**
 * How to start an agent CLI in a terminal. `{sessionId}` and `{cwd}` in an argument are replaced
 * by the UI before `pty_spawn`. A profile with `resumeArgs: null` cannot resume.
 */
export interface LaunchProfile {
  id: string;
  label: string;
  /** '' means the platform's default shell. */
  program: string;
  newArgs: string[];
  resumeArgs: string[] | null;
  /** The source whose sessions this profile can resume, or null. */
  source: SourceId | null;
  env?: Record<string, string>;
  /** Variable name to where its key is kept, never a key. Only the backend writes it. */
  secretEnv?: Record<string, { keychain: string }>;
  /** The provider preset the profile was made from, for the settings form. */
  provider?: string;
  /** The operator's mark for its sessions. Read it with `savedBadge`; the backend only keeps it. */
  badge?: { text: string; shape: string };
}

/** A project folder the operator has added or pinned. */
export interface Workspace {
  path: string;
  name: string | null;
  pinned: boolean;
  hidden: boolean;
}

/** Persisted in the app's config directory; survives restarts and updates. */
export interface AppConfig {
  version: 1;
  workspaces: Workspace[];
  profiles: LaunchProfile[];
  defaultProfileId: string;
  /** UI state the shell wants back after a restart (selection, pane sizes, open tabs). */
  ui: Record<string, unknown>;
  /** What opens a file named in the app. Absent until the operator chooses. */
  editor?: EditorSetting;
}

/**
 * The editor files open in. Without a preset, VS Code where it is installed and the file's folder
 * where it is not; with one that is not installed, the folder, and a note that says so.
 */
export interface EditorSetting {
  preset: EditorPreset;
  /** For `custom`: the program, started directly (no shell). */
  program?: string;
  /** For `custom`: its arguments, with `{path}`, `{line}` and `{col}` filled in. */
  args?: string[];
}

export type EditorPreset = 'vscode' | 'cursor' | 'notepadpp' | 'notepad' | 'folder' | 'custom';

/** What `open_in_editor` did. */
export interface OpenedFile {
  with: 'editor' | 'folder';
  /** For the operator: it was not opened the way they chose, or a folder was opened in its place, and why. */
  note: string | null;
}

/** A repository's work graph file as it is on disk now (`work_graph_read`). Parsed by lib/graph/parse.ts. */
export interface WorkGraphFile {
  /** Where it was read from: `docs/work-graph.json` in the repository's root. */
  path: string;
  text: string;
}

/** Leverage / priority tier stored in brief front matter (`P0` highest .. `P3` lowest). */
export type HandoffPriority = 'P0' | 'P1' | 'P2' | 'P3';

/** Ordering mode for the Ready to resume sidebar section. */
export type HandoffSort = 'priority' | 'project' | 'recent';

/** A handoff brief that is open or active (`handoffs_scan`). One per brief, however many worktrees hold it. */
export interface Handoff {
  /** The same for every copy of the brief: its repo and file name. */
  id: string;
  /** Where its successor starts: the worktree with the newest copy. */
  folder: string;
  /** Relative to `folder`, with forward slashes: `docs/handoffs/<name>.md`. */
  file: string;
  status: 'open' | 'active';
  goal: string | null;
  /** The session that wrote it. */
  session: string | null;
  /** The successor's session, while it is active. */
  claimedBy: string | null;
  /** GitHub `owner/name`. */
  repo: string | null;
  branch: string | null;
  /** `YYYY-MM-DD`. */
  updated: string | null;
  mtimeMs: number;
  /** `'spinoff'` when written as a spinoff brief (`kind: spinoff` or `spinoff-*.md`). */
  kind?: string | null;
  /** Optional originating session id (informational only; spinoffs are decoupled from parent). */
  parentSession?: string | null;
  /** Optional queue lane such as `'overnight'`. */
  queue?: string | null;
  /** Optional leverage / priority tier (`P0`..`P3`). */
  priority?: HandoffPriority | null;
}

/** Input to `handoff_create`: writes a provider-agnostic spinoff brief to `docs/handoffs/spinoff-<slug>.md`. */
export interface CreateHandoffRequest {
  folder: string;
  goal: string;
  body?: string;
  slug?: string | null;
  parentSession?: string | null;
  queue?: 'overnight' | null;
  priority?: HandoffPriority | null;
}

/** Historical scopes pin both sides to the chosen completed turn. */
export type DiffScope = { kind: 'base'; trees?: [string, string] } | { kind: 'turn' | 'session'; sessionId: string; turn: number };

/** What has changed in a folder's git repository since its last commit (`git_changes`). */
export interface GitChanges {
  trees?: [string, string];
  /** False when the folder is not in a git repository; then nothing else is filled in. */
  repo: boolean;
  /** The top of the repository, as git writes it. */
  root: string;
  /** The branch checked out; null when none is (a detached HEAD). */
  branch: string | null;
  /** Nothing has been committed yet: everything is new. */
  unborn: boolean;
  /** Sorted by path. */
  files: ChangedFile[];
  /** There were more files than are listed. */
  more: boolean;
}

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'conflicted' | 'typeChanged';

export interface ChangedFile {
  /** Relative to the repository's top, with forward slashes. */
  path: string;
  status: ChangeStatus;
  /** Some of the change is in the index. */
  staged: boolean;
  /** Some of the change is only in the working tree. */
  unstaged: boolean;
  /** Lines added and removed since the last commit; null when not counted (binary, too big). */
  added: number | null;
  removed: number | null;
  binary: boolean;
}

/** One file's unified diff against the last commit (`git_diff`). */
export interface FileDiff {
  path: string;
  /** As git writes it; empty when there is no difference, or for a binary file. */
  text: string;
  binary: boolean;
  /** It was too long and has been cut. */
  truncated: boolean;
}
