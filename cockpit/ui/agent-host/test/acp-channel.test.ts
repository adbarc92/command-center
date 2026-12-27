import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it, expect } from 'vitest';
import { AcpChannel, fromAcpMode, toAcpMode } from '../src/acp-channel.js';
import { main } from '../src/main.js';
import type { HostEvent, OpenCommand } from '../src/protocol.js';
import { makeFake, openCmd } from './fake.js';

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function makeFakeAcpChild(handlers: Record<string, (params: any, push: (o: unknown) => void, id: number) => any> = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child: any = Object.assign(new EventEmitter(), {
    pid: 7777,
    stdin,
    stdout,
    stderr,
    killed: false,
    kill() {
      this.killed = true;
      this.emit('exit', 0, null);
    },
  });

  const received: any[] = [];
  const push = (obj: unknown) => stdout.write(JSON.stringify(obj) + '\n');

  let buf = '';
  stdin.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      if (msg.method && msg.id !== undefined) {
        const custom = handlers[msg.method];
        if (custom) {
          const res = custom(msg.params, push, msg.id);
          if (res !== undefined) push({ jsonrpc: '2.0', id: msg.id, result: res });
          continue;
        }
        if (msg.method === 'initialize') {
          push({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
          push({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: msg.params?.sessionId ?? 'acp-real-session-1',
              models: {
                currentModelId: 'gemini-4-neon-high',
                availableModels: [
                  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                  { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
                ],
              },
              modes: { currentModeId: 'default', availableModes: [] },
            },
          });
        } else {
          push({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }
    }
  });

  return { child, received, push };
}

function acpOpenCmd(overrides: Partial<OpenCommand> = {}): OpenCommand {
  return {
    type: 'open',
    channelId: 'acp-1',
    sessionId: 'temp-1',
    resume: false,
    cwd: 'C:/repo',
    permissionMode: 'auto',
    claudePath: 'C:/tools/agy.exe',
    env: {},
    adapter: 'acp',
    args: ['acp', '--stdio'],
    ...overrides,
  };
}

describe('AcpChannel', () => {
  it('maps permission modes cleanly both ways', () => {
    expect(toAcpMode('acceptEdits')).toBe('accept-edits');
    expect(toAcpMode('auto')).toBe('auto');
    expect(fromAcpMode('accept-edits')).toBe('acceptEdits');
    expect(fromAcpMode('plan')).toBe('plan');
  });

  it('boots, applies mode & model, emits pid and init, and answers queries', async () => {
    const fake = makeFakeAcpChild();
    const events: HostEvent[] = [];
    const ch = new AcpChannel(
      acpOpenCmd({ model: 'gemini-4-neon-xhigh', permissionMode: 'acceptEdits' }),
      (e) => events.push(e),
      (() => fake.child) as any,
    );
    ch.start();
    await tick();

    expect(events).toContainEqual({ type: 'pid', channelId: 'acp-1', pid: 7777 });
    expect(fake.received.map((m) => m.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_model',
    ]);
    expect(fake.received[2].params).toEqual({ sessionId: 'acp-real-session-1', modeId: 'accept-edits' });
    expect(fake.received[3].params).toEqual({ sessionId: 'acp-real-session-1', modelId: 'gemini-4-neon-xhigh' });

    const init = events.find((e) => e.type === 'sdk' && (e.message as any).subtype === 'init');
    expect(init).toMatchObject({
      type: 'sdk',
      channelId: 'acp-1',
      message: { type: 'system', subtype: 'init', session_id: 'acp-real-session-1', permissionMode: 'acceptEdits' },
    });

    await ch.runQuery('q1', 'supportedModels', []);
    expect(events.at(-1)).toEqual({
      type: 'queryResult',
      channelId: 'acp-1',
      callId: 'q1',
      ok: true,
      value: [
        { value: 'gemini-4-neon-high', resolvedModel: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: '' },
        { value: 'gemini-4-neon-xhigh', resolvedModel: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', description: '' },
      ],
    });

    await ch.close();
  });

  it('streams chunks, tool calls, tool results, permissions, and usage', async () => {
    let resolvePrompt: (() => void) | null = null;
    const fake = makeFakeAcpChild({
      'session/prompt': (_params, push, id) => {
        push({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-real-session-1',
            update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'echo ok' }, status: 'in_progress' },
          },
        });
        push({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-real-session-1',
            toolCall: { toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'echo ok' }, title: 'echo ok' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
        resolvePrompt = () => {
          push({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-real-session-1',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_1',
                name: 'run_command',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
              },
            },
          });
          push({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'acp-real-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } },
          });
          push({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'acp-real-session-1', update: { sessionUpdate: 'usage_update', used: 12000, size: 1048576 } },
          });
          push({
            jsonrpc: '2.0',
            id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 10000, outputTokens: 200, cachedReadTokens: 1800, totalTokens: 12000 } },
          });
        };
        return undefined;
      },
    });

    const events: HostEvent[] = [];
    const ch = new AcpChannel(acpOpenCmd(), (e) => events.push(e), (() => fake.child) as any);
    ch.start();
    ch.send('u1', 'Run echo ok');
    await tick();

    const perm = events.find((e) => e.type === 'permission') as any;
    expect(perm).toMatchObject({ channelId: 'acp-1', toolName: 'run_command', toolUseId: 'call_1', title: 'echo ok' });
    expect(ch.answer(perm.requestId, { behavior: 'allow', updatedInput: {} })).toBe(true);
    await tick();
    expect(fake.received.find((m) => m.id === 'perm-1')).toEqual({
      jsonrpc: '2.0',
      id: 'perm-1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });

    resolvePrompt!();
    await tick();

    const sdks = events.filter((e) => e.type === 'sdk').map((e) => (e as any).message);
    expect(sdks.some((m) => m.type === 'stream_event' && m.event?.delta?.text === 'Done!')).toBe(true);
    expect(sdks.some((m) => m.type === 'assistant' && m.message?.content?.[0]?.type === 'tool_use')).toBe(true);
    expect(sdks.some((m) => m.type === 'user' && m.message?.content?.[0]?.type === 'tool_result' && m.message?.content?.[0]?.content === 'ok')).toBe(true);
    expect(sdks.some((m) => m.type === 'assistant' && m.message?.content?.[0]?.text === 'Done!' && m.message?.stop_reason === 'end_turn')).toBe(true);
    const result = sdks.find((m) => m.type === 'result');
    expect(result).toMatchObject({ is_error: false, user_message_uuids: ['u1'] });

    await ch.runQuery('q-ctx', 'getContextUsage', []);
    expect(events.at(-1)).toMatchObject({ type: 'queryResult', ok: true, value: { totalTokens: 12000, maxTokens: 1048576 } });
    await ch.close();
  });

  it('interrupt cancels queued messages and sends session/cancel', async () => {
    const fake = makeFakeAcpChild({
      'session/prompt': () => undefined, // hangs until cancelled
    });
    const events: HostEvent[] = [];
    const ch = new AcpChannel(acpOpenCmd(), (e) => events.push(e), (() => fake.child) as any);
    ch.start();
    ch.send('u1', 'first');
    await tick();
    ch.send('u2', 'second', 'queue');
    await tick();
    await ch.interrupt();
    await tick();

    expect(events).toContainEqual({ type: 'stillQueued', channelId: 'acp-1', uuids: ['u2'] });
    expect(fake.received.some((m) => m.method === 'session/cancel')).toBe(true);
    await ch.close();
  });

  it('cancel removes only the targeted queued message and emits lifecycle + stillQueued', async () => {
    const fake = makeFakeAcpChild({
      'session/prompt': () => undefined, // keeps u1 active
    });
    const events: HostEvent[] = [];
    const ch = new AcpChannel(acpOpenCmd(), (e) => events.push(e), (() => fake.child) as any);
    ch.start();
    ch.send('u1', 'first');
    await tick();
    ch.send('u2', 'second', 'queue');
    ch.send('u3', 'third', 'queue');
    await tick();

    await ch.cancel('u2');
    expect(events).toContainEqual({
      type: 'sdk',
      channelId: 'acp-1',
      message: { type: 'command_lifecycle', command_uuid: 'u2', state: 'cancelled' },
    });
    expect(events).toContainEqual({ type: 'stillQueued', channelId: 'acp-1', uuids: ['u2'] });

    // Cancelling the active prompt or unknown uuid is a no-op; u3 remains queued for interrupt.
    const countBefore = events.length;
    await ch.cancel('u1');
    await ch.cancel('does-not-exist');
    expect(events.length).toBe(countBefore);

    await ch.interrupt();
    expect(events).toContainEqual({ type: 'stillQueued', channelId: 'acp-1', uuids: ['u3'] });
    await ch.close();
  });

  describe('when the app saves a checkpoint after each turn', () => {
    /** A chat whose turns end when the test says so. */
    function chat(over: Partial<OpenCommand> = { checkpoints: true }, handlers: Parameters<typeof makeFakeAcpChild>[0] = {}) {
      const running: Array<(outcome: { result: unknown } | { error: unknown }) => void> = [];
      const fake = makeFakeAcpChild({
        'session/prompt': (_params, push, id) => {
          running.push((outcome) => push({ jsonrpc: '2.0', id, ...outcome }));
          return undefined;
        },
        ...handlers,
      });
      const events: HostEvent[] = [];
      const ch = new AcpChannel(acpOpenCmd(over), (e) => events.push(e), (() => fake.child) as any);
      ch.start();
      const messages = () => events.filter((e) => e.type === 'sdk').map((e) => (e as any).message);
      return {
        ch,
        events,
        /** The prompts the agent was given. */
        prompts: () => fake.received.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text),
        results: () => messages().filter((m) => m.type === 'result').length,
        states: (uuid: string) => messages().filter((m) => m.command_uuid === uuid).map((m) => m.state),
        endTurn: async (outcome: { result: unknown } | { error: unknown } = { result: { stopReason: 'end_turn' } }) => {
          running.shift()!(outcome);
          await tick();
        },
      };
    }

    it('starts a queued prompt only once the checkpoint of the turn before it is saved', async () => {
      const c = chat();
      c.ch.send('u1', 'first');
      c.ch.send('u2', 'second', 'queue');
      c.ch.send('u3', 'third', 'queue');
      await tick();
      expect(c.prompts()).toEqual(['first']);

      await c.endTurn();
      expect(c.results()).toBe(1);
      expect(c.prompts()).toEqual(['first']);
      expect(c.states('u2')).toEqual(['queued']);

      c.ch.checkpointed();
      await tick();
      expect(c.prompts()).toEqual(['first', 'second']);
      expect(c.states('u2')).toEqual(['queued', 'started']);

      // Each turn waits for the one before it, not only the first.
      await c.endTurn();
      expect(c.prompts()).toEqual(['first', 'second']);
      c.ch.checkpointed();
      await tick();
      expect(c.prompts()).toEqual(['first', 'second', 'third']);
      await c.ch.close();
    });

    it.each([
      ['was interrupted', { result: { stopReason: 'cancelled' } }],
      ['failed', { error: { code: -32000, message: 'boom' } }],
    ])('waits after a turn that %s, which may have changed files too', async (_how, outcome) => {
      const c = chat();
      c.ch.send('u1', 'first');
      c.ch.send('u2', 'second', 'queue');
      await tick();
      await c.endTurn(outcome);
      expect(c.results()).toBe(1);
      expect(c.prompts()).toEqual(['first']);
      c.ch.checkpointed();
      await tick();
      expect(c.prompts()).toEqual(['first', 'second']);
      await c.ch.close();
    });

    it('says that a prompt sent meanwhile is queued, and can take it back', async () => {
      const c = chat();
      c.ch.send('u1', 'first');
      await tick();
      await c.endTurn();
      c.ch.send('u2', 'taken back');
      expect(c.states('u2')).toEqual(['queued']);
      await c.ch.cancel('u2');
      expect(c.events).toContainEqual({ type: 'stillQueued', channelId: 'acp-1', uuids: ['u2'] });
      c.ch.send('u3', 'stopped');
      await c.ch.interrupt();
      expect(c.events).toContainEqual({ type: 'stillQueued', channelId: 'acp-1', uuids: ['u3'] });

      c.ch.checkpointed();
      await tick();
      expect(c.prompts()).toEqual(['first']);
      // Nothing is waited for now, so the next one starts at once.
      c.ch.send('u4', 'next');
      await tick();
      expect(c.prompts()).toEqual(['first', 'next']);
      expect(c.states('u4')).toEqual(['started']);
      await c.ch.close();
    });

    it('waits for the start of a session that was resumed as another one', async () => {
      const c = chat({ checkpoints: true, resume: true }, { 'session/resume': () => ({ sessionId: 'other' }) });
      c.ch.send('u1', 'first');
      await tick();
      expect(c.prompts()).toEqual([]);
      c.ch.checkpointed();
      await tick();
      expect(c.prompts()).toEqual(['first']);
      await c.ch.close();
    });

    it('waits for nothing when the app takes no checkpoints', async () => {
      const c = chat({});
      c.ch.send('u1', 'first');
      c.ch.send('u2', 'second', 'queue');
      await tick();
      await c.endTurn();
      expect(c.prompts()).toEqual(['first', 'second']);
      await c.ch.close();
    });
  });

  it('start removes inherited env vars listed in removeEnv when spawning ACP child', async () => {
    const prev = process.env.VANTAGE_ACP_REMOVE_ME;
    process.env.VANTAGE_ACP_REMOVE_ME = 'stale';
    try {
      const fake = makeFakeAcpChild();
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const ch = new AcpChannel(
        acpOpenCmd({ removeEnv: ['VANTAGE_ACP_REMOVE_ME'] }),
        () => {},
        ((_cmd: string, _args: string[], opts: any) => {
          capturedEnv = opts.env;
          return fake.child;
        }) as any,
      );
      ch.start();
      await tick();
      expect(capturedEnv).toBeDefined();
      expect('VANTAGE_ACP_REMOVE_ME' in (capturedEnv ?? {})).toBe(false);
      await ch.close();
    } finally {
      if (prev === undefined) delete process.env.VANTAGE_ACP_REMOVE_ME;
      else process.env.VANTAGE_ACP_REMOVE_ME = prev;
    }
  });

  it('runs a Claude channel and an ACP Neon channel simultaneously in main()', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: any[] = [];
    let buf = '';
    stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    });
    const fakeClaude = makeFake();
    const fakeAcp = makeFakeAcpChild({
      'session/prompt': (_p, push, id) => {
        push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-real-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from neon' } } } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
      },
    });
    const done = main({
      stdin,
      stdout,
      queryFn: fakeClaude.queryFn,
      spawnFn: (() => fakeAcp.child) as any,
      versions: async () => ({ sdkVersion: '1.0.0', claudeVersion: '2.0.0' }),
    });

    const send = (o: unknown) => stdin.write(JSON.stringify(o) + '\n');
    send({ type: 'go' });
    send(openCmd({ channelId: 'claude-1' }));
    send(acpOpenCmd({ channelId: 'neon-1', model: 'gemini-4-neon-high' }));
    send({ type: 'send', channelId: 'claude-1', uuid: 'u-c', text: 'hi claude' });
    send({ type: 'send', channelId: 'neon-1', uuid: 'u-n', text: 'hi neon' });
    await tick(60);

    expect(fakeClaude.calls).toHaveLength(1);
    expect(fakeClaude.calls[0].query.received[0]).toMatchObject({ uuid: 'u-c' });
    expect(lines.some((l) => l.channelId === 'neon-1' && l.type === 'sdk' && l.message?.type === 'assistant' && l.message?.message?.content?.[0]?.text === 'from neon')).toBe(true);

    stdin.end();
    await done;
  });
});
