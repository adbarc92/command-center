// The chat view's wire contract: the `chat://event` payloads and what the `chat_*` commands take
// and return. The Rust side (src-tauri/src/agent_host: channels.rs, requests.rs, convert.rs) is
// the truth for these shapes.

import type { TranscriptEntry } from './types';

export type AdapterKind = 'claude' | 'acp' | 'local-native';
export type PermissionMode = 'auto' | 'plan' | 'default' | 'acceptEdits';
export type ChatStatus = 'running' | 'idle' | 'waiting';
/** How a message sent while the agent works reaches it: after the current step, or after the turn. */
export type Delivery = 'steer' | 'queue';
/** Where a sent message is, as the CLI says. `started`: the agent has read it. */
export type DeliveryState = 'queued' | 'started' | 'completed' | 'cancelled';

/** Sent from here and not read yet. */
export interface UnreadMessage {
  uuid: string;
  text: string;
  delivery: Delivery;
}

export type QueryMethod =
  | 'supportedCommands'
  | 'supportedModels'
  | 'supportedAgents'
  | 'getContextUsage'
  | 'mcpServerStatus'
  | 'reconnectMcpServer'
  | 'toggleMcpServer';

/** The SDK's own `PermissionResult`, passed through unchanged. */
export type PermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

/** An entry and the key it is merged with the transcript by. An empty key is no key. */
export interface KeyedEntry extends TranscriptEntry {
  key: string;
  /** Sent from here and drawn at once. The stream never echoes it: only the transcript does. */
  pending?: boolean;
}

/** A card for the operator. Options that are absent were not given. */
export interface PendingRequest {
  requestId: string;
  kind: 'permission' | 'question';
  toolUseId: string;
  toolName?: string;
  input?: unknown;
  title?: string;
  reason?: string;
  blockedPath?: string;
  suggestions?: unknown[];
  suppressAlwaysAllowRule?: boolean;
  /** No single key may approve it. */
  defaultToNo?: boolean;
  questions?: unknown[];
  /** Set here when an answer came back `stale`; the card goes a moment later. */
  answeredElsewhere?: boolean;
}

export interface ChatUsage {
  model: string | null;
  contextUsed: number | null;
  contextMax: number | null;
}

export type ChatEvent =
  | { type: 'message'; entries: KeyedEntry[]; parentToolUseId: string | null; messageId: string | null }
  | { type: 'partial'; messageId: string; blockIndex: number; text: string }
  /** The model has begun its answer to one request of the turn: the prompt is read. */
  | { type: 'responding'; ttftMs: number | null }
  | { type: 'permission' | 'question'; request: PendingRequest }
  | { type: 'withdrawn'; requestId: string; why: 'aborted' | 'helperRestarted' }
  | { type: 'status'; status: ChatStatus; mode: PermissionMode; sdk?: string }
  | ({ type: 'usage' } & ChatUsage)
  | { type: 'turnFailed'; text: string; subtype: string }
  | { type: 'requeue'; uuids: string[]; texts?: string[] }
  | { type: 'delivery'; uuid: string; state: DeliveryState }
  | { type: 'task'; task: unknown }
  | { type: 'sessionChanged'; sessionId: string }
  | { type: 'closed'; reason: 'idle' | 'ended' | 'error' | 'requested' }
  | { type: 'error'; message: string };

/** One `chat://event`; `seq` counts up from 1 on each channel. */
export interface ChatEnvelope {
  channelId: string;
  seq: number;
  event: ChatEvent;
}

/** `chat_attach`: what a reloaded page needs besides the transcript. */
export interface ChatSnapshot {
  seq: number;
  sessionId: string;
  status: ChatStatus;
  mode: PermissionMode;
  pending: PendingRequest[];
  /** Sent from here and not read yet, in send order. */
  unread?: UnreadMessage[];
  /** Texts of sent messages that did not run while disconnected, for the composer to take back. */
  requeued?: string[];
  /** Current model chosen for the channel, if known. */
  model?: string | null;
  /** Which wire adapter runs this channel (`claude` by default). */
  adapter?: AdapterKind;
}

/** One of `chats_list`. */
export interface ChatListing {
  channelId: string;
  sessionId: string;
  status: ChatStatus;
  /** The launch profile it was opened with. */
  profileId: string;
}

export interface ChatOpenRequest {
  channelId: string;
  sessionId: string;
  resume: boolean;
  cwd: string;
  profileId: string;
  permissionMode: PermissionMode;
  /** Model override chosen before opening the channel. */
  model?: string;
}

/** `stale`: answered already, or withdrawn; the answer went nowhere. */
export type AnswerOutcome = 'ok' | 'stale';
