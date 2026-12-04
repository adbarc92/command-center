import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DRAFT_CHARS_MAX,
  Drafts,
  DRAFTS_MAX,
  draftsOf,
  placeOf,
  promptAfter,
  READ_AGAIN_MS,
  READ_MS,
  replyText,
  sendReply,
  SETTLE_MS,
  statusHere,
  TEXT_MAX,
  textProblem,
  WRITE_MS,
  type Outcome,
} from './reply';
import { POLL_MS, SessionsStore } from './store.svelte';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { LiveSession } from './types';

// Sending a reply: above all, when Enter is not sent.

const stores: SessionsStore[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const START = T0 - 3_600_000;
const SINCE = T0 - 60_000;
const at = (over: Partial<LiveSession> = {}) => liveSession({ sessionId: 'a', ptyId: 'p', statusSinceMs: SINCE, ...over });
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const never = () => new Promise<never>(() => {});
const fails = () => Promise.reject(new Error('no'));
const throws = () => {
  throw new Error('no');
};

async function world() {
  const clock = new FakeClock();
  const api = fakeApi({
    sessions: [summary({ id: 'a', lastActivityMs: T0 - 600_000 })],
    ptys: [ptyInfo({ ptyId: 'p', sessionId: 'a', startedAtMs: START })],
    now: () => clock.now(),
  });
  api.live = [at()];
  const store = new SessionsStore({ api, clock, config: memoryConfig().store });
  stores.push(store);
  await store.start();
  await settle();
  api.calls.length = 0;
  let here = true;
  let outcome: Outcome | null = null;
  const w = {
    store,
    api,
    clock,
    written: () => api.callsTo('ptyWrite').map(([, data]) => data),
    leave: () => (here = false),
    outcome: () => outcome,
    /** Presses Send, and lets what needs no time happen: the paste is written, if nothing is in its way. */
    async send(text = 'hello') {
      outcome = null;
      void sendReply(store, { ptyId: 'p', sessionId: 'a', text, still: () => here }).then((o) => (outcome = o));
      await settle();
    },
    /** The wait before the second look. */
    async wait(ms = SETTLE_MS) {
      clock.advance(ms);
      await settle();
    },
    /** What the second look finds. */
    async sees(live: readonly LiveSession[]) {
      api.live = [...live];
      await w.wait();
    },
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** The paste was written, Enter was not. */
function noEnter(w: World, kind: Outcome['kind'], why?: string) {
  expect(w.written()).toEqual([paste('hello')]);
  expect(w.outcome()).toMatchObject(why === undefined ? { kind } : { kind, why });
}
function nothing(w: World, kind: Outcome['kind'], why?: string) {
  expect(w.written()).toEqual([]);
  expect(w.outcome()).toMatchObject(why === undefined ? { kind } : { kind, why });
}

describe('sending', () => {
  it('looks, pastes, waits, looks again, and presses Enter by itself', async () => {
    const w = await world();
    await w.send();
    expect(w.api.calls.map((c) => c.name)).toEqual(['sessionsLive', 'ptyWrite']);
    expect(w.written()).toEqual([paste('hello')]);
    await w.wait(SETTLE_MS - 1);
    expect(w.api.calls.map((c) => c.name)).toEqual(['sessionsLive', 'ptyWrite']);
    expect(w.outcome()).toBeNull();
    await w.wait(1);
    expect(w.api.calls.map((c) => c.name)).toEqual(['sessionsLive', 'ptyWrite', 'sessionsLive', 'ptyWrite']);
    expect(w.written()).toEqual([paste('hello'), '\r']);
    expect(w.outcome()).toEqual({ kind: 'sent' });
  });

  it('leaves no timers behind', async () => {
    const w = await world();
    const before = w.clock.timerCount;
    await w.send();
    await w.wait();
    expect(w.outcome()).toEqual({ kind: 'sent' });
    expect(w.clock.timerCount).toBe(before);
  });

  it('waits longer than the agent takes to join the pieces of a paste', () => {
    expect(SETTLE_MS).toBeGreaterThan(200);
    expect(SETTLE_MS).toBeLessThan(1000);
  });

  it('keeps several lines one message: one write, with no Enter in it', async () => {
    const w = await world();
    await w.send('one\r\ntwo\rthree\n\nfour');
    await w.wait();
    expect(w.written()).toEqual([paste('one\ntwo\nthree\n\nfour'), '\r']);
  });

  it('cannot be made to end the paste early', async () => {
    const w = await world();
    await w.send('a\x1b[201~\r\x9b201~b\x03\x00\x7fc');
    expect(w.written()).toEqual([paste('a[201~\n201~bc')]);
  });

  it('goes again after it has been sent', async () => {
    const w = await world();
    await w.send();
    await w.wait();
    await w.send('again');
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r', paste('again'), '\r']);
  });
});

describe('the first look', () => {
  it.each(['busy', 'waiting', 'unknown'] as const)('sends nothing when the agent is %s, whatever was known before', async (status) => {
    const w = await world();
    w.api.live = [at({ status })];
    await w.send();
    await w.wait();
    nothing(w, 'kept', status);
  });

  it.each<[string, LiveSession[], string]>([
    ['nothing is recorded', [], 'unknown'],
    ['only another terminal has the session', [at({ ptyId: 'q' })], 'unknown'],
    ['the session runs outside this app', [at({ ptyId: null })], 'unknown'],
    ['the terminal runs another session', [at({ sessionId: 'b' })], 'unknown'],
    ['it cannot be told since when', [at({ statusSinceMs: null })], 'unknown'],
    ['another session in the terminal is idle too', [at(), at({ sessionId: 'b' })], 'unknown'],
    ['another session in the terminal asks', [at(), at({ sessionId: 'b', status: 'waiting' })], 'waiting'],
  ])('sends nothing when %s', async (_, live, why) => {
    const w = await world();
    w.api.live = live;
    await w.send();
    await w.wait();
    nothing(w, 'kept', why);
  });

  it('is not put off by other terminals', async () => {
    const w = await world();
    w.api.live = [at({ sessionId: 'b', ptyId: 'q', status: 'waiting' }), at()];
    await w.send();
    await w.wait();
    expect(w.outcome()).toEqual({ kind: 'sent' });
  });

  it.each<[string, () => Promise<LiveSession[]>]>([
    ['fails', fails],
    ['fails at once', throws],
    ['is not a list', async () => null as unknown as LiveSession[]],
    ['never answers', never],
  ])('sends nothing when it %s, and can be tried again', async (_, impl) => {
    const w = await world();
    w.api.liveImpl = impl;
    await w.send();
    await w.wait(READ_MS);
    nothing(w, 'kept', 'late');
    w.api.liveImpl = async () => [at()];
    await w.send();
    await w.wait();
    expect(w.outcome()).toEqual({ kind: 'sent' });
  });

  it('sends nothing when it answers late, then or afterwards', async () => {
    const w = await world();
    const answer = deferred<LiveSession[]>();
    w.api.liveImpl = () => answer.promise;
    await w.send();
    await w.wait(READ_MS);
    nothing(w, 'kept', 'late');
    answer.resolve([at()]);
    await settle();
    await w.wait();
    nothing(w, 'kept', 'late');
  });

  it('is not made at all when there is nothing to send, it is a command, or it is too long', async () => {
    const w = await world();
    for (const [text, why] of [
      ['  \n', 'empty'],
      ['\x1b', 'empty'],
      ['/clear', 'command'],
      ['  !ls', 'command'],
      ['\x1b/clear', 'command'],
      ['x'.repeat(TEXT_MAX + 1), 'long'],
    ]) {
      await w.send(text);
      nothing(w, 'kept', why);
    }
    expect(w.api.callsTo('sessionsLive')).toEqual([]);
  });

  it('sends nothing while keys are held, before it or during it', async () => {
    const w = await world();
    w.store.holdKeys('p');
    await w.send();
    nothing(w, 'kept', 'held');
    expect(w.api.callsTo('sessionsLive')).toEqual([]);
    expect(w.store.guardOf('p')?.dropped).toBe(0);
    w.store.releaseGuard('p');
    w.api.liveImpl = async () => {
      w.store.holdKeys('p');
      return [at()];
    };
    await w.send();
    nothing(w, 'kept', 'held');
  });

  it('sends nothing to a process that has ended, before it or during it', async () => {
    const w = await world();
    w.api.liveImpl = async () => {
      w.api.emitExit('p', 0);
      return [at()];
    };
    await w.send();
    nothing(w, 'gone');
    await w.send();
    nothing(w, 'gone');
  });

  it('sends nothing once the operator has left', async () => {
    const w = await world();
    w.api.liveImpl = async () => {
      w.leave();
      return [at()];
    };
    await w.send();
    nothing(w, 'gone');
  });

  it('sends nothing when a poll meanwhile says that it waits', async () => {
    const w = await world();
    w.store.live = new Map([['a', at({ status: 'waiting' })]]);
    await w.send();
    nothing(w, 'kept', 'waiting');
  });
});

describe('the paste', () => {
  it('is not sent behind something that is still being written', async () => {
    const w = await world();
    w.api.writeImpl = never;
    w.store.write('p', '\x1b[I');
    w.api.calls.length = 0;
    await w.send();
    nothing(w, 'kept', 'terminal');
  });

  it.each<[string, () => Promise<void>]>([
    ['fails', fails],
    ['fails at once', throws],
    ['is never taken', never],
  ])('has no Enter after it when it %s', async (_, impl) => {
    const w = await world();
    w.api.writeImpl = impl;
    await w.send();
    await w.wait(WRITE_MS);
    await w.wait();
    noEnter(w, 'stranded', 'write');
  });

  it('has no Enter after it when it is taken late', async () => {
    const w = await world();
    const taken = deferred<void>();
    w.api.writeImpl = () => taken.promise;
    await w.send();
    await w.wait(WRITE_MS);
    taken.resolve();
    await settle();
    await w.wait();
    noEnter(w, 'stranded', 'write');
  });
});

describe('Enter', () => {
  it.each(['busy', 'waiting', 'unknown'] as const)('is not pressed when the agent has become %s', async (status) => {
    const w = await world();
    await w.send();
    await w.sees([at({ status, statusSinceMs: T0 })]);
    noEnter(w, 'stranded', status);
  });

  it('is not pressed for one that waits, though since as long ago as it was idle', async () => {
    const w = await world();
    await w.send();
    await w.sees([at({ status: 'waiting' })]);
    noEnter(w, 'stranded', 'waiting');
  });

  it('is not pressed when the agent has been busy and is idle again', async () => {
    const w = await world();
    await w.send();
    await w.sees([at({ statusSinceMs: SINCE + 1 })]);
    noEnter(w, 'stranded', 'changed');
  });

  it.each<[string, LiveSession[], string]>([
    ['its record is gone', [], 'unknown'],
    ['it cannot be told any more since when', [at({ statusSinceMs: null })], 'unknown'],
    ['the terminal runs another session', [at({ sessionId: 'b' })], 'unknown'],
    ['it is not in this terminal any more', [at({ ptyId: null })], 'unknown'],
    ['a second one asks there', [at(), at({ sessionId: 'b', status: 'waiting' })], 'waiting'],
    ['a second one is there', [at({ sessionId: 'b' }), at()], 'unknown'],
  ])('is not pressed when %s', async (_, live, why) => {
    const w = await world();
    await w.send();
    await w.sees(live);
    noEnter(w, 'stranded', why);
  });

  it.each<[string, () => Promise<LiveSession[]>]>([
    ['fails', fails],
    ['fails at once', throws],
    ['is not a list', async () => ({}) as LiveSession[]],
    ['never answers', never],
  ])('is not pressed when the second look %s', async (_, impl) => {
    const w = await world();
    await w.send();
    w.api.liveImpl = impl;
    await w.wait();
    await w.wait(READ_AGAIN_MS);
    noEnter(w, 'stranded', 'late');
  });

  it('is not pressed for an answer that comes late, then or afterwards', async () => {
    const w = await world();
    const answer = deferred<LiveSession[]>();
    await w.send();
    w.api.liveImpl = () => answer.promise;
    await w.wait();
    await w.wait(READ_AGAIN_MS);
    noEnter(w, 'stranded', 'late');
    answer.resolve([at()]);
    await settle();
    noEnter(w, 'stranded', 'late');
  });

  it('is not pressed for an old answer that comes in before any timer does, as after a sleep', async () => {
    const w = await world();
    const now = w.clock.now.bind(w.clock);
    let asleepMs = 0;
    w.clock.now = () => now() + asleepMs;
    const answer = deferred<LiveSession[]>();
    await w.send();
    w.api.liveImpl = () => answer.promise;
    await w.wait();
    asleepMs = 60_000;
    answer.resolve([at()]);
    await settle();
    noEnter(w, 'stranded', 'late');
  });

  it.each(['during the wait', 'during the second look'])('is not pressed when the operator leaves %s', async (when) => {
    const w = await world();
    await w.send();
    if (when === 'during the wait') w.leave();
    else {
      w.api.liveImpl = async () => {
        w.leave();
        return [at()];
      };
    }
    await w.wait();
    noEnter(w, 'gone');
    expect(w.outcome()).toMatchObject({ pasted: true });
    expect(w.api.callsTo('sessionsLive')).toHaveLength(when === 'during the wait' ? 1 : 2);
  });

  it.each(['during the wait', 'during the second look'])('is not pressed when the process ends %s', async (when) => {
    const w = await world();
    await w.send();
    if (when === 'during the wait') w.api.emitExit('p', 0);
    else {
      w.api.liveImpl = async () => {
        w.api.emitExit('p', 0);
        return [at()];
      };
    }
    await w.wait();
    noEnter(w, 'gone');
  });

  it.each(['during the wait', 'during the second look'])('is not pressed when the terminal moves to another session %s', async (when) => {
    const w = await world();
    const move = () => (w.store.ptys = w.store.ptys.map((p) => ({ ...p, sessionId: 'b' })));
    await w.send();
    if (when === 'during the wait') move();
    else {
      w.api.liveImpl = async () => {
        move();
        return [at()];
      };
    }
    await w.wait();
    noEnter(w, 'gone');
  });

  it.each(['during the wait', 'during the second look'])('is not pressed when keys are held %s', async (when) => {
    const w = await world();
    await w.send();
    if (when === 'during the wait') w.store.holdKeys('p');
    else {
      w.api.liveImpl = async () => {
        w.store.holdKeys('p');
        return [at()];
      };
    }
    await w.wait();
    noEnter(w, 'stranded', 'held');
  });

  it('is not pressed when a poll meanwhile says that it waits', async () => {
    const w = await world();
    await w.send();
    w.api.liveImpl = async () => {
      w.store.live = new Map([['a', at({ status: 'waiting' })]]);
      return [at()];
    };
    await w.wait();
    noEnter(w, 'stranded', 'waiting');
  });

  it('is not put behind something else that is being written', async () => {
    const w = await world();
    await w.send();
    w.api.writeImpl = never;
    w.store.write('p', '\x1b[I');
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\x1b[I']);
    expect(w.outcome()).toEqual({ kind: 'stranded', why: 'terminal' });
  });

  it.each<[string, () => Promise<void>]>([
    ['fails', fails],
    ['is never taken', never],
  ])('is not called sent when its own write %s, and is not tried again', async (_, impl) => {
    const w = await world();
    await w.send();
    w.api.writeImpl = impl;
    await w.wait();
    await w.wait(WRITE_MS);
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r']);
    expect(w.outcome()).toEqual({ kind: 'stranded', why: 'enter' });
  });
});

describe('a second Send while one is under way', () => {
  it('sends nothing, and leaves the first alone', async () => {
    const w = await world();
    const first = sendReply(w.store, { ptyId: 'p', sessionId: 'a', text: 'hello', still: () => true });
    const second = sendReply(w.store, { ptyId: 'p', sessionId: 'a', text: 'hello', still: () => true });
    expect(await second).toEqual({ kind: 'kept', why: 'under-way' });
    await settle();
    await w.send('third');
    expect(w.outcome()).toEqual({ kind: 'kept', why: 'under-way' });
    await w.wait();
    expect(await first).toEqual({ kind: 'sent' });
    expect(w.written()).toEqual([paste('hello'), '\r']);
  });

  it('is told per terminal', async () => {
    const w = await world();
    w.store.ptys = [...w.store.ptys, ptyInfo({ ptyId: 'q', sessionId: 'b' })];
    w.api.live = [at(), at({ ptyId: 'q', sessionId: 'b' })];
    w.store.live = new Map(w.api.live.map((r) => [r.sessionId, r]));
    const one = sendReply(w.store, { ptyId: 'p', sessionId: 'a', text: 'hello', still: () => true });
    const two = sendReply(w.store, { ptyId: 'q', sessionId: 'b', text: 'hello', still: () => true });
    await settle();
    await w.wait();
    expect(await Promise.all([one, two])).toEqual([{ kind: 'sent' }, { kind: 'sent' }]);
  });
});

describe('the text', () => {
  it.each<[string, string | null]>([
    ['', 'empty'],
    ['\n \t', 'empty'],
    ['/', 'command'],
    ['!', 'command'],
    ['\n\t /model', 'command'],
    ['﻿/model', 'command'],
    ['​/model', 'command'],
    ['／model', 'command'],
    ['！ls', 'command'],
    ['see /etc/hosts!', null],
    ['x'.repeat(TEXT_MAX), null],
    ['x'.repeat(TEXT_MAX + 1), 'long'],
    ['x' + '\x00'.repeat(TEXT_MAX), null],
  ])('%#: is told whether it can be sent', (text, problem) => {
    expect(textProblem(text)).toBe(problem);
  });

  it('never has Enter do something else at its end: continue a line, or take a suggestion', () => {
    expect(replyText('a \n\n')).toBe('a');
    expect(replyText('a\\')).toBe('a\\ ');
    expect(replyText('look at @src/ma')).toBe('look at @src/ma ');
    expect(replyText('use /rev')).toBe('use /rev ');
    expect(replyText('a@b.example and 1/2')).toBe('a@b.example and 1/2');
  });
});

describe('the status in a terminal', () => {
  const pty = { ptyId: 'p', sessionId: 'a' };

  it('is busy while the session is, whatever else runs in it, unless that asks', () => {
    expect(statusHere([at({ status: 'busy' }), at({ sessionId: 'b' })], pty).status).toBe('busy');
    expect(statusHere([at({ status: 'busy' }), at({ sessionId: 'b', status: 'waiting' })], pty).status).toBe('waiting');
  });

  it('is not known of a plain terminal, or from odd records', () => {
    expect(statusHere([at()], { ptyId: 'p', sessionId: null }).status).toBe('unknown');
    expect(statusHere([null, 1, {}, at({ status: 'odd' as 'idle' })] as LiveSession[], pty).status).toBe('unknown');
    expect(statusHere([at(), at({ status: 'waiting' })], pty).status).toBe('waiting');
    expect(statusHere([at(), at()], pty).status).toBe('unknown');
  });
});

describe('what stands at the foot of a conversation', () => {
  const pty = ptyInfo({ ptyId: 'p', sessionId: 'a' });
  const place = (over: Partial<Parameters<typeof placeOf>[0]> = {}) => placeOf({ pty, own: true, held: false, live: [at()], ...over });

  it('is nothing without a running terminal here', () => {
    expect(place({ pty: null })).toBe('none');
    expect(place({ pty: { ...pty, alive: false } })).toBe('none');
    expect(place({ pty: { ...pty, sessionId: null } })).toBe('none');
  });

  it('goes by the live record, and then by held keys', () => {
    expect(place()).toBe('idle');
    expect(place({ live: [at({ status: 'busy' })] })).toBe('busy');
    expect(place({ live: [at({ status: 'waiting' })] })).toBe('waiting');
    expect(place({ live: [] })).toBe('unknown');
    expect(place({ held: true })).toBe('held');
    expect(place({ held: true, live: [at({ status: 'busy' })] })).toBe('held');
    expect(place({ held: true, live: [at({ status: 'waiting' })] })).toBe('waiting');
  });

  it('is the way to the terminal when the agent is not what the terminal was started for', () => {
    expect(place({ own: false })).toBe('unknown');
    expect(place({ own: false, held: true, live: [at({ status: 'busy' })] })).toBe('unknown');
    expect(place({ own: false, live: [at({ status: 'waiting' })] })).toBe('waiting');
  });
});

describe('what may be in the prompt', () => {
  const after = (data: string[], status: 'idle' | 'busy' = 'idle') =>
    data.reduce<ReturnType<typeof promptAfter>>((p, d) => promptAfter(p, d, { nowMs: T0, status }), null) !== null;

  it.each<[string, string[], boolean]>([
    ['nothing', [], false],
    ['a letter', ['x'], true],
    ['a paste', [paste('x')], true],
    ['a key that moves or brings something back', ['\x1b[A'], true],
    ['Escape', ['\x1b'], true],
    ['what the terminal answers by itself', ['\x1b[?1;2c', '\x1b[I', '\x1b[5;1R'], false],
    ['mouse reports', ['\x1b[<0;1;1M'], false],
    ['a letter and Enter', ['x', '\r'], false],
    ['a letter and Ctrl+C', ['x', '\x03'], false],
    ['a letter and Ctrl+U', ['x', '\x15'], false],
    ['Enter, Ctrl+C and Ctrl+U alone', ['\r', '\x03', '\x15'], false],
    ['a letter and a new line by Shift+Enter', ['x', '\\\r\n'], true],
    ['only a new line by Shift+Enter', ['\\\r\n'], true],
    ['a letter after Enter', ['x', '\r', '!'], true],
    ['text that came with an Enter in it', ['!ls\r'], true],
    ['Enter after a backslash, which begins a line', ['!ls \\', '\r'], true],
    ['Enter twice after a backslash', ['x\\', '\r', '\r'], false],
    ['Enter at a name, which takes a suggestion', ['!cat @sr', '\r'], true],
    ['Enter at one that was chosen with an arrow key', ['/mo', '\x1b[B', '\r'], true],
    ['Enter after one that was taken', ['!cat @sr', '\r', '\r'], false],
    ['Enter at a name that was taken back', ['@s', '\x7f', '\x7f', 'x', '\r'], false],
    ['Ctrl+U where there are more lines', ['!ls', '\\\r\n', 'x', '\x15'], true],
    ['Ctrl+U in a paste of more lines', [paste('!ls\nx'), '\x15'], true],
    ['Ctrl+U after something was brought back', ['\x1b[A', '\x15'], true],
    ['Ctrl+C there', ['\x1b[A', '\x03'], false],
  ])('is told after %s', (_, data, dirty) => {
    expect(after(data)).toBe(dirty);
  });

  it('may be a message that Ctrl+C takes back from an agent at work', () => {
    expect(after(['\x03'], 'busy')).toBe(true);
  });

  it('keeps Send from sending anything, until it has been sent or cleared', async () => {
    for (const clear of ['\r', '\x03', '\x15']) {
      const w = await world();
      w.store.write('p', '!');
      await settle();
      w.api.calls.length = 0;
      await w.send();
      nothing(w, 'kept', 'unsent');
      expect(w.api.callsTo('sessionsLive')).toEqual([]);
      w.store.write('p', clear);
      await settle();
      w.api.calls.length = 0;
      await w.send();
      await w.wait();
      expect(w.outcome()).toEqual({ kind: 'sent' });
    }
  });

  it('is looked at again right before the paste', async () => {
    const w = await world();
    w.api.liveImpl = async () => {
      w.store.write('p', '!');
      return [at()];
    };
    await w.send();
    expect(w.written()).toEqual(['!']);
    expect(w.outcome()).toEqual({ kind: 'kept', why: 'unsent' });
  });

  it.each(['during the wait', 'during the second look'])('has no Enter after it that something was added to %s', async (when) => {
    const w = await world();
    await w.send();
    if (when === 'during the wait') w.store.write('p', '!');
    else {
      w.api.liveImpl = async () => {
        w.store.write('p', '!');
        return [at()];
      };
    }
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '!']);
    expect(w.outcome()).toMatchObject({ kind: 'stranded' });
  });

  it('is nothing after a reply was sent, and the reply itself when Enter was not pressed', async () => {
    const w = await world();
    await w.send();
    expect(w.store.unsentOf('p')).not.toBeNull();
    await w.wait();
    expect(w.store.unsentOf('p')).toBeNull();
    await w.send();
    await w.sees([at({ statusSinceMs: SINCE + 1 })]);
    expect(w.store.unsentOf('p')).not.toBeNull();
    w.api.calls.length = 0;
    await w.send();
    nothing(w, 'kept', 'unsent');
  });

  it.each<[string, () => Promise<void>]>([
    ['fails', fails],
    ['is never taken', never],
  ])('is still there when the Enter for it %s', async (_, impl) => {
    const w = await world();
    w.store.write('p', '!');
    await settle();
    w.api.writeImpl = impl;
    w.store.write('p', '\r');
    await settle();
    expect(w.store.unsentOf('p')).not.toBeNull();
  });

  it('is what was typed while an Enter was on its way', async () => {
    const w = await world();
    w.store.write('p', 'x');
    w.store.write('p', '\r');
    w.store.write('p', '!');
    await settle();
    expect(w.store.unsentOf('p')).not.toBeNull();
  });

  it('is nothing that never went out: keys that are held, or of a process that has ended', async () => {
    const w = await world();
    w.store.holdKeys('p');
    w.store.write('p', '!');
    expect(w.store.unsentOf('p')).toBeNull();
    w.store.releaseGuard('p');
    w.store.write('p', '!');
    w.api.emitExit('p', 0);
    expect(w.store.unsentOf('p')).toBeNull();
    w.store.write('p', '!');
    expect(w.store.unsentOf('p')).toBeNull();
  });

  it('is known of each terminal by itself, and kept nowhere', async () => {
    const w = await world();
    w.store.write('p', '!');
    expect(w.store.unsentOf('q')).toBeNull();
    const again = new SessionsStore({ api: w.api, clock: w.clock, config: memoryConfig().store });
    stores.push(again);
    await again.start();
    expect(again.unsentOf('p')).toBeNull();
  });

  describe('by what the agent does', () => {
    const says = async (w: World, over: Partial<LiveSession>) => {
      w.api.live = [at(over)];
      w.clock.advance(POLL_MS);
      await settle();
    };

    it('is nothing once the agent has gone to work after it: an answer given by a key alone', async () => {
      const w = await world();
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() });
      w.store.write('p', '1');
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).toBeNull();
      await says(w, { status: 'waiting', statusSinceMs: w.clock.now() });
      w.store.write('p', '1');
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).toBeNull();
    });

    it('is still there when the agent was at work before it, or it is not known since when', async () => {
      const w = await world();
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() - 10 });
      const since = w.clock.now() - 10;
      w.store.write('p', '!');
      await says(w, { status: 'busy', statusSinceMs: since });
      expect(w.store.unsentOf('p')).not.toBeNull();
      await says(w, { status: 'busy', statusSinceMs: null });
      expect(w.store.unsentOf('p')).not.toBeNull();
    });

    it('is still there when an idle agent goes to work without an Enter: a background agent has ended', async () => {
      const w = await world();
      w.store.write('p', '!ls');
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).not.toBeNull();
    });

    it('is still there when an agent became idle with it, and went on', async () => {
      const w = await world();
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() - 10 });
      w.store.write('p', '!ls');
      await says(w, { statusSinceMs: w.clock.now() + 10 });
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).not.toBeNull();
    });

    it('is what was typed after such an Enter', async () => {
      const w = await world();
      for (const data of ['see @src', '\r', '!']) w.store.write('p', data);
      await settle();
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).not.toBeNull();
    });

    it('is nothing when an idle agent goes to work after an Enter that may have taken a suggestion', async () => {
      const w = await world();
      w.store.write('p', 'see @src');
      w.store.write('p', '\r');
      await settle();
      expect(w.store.unsentOf('p')).not.toBeNull();
      await says(w, { status: 'busy', statusSinceMs: w.clock.now() + 10 });
      expect(w.store.unsentOf('p')).toBeNull();
    });
  });
});

