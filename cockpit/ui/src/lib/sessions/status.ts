// What a session is doing, as far as its process and its transcript show.
//
// Where the agent process reports its state (`LiveSession`), that decides. Otherwise these are
// heuristics: the rule reads the kind of the last transcript entry and how long the transcript
// has been quiet. The thresholds below are guesses that fit how Claude Code writes its
// transcript, and they are the place to tune.

import type { LiveSession, SessionSummary } from './types';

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
  /** When that process started. */
  startedAtMs?: number;
  /** When the last process that ran the session here ended, or moved on to another one. */
  endedAtMs?: number;
  /** Background subagents spawned by this session that are still running (O20). */
  activeSubagents?: number;
}

/** A tool call with no result for this long is probably a permission prompt, not a slow tool. */
export const TOOL_QUIET_WAITING_MS = 20_000;
/** A prompt or tool result unanswered for this long is not being answered: a model that thinks
 *  writes nothing for minutes, but the agent may also have been interrupted or cut off. */
export const ANSWER_QUIET_MS = 15 * 60_000;
/** A running agent that has been idle for this long no longer counts as waiting on you. */
export const OPEN_QUIET_MS = 12 * 3_600_000;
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

/** Whether a process outside this app seems to be writing the transcript. */
export function writtenElsewhere(
  summary: Pick<SessionSummary, 'fileMtimeMs' | 'lastActivityMs'>,
  host: HostState,
  nowMs: number,
): boolean {
  if (host.alive) return false;
  const wroteMs = Math.max(summary.fileMtimeMs, summary.lastActivityMs);
  // What a process here wrote before it ended says nothing about another one. Without the time
  // it ended, take all of it for that.
  if (host.hostedHere && host.endedAtMs === undefined) return false;
  return nowMs - wroteMs < EXTERNAL_ACTIVE_MS && wroteMs > (host.endedAtMs ?? -Infinity);
}

/** Why a session stays working while background subagents finish (O20). */
export function subagentReason(count: number): string {
  return count === 1 ? '1 subagent running' : `${count} subagents running`;
}

function isApprovalWait(info: StatusInfo, live: Pick<LiveSession, 'status'> | null): boolean {
  if (info.status !== 'waiting') return false;
  return live?.status === 'waiting' || info.reason.startsWith('May be waiting for your approval');
}

/** `live` is what the process running the session reports, when one does. */
export function deriveStatus(
  summary: StatusInput | null,
  host: HostState,
  nowMs: number,
  live: Pick<LiveSession, 'status' | 'statusSinceMs'> | null = null,
  activeSubagents?: number,
): StatusInfo {
  const rawCount = activeSubagents ?? host.activeSubagents ?? 0;
  const subagents = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  const raw = deriveBaseStatus(summary, host, nowMs, live);
  if (subagents > 0 && raw.status !== 'working' && !isApprovalWait(raw, live)) {
    return { status: 'working', reason: subagentReason(subagents) };
  }
  return raw;
}

function deriveBaseStatus(
  summary: StatusInput | null,
  host: HostState,
  nowMs: number,
  live: Pick<LiveSession, 'status' | 'statusSinceMs'> | null,
): StatusInfo {
  if (live) {
    const info = fromProcess(live, summary, host, nowMs);
    if (host.alive) return info;
    return { ...info, reason: info.status === 'working' ? 'Active in another window' : `${info.reason}, in another window` };
  }
  if (!host.alive) {
    if (summary && writtenElsewhere(summary, host, nowMs)) return { status: 'working', reason: 'Active in another window' };
    return { status: 'idle', reason: host.hostedHere ? 'Ended' : 'Not running here' };
  }
  return fromTranscript(summary, host, nowMs);
}

function fromProcess(
  live: Pick<LiveSession, 'status' | 'statusSinceMs'>,
  summary: StatusInput | null,
  host: HostState,
  nowMs: number,
): StatusInfo {
  const wrote = summary ? quietMs(summary, nowMs) : 0;
  const quiet = live.statusSinceMs !== null ? nowMs - live.statusSinceMs : wrote;
  const open: StatusInfo = { status: 'idle', reason: 'Open, quiet' };
  switch (live.status) {
    case 'busy': {
      const doing = fromTranscript(summary, host, nowMs);
      return doing.status === 'working' ? doing : { status: 'working', reason: 'Busy' };
    }
    case 'waiting':
      return { status: 'waiting', reason: 'Needs your answer' };
    case 'idle':
      return quiet < OPEN_QUIET_MS ? { status: 'waiting', reason: 'Your turn' } : open;
    default: {
      const info = fromTranscript(summary, host, nowMs);
      return !host.alive && info.status === 'waiting' && wrote >= OPEN_QUIET_MS ? open : info;
    }
  }
}

/** The rule for a session whose process is known to be running. */
function fromTranscript(summary: StatusInput | null, host: HostState, nowMs: number): StatusInfo {
  if (!summary) return { status: 'waiting', reason: 'Started' };
  const quiet = quietMs(summary, nowMs);
  if (summary.lastEntry === 'assistant_text') return { status: 'waiting', reason: 'Your turn' };
  // Left unfinished by an earlier run: the process here has not been given anything to do yet.
  if (host.startedAtMs !== undefined && summary.lastActivityMs < host.startedAtMs) {
    return { status: 'waiting', reason: 'Resumed' };
  }
  switch (summary.lastEntry) {
    case 'user':
    case 'tool_result':
      if (quiet >= ANSWER_QUIET_MS) return { status: 'waiting', reason: 'No reply for a while' };
      return { status: 'working', reason: summary.lastEntry === 'user' ? 'Answering your prompt' : 'Reading a tool result' };
    case 'tool_use':
      return quiet < TOOL_QUIET_WAITING_MS
        ? { status: 'working', reason: 'Running a tool' }
        : { status: 'waiting', reason: 'May be waiting for your approval' };
    default:
      // 'other' or nothing recorded: the transcript does not say whose turn it is, so go by
      // whether it is still being written.
      return quiet < TOOL_QUIET_WAITING_MS
        ? { status: 'working', reason: 'Active' }
        : { status: 'waiting', reason: 'Your turn' };
  }
}
