// Transcript entries and agents for the conversation's tests. Test support only.

import { T0 } from './testkit';
import type { SessionAgent, ToolKind, ToolQuestion, TranscriptEntry } from './types';

let made = 0;

export function entry(over: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return { uuid: `u${++made}`, timestampMs: T0, role: 'user', model: null, blocks: [{ kind: 'text', text: 'hello' }], userKind: 'operator', ...over };
}

export const operator = (text: string, over: Partial<TranscriptEntry> = {}) => entry({ blocks: [{ kind: 'text', text }], ...over });
export const queued = (text: string) => operator(text, { userKind: 'queued' });
export const interrupted = () => operator('[Request interrupted by user]', { userKind: 'interruption' });

export const agentSays = (text: string, over: Partial<TranscriptEntry> = {}) =>
  entry({ role: 'assistant', userKind: null, blocks: [{ kind: 'text', text }], ...over });

interface Call {
  id: string;
  name?: string;
  tool?: ToolKind;
  target?: string | null;
  questions?: ToolQuestion[];
}

export const calls = (...list: Call[]) =>
  entry({
    role: 'assistant',
    userKind: null,
    stopReason: 'tool_use',
    blocks: list.map(({ id, name = 'Bash', tool = 'command', target = 'ls', questions = [] }) => ({
      kind: 'tool_use', id, name, tool, target, questions, inputPreview: '{ "in": 1 }',
    })),
  });

export const results = (...list: (string | { id: string; preview?: string; isError?: boolean })[]) =>
  entry({
    userKind: 'other',
    blocks: list.map((one) => {
      const { id, preview = 'ok', isError = false } = typeof one === 'string' ? { id: one } : one;
      return { kind: 'tool_result', toolUseId: id, preview, isError };
    }),
  });

/** A background agent ended, as the agent's program tells the agent. */
export const notice = (call: string, text: string) =>
  operator(`<task-notification><tool-use-id>${call}</tool-use-id><summary>${text}</summary></task-notification>`, { userKind: 'notification' });

export const agent = (over: Partial<SessionAgent> = {}): SessionAgent => ({
  id: 'agent-1', parentId: null, toolUseId: null, type: null, description: 'Look around',
  startedMs: T0 - 5000, lastMs: T0 - 1000, finished: null, report: null, reportCut: false, ...over,
});
