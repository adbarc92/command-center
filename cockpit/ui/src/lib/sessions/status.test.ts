import { describe, expect, it } from 'vitest';
import { deriveStatus, EXTERNAL_ACTIVE_MS, quietMs, TOOL_QUIET_WAITING_MS } from './status';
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
  it('is working while a prompt is unanswered, however long it has been', () => {
    expect(deriveStatus(entry('user', 10 * 60_000), HERE, NOW).status).toBe('working');
  });

  it('is working after a tool result, however long it has been', () => {
    expect(deriveStatus(entry('tool_result', 10 * 60_000), HERE, NOW).status).toBe('working');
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
});
