import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Delivery, PermissionMode } from './protocol.js';

/** Common runtime interface implemented by every agent adapter (Claude SDK, ACP, etc.). */
export interface AgentChannel {
  readonly id: string;
  start(): void;
  send(uuid: string, text: string, delivery?: Delivery): void;
  cancel(uuid: string): Promise<void>;
  interrupt(): Promise<void>;
  setMode(mode: PermissionMode): Promise<void>;
  setModel(model: string): Promise<void>;
  answer(requestId: string, result: PermissionResult): boolean;
  runQuery(callId: string, method: string, args: unknown[]): Promise<void>;
  /** The checkpoint of a turn that ended is saved, or could not be: the next turn may go on. */
  checkpointed(): void;
  close(): Promise<void>;
}

/**
 * Build a child process environment from `base`: delete every key named in `removeEnv`
 * (case-insensitively on Windows), overlay `overrides` (replacing differently-cased inherited keys
 * on Windows), and set `NoDefaultCurrentDirectoryInExePath=1`.
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string>,
  removeEnv?: string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const caseInsensitive = platform === 'win32';
  if (removeEnv && removeEnv.length > 0) {
    if (caseInsensitive) {
      const drop = new Set(removeEnv.map((k) => k.toLowerCase()));
      for (const existing of Object.keys(env)) {
        if (drop.has(existing.toLowerCase())) delete env[existing];
      }
    } else {
      for (const k of removeEnv) delete env[k];
    }
  }
  if (caseInsensitive) {
    const overrideLower = new Set(Object.keys(overrides).map((k) => k.toLowerCase()));
    for (const existing of Object.keys(env)) {
      if (overrideLower.has(existing.toLowerCase())) delete env[existing];
    }
  }
  Object.assign(env, overrides);
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}
