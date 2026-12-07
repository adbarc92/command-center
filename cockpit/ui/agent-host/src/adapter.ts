import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Delivery, PermissionMode } from './protocol.js';

/** Common runtime interface implemented by every agent adapter (Claude SDK, ACP, etc.). */
export interface AgentChannel {
  readonly id: string;
  start(): void;
  send(uuid: string, text: string, delivery?: Delivery): void;
  interrupt(): Promise<void>;
  setMode(mode: PermissionMode): Promise<void>;
  setModel(model: string): Promise<void>;
  answer(requestId: string, result: PermissionResult): boolean;
  runQuery(callId: string, method: string, args: unknown[]): Promise<void>;
  close(): Promise<void>;
}
