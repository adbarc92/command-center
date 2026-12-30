import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';

export type AdapterKind = 'claude' | 'acp' | 'local-native';
export type PermissionMode = 'auto' | 'plan' | 'default' | 'acceptEdits';
export type QueryMethod =
  | 'supportedCommands' | 'supportedModels' | 'supportedAgents' | 'getContextUsage'
  | 'mcpServerStatus' | 'reconnectMcpServer' | 'toggleMcpServer';

export const QUERY_METHODS: readonly QueryMethod[] = [
  'supportedCommands', 'supportedModels', 'supportedAgents', 'getContextUsage',
  'mcpServerStatus', 'reconnectMcpServer', 'toggleMcpServer',
];

export type OpenCommand = {
  type: 'open'; channelId: string; sessionId: string; resume: boolean; cwd: string;
  permissionMode: PermissionMode; claudePath: string; env: Record<string, string>;
  /** Inherited environment variables to remove before applying `env`. */
  removeEnv?: string[];
  model?: string;
  /** Which agent protocol this channel speaks. Defaults to `'claude'`. */
  adapter?: AdapterKind;
  /** Arguments for adapters that spawn a CLI directly (e.g. `['acp', '--stdio']`). */
  args?: string[];
  /** Keyed chats never enable Claude's own Remote Control (spec R + Probe 2). */
  disableRemoteControl?: boolean;
  /** Open with the lean profile (`lean.ts`), so a local model's context is not filled by the user's plugins, MCP servers and extra tools. */
  leanContext?: boolean;
  /**
   * The app saves a checkpoint of the files after each turn (each `result`), and says so with one
   * `checkpointed`. Until then the next turn must not touch them, or its changes would be in the
   * checkpoint of the turn before it. The same goes for an `init` that names another session than
   * the chat had (after `/clear`): the new session starts from a checkpoint of its own. The first id
   * of a chat that resumes nothing is not another session.
   */
  checkpoints?: boolean;
};

/**
 * How a message sent while the agent works reaches it: `steer` is read after the current step, in
 * the same turn (`priority: 'next'`); `queue` waits for the end of the turn (`'later'`).
 */
export type Delivery = 'steer' | 'queue';

export type HostCommand =
  | { type: 'go' }
  | OpenCommand
  | { type: 'send'; channelId: string; uuid: string; text: string; delivery?: Delivery }
  | { type: 'cancel'; channelId: string; uuid: string }
  | { type: 'interrupt'; channelId: string }
  | { type: 'setMode'; channelId: string; mode: PermissionMode }
  | { type: 'setModel'; channelId: string; model: string }
  | { type: 'answer'; channelId: string; requestId: string; result: PermissionResult }
  | { type: 'query'; channelId: string; callId: string; method: QueryMethod; args: unknown[] }
  | { type: 'checkpointed'; channelId: string }
  | { type: 'close'; channelId: string };

export type HostEvent =
  | { type: 'ready'; sdkVersion: string; claudeVersion: string | null }
  | { type: 'sdk'; channelId: string; message: unknown }
  | { type: 'permission'; channelId: string; requestId: string; toolName: string; input: unknown;
      title?: string; reason?: string; blockedPath?: string; suggestions?: unknown[];
      suppressAlwaysAllowRule?: boolean; defaultToNo?: boolean; toolUseId: string }
  | { type: 'question'; channelId: string; requestId: string; toolUseId: string; questions: unknown[] }
  | { type: 'withdrawn'; channelId: string; requestId: string }
  | { type: 'stillQueued'; channelId: string; uuids: string[] }
  | { type: 'queryResult'; channelId: string; callId: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'closed'; channelId: string; reason: 'requested' | 'ended' | 'error'; error?: string }
  | { type: 'pid'; channelId: string; pid: number }
  | { type: 'error'; channelId?: string; message: string };
