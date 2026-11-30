// What a session is doing, as far as its transcript shows.
//
// These are heuristics. The agent does not report its state; the rule reads the kind of the
// last transcript entry and how long the transcript has been quiet. The thresholds below are
// guesses that fit how Claude Code writes its transcript, and they are the place to tune.

import type { SessionSummary } from './types';

export type SessionStatus = 'working' | 'waiting' | 'idle';

export interface StatusInfo {
  status: SessionStatus;
  /** Why, in a few words. Empty when there is nothing to add. */
  reason: string;
}

export interface HostState {
  /** A terminal in this app is, or was, running the session. */
  hostedHere: boolean;
  /** That terminal's process is still running. */
  alive: boolean;
}

/** A tool call with no result for this long is probably a permission prompt, not a slow tool. */
export const TOOL_QUIET_WAITING_MS = 20_000;
/** A session not hosted here whose transcript changed this recently is running elsewhere. */
export const EXTERNAL_ACTIVE_MS = 30_000;

export const STATUS_WORDS: Record<SessionStatus, string> = {
  working: 'Working',
  waiting: 'Waiting on you',
  idle: 'Idle',
};

type StatusInput = Pick<SessionSummary, 'fileMtimeMs' | 'lastActivityMs' | 'lastEntry'>;

/** How long the transcript has been quiet. */
export function quietMs(summary: Pick<SessionSummary, 'fileMtimeMs' | 'lastActivityMs'>, nowMs: number): number {
  return nowMs - Math.max(summary.fileMtimeMs, summary.lastActivityMs);
}

export function deriveStatus(summary: StatusInput | null, host: HostState, nowMs: number): StatusInfo {
  if (host.hostedHere && !host.alive) return { status: 'idle', reason: 'Ended' };

  if (!host.hostedHere) {
    if (summary && quietMs(summary, nowMs) < EXTERNAL_ACTIVE_MS) {
      return { status: 'working', reason: 'Active in another window' };
    }
    return { status: 'idle', reason: 'Not running here' };
  }

  // Hosted here and alive.
  if (!summary) return { status: 'waiting', reason: 'Started' };
  const quiet = quietMs(summary, nowMs);
  switch (summary.lastEntry) {
    case 'user':
      return { status: 'working', reason: 'Answering your prompt' };
    case 'tool_result':
      return { status: 'working', reason: 'Reading a tool result' };
    case 'tool_use':
      return quiet < TOOL_QUIET_WAITING_MS
        ? { status: 'working', reason: 'Running a tool' }
        : { status: 'waiting', reason: 'May be waiting for your approval' };
    case 'assistant_text':
      return { status: 'waiting', reason: 'Your turn' };
    default:
      // 'other' or nothing recorded: the transcript does not say whose turn it is, so go by
      // whether it is still being written.
      return quiet < TOOL_QUIET_WAITING_MS
        ? { status: 'working', reason: 'Active' }
        : { status: 'waiting', reason: 'Your turn' };
  }
}
