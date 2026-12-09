import { describe, expect, it } from 'vitest';
import { ANSWER_QUIET_MS, deriveStatus, EXTERNAL_ACTIVE_MS, OPEN_QUIET_MS, quietMs, TOOL_QUIET_WAITING_MS } from './status';
import type { LastEntryKind } from './types';

const NOW = 1_800_000_000_000;
const HERE = { hostedHere: true, alive: true };
const ENDED = { hostedHere: true, alive: false };
const ELSEWHERE = { hostedHere: false, alive: false };

/** A summary whose transcript has been quiet for `quiet` ms. */
const entry = (lastEntry: LastEntryKind | null, quiet = 60_000) => ({
  lastEntry,
  lastActivityMs: NOW - quiet,
  fileMtimeMs: NOW - quiet,
});

describe('quietMs', () => {
  it('measures from whichever is newer, the file time or the last entry', () => {
    expect(quietMs({ fileMtimeMs: NOW - 5000, lastActivityMs: NOW - 9000 }, NOW)).toBe(5000);
    expect(quietMs({ fileMtimeMs: NOW - 9000, lastActivityMs: NOW - 5000 }, NOW)).toBe(5000);
  });
});

describe('deriveStatus: hosted here and running', () => {
  it('is working while a prompt or a tool result is unanswered, through a long think', () => {
    expect(deriveStatus(entry('user', 10 * 60_000), HERE, NOW).status).toBe('working');
    expect(deriveStatus(entry('tool_result', 10 * 60_000), HERE, NOW).status).toBe('working');
  });

  it('but not for ever: after 15 quiet minutes nobody is answering', () => {
    expect(ANSWER_QUIET_MS).toBe(15 * 60_000);
    for (const kind of ['user', 'tool_result'] as const) {
      expect(deriveStatus(entry(kind, 15 * 60_000 - 1), HERE, NOW).status).toBe('working');
      expect(deriveStatus(entry(kind, 15 * 60_000), HERE, NOW)).toEqual({ status: 'waiting', reason: 'No reply for a while' });
    }
  });

  it('is waiting, "Resumed", while the transcript still ends in what an earlier run left unfinished', () => {
    const resumed = { ...HERE, startedAtMs: NOW - 5000 };
    for (const kind of ['user', 'tool_result', 'tool_use', 'other'] as const) {
      expect(deriveStatus(entry(kind, 60_000), resumed, NOW), kind).toEqual({ status: 'waiting', reason: 'Resumed' });
    }
    // Starting may touch the file without adding an entry.
    expect(deriveStatus({ ...entry('user', 60_000), fileMtimeMs: NOW - 1000 }, resumed, NOW).reason).toBe('Resumed');
    expect(deriveStatus(entry('assistant_text', 60_000), resumed, NOW).reason).toBe('Your turn');
    expect(deriveStatus(entry('user', 1000), resumed, NOW)).toEqual({ status: 'working', reason: 'Answering your prompt' });
  });

  it('is working on a tool call until it has been quiet for 20 seconds', () => {
    expect(TOOL_QUIET_WAITING_MS).toBe(20_000);
    expect(deriveStatus(entry('tool_use', 0), HERE, NOW).status).toBe('working');
    expect(deriveStatus(entry('tool_use', TOOL_QUIET_WAITING_MS - 1), HERE, NOW).status).toBe('working');
  });

  it('then reads as waiting for an approval', () => {
    expect(deriveStatus(entry('tool_use', TOOL_QUIET_WAITING_MS), HERE, NOW)).toEqual({
      status: 'waiting',
      reason: 'May be waiting for your approval',
    });
  });

  it('uses the newer of the two times for the tool-call threshold', () => {
    const s = { lastEntry: 'tool_use' as const, lastActivityMs: NOW - 90_000, fileMtimeMs: NOW - 1000 };
    expect(deriveStatus(s, HERE, NOW).status).toBe('working');
  });

  it('is your turn once the agent has ended with text', () => {
    expect(deriveStatus(entry('assistant_text', 0), HERE, NOW)).toEqual({ status: 'waiting', reason: 'Your turn' });
    expect(deriveStatus(entry('assistant_text', 86_400_000), HERE, NOW).status).toBe('waiting');
  });

  it('is waiting, "Started", before any transcript exists', () => {
    expect(deriveStatus(null, HERE, NOW)).toEqual({ status: 'waiting', reason: 'Started' });
  });

  it('goes by recent writing when the last entry does not say whose turn it is', () => {
    expect(deriveStatus(entry('other', 1000), HERE, NOW).status).toBe('working');
    expect(deriveStatus(entry('other', TOOL_QUIET_WAITING_MS), HERE, NOW)).toEqual({ status: 'waiting', reason: 'Your turn' });
    expect(deriveStatus(entry(null, TOOL_QUIET_WAITING_MS), HERE, NOW).status).toBe('waiting');
  });
});

