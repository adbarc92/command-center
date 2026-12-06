import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel, STALE_SHOWN_MS, WINDOW_ASKS } from './chat.svelte';
import type { ChatEvent, ChatSnapshot, KeyedEntry } from './chat-types';
import { GAP } from './turns';
import { fakeApi, type FakeApi } from './testkit';
import p01 from './testing/chat-events/p01-queue-interrupt.json';
import p02 from './testing/chat-events/p02-exit-plan-mode.json';
import p08 from './testing/chat-events/p08-identity.json';
import p10 from './testing/chat-events/p10-failure-usage.json';

const CH = 'ch-1';
const events = (fixture: unknown) => fixture as ChatEvent[];
const [P01, P02, P08, P10] = [p01, p02, p08, p10].map(events);

async function attached(snapshot: Partial<ChatSnapshot> = {}) {
  const api = fakeApi();
  api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [], ...snapshot });
  const chat = new ChatChannel(api, 'sess-1', CH);
  await chat.attach();
  return { api, chat, play: player(api, snapshot.seq ?? 0) };
}

function player(api: FakeApi, from: number) {
  let seq = from;
  return (list: ChatEvent[]) => {
    for (const event of list) api.emitChat(CH, ++seq, event);
  };
}

/** A transcript line of what the operator typed. */
const line = (key: string, text: string, uuid = key): KeyedEntry => ({
  uuid,
  timestampMs: 1,
  role: 'user',
  model: null,
  blocks: [{ kind: 'text', text }],
  userKind: 'operator',
  key,
});