describe('a terminal that was not started for an agent', () => {
  it.each<[string, (w: World) => unknown]>([
    ['was started as a shell', (w) => (w.store.ptys = w.store.ptys.map((p) => ({ ...p, profileId: 'shell' })))],
    ['was started by no known profile', (w) => (w.store.ptys = w.store.ptys.map((p) => ({ ...p, profileId: 'gone' })))],
    ['was started by none', (w) => (w.store.ptys = w.store.ptys.map((p) => ({ ...p, profileId: null })))],
  ])('is sent nothing when it %s', async (_, change) => {
    const w = await world();
    change(w);
    await w.send();
    nothing(w, 'kept', 'unknown');
  });

  it('is told also when its profile has been given an agent since', async () => {
    const clock = new FakeClock();
    const api = fakeApi({ ptys: [ptyInfo({ ptyId: 'p', sessionId: null })], now: () => clock.now() });
    api.live = [at()];
    const store = new SessionsStore({ api, clock, config: memoryConfig().store });
    stores.push(store);
    await store.start();
    await settle();
    expect(store.hostBySession.get('a')?.ptyId).toBe('p');
    expect(store.runsOwnAgent('p')).toBe(false);
    const again = new SessionsStore({ api, clock, config: memoryConfig().store });
    stores.push(again);
    await again.start();
    await settle();
    expect(again.hostBySession.get('a')?.ptyId).toBe('p');
    expect(again.runsOwnAgent('p')).toBe(false);
  });

  it('is not one that has moved to another session', async () => {
    const w = await world();
    w.api.live = [at({ sessionId: 'b' })];
    for (let i = 0; i < 3; i++) {
      w.clock.advance(POLL_MS);
      await settle();
    }
    expect(w.store.hostBySession.get('b')?.ptyId).toBe('p');
    expect(w.store.runsOwnAgent('p')).toBe(true);
  });
});

