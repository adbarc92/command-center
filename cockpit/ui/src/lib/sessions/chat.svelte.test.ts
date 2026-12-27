import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel, runningTool, STALE_SHOWN_MS, WINDOW_ASKS } from './chat.svelte';
import type { ChatEvent, ChatSnapshot, KeyedEntry } from './chat-types';
import { GAP } from './turns';
import { fakeApi, type FakeApi } from './testkit';
import p01 from './testing/chat-events/p01-queue-interrupt.json';
import p02 from './testing/chat-events/p02-exit-plan-mode.json';
import p08 from './testing/chat-events/p08-identity.json';
import p10 from './testing/chat-events/p10-failure-usage.json';
import p12later from './testing/chat-events/p12-later.json';
import p12next from './testing/chat-events/p12-next.json';

const CH = 'ch-1';
const events = (fixture: unknown) => fixture as ChatEvent[];
const [P01, P02, P08, P10, P12_NEXT, P12_LATER] = [p01, p02, p08, p10, p12next, p12later].map(events);
/** Where in a recording the operator sent the message under test: after the card was answered. */
const sentAt = (list: ChatEvent[]) => list.findIndex((e, at) => at > 0 && e.type === 'delivery' && e.state === 'queued' && list.slice(0, at).some((x) => x.type === 'permission'));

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
    // Unread, it waits outside the turn; once read, it is in it.
    expect(chat.live).toHaveLength(1);
    expect(chat.unread).toMatchObject([{ uuid: midTurn, text: 'Also BANANA' }]);
    play([{ type: 'delivery', uuid: midTurn, state: 'started' }]);
    expect(chat.live[1]).toMatchObject({ key: midTurn, userKind: 'queued' });
    expect(api.callsTo('chatSend')).toEqual([
      [CH, typed, 'Run ping', 'steer'],
      [CH, midTurn, 'Also BANANA', 'steer'],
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

  it('a steer sent while a tool runs waits below the turn, then is read inside it (p12 next)', async () => {
    const { api, chat, play } = await attached();
    const at = sentAt(P12_NEXT);
    uuids('88c58a09-285d-4aab-a1a7-52ae7d1efbf8', '513eb5df-fd78-463d-9b2a-2ad26553286f');
    await chat.send('Run ping');
    play(P12_NEXT.slice(0, at));
    expect(chat.status).toBe('running');
    await chat.send('Reply with the single word MARKNEXT and nothing else.');
    expect(api.callsTo('chatSend').at(-1)).toEqual([CH, '513eb5df-fd78-463d-9b2a-2ad26553286f', 'Reply with the single word MARKNEXT and nothing else.', 'steer']);
    expect(chat.unread).toEqual([{ uuid: '513eb5df-fd78-463d-9b2a-2ad26553286f', text: 'Reply with the single word MARKNEXT and nothing else.', delivery: 'steer' }]);
    expect(runningTool(chat.live)).toBe('Bash');
    expect(chat.live.some((e) => e.key === '513eb5df-fd78-463d-9b2a-2ad26553286f')).toBe(false);
    const started = P12_NEXT.findIndex((e, i) => i > at && e.type === 'delivery' && e.state === 'started');
    play(P12_NEXT.slice(at, started));
    expect(chat.unread).toHaveLength(1);
    play(P12_NEXT.slice(started));
    expect(chat.unread).toEqual([]);
    expect(chat.live.find((e) => e.key === '513eb5df-fd78-463d-9b2a-2ad26553286f')?.userKind).toBe('queued');
    expect(chat.status).toBe('idle');
  });

  it('a queued message waits for the end of the turn and starts a turn of its own (p12 later)', async () => {
    const { api, chat, play } = await attached();
    const at = sentAt(P12_LATER);
    uuids('d2e2054f-219c-4813-8a70-423fe8f0f62b', '477db77d-a9eb-4417-a244-5046730d18a8');
    await chat.send('Run ping');
    play(P12_LATER.slice(0, at));
    await chat.send('Reply with the single word MARKLATER and nothing else.', 'queue');
    expect(api.callsTo('chatSend').at(-1)?.at(-1)).toBe('queue');
    const firstEnd = P12_LATER.findIndex((e) => e.type === 'usage');
    play(P12_LATER.slice(at, firstEnd + 1));
    // The turn has ended and the message is still unread; the chat is still running.
    expect(chat.unread.map((m) => m.delivery)).toEqual(['queue']);
    expect(chat.status).toBe('running');
    play(P12_LATER.slice(firstEnd + 1));
    expect(chat.unread).toEqual([]);
    expect(chat.live.find((e) => e.key === '477db77d-a9eb-4417-a244-5046730d18a8')?.userKind).toBe('operator');
  });

  describe('the turn under way', () => {
    const status = (sdk?: string, now: ChatSnapshot['status'] = 'running'): ChatEvent => ({ type: 'status', status: now, mode: 'auto', sdk });
    const says = (id: string, ...blocks: KeyedEntry['blocks']): ChatEvent => ({
      type: 'message',
      entries: [{ uuid: id, key: id, timestampMs: 1, role: 'assistant', model: null, blocks }],
      parentToolUseId: null,
      messageId: null,
    });
    const call = (id: string, name: string): KeyedEntry['blocks'][number] => ({ kind: 'tool_use', name, inputPreview: '', id });
    const result = (id: string): ChatEvent => ({
      type: 'message',
      entries: [{ uuid: id, key: id, timestampMs: 1, role: 'user', model: null, userKind: 'other', blocks: [{ kind: 'tool_result', toolUseId: id, preview: '', isError: false }] }],
      parentToolUseId: null,
      messageId: null,
    });
    const usage: ChatEvent = { type: 'usage', model: null, contextUsed: null, contextMax: null };
    const T0 = 1_800_000_000_000;

    it('goes from starting to reading, thinking and the tool, and back to reading with its results', async () => {
      vi.useFakeTimers({ now: T0 });
      const { chat, play } = await attached();
      expect(chat.turn).toBeNull();
      await chat.send('go');
      expect(chat.turn).toEqual({ phase: 'starting', tool: null, startedMs: T0 });
      vi.setSystemTime(T0 + 5000);
      const phases: unknown[] = [];
      for (const event of [
        status(),
        status('requesting'),
        { type: 'responding', ttftMs: 907 } as ChatEvent,
        says('m1', call('t1', 'Bash'), call('t2', 'Read')),
        result('t2'),
        result('t1'),
        { type: 'responding', ttftMs: 100 } as ChatEvent,
        says('m2', { kind: 'text', text: 'Done.' }),
      ]) {
        play([event]);
        phases.push(chat.turn!.tool ?? chat.turn!.phase);
      }
      expect(phases).toEqual(['starting', 'reading', 'thinking', 'Read', 'Bash', 'reading', 'thinking', 'thinking']);
      // The turn's first request, not its last; and one clock throughout.
      expect(chat.ttftMs).toBe(907);
      expect(chat.turn!.startedMs).toBe(T0);
      play([usage, status(undefined, 'idle')]);
      expect(chat.turn).toBeNull();
      expect(chat.ttftMs).toBe(907);
    });

    it('measures the first token itself when the agent does not say', async () => {
      vi.useFakeTimers({ now: T0 });
      const { chat, play } = await attached({ adapter: 'acp' });
      uuids('u1');
      await chat.send('go');
      play([status(), { type: 'delivery', uuid: 'u1', state: 'started' }]);
      expect(chat.turn!.phase).toBe('reading');
      vi.setSystemTime(T0 + 1500);
      play([{ type: 'partial', messageId: 'm', blockIndex: 0, text: 'a' }]);
      vi.setSystemTime(T0 + 9000);
      play([{ type: 'partial', messageId: 'm', blockIndex: 0, text: 'b' }]);
      expect([chat.turn!.phase, chat.ttftMs]).toEqual(['thinking', 1500]);
    });

    it("takes an ACP agent's request for its first output, and does not count the wait for an answer", async () => {
      const asks: ChatEvent = { type: 'permission', request: { requestId: 'r1', kind: 'permission', toolUseId: 't1' } };
      vi.useFakeTimers({ now: T0 });
      const acp = await attached({ adapter: 'acp' });
      await acp.chat.send('go');
      vi.setSystemTime(T0 + 1500);
      acp.play([status(), asks, status(undefined, 'waiting')]);
      expect(acp.chat.ttftMs).toBe(1500);
      vi.setSystemTime(T0 + 60_000);
      acp.play([status(), { type: 'partial', messageId: 'm', blockIndex: 0, text: 'a' }]);
      expect(acp.chat.ttftMs).toBe(1500);

      // Claude says when it answers. A request before that is of an agent in the background.
      const claude = await attached();
      await claude.chat.send('go');
      claude.play([status('requesting'), asks]);
      expect(claude.chat.ttftMs).toBeNull();
      claude.play([{ type: 'responding', ttftMs: 907 }]);
      expect(claude.chat.ttftMs).toBe(907);
    });

    it.each([
      ['flagged as an API error', { model: 'claude-opus-5-5', apiError: true }],
      ['of no model, and not flagged', { model: '<synthetic>', apiError: false }],
    ])('a line in place of an answer (%s) is not the first token, and the answer after it is', async (_, by) => {
      vi.useFakeTimers({ now: T0 });
      const { chat, play } = await attached();
      await chat.send('go');
      vi.setSystemTime(T0 + 500);
      const notice: KeyedEntry = { ...line('e1', 'API Error'), role: 'assistant', userKind: null, ...by };
      play([status('requesting'), { type: 'message', entries: [notice], parentToolUseId: null, messageId: null }]);
      expect(chat.live.at(-1)).toEqual(notice);
      expect([chat.turn!.phase, chat.ttftMs]).toEqual(['reading', null]);
      vi.setSystemTime(T0 + 1500);
      play([says('m1', { kind: 'text', text: 'Done.' })]);
      expect([chat.turn!.phase, chat.ttftMs]).toEqual(['thinking', 1500]);
    });

    it('a queued message begins a turn with a clock of its own, though the chat was never idle', async () => {
      vi.useFakeTimers({ now: T0 });
      const { chat, play } = await attached();
      await chat.send('one');
      play([status('requesting')]);
      uuids('q1');
      await chat.send('two', 'queue');
      vi.setSystemTime(T0 + 8000);
      play([usage]);
      expect(chat.turn).toBeNull();
      play([{ type: 'delivery', uuid: 'q1', state: 'started' }]);
      expect(chat.turn).toEqual({ phase: 'starting', tool: null, startedMs: T0 + 8000 });
    });

    it('one joined midway has no beginning, and no first token of its own', async () => {
      const { chat, play } = await attached({ status: 'running' });
      expect(chat.turn).toBeNull();
      play([{ type: 'responding', ttftMs: 100 }]);
      expect(chat.turn).toEqual({ phase: 'thinking', tool: null, startedMs: null });
      expect(chat.ttftMs).toBeNull();
    });

    it('ends when the send fails, the turn fails or the process goes, and no subagent moves it', async () => {
      const { api, chat, play } = await attached();
      await chat.send('go');
      play([status('requesting'), { ...says('s', call('x', 'Grep')), parentToolUseId: 'toolu_x' } as ChatEvent]);
      expect(chat.turn!.phase).toBe('reading');
      play([{ type: 'turnFailed', text: 'Broke', subtype: 'x' }, status(undefined, 'idle')]);
      expect(chat.turn).toBeNull();
      await chat.send('again');
      play([status(), { type: 'closed', reason: 'error' }]);
      expect(chat.turn).toBeNull();
      play([status(undefined, 'idle')]);
      api.chatSendImpl = async () => {
        throw new Error('The chat helper has stopped.');
      };
      await expect(chat.send('hi')).rejects.toThrow('stopped');
      expect(chat.turn).toBeNull();
    });
  });

  it('the running tool is of the current turn only', () => {
    const call = (id: string, name: string): KeyedEntry => ({ uuid: id, key: id, timestampMs: 1, role: 'assistant', model: null, blocks: [{ kind: 'tool_use', name, inputPreview: '', id }] });
    expect(runningTool([call('t1', 'Bash'), line('k2', 'next')])).toBeNull();
    expect(runningTool([call('t1', 'Bash'), line('k2', 'next'), call('t2', 'Read')])).toBe('Read');
  });

  it('a steer that its turn ended before reading starts a turn of its own', async () => {
    const { chat, play } = await attached({ status: 'running' });
    uuids('s1');
    await chat.send('late steer');
    play([
      { type: 'usage', model: null, contextUsed: null, contextMax: null },
      { type: 'delivery', uuid: 's1', state: 'started' },
    ]);
    expect(chat.live.find((e) => e.key === 's1')?.userKind).toBe('operator');
  });

  it('unread messages come back from the snapshot after a reload, and a requeue with texts returns them', async () => {
    const { chat, play } = await attached({
      status: 'running',
      unread: [{ uuid: 'u9', text: 'later please', delivery: 'queue' }],
    });
    expect(chat.unread).toEqual([{ uuid: 'u9', text: 'later please', delivery: 'queue' }]);
    play([{ type: 'requeue', uuids: ['u9', 'u10'], texts: ['later please', 'from elsewhere'] }]);
    expect(chat.unread).toEqual([]);
    expect(chat.requeued).toEqual(['later please', 'from elsewhere']);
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
    // The error came as a line of the agent's, but no model said it: there was no first token.
    expect(chat.ttftMs).toBeNull();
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

  it('trimSettled prunes entries covered by transcript, including interrupted multi-message queues', async () => {
    const { chat, play } = await attached();
    const [u1, u2, u3] = ['u1', 'u2', 'u3'];
    uuids(u1, u2, u3);
    await chat.send('first separate');
    await chat.send('queued alpha');
    await chat.send('queued beta');
    play([
      {
        type: 'message',
        entries: [{ ...line('a1', 'reply'), role: 'assistant' }],
        parentToolUseId: null,
        messageId: 'm1',
      },
    ]);
    expect(chat.live.map((e) => e.key)).toEqual([u1, u2, u3, 'a1']);

    // Disk writes the merged batch (keyed by u3) and the reply, but not u1 yet.
    const file = [line(u3, 'queued alpha\nqueued beta'), { ...line('a1', 'reply'), role: 'assistant' as const }];
    chat.trimSettled(file);
    expect(chat.live.map((e) => e.key)).toEqual([u1]);
    expect(chat.merge(file).map((e) => e.key)).toEqual([u3, 'a1', u1]);

    // Once u1 is filed too, live becomes empty.
    const full = [line(u1, 'first separate'), ...file];
    chat.trimSettled(full);
    expect(chat.live).toEqual([]);
  });

  it('trimSettled respects truncated merged batches and skips ACP channels while liveSinceMs is set', async () => {
    const { chat } = await attached();
    uuids('b1', 'b2', 'b3');
    const long = 'z'.repeat(80);
    await chat.send(long);
    await chat.send('second');
    await chat.send('third');
    chat.trimSettled([line('b3', `${long.slice(0, 50)}\n[… truncated]`)]);
    expect(chat.live).toEqual([]);

    // ACP channel: liveSinceMs !== null must skip trimming so live turns are never dropped.
    const api = fakeApi();
    api.attachImpl = async () => ({ seq: 0, sessionId: 'acp-1', status: 'running', mode: 'auto', pending: [], adapter: 'acp' });
    const acp = new ChatChannel(api, 'acp-1', 'ch-acp', { adapter: 'acp' });
    await acp.attach();
    expect(acp.liveSinceMs).not.toBeNull();
    api.emitChat('ch-acp', 1, { type: 'message', entries: [line('k1', 'live acp')], parentToolUseId: null, messageId: null });
    acp.trimSettled([line('k1', 'live acp')]);
    expect(acp.live.map((e) => e.key)).toEqual(['k1']);
  });

  it('trimSettled preserves an unanswered tool call while running so runningTool stays accurate', async () => {
    const { chat, play } = await attached({ status: 'running' });
    const toolUse: KeyedEntry = {
      uuid: 'tu-1',
      key: 'tu-1',
      timestampMs: 10,
      role: 'assistant',
      model: null,
      blocks: [{ kind: 'tool_use', name: 'Bash', inputPreview: '{}', id: 'tu-1' }],
    };
    const toolRes: KeyedEntry = {
      uuid: 'tr-1',
      key: 'tr-1',
      timestampMs: 20,
      role: 'user',
      model: null,
      userKind: 'other',
      blocks: [{ kind: 'tool_result', toolUseId: 'tu-1', preview: 'ok', isError: false }],
    };
    play([{ type: 'message', entries: [toolUse], parentToolUseId: null, messageId: 'm1' }]);
    chat.trimSettled([toolUse]);
    expect(runningTool(chat.live)).toBe('Bash');

    // Once the result is on disk, trimming clears it.
    chat.trimSettled([toolUse, toolRes]);
    expect(chat.live).toEqual([]);
  });

  it('replaces existing live entries in place via O(1) key index and updates reactivity', async () => {
    const { chat, play } = await attached();
    const first = line('k1', 'v1');
    const second = line('k2', 'v2');
    const updated = line('k1', 'v1-updated');
    play([{ type: 'message', entries: [first, second], parentToolUseId: null, messageId: null }]);
    const refBefore = chat.live;
    play([{ type: 'message', entries: [updated], parentToolUseId: null, messageId: null }]);
    expect(chat.live).not.toBe(refBefore);
    expect(chat.live.map((e) => [e.key, (e.blocks[0] as { text: string }).text])).toEqual([
      ['k1', 'v1-updated'],
      ['k2', 'v2'],
    ]);
  });

  it('detach stops listening and clears stale timers without calling chatClose', async () => {
    vi.useFakeTimers();
    const { api, chat, play } = await attached();
    play(P02);
    api.chatAnswerImpl = async () => 'stale';
    await chat.answer(chat.pending[0].requestId, { behavior: 'allow' });
    chat.detach();
    expect(api.callsTo('chatClose')).toEqual([]);
    api.emitChat(CH, 99, { type: 'task', task: 42 });
    expect(chat.tasks).toEqual([]);
    vi.advanceTimersByTime(STALE_SHOWN_MS * 2);
    // Timer was cleared, so pending card was not mutated after detach.
    expect(chat.pending).toHaveLength(1);
  });

  it('cancel forwards to chatCancel and attach restores snapshot.requeued', async () => {
    const { api, chat } = await attached({ requeued: ['missed one', 'missed two'] });
    expect(chat.requeued).toEqual(['missed one', 'missed two']);
    await chat.cancel('msg-uuid-1');
    expect(api.callsTo('chatCancel')).toEqual([[CH, 'msg-uuid-1']]);
  });

  it('tracks activeSubagents from tasks and unmatched Agent/Task calls, returning 0 once resolved or closed', async () => {
    const { chat, play } = await attached({ status: 'idle' });
    expect(chat.activeSubagents).toBe(0);

    // Background agent task starts; foreground local_bash task does not count as a subagent.
    play([
      { type: 'task', task: { subtype: 'task_started', task_id: 't1', tool_use_id: 'toolu_a', description: 'Research', task_type: 'local_agent' } },
      { type: 'task', task: { subtype: 'task_started', task_id: 'b1', description: 'Echo', task_type: 'local_bash', is_backgrounded: false } },
    ]);
    expect(chat.activeSubagents).toBe(1);

    // Matching live Agent tool_use with the same tool_use_id is deduplicated; a second Agent call adds 1.
    const agentCall = (id: string, name: 'Agent' | 'Task'): KeyedEntry => ({
      uuid: id,
      key: id,
      timestampMs: 10,
      role: 'assistant',
      model: null,
      blocks: [{ kind: 'tool_use', name, tool: 'agent', inputPreview: '{}', id }],
    });
    play([{ type: 'message', entries: [agentCall('toolu_a', 'Agent'), agentCall('toolu_b', 'Task')], parentToolUseId: null, messageId: 'm1' }]);
    expect(chat.activeSubagents).toBe(2);

    // Resolving toolu_b drops count back to 1.
    play([
      {
        type: 'message',
        entries: [{ uuid: 'r1', key: 'r1', timestampMs: 20, role: 'user', userKind: 'other', model: null, blocks: [{ kind: 'tool_result', toolUseId: 'toolu_b', preview: 'done', isError: false }] }],
        parentToolUseId: null,
        messageId: null,
      },
    ]);
    expect(chat.activeSubagents).toBe(1);

    // Completing task t1 drops count to 0.
    play([{ type: 'task', task: { subtype: 'task_notification', task_id: 't1', status: 'completed', summary: 'Finished' } }]);
    expect(chat.activeSubagents).toBe(0);

    // Closing a channel with an active subagent resets activeSubagents to 0.
    play([{ type: 'task', task: { subtype: 'task_started', task_id: 't2', description: 'Worker', task_type: 'local_agent' } }]);
    expect(chat.activeSubagents).toBe(1);
    play([{ type: 'closed', reason: 'ended' }]);
    expect(chat.activeSubagents).toBe(0);
  });
});
