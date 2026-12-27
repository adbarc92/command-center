import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { buildChildEnv } from '../src/adapter.js';
import { Channel } from '../src/channel.js';
import { makeFake, openCmd, sampleMessages } from './fake.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tick = () => new Promise((r) => setTimeout(r, 10));

function setup(replay: any[] = [], cmd = openCmd()) {
  const events: any[] = [];
  const fake = makeFake(replay);
  const ch = new Channel(cmd, (e) => events.push(e), fake.queryFn);
  ch.start();
  return { events, fake, ch, q: fake.calls[0].query, params: fake.calls[0].params };
}

describe('Channel', () => {
  it('passes the shared options to query()', () => {
    const { params } = setup();
    expect(params.options).toMatchObject({
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      pathToClaudeCodeExecutable: 'C:/claude.exe',
      cwd: 'C:/x', permissionMode: 'auto', sessionId: 's1',
    });
    expect(params.options.resume).toBeUndefined();
    expect(params.options.env).toMatchObject({ A: '1', NoDefaultCurrentDirectoryInExePath: '1' });
    expect(typeof params.options.canUseTool).toBe('function');
  });

  it('uses resume instead of sessionId when resuming', () => {
    const { params } = setup([], openCmd({ resume: true, model: 'm1' }));
    expect(params.options.resume).toBe('s1');
    expect(params.options.sessionId).toBeUndefined();
    expect(params.options.model).toBe('m1');
    expect(params.options.settings).toBeUndefined();
  });

  it('passes settings.disableRemoteControl on keyed chats', () => {
    const { params } = setup([], openCmd({ disableRemoteControl: true }));
    expect(params.options.settings).toEqual({ disableRemoteControl: true });
  });

  it('open with an unknown option still opens', () => {
    const { fake } = setup([], openCmd({ futureOption: 42 }));
    expect(fake.calls).toHaveLength(1);
  });

  it('emits every SDK message as sdk, then closed ended', async () => {
    const msgs = sampleMessages('p01-queue-interrupt.ndjson', 5);
    const { events, q } = setup(msgs);
    await tick();
    expect(events.filter((e) => e.type === 'sdk').map((e) => e.message)).toEqual(msgs);
    expect(events.every((e) => e.channelId === 'c1' || e.type === 'pid')).toBe(true);
    q.end();
    await tick();
    expect(events.at(-1)).toEqual({ type: 'closed', channelId: 'c1', reason: 'ended' });
  });

  it('canUseTool emits permission and waits', async () => {
    const { events, params, ch } = setup();
    let done: any;
    const p = params.options.canUseTool('Bash', { command: 'ls' }, {
      signal: new AbortController().signal, toolUseID: 't1', title: 'Run ls', blockedPath: 'C:/y', suggestions: [{ a: 1 }],
      defaultToNo: true,
    }).then((r: any) => (done = r));
    await tick();
    const ev = events.find((e) => e.type === 'permission');
    expect(ev).toMatchObject({ channelId: 'c1', toolName: 'Bash', input: { command: 'ls' }, toolUseId: 't1',
      title: 'Run ls', blockedPath: 'C:/y', suggestions: [{ a: 1 }], defaultToNo: true });
    expect(done).toBeUndefined();
    const result = { behavior: 'allow', updatedInput: { command: 'ls' } };
    ch.answer(ev.requestId, result as any);
    await p;
    expect(done).toBe(result);
  });

  it('AskUserQuestion becomes a question event', async () => {
    const { events, params, ch } = setup();
    const qs = [{ question: 'Pick', header: 'h', options: [], multiSelect: false }];
    const p = params.options.canUseTool('AskUserQuestion', { questions: qs }, {
      signal: new AbortController().signal, toolUseID: 't2',
    });
    await tick();
    expect(events.some((e) => e.type === 'permission')).toBe(false);
    const ev = events.find((e) => e.type === 'question');
    expect(ev).toMatchObject({ channelId: 'c1', toolUseId: 't2', questions: qs });
    ch.answer(ev.requestId, { behavior: 'allow', updatedInput: {} } as any);
    await p;
  });

  it('abort emits withdrawn, and a later answer is ignored', async () => {
    const { events, params, ch } = setup();
    const ctl = new AbortController();
    const p = params.options.canUseTool('Bash', {}, { signal: ctl.signal, toolUseID: 't3' });
    p.catch(() => {});
    await tick();
    const ev = events.find((e) => e.type === 'permission');
    ctl.abort();
    await tick();
    expect(events.at(-1)).toEqual({ type: 'withdrawn', channelId: 'c1', requestId: ev.requestId });
    const n = events.length;
    expect(ch.answer(ev.requestId, { behavior: 'allow', updatedInput: {} } as any)).toBe(false);
    expect(events.length).toBe(n);
  });

  it('send carries the app uuid', async () => {
    const { ch, q } = setup();
    ch.send('u1', 'hello');
    await tick();
    expect(q.received).toHaveLength(1);
    expect(q.received[0]).toMatchObject({ type: 'user', uuid: 'u1', parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' } });
  });

  it('send sets the priority from the delivery and always the human origin', async () => {
    const { ch, q } = setup();
    ch.send('u1', 'steer', 'steer');
    ch.send('u2', 'queue', 'queue');
    ch.send('u3', 'none');
    await tick();
    expect(q.received.map((m: any) => [m.uuid, m.priority, m.origin])).toEqual([
      ['u1', 'next', { kind: 'human' }],
      ['u2', 'later', { kind: 'human' }],
      ['u3', 'next', { kind: 'human' }],
    ]);
  });

  it('a queued send carries the priority the p12 probe sent for "later"', async () => {
    const sent = readFileSync(path.join(here, '..', 'samples', 'p12-priority.ndjson'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .find((l) => l.dir === 'in' && l.msg.priority === 'later').msg;
    const { ch, q } = setup();
    ch.send(sent.uuid, sent.message.content, 'queue');
    await tick();
    expect(q.received[0]).toMatchObject({ uuid: sent.uuid, priority: sent.priority, message: sent.message });
  });

  it('interrupt reports stillQueued with the cancelled uuids and passes cancelQueued', async () => {
    const msgs = sampleMessages('p01-queue-interrupt.ndjson', 3);
    const { events, ch, q } = setup(msgs);
    q.interruptResult = { still_queued: [], cancelled: ['u3', 'u4'] };
    await ch.interrupt();
    expect(q.interruptArgs).toEqual([{ cancelQueued: true }]);
    expect(events.find((e) => e.type === 'stillQueued')).toEqual({ type: 'stillQueued', channelId: 'c1', uuids: ['u3', 'u4'] });
  });

  it('interrupt with no cancelled field reports empty uuids', async () => {
    const { events, ch, q } = setup();
    q.interruptResult = undefined;
    await ch.interrupt();
    expect(events.find((e) => e.type === 'stillQueued').uuids).toEqual([]);
  });

  it('query returns queryResult', async () => {
    const { events, ch } = setup();
    await ch.runQuery('k1', 'supportedCommands', []);
    expect(events.at(-1)).toEqual({ type: 'queryResult', channelId: 'c1', callId: 'k1', ok: true, value: [{ name: 'clear' }] });
    await ch.runQuery('k2', 'rm -rf', []);
    expect(events.at(-1)).toMatchObject({ type: 'queryResult', callId: 'k2', ok: false });
    expect(typeof events.at(-1).error).toBe('string');
  });

  it('close emits closed requested once', async () => {
    const { events, ch } = setup();
    await ch.close();
    await tick();
    expect(events.filter((e) => e.type === 'closed')).toEqual([{ type: 'closed', channelId: 'c1', reason: 'requested' }]);
  });

  it('an iteration error emits closed error', async () => {
    const events: any[] = [];
    const ch = new Channel(openCmd(), (e) => events.push(e), (() => ({
      async *[Symbol.asyncIterator]() { throw new Error('boom'); },
    })) as any);
    ch.start();
    await tick();
    expect(events.at(-1)).toEqual({ type: 'closed', channelId: 'c1', reason: 'error', error: 'boom' });
  });

  it('reports each claude child pid via spawnClaudeCodeProcess', async () => {
    const { events, params } = setup();
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const child: any = Object.assign(new EventEmitter(), { pid: 4242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const calls: any[] = [];
    const ch2 = new Channel(openCmd(), (e) => events.push(e), makeFake().queryFn, ((...a: any[]) => { calls.push(a); return child; }) as any);
    ch2.start();
    const spawned = (ch2 as any).spawnForSdk({ command: 'node', args: ['cli.js'], cwd: 'C:/x', env: {}, signal: new AbortController().signal });
    expect(spawned.stdin).toBe(child.stdin);
    expect(calls[0][2]).toMatchObject({ windowsHide: true });
    expect(events).toContainEqual({ type: 'pid', channelId: 'c1', pid: 4242 });
    expect(typeof params.options.spawnClaudeCodeProcess).toBe('function');
  });

  it('removeEnv deletes inherited keys case-insensitively on Windows and exact on Unix', () => {
    const base = {
      ANTHROPIC_API_KEY: 'secret-old',
      anthropic_base_url: 'https://old.example',
      CLAUDE_CODE_USE_BEDROCK: '1',
      KEEP: 'yes',
    };
    const winEnv = buildChildEnv(
      base,
      { ANTHROPIC_BASE_URL: 'https://new.example', ANTHROPIC_AUTH_TOKEN: 'tok' },
      ['anthropic_api_key', 'CLAUDE_CODE_USE_BEDROCK'],
      'win32',
    );
    expect(winEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(winEnv.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(winEnv.anthropic_base_url).toBeUndefined();
    expect(winEnv.ANTHROPIC_BASE_URL).toBe('https://new.example');
    expect(winEnv.ANTHROPIC_AUTH_TOKEN).toBe('tok');
    expect(winEnv.KEEP).toBe('yes');
    expect(winEnv.NoDefaultCurrentDirectoryInExePath).toBe('1');

    const unixEnv = buildChildEnv(
      base,
      { ANTHROPIC_AUTH_TOKEN: 'tok' },
      ['ANTHROPIC_API_KEY', 'claude_code_use_bedrock'],
      'linux',
    );
    expect(unixEnv.ANTHROPIC_API_KEY).toBeUndefined();
    // Exact match on Unix: wrong case is not deleted.
    expect(unixEnv.CLAUDE_CODE_USE_BEDROCK).toBe('1');
  });

  it('start removes inherited env vars listed in removeEnv from query options.env', () => {
    const prev = process.env.VANTAGE_TEST_REMOVE_ME;
    process.env.VANTAGE_TEST_REMOVE_ME = 'stale';
    try {
      const { params } = setup([], openCmd({ removeEnv: ['VANTAGE_TEST_REMOVE_ME'] }));
      expect('VANTAGE_TEST_REMOVE_ME' in params.options.env).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.VANTAGE_TEST_REMOVE_ME;
      else process.env.VANTAGE_TEST_REMOVE_ME = prev;
    }
  });

  it('cancel forwards uuid to cancelAsyncMessage and emits stillQueued when cancelled', async () => {
    const { events, ch, q } = setup();
    q.cancelResult = true;
    await ch.cancel('u-cancel');
    expect(q.cancelArgs).toEqual(['u-cancel']);
    expect(events).toContainEqual({ type: 'stillQueued', channelId: 'c1', uuids: ['u-cancel'] });

    // No-op when SDK reports not cancelled (already started).
    const before = events.length;
    for (const no of [false, { cancelled: false }, undefined, null]) {
      q.cancelResult = no;
      await ch.cancel('u-started');
    }
    expect(events.length).toBe(before);

    // An SDK that answers with an object is understood too.
    q.cancelResult = { cancelled: true };
    await ch.cancel('u-object');
    expect(events.at(-1)).toEqual({ type: 'stillQueued', channelId: 'c1', uuids: ['u-object'] });

    // Safe no-op when SDK query object lacks cancelAsyncMessage.
    delete (q as any).cancelAsyncMessage;
    await expect(ch.cancel('u-none')).resolves.toBeUndefined();
  });

  it('setMode tells of the mode the SDK resolved to, when it is not the one asked for', async () => {
    const { events, ch, q } = setup();
    await ch.setMode('plan');
    q.modeResults = [undefined];
    await ch.setMode('acceptEdits');
    expect(events).toEqual([]);

    q.modeResults = [{ mode: 'default' }];
    await ch.setMode('auto');
    expect(events).toEqual([{ type: 'sdk', channelId: 'c1',
      message: { type: 'system', subtype: 'status', status: null, permissionMode: 'default' } }]);
  });

  it('a late answer to an earlier setMode does not replace a later one', async () => {
    const { events, ch, q } = setup();
    let answer!: (r: any) => void;
    q.modeResults = [new Promise((r) => (answer = r)), { mode: 'plan' }];
    const first = ch.setMode('auto');
    await ch.setMode('plan');
    answer({ mode: 'default' });
    await first;
    expect(events).toEqual([]);
  });

  // Claude Code keeps its own queue and starts the next turn within milliseconds of a `result`
  // (samples/p12-priority.ndjson), so what is held back is that turn's first tool.
  describe('when the app saves a checkpoint after each turn', () => {
    const result = { type: 'result', subtype: 'success' };
    /** Asks as the SDK does before a tool runs. True once the tool may. */
    function tool(params: any) {
      const asked = { may: false };
      const { PreToolUse } = params.options.hooks;
      expect(PreToolUse).toHaveLength(1);
      expect(PreToolUse[0].matcher, 'every tool').toBeUndefined();
      void PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse' }, 't1', { signal: new AbortController().signal })
        .then((said: unknown) => {
          expect(said, 'no say in whether the tool is allowed').toEqual({});
          asked.may = true;
        });
      return asked;
    }

    it('lets no tool of the next turn run until the checkpoint is saved', async () => {
      const { params, ch, events } = setup([result], openCmd({ checkpoints: true }));
      await tick();
      expect(events).toContainEqual({ type: 'sdk', channelId: 'c1', message: result });
      const [first, second] = [tool(params), tool(params)];
      await tick();
      expect([first.may, second.may]).toEqual([false, false]);
      ch.checkpointed();
      await tick();
      expect([first.may, second.may]).toEqual([true, true]);

      const later = tool(params);
      await tick();
      expect(later.may).toBe(true);
    });

    it('waits for each turn that ended, since one without tools ends without waiting', async () => {
      const { params, ch } = setup([result, { type: 'assistant' }, result], openCmd({ checkpoints: true }));
      await tick();
      const asked = tool(params);
      ch.checkpointed();
      await tick();
      expect(asked.may).toBe(false);
      ch.checkpointed();
      await tick();
      expect(asked.may).toBe(true);
    });

    it('does not hold up the first turn', async () => {
      const { params } = setup([{ type: 'assistant' }], openCmd({ checkpoints: true }));
      const asked = tool(params);
      await tick();
      expect(asked.may).toBe(true);
    });

    it.each([
      ['a new chat', false, 'assigned'],
      ['a resumed chat', true, 's1'],
    ])('lets no tool of the session after /clear run until its start is saved, in %s', async (_which, resume, first) => {
      const init = (session_id: string) => ({ type: 'system', subtype: 'init', session_id });
      // The first id is the session's own, and every turn names it again: neither is waited for.
      const same = setup([init(first), init(first)], openCmd({ checkpoints: true, resume }));
      await tick();
      const free = tool(same.params);
      await tick();
      expect(free.may).toBe(true);

      const { params, ch } = setup([init(first), init('s2'), init('s2')], openCmd({ checkpoints: true, resume }));
      await tick();
      const asked = tool(params);
      await tick();
      expect(asked.may).toBe(false);
      ch.checkpointed();
      await tick();
      expect(asked.may).toBe(true);
    });

    it('asks nothing of the SDK when the app takes no checkpoints', () => {
      expect('hooks' in setup().params.options).toBe(false);
    });
  });

  describe('lean context', () => {
    let root: string;
    let cwd: string;
    let configDir: string;
    beforeEach(() => {
      root = mkdtempSync(path.join(tmpdir(), 'vantage-lean-'));
      cwd = path.join(root, 'project');
      configDir = path.join(root, 'config');
      mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      mkdirSync(configDir);
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const lean = (over: Record<string, unknown> = {}) =>
      setup([], openCmd({ leanContext: true, cwd, env: { CLAUDE_CONFIG_DIR: configDir }, ...over }));
    const userSettings = (text: string) => writeFileSync(path.join(configDir, 'settings.json'), text);
    const localSettings = (text: string) => writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), text);

    it('opens with six tools, no MCP servers, project settings and no dynamic prompt sections', () => {
      const { params, events } = lean();
      expect(params.options).toMatchObject({
        tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'],
        strictMcpConfig: true,
        settingSources: ['project'],
        systemPrompt: { type: 'preset', preset: 'claude_code', excludeDynamicSections: true },
      });
      expect(params.options.settings).toBeUndefined();
      expect(typeof params.options.canUseTool).toBe('function');
      expect(events).toEqual([]);
    });

    it('any other chat keeps every tool, its MCP servers and the whole prompt', () => {
      const { params } = setup();
      expect('tools' in params.options).toBe(false);
      expect('strictMcpConfig' in params.options).toBe(false);
      expect(params.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
    });

    it('keeps the deny rules of the settings it does not load, and nothing else of them', () => {
      userSettings('\uFEFF' + JSON.stringify({
        permissions: { deny: ['Read(~/.ssh/**)', 'Bash(rm *)'], allow: ['Bash(ls)'] }, enabledPlugins: { a: true },
      }));
      localSettings(JSON.stringify({ permissions: { deny: ['Bash(rm *)', 'Bash(git push *)'] } }));
      const { params, events } = lean({ disableRemoteControl: true });
      expect(params.options.settings).toEqual({
        disableRemoteControl: true,
        permissions: { deny: ['Read(~/.ssh/**)', 'Bash(rm *)', 'Bash(git push *)'] },
      });
      expect(events).toEqual([]);
    });

    it('reads a relative config directory from the folder of the chat', () => {
      userSettings(JSON.stringify({ permissions: { deny: ['Bash(rm *)'] } }));
      const { params, events } = lean({ env: { CLAUDE_CONFIG_DIR: path.join('..', 'config') } });
      expect(params.options.settings).toEqual({ permissions: { deny: ['Bash(rm *)'] } });
      expect(events).toEqual([]);
    });

    it('says so when a settings file cannot be read, and still applies the other', () => {
      userSettings('{ not json');
      localSettings(JSON.stringify({ permissions: { deny: ['Bash(rm *)'] } }));
      const { params, events } = lean();
      expect(params.options.settings).toEqual({ permissions: { deny: ['Bash(rm *)'] } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'error', channelId: 'c1' });
      expect(events[0].message).toContain(path.join(configDir, 'settings.json'));
    });
  });
});