describe('drafts', () => {
  it('are kept per tab, and one that is emptied is forgotten', () => {
    const d = new Drafts();
    d.write('s:a', 'p', 'one');
    d.write('s:b', 'q', 'two');
    expect([d.text('s:a'), d.text('s:b'), d.text('s:c')]).toEqual(['one', 'two', '']);
    d.write('s:a', 'p', '');
    expect(d.text('s:a')).toBe('');
    expect(d.size).toBe(1);
  });

  it('follow the terminal to the session it goes on with', () => {
    const d = new Drafts();
    d.write('s:a', 'p', 'one');
    d.follow('s:b', 'p', () => false);
    expect([d.text('s:a'), d.text('s:b')]).toEqual(['', 'one']);
    // Not over one that is there, and not away from a session that still runs here.
    d.write('s:c', 'p', 'own');
    d.follow('s:c', 'p', () => false);
    expect([d.text('s:b'), d.text('s:c')]).toEqual(['one', 'own']);
    d.follow('s:d', 'p', () => true);
    expect(d.text('s:d')).toBe('');
    d.follow('s:e', 'another', () => false);
    expect(d.text('s:e')).toBe('');
  });

  it('are bounded: those written longest ago go, never the one being written', () => {
    const d = new Drafts();
    for (let i = 0; i < DRAFTS_MAX + 3; i++) d.write(`s:${i}`, 'p', 'x');
    expect(d.size).toBe(DRAFTS_MAX);
    expect(d.text('s:2')).toBe('');
    expect(d.text('s:3')).toBe('x');
    d.write('s:big', 'p', 'x'.repeat(DRAFT_CHARS_MAX + 1));
    expect(d.size).toBe(1);
    expect(d.text('s:big')).toHaveLength(DRAFT_CHARS_MAX + 1);
  });

  it('say what became of them, until they are emptied or, if it is of little weight, changed', () => {
    const d = new Drafts();
    d.write('s:a', 'p', 'one');
    d.note('s:a', { text: 'Not now.', keeps: false });
    expect(d.noteOf('s:a')?.text).toBe('Not now.');
    d.write('s:a', 'p', 'one more');
    expect(d.noteOf('s:a')).toBeNull();
    d.note('s:a', { text: 'In the prompt.', keeps: true });
    d.write('s:a', 'p', 'one more thing');
    expect(d.noteOf('s:a')?.text).toBe('In the prompt.');
    d.write('s:a', 'p', '');
    expect(d.noteOf('s:a')).toBeNull();
  });

  it('are cleared only if they are still what was sent', () => {
    const d = new Drafts();
    d.write('s:a', 'p', 'one');
    d.sent('s:a', 'other');
    expect(d.text('s:a')).toBe('one');
    d.sent('s:a', 'one');
    expect(d.text('s:a')).toBe('');
  });

  it('keep what was added meanwhile to what was sent, and only that', () => {
    const d = new Drafts();
    for (const [now, left] of [
      ['one and two', ' and two'],
      ['zero one', 'zero '],
      ['o-n-e', 'o-n-e'],
    ]) {
      d.write('s:a', 'p', now);
      d.note('s:a', { text: 'In the prompt.', keeps: true });
      d.sent('s:a', 'one');
      expect(d.text('s:a')).toBe(left);
      expect(d.noteOf('s:a')).toBeNull();
    }
  });

  it('belong to one store, and are not saved anywhere', async () => {
    const [one, two] = [await world(), await world()];
    draftsOf(one.store).write('s:a', 'p', 'a draft of mine');
    expect(draftsOf(one.store).text('s:a')).toBe('a draft of mine');
    expect(draftsOf(two.store).text('s:a')).toBe('');
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('a draft of mine');
  });
});

