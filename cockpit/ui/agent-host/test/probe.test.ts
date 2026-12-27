import { describe, it, expect } from 'vitest';
import { closing } from '../src/probe/lib.js';
import { laterVerdict } from '../src/probe/cases/p12-priority.js';
import { interruptStoppedGeneration, isGenerating } from '../src/probe/cases/p15-local-lmstudio.js';

describe('closing', () => {
  // As a real session's: the pump ends only once close() has ended the input.
  const session = () => {
    let end!: () => void;
    const s = {
      closed: 0,
      close: () => {
        s.closed++;
        setTimeout(end, 10);
      },
      pump: new Promise<void>((r) => (end = r)),
    };
    return s;
  };
  const settledYet = async (p: Promise<unknown>) => {
    let settled = false;
    p.then(() => (settled = true), () => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    return settled;
  };

  it('closes the session and waits for its pump after the steps', async () => {
    const s = session();
    const done = closing(s, async () => 7);
    expect(await settledYet(done)).toBe(false);
    expect(s.closed).toBe(1);
    expect(await done).toBe(7);
  });

  it('closes the session and waits for its pump when a step throws, then rethrows', async () => {
    const s = session();
    const done = closing(s, async () => {
      throw new Error('waitFor timeout');
    });
    expect(await settledYet(done)).toBe(false);
    expect(s.closed).toBe(1);
    await expect(done).rejects.toThrow('waitFor timeout');
  });
});

describe("p12 'later' verdict", () => {
  it('confirms when the running turn wrote its reply, then the message ran as its own turn', () => {
    expect(laterVerdict(false, 'done', 2)).toMatch(/^CONFIRMED/);
  });

  it('does not confirm when the running turn ended without its own reply', () => {
    expect(laterVerdict(false, '', 2)).toMatch(/^NOT as documented.*first reply ""/);
    expect(laterVerdict(false, 'MARKLATER', 2)).toMatch(/^NOT as documented/);
  });

  it('does not confirm when the message was read in the same turn, or ran no turn of its own', () => {
    expect(laterVerdict(true, 'done', 2)).toMatch(/^NOT as documented/);
    expect(laterVerdict(false, 'done', 1)).toMatch(/^NOT as documented/);
  });
});

describe('p15 interrupt evidence', () => {
  const event = (type: string, extra = {}) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type }, ...extra });
  const delta = event('content_block_delta');

  it('is generating from the first content until the message or the turn ends', () => {
    expect(isGenerating([])).toBe(false);
    expect(isGenerating([event('message_start')])).toBe(false);
    expect(isGenerating([event('message_start'), delta])).toBe(true);
    expect(isGenerating([delta, { type: 'assistant' }, delta])).toBe(true);
    expect(isGenerating([delta, event('message_delta')])).toBe(false);
    expect(isGenerating([delta, event('message_stop')])).toBe(false);
    expect(isGenerating([delta, { type: 'result', subtype: 'success' }])).toBe(false);
    expect(isGenerating([event('content_block_delta', { parent_tool_use_id: 'toolu_1' })])).toBe(false);
  });

  it('counts only a turn cut off mid-stream', () => {
    const aborted = { type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_streaming' };
    expect(interruptStoppedGeneration(true, null, aborted)).toBe(true);
    expect(interruptStoppedGeneration(false, null, aborted)).toBe(false);
    expect(interruptStoppedGeneration(true, 'Error: closed', aborted)).toBe(false);
    expect(interruptStoppedGeneration(true, null, null)).toBe(false);
    for (const other of [
      { type: 'result', subtype: 'success', terminal_reason: 'completed' },
      { type: 'result', subtype: 'success' },
      { type: 'result', subtype: 'error_during_execution', terminal_reason: 'api_error' },
    ]) {
      expect(interruptStoppedGeneration(true, null, other)).toBe(false);
    }
  });
});