describe('deriveStatus: not hosted here', () => {
  it('is working, "Active in another window", while the transcript was written under 30 seconds ago', () => {
    expect(EXTERNAL_ACTIVE_MS).toBe(30_000);
    expect(deriveStatus(entry('assistant_text', 0), ELSEWHERE, NOW)).toEqual({
      status: 'working',
      reason: 'Active in another window',
    });
    expect(deriveStatus(entry('tool_use', EXTERNAL_ACTIVE_MS - 1), ELSEWHERE, NOW).status).toBe('working');
  });

  it('is idle from 30 seconds of quiet on, whatever the last entry was', () => {
    for (const kind of ['user', 'tool_use', 'tool_result', 'assistant_text', 'other', null] as const) {
      expect(deriveStatus(entry(kind, EXTERNAL_ACTIVE_MS), ELSEWHERE, NOW).status).toBe('idle');
    }
  });

  it('is idle with no summary at all', () => {
    expect(deriveStatus(null, ELSEWHERE, NOW).status).toBe('idle');
  });
});

describe('deriveStatus: hosted here but exited', () => {
  it('is idle, "Ended", even if the transcript looks busy', () => {
    expect(deriveStatus(entry('user', 0), ENDED, NOW)).toEqual({ status: 'idle', reason: 'Ended' });
    expect(deriveStatus(entry('tool_use', 0), ENDED, NOW)).toEqual({ status: 'idle', reason: 'Ended' });
    expect(deriveStatus(null, ENDED, NOW)).toEqual({ status: 'idle', reason: 'Ended' });
  });
  it('is working in another window once something else has written the transcript after it ended', () => {
    const ended = { ...ENDED, endedAtMs: NOW - 10_000 };
    expect(deriveStatus(entry('tool_use', 100), ended, NOW)).toEqual({ status: 'working', reason: 'Active in another window' });
    // Its own last words, however recent, are not another window.
    expect(deriveStatus(entry('tool_use', 10_000), ended, NOW)).toEqual({ status: 'idle', reason: 'Ended' });
    expect(deriveStatus(entry('tool_use', 10_000), { ...ELSEWHERE, endedAtMs: NOW - 10_000 }, NOW).status).toBe('idle');
    expect(deriveStatus(entry('tool_use', 40_000), { ...ENDED, endedAtMs: NOW - 90_000 }, NOW).reason).toBe('Ended');
  });
});