describe('the store', () => {
  it('writes now or not at all, and says what became of it', async () => {
    const w = await world();
    expect(await w.store.writeNow('p', 'x')).toBe('sent');
    await settle();
    const taken = deferred<void>();
    w.api.writeImpl = () => taken.promise;
    const first = w.store.writeNow('p', 'y');
    expect(await w.store.writeNow('p', 'z')).toBe('refused');
    taken.reject(new Error('no'));
    expect(await first).toBe('failed');
    await settle();
    w.api.writeImpl = async () => {};
    w.store.holdKeys('p');
    expect(await w.store.writeNow('p', '\r')).toBe('refused');
    expect(w.store.guardOf('p')?.dropped).toBe(0);
    w.store.releaseGuard('p');
    w.api.emitExit('p', 0);
    expect(await w.store.writeNow('p', '\r')).toBe('refused');
    expect(w.written()).toEqual(['x', 'y']);
  });

  it('keeps the order of what is written after it', async () => {
    const w = await world();
    const taken = deferred<void>();
    w.api.writeImpl = () => taken.promise;
    const first = w.store.writeNow('p', 'x');
    w.store.write('p', 'y');
    await settle();
    expect(w.written()).toEqual(['x']);
    taken.resolve();
    expect(await first).toBe('sent');
    await settle();
    expect(w.written()).toEqual(['x', 'y']);
  });

  it('holds keys whatever is chosen for jumps, but not those of a process that has ended', async () => {
    const w = await world();
    w.store.prefs.setGuard('never');
    w.store.holdKeys('p');
    expect(w.store.guardOf('p')).not.toBeNull();
    w.store.releaseGuard('p');
    w.api.emitExit('p', 0);
    w.store.holdKeys('p');
    expect(w.store.guardOf('p')).toBeNull();
  });
});