/** Make the next sends use these uuids. */
function uuids(...ids: string[]) {
  const spy = vi.spyOn(crypto, 'randomUUID');
  for (const id of ids) spy.mockReturnValueOnce(id as ReturnType<typeof crypto.randomUUID>);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ChatChannel', () => {
  it('events at or below the snapshot seq are dropped', async () => {
    const api = fakeApi();
    const task = (n: number): ChatEvent => ({ type: 'task', task: n });
    // They arrive while the snapshot is on its way, so the channel must be listening already.
    api.attachImpl = async () => {
      for (const seq of [4, 5, 6]) api.emitChat(CH, seq, task(seq));
      api.emitChat('another', 9, task(9));
      return { seq: 5, sessionId: 'sess-2', status: 'waiting', mode: 'plan', pending: [] };
    };
    const chat = new ChatChannel(api, 'sess-1', CH);
    await chat.attach();
    api.emitChat(CH, 5, task(5));
    api.emitChat(CH, 7, task(7));
    expect(chat.tasks).toEqual([6, 7]);
    expect([chat.sessionId, chat.status, chat.mode]).toEqual(['sess-2', 'waiting', 'plan']);
  });

  it('a failed attach stops listening', async () => {
    const api = fakeApi();
    api.attachImpl = async () => {
      throw new Error('There is no chat ch-1.');
    };
    const chat = new ChatChannel(api, 'sess-1', CH);
    await expect(chat.attach()).rejects.toThrow('no chat');
    api.emitChat(CH, 1, { type: 'task', task: 1 });
    expect(chat.tasks).toEqual([]);
  });

  it("merge keeps the transcript's version of a key and appends the rest in order", async () => {
    const { chat, play } = await attached();
    play(P08);
    const fromFile = { ...chat.live[0], blocks: [{ kind: 'text' as const, text: 'as the file has it' }] };
    const merged = chat.merge([fromFile]);
    expect(merged.map((e) => e.key)).toEqual([
      '8ff536f4-3f6e-4fdb-b2c5-f579ef06f8ac',
      'toolu_01KmkHbT6XxvkUFoh9pG81EN',
      '82bdd736-4a52-46fc-a399-266534fccb5e',
    ]);
    expect(merged[0]).toEqual(fromFile);
  });

  it('an entry with no key is never dropped as a repeat', async () => {
    const { chat, play } = await attached();
    const bare = { ...line('', 'x'), role: 'assistant' as const, key: '' };
    play([
      { type: 'message', entries: [bare], parentToolUseId: null, messageId: null },
      { type: 'message', entries: [bare], parentToolUseId: null, messageId: null },
    ]);
    expect(chat.merge([bare])).toHaveLength(3);
  });

  it("a subagent's messages stay out of the conversation", async () => {
    const { chat, play } = await attached();
    play([{ type: 'message', entries: [line('sub', 'inside')], parentToolUseId: 'toolu_x', messageId: null }]);
    expect(chat.live).toEqual([]);
  });

  it('own message shows at once and is replaced by its transcript line', async () => {
    const { api, chat, play } = await attached();
    // p08: a typed prompt keys by its uuid, a mid-turn one by the attachment's source_uuid.
    const typed = 'a4680094-260b-4af9-a44c-ed02efae59c7';
    const midTurn = '321c9f7c-0461-448b-be10-02aacce26e1b';
    uuids(typed, midTurn);
    const sending = chat.send('Run ping');
    expect(chat.live).toMatchObject([{ key: typed, role: 'user', pending: true, userKind: 'operator' }]);
    await sending;
    play(P08.slice(0, 1));
    await chat.send('Also BANANA');
    expect(chat.live[1]).toMatchObject({ key: midTurn, userKind: 'queued' });
    expect(api.callsTo('chatSend')).toEqual([
      [CH, typed, 'Run ping'],
      [CH, midTurn, 'Also BANANA'],
    ]);
    const file = [line(typed, 'Run ping'), line(midTurn, 'Also BANANA', 'be761f0e-2ec7-454d-952b-37964e6bf29e')];
    expect(chat.merge(file)).toEqual(file);
  });

  it('a merged batch in the transcript replaces every message in it', async () => {
    const { chat } = await attached();
    // p01 __merged_batch_check: one line, keyed by the last uuid, the texts joined.
    const [first, u3, u4] = ['u1', 'f8812a6a-f1c4-4dd2-b96b-318be04600cf', '9e25c6bd-066e-45cd-b019-8699d4e87fb5'];
    uuids(first, u3, u4);
    await chat.send('earlier, not in the batch');
    await chat.send('QUEUED-THREE: say three');
    await chat.send('QUEUED-FOUR: say four');
    const file = [line(u4, 'QUEUED-THREE: say three\nQUEUED-FOUR: say four')];
    expect(chat.merge(file).map((e) => e.key)).toEqual([u4, first]);
  });

  it('live entries that have scrolled out of the transcript window do not come back at the end', async () => {
    const { chat, play } = await attached();
    const at = (key: string, timestampMs: number): KeyedEntry => ({ ...line(key, key), timestampMs });
    play([{ type: 'message', entries: [at('old', 10), at('now', 30), at('newer', 40)], parentToolUseId: null, messageId: null }]);
    // A read of the last turn only, and one with a gap that swallowed what was between.
    expect(chat.merge([at('now', 30)]).map((e) => e.key)).toEqual(['now', 'newer']);
    expect(chat.merge([at('first', 5), GAP, at('now', 30)]).map((e) => e.key)).toEqual(['first', undefined, 'now', 'newer']);
  });

  it('a merged batch cut short in the transcript still replaces every message in it', async () => {
    const { chat } = await attached();
    uuids('u1', 'u2');
    const long = 'x'.repeat(100);
    await chat.send(long);
    await chat.send('the last one');
    const file = [line('u2', `${long.slice(0, 60)}\n[… truncated]`)];
    expect(chat.merge(file).map((e) => e.key)).toEqual(['u2']);
  });

  it('a send that fails takes the message back', async () => {
    const { api, chat } = await attached();
    api.chatSendImpl = async () => {
      throw new Error('The chat helper has stopped.');
    };
    await expect(chat.send('hi')).rejects.toThrow('stopped');
    expect(chat.live).toEqual([]);
  });

  it('partial is replaced when its final block arrives', async () => {
    const { chat, play } = await attached();
    const at = P08.findIndex((e) => e.type === 'partial');
    play(P08.slice(0, at + 1));
    play([{ type: 'partial', messageId: 'msg_011ChfaUdTXeYQG9kDMEVbrg', blockIndex: 1, text: '!' }]);
    expect([...chat.partials]).toEqual([['msg_011ChfaUdTXeYQG9kDMEVbrg:1', 'done BANANA!']]);
    play([P08[at + 1]]);
    expect(chat.partials.size).toBe(0);
    expect(chat.live.at(-1)?.key).toBe('82bdd736-4a52-46fc-a399-266534fccb5e');
  });

  it('follows status, usage, cards and the session id', async () => {
    const { chat, play } = await attached();
    play(P02);
    expect([chat.status, chat.mode, chat.pending[0].toolName]).toEqual(['waiting', 'plan', 'ExitPlanMode']);
    play([{ type: 'withdrawn', requestId: chat.pending[0].requestId, why: 'aborted' }]);
    expect([chat.pending, chat.failure]).toEqual([[], null]);
    play(P08);
    // The model's own window (1M in modelUsage) is not the one the session works in: unsaid until the session says.
    expect(chat.usage).toEqual({ model: 'claude-opus-5-5', contextUsed: 42932, contextMax: null });
    expect(chat.status).toBe('idle');
    // A turn that asked no model, such as /clear or /compact, does not say the context is empty.
    play([{ type: 'usage', model: 'claude-opus-5-5', contextUsed: 0, contextMax: null }]);
    expect(chat.usage).toEqual({ model: 'claude-opus-5-5', contextUsed: null, contextMax: null });
    play([{ type: 'sessionChanged', sessionId: 'sess-9' }]);
    expect(chat.sessionId).toBe('sess-9');
  });

  it('the context window is the one the session works in, as /context says, once it says so', async () => {
    const { api, chat, play } = await attached();
    // As the p10 probe recorded it, where modelUsage said contextWindow 1000000.
    let answer: unknown = { totalTokens: 36054, maxTokens: 400000, rawMaxTokens: 400000 };
    api.queryImpl = async () => answer;
    // No window until the session answers; never the model's own.
    play([{ type: 'usage', model: 'claude-opus-5-5', contextUsed: 42932, contextMax: 1000000 }]);
    expect(chat.usage?.contextMax).toBeNull();
    await vi.waitFor(() => expect(chat.usage).toEqual({ model: 'claude-opus-5-5', contextUsed: 42932, contextMax: 400000 }));
    expect(api.callsTo('chatQuery')).toEqual([[CH, 'getContextUsage', [{ detail: 'summary' }]]]);
    // Asked once for a model: the next turn keeps it, with no 1M in between.
    play([{ type: 'usage', model: 'claude-opus-5-5', contextUsed: 50000, contextMax: 1000000 }]);
    expect(chat.usage?.contextMax).toBe(400000);
    expect(api.callsTo('chatQuery')).toHaveLength(1);
  });

  it('a session that does not say its window is asked once more, then left alone, and nothing is shown as failed', async () => {
    const { api, chat, play } = await attached();
    const haiku = (contextUsed: number): ChatEvent => ({ type: 'usage', model: 'claude-haiku-5-5', contextUsed, contextMax: 200000 });
    api.queryImpl = async () => null;
    play([haiku(9000)]);
    await vi.waitFor(() => expect(api.callsTo('chatQuery')).toHaveLength(1));
    api.queryImpl = async () => {
      throw new Error('no such channel for query');
    };
    play([haiku(9500)]);
    await vi.waitFor(() => expect(api.callsTo('chatQuery')).toHaveLength(WINDOW_ASKS));
    for (let turn = 0; turn < 3; turn++) play([haiku(10000 + turn)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.callsTo('chatQuery')).toHaveLength(WINDOW_ASKS);
    expect([chat.usage?.contextMax, chat.failure]).toEqual([null, null]);
  });

  it('an ask that the session moved on from does not count against its model, which is asked again', async () => {
    const { api, play } = await attached();
    const answers: ((value: unknown) => void)[] = [];
    api.queryImpl = () => new Promise((resolve) => answers.push(resolve));
    const usage = (model: string, contextUsed: number): ChatEvent => ({ type: 'usage', model, contextUsed, contextMax: null });
    // Haiku gives no window: it is not asked about again.
    for (let n = 0; n < WINDOW_ASKS; n++) {
      play([usage('claude-haiku-5-5', 100 + n)]);
      await vi.waitFor(() => expect(answers).toHaveLength(n + 1));
      answers[n](null);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Each time Opus is asked about, the session says it runs Haiku before it answers: no answer about Opus.
    for (let n = 0; n < WINDOW_ASKS; n++) {
      play([usage('claude-opus-5-5', 200 + n)]);
      await vi.waitFor(() => expect(answers).toHaveLength(WINDOW_ASKS + n + 1));
      play([usage('claude-haiku-5-5', 300 + n)]);
      answers.at(-1)!(null);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    play([usage('claude-opus-5-5', 400)]);
    await vi.waitFor(() => expect(answers).toHaveLength(2 * WINDOW_ASKS + 1));
  });

  it('an ask overtaken by another model, though none was asked about in its place, is asked again', async () => {
    const { api, chat, play } = await attached();
    const answers: ((value: unknown) => void)[] = [];
    api.queryImpl = () => new Promise((resolve) => answers.push(resolve));
    const usage = (model: string, contextUsed: number): ChatEvent => ({ type: 'usage', model, contextUsed, contextMax: null });
    for (let n = 0; n < WINDOW_ASKS; n++) {
      play([usage('claude-haiku-5-5', 100 + n)]);
      await vi.waitFor(() => expect(answers).toHaveLength(n + 1));
      answers[n](null);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    play([usage('claude-opus-5-5', 200)]);
    await vi.waitFor(() => expect(answers).toHaveLength(WINDOW_ASKS + 1));
    // Haiku is not asked about again, and Opus is back before the answer: it may be Haiku's.
    play([usage('claude-haiku-5-5', 300), usage('claude-opus-5-5', 400)]);
    await vi.waitFor(() => expect(answers).toHaveLength(WINDOW_ASKS + 2));
    answers[WINDOW_ASKS]({ maxTokens: 200000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(chat.usage?.contextMax).toBeNull();
    answers[WINDOW_ASKS + 1]({ maxTokens: 400000 });
    await vi.waitFor(() => expect(chat.usage?.contextMax).toBe(400000));
  });

  it('a model left unsaid is asked about again after a model change, or once its process has gone', async () => {
    const { api, chat, play } = await attached();
    let asked = 0;
    api.queryImpl = async () => {
      asked++;
      return null;
    };
    const opus = (contextUsed: number): ChatEvent => ({ type: 'usage', model: 'claude-opus-5-5', contextUsed, contextMax: null });
    const exhaust = async (from: number) => {
      for (let n = 0; n < WINDOW_ASKS + 2; n++) {
        play([opus(from + n)]);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await exhaust(100);
    expect(asked).toBe(WINDOW_ASKS);
    // Two passing failures do not leave the window unsaid for the rest of the chat.
    await chat.setModel('claude-opus-5-5');
    await exhaust(200);
    expect(asked).toBe(2 * WINDOW_ASKS);
    play([{ type: 'closed', reason: 'idle' }]);
    await exhaust(300);
    expect(asked).toBe(3 * WINDOW_ASKS);
  });

  it('an answer about the window that a model change overtook is not kept', async () => {
    const { api, chat, play } = await attached();
    const answers: ((value: unknown) => void)[] = [];
    api.queryImpl = () => new Promise((resolve) => answers.push(resolve));
    const opus = (contextUsed: number): ChatEvent => ({ type: 'usage', model: 'claude-opus-5-5', contextUsed, contextMax: 1000000 });
    play([opus(100), opus(200)]);
    // One ask at a time for a model.
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    void chat.setModel('claude-haiku-5-5');
    answers[0]({ maxTokens: 200000 });
    await Promise.resolve();
    await Promise.resolve();
    expect(chat.usage?.contextMax).toBeNull();
    play([{ type: 'usage', model: 'claude-haiku-5-5', contextUsed: 300, contextMax: null }]);
    expect(chat.usage).toMatchObject({ model: 'claude-haiku-5-5', contextMax: null });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]({ maxTokens: 200000 });
    await vi.waitFor(() => expect(chat.usage?.contextMax).toBe(200000));
  });
  it('withdrawn helperRestarted sets failure to the stopped-while-waiting text', async () => {
    const { chat, play } = await attached();
    play(P02);
    play([{ type: 'withdrawn', requestId: chat.pending[0].requestId, why: 'helperRestarted' }]);
    expect(chat.pending).toEqual([]);
    expect(chat.failure?.text).toBe('The turn stopped while waiting for your answer. Send a message to continue.');
  });

  it('requeue moves texts to requeued', async () => {
    const { chat, play } = await attached();
    uuids('f8812a6a-f1c4-4dd2-b96b-318be04600cf', '9e25c6bd-066e-45cd-b019-8699d4e87fb5');
    await chat.send('QUEUED-THREE: say three');
    await chat.send('QUEUED-FOUR: say four');
    play(P01);
    expect(chat.requeued).toEqual(['QUEUED-THREE: say three', 'QUEUED-FOUR: say four']);
    expect(chat.live.some((e) => e.pending)).toBe(false);
    expect(chat.live).toHaveLength(3);
  });

  it('stale answer marks the request and removes it after the card shows', async () => {
    const { api, chat, play } = await attached();
    vi.useFakeTimers();
    play(P02);
    const id = chat.pending[0].requestId;
    api.chatAnswerImpl = async () => 'stale';
    await chat.answer(id, { behavior: 'allow' });
    expect(chat.pending).toMatchObject([{ requestId: id, answeredElsewhere: true }]);
    vi.advanceTimersByTime(STALE_SHOWN_MS);
    expect(chat.pending).toEqual([]);
  });

  it('an answer that counts removes the card', async () => {
    const { api, chat, play } = await attached();
    play(P02);
    const id = chat.pending[0].requestId;
    await chat.answer(id, { behavior: 'allow' });
    expect(chat.pending).toEqual([]);
    expect(api.callsTo('chatAnswer')).toEqual([[CH, id, { behavior: 'allow' }]]);
  });

  it('turnFailed sets failure, and retry re-sends the same text', async () => {
    const { api, chat, play } = await attached();
    await chat.send('hello');
    play(P10);
    expect(chat.failure).toMatchObject({ subtype: 'success', text: expect.stringContaining('claude-nonexistent') });
    await chat.retry();
    expect(chat.failure).toBeNull();
    expect(api.callsTo('chatSend').map((args) => args[2])).toEqual(['hello', 'hello']);
  });

  it('passes the controls through, and close stops listening', async () => {
    const { api, chat } = await attached();
    await chat.interrupt();
    await chat.setMode('plan');
    await chat.setModel('opus');
    await chat.query('toggleMcpServer', 'probestub', false);
    await chat.close();
    api.emitChat(CH, 1, { type: 'task', task: 1 });
    expect(chat.tasks).toEqual([]);
    expect(api.calls.filter((c) => c.name.startsWith('chat')).map((c) => [c.name, ...c.args])).toEqual([
      ['chatAttach', CH],
      ['chatInterrupt', CH],
      ['chatSetMode', CH, 'plan'],
      ['chatSetModel', CH, 'opus'],
      ['chatQuery', CH, 'toggleMcpServer', ['probestub', false]],
      ['chatClose', CH],
    ]);
  });
});