describe('deriveStatus: with what the agent process itself reports', () => {
  const live = (status: 'busy' | 'idle' | 'waiting' | 'unknown', agoMs: number | null = 1000) => ({
    status,
    statusSinceMs: agoMs === null ? null : NOW - agoMs,
  });
  const HOUR = 3_600_000;

  it('believes it over the transcript, hosted here', () => {
    // Esc was pressed: the transcript ends in a user line, the agent is at its prompt.
    expect(deriveStatus(entry('user', 1000), HERE, NOW, live('idle'))).toEqual({ status: 'waiting', reason: 'Your turn' });
    expect(deriveStatus(entry('assistant_text', 60_000), HERE, NOW, live('busy')).status).toBe('working');
    expect(deriveStatus(entry('tool_use', 10 * 60_000), HERE, NOW, live('busy'))).toEqual({ status: 'working', reason: 'Busy' });
    expect(deriveStatus(entry('tool_use', 1000), HERE, NOW, live('busy'))).toEqual({ status: 'working', reason: 'Running a tool' });
    expect(deriveStatus(entry('tool_use', 1000), HERE, NOW, live('waiting'))).toEqual({ status: 'waiting', reason: 'Needs your answer' });
    expect(deriveStatus(null, HERE, NOW, live('idle'))).toEqual({ status: 'waiting', reason: 'Your turn' });
  });

  it('gives all three states to a session running elsewhere, and says where', () => {
    const old = entry('assistant_text', 3 * HOUR);
    expect(deriveStatus(old, ELSEWHERE, NOW, live('busy'))).toEqual({ status: 'working', reason: 'Active in another window' });
    expect(deriveStatus(old, ELSEWHERE, NOW, live('waiting'))).toEqual({ status: 'waiting', reason: 'Needs your answer, in another window' });
    expect(deriveStatus(old, ELSEWHERE, NOW, live('idle', 3 * HOUR))).toEqual({ status: 'waiting', reason: 'Your turn, in another window' });
    expect(deriveStatus(old, ELSEWHERE, NOW, live('idle', 13 * HOUR))).toEqual({ status: 'idle', reason: 'Open, quiet, in another window' });
    // Ended here and carried on elsewhere.
    expect(deriveStatus(old, ENDED, NOW, live('waiting')).reason).toBe('Needs your answer, in another window');
  });

  it('is your turn for 12 hours of idling, then only open', () => {
    expect(OPEN_QUIET_MS).toBe(12 * HOUR);
    expect(deriveStatus(null, HERE, NOW, live('idle', 12 * HOUR - 1)).status).toBe('waiting');
    expect(deriveStatus(null, HERE, NOW, live('idle', 12 * HOUR))).toEqual({ status: 'idle', reason: 'Open, quiet' });
    // Without a time of its own it goes by the transcript, and with neither it is your turn.
    expect(deriveStatus(entry('assistant_text', 13 * HOUR), HERE, NOW, live('idle', null)).status).toBe('idle');
    expect(deriveStatus(null, HERE, NOW, live('idle', null)).status).toBe('waiting');
  });

  it('goes by the transcript when it does not say, knowing that the process runs', () => {
    expect(deriveStatus(entry('tool_result', 60_000), HERE, NOW, live('unknown')).reason).toBe('Reading a tool result');
    expect(deriveStatus(entry('tool_use', 60_000), ELSEWHERE, NOW, live('unknown'))).toEqual({
      status: 'waiting',
      reason: 'May be waiting for your approval, in another window',
    });
    expect(deriveStatus(entry('assistant_text', 13 * HOUR), ELSEWHERE, NOW, live('unknown')).status).toBe('idle');
  });
});

describe('deriveStatus: subagent-gated turn status (O20)', () => {
  const live = (status: 'busy' | 'idle' | 'waiting' | 'unknown', agoMs = 1000) => ({
    status,
    statusSinceMs: NOW - agoMs,
  });

  it('stays working while subagents still run after the main agent stops', () => {
    expect(deriveStatus(entry('assistant_text', 1000), HERE, NOW, live('idle'), 1)).toEqual({
      status: 'working',
      reason: '1 subagent running',
    });
    expect(deriveStatus(entry('assistant_text', 1000), HERE, NOW, live('idle'), 2)).toEqual({
      status: 'working',
      reason: '2 subagents running',
    });
    expect(deriveStatus(entry('assistant_text', 1000), { ...HERE, activeSubagents: 3 }, NOW, null)).toEqual({
      status: 'working',
      reason: '3 subagents running',
    });
    // Also keeps an otherwise quiet/idle session working while subagents run.
    expect(deriveStatus(null, HERE, NOW, live('idle', 13 * 3_600_000), 1)).toEqual({
      status: 'working',
      reason: '1 subagent running',
    });
  });

  it('flips to waiting ("Your turn") once activeSubagents reaches 0', () => {
    expect(deriveStatus(entry('assistant_text', 1000), HERE, NOW, live('idle'), 0)).toEqual({
      status: 'waiting',
      reason: 'Your turn',
    });
    expect(deriveStatus(entry('assistant_text', 1000), { ...HERE, activeSubagents: 0 }, NOW, null)).toEqual({
      status: 'waiting',
      reason: 'Your turn',
    });
  });

  it('never blocks an explicit approval request or approval heuristic while subagents run', () => {
    expect(deriveStatus(entry('tool_use', 1000), HERE, NOW, live('waiting'), 2)).toEqual({
      status: 'waiting',
      reason: 'Needs your answer',
    });
    expect(deriveStatus(entry('tool_use', TOOL_QUIET_WAITING_MS), HERE, NOW, null, 2)).toEqual({
      status: 'waiting',
      reason: 'May be waiting for your approval',
    });
  });

  it('keeps the main agent working reason when the main agent itself is still working', () => {
    expect(deriveStatus(entry('user', 1000), HERE, NOW, live('busy'), 2)).toEqual({
      status: 'working',
      reason: 'Answering your prompt',
    });
  });
});
