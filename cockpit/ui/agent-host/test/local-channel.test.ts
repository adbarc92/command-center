import { randomUUID } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalChannel, localEndpoint, systemPrompt } from '../src/local-channel.js';
import { DenyRules, destructiveCommandReason, findShell, globSource, tailOutput } from '../src/local-tools.js';
import { main } from '../src/main.js';
import type { HostEvent, OpenCommand } from '../src/protocol.js';
import { BRIEF_BYTES, compileBrief, scrubLocalPaths } from '../src/repo-brief.js';

type Reply = (res: ServerResponse) => void;

let root: string;
let cwd: string;
let config: string;
let server: Server;
let port: number;
let replies: Reply[];
let requests: any[];
let channels: LocalChannel[];

const chunk = (delta: unknown, finish: string | null = null) => ({ model: 'qwen-test', choices: [{ index: 0, delta, finish_reason: finish }] });
const write = (res: ServerResponse, ...data: unknown[]) => { for (const d of data) res.write(`data: ${JSON.stringify(d)}\n\n`); };
const usage = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 80 } } };
const finish = (res: ServerResponse) => { write(res, usage); res.end('data: [DONE]\n\n'); };

const say = (...parts: string[]): Reply => (res) => {
  write(res, ...parts.map((content) => chunk({ content })), chunk({}, 'stop'));
  finish(res);
};
const call = (...calls: [string, unknown][]): Reply => (res) => {
  calls.forEach(([name, args], index) => {
    const json = typeof args === 'string' ? args : JSON.stringify(args);
    const half = Math.floor(json.length / 2);
    write(res, chunk({ tool_calls: [{ index, id: `c${requests.length}_${index}`, type: 'function', function: { name, arguments: json.slice(0, half) } }] }),
      chunk({ tool_calls: [{ index, function: { arguments: json.slice(half) } }] }));
  });
  write(res, chunk({}, 'tool_calls'));
  finish(res);
};

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'local-channel-')));
  cwd = path.join(root, 'project');
  config = path.join(root, 'config');
  mkdirSync(cwd);
  mkdirSync(config);
  replies = [];
  requests = [];
  channels = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      const reply = replies.shift();
      if (!reply) { res.writeHead(500); res.end('no reply scripted'); return; }
      reply(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await Promise.all(channels.map((c) => c.close()));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const command = (over: Partial<OpenCommand> = {}): OpenCommand => ({
  type: 'open', channelId: 'ch', sessionId: 'sess', resume: false, cwd, permissionMode: 'default', claudePath: '',
  adapter: 'local-native', model: 'qwen', ...over,
  env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CONFIG_DIR: config, ...over.env },
});

function open(over: Partial<OpenCommand> = {}, onEvent?: (e: HostEvent, ch: LocalChannel) => void) {
  const events: HostEvent[] = [];
  const ch: LocalChannel = new LocalChannel(command(over), (e) => { events.push(e); onEvent?.(e, ch); });
  channels.push(ch);
  ch.start();
  const of = (type: HostEvent['type']): any[] => events.filter((e) => e.type === type);
  const sdk = (type: string): any[] => of('sdk').map((e) => e.message).filter((m) => m.type === type);
  const results = async (n = 1) => {
    await vi.waitFor(() => expect(sdk('result').length).toBeGreaterThanOrEqual(n), { timeout: 4000, interval: 10 });
    return sdk('result');
  };
  const permission = async () => {
    await vi.waitFor(() => expect(of('permission').length).toBeGreaterThan(0), { timeout: 4000, interval: 10 });
    return of('permission')[0] as Extract<HostEvent, { type: 'permission' }>;
  };
  return { ch, events, sdk, results, permission, of };
}

/** Run one tool call through a whole turn and return its result as the model sees it. */
async function runTool(name: string, args: unknown, opts: { over?: Partial<OpenCommand>; answer?: 'allow' | 'deny' } = {}) {
  replies.push(call([name, args]), say('done'));
  const t = open(opts.over, (e, ch) => {
    if (e.type !== 'permission' || !opts.answer) return;
    ch.answer(e.requestId, opts.answer === 'allow' ? { behavior: 'allow', updatedInput: e.input as any } : { behavior: 'deny', message: 'no thanks' });
  });
  t.ch.send('u1', 'go');
  const [result] = await t.results();
  const content: string = requests.at(-1).body.messages.filter((m: any) => m.role === 'tool').at(-1).content;
  return { ...t, result, content, asked: t.of('permission') };
}

describe('base URL', () => {
  it.each([
    [{}, 'http://127.0.0.1:1234/v1/chat/completions'],
    [{ LOCAL_BASE_URL: 'http://localhost:8080/' }, 'http://localhost:8080/v1/chat/completions'],
    [{ ANTHROPIC_BASE_URL: 'http://[::1]:99/v1', LOCAL_BASE_URL: 'http://evil.example' }, 'http://[::1]:99/v1/chat/completions'],
  ])('accepts %j', (env, url) => { expect(localEndpoint(env as any)).toBe(url); });

  const refused = async (url: string) => {
    const t = open({ env: { ANTHROPIC_BASE_URL: url } });
    expect(t.events.map((e) => e.type)).toEqual(['error', 'closed']);
    expect(t.of('closed')[0].reason).toBe('error');
    t.ch.send('u1', 'hi');
    await new Promise((r) => setTimeout(r, 20));
    expect(requests).toHaveLength(0);
    return JSON.stringify(t.events);
  };

  it.each([
    'http://example.com', 'http://192.168.1.4:1234', 'http://0.0.0.0:1234', 'http://127.0.0.1.evil.com', 'http://localhost.evil.com',
    'http://169.254.169.254', 'http://user@localhost', 'file:///etc/passwd', 'ftp://127.0.0.1', 'nonsense',
    'http://127.0.0.1@evil.com', 'http://[::ffff:8.8.8.8]',
  ])('refuses %s and closes', async (url) => { await refused(url); });

  it('refuses credentials, without repeating them', async () => {
    const url = new URL(`http://127.0.0.1:${port}`);
    url.username = randomUUID();
    url.password = randomUUID();
    const told = await refused(url.href);
    expect(told).toContain('must not hold credentials');
    expect(told).not.toContain(url.password);
    expect(told).not.toContain(url.username);
  });

  it('does not follow a redirect', async () => {
    replies.push((res) => { res.writeHead(307, { location: `http://127.0.0.1:${port}/elsewhere` }); res.end(); });
    const t = open();
    t.ch.send('u1', 'hi');
    const [r] = await t.results();
    expect(r).toMatchObject({ is_error: true, terminal_reason: 'model_error' });
    expect(requests).toHaveLength(1);
  });
});

describe('streaming', () => {
  it('streams deltas, then the message and the result with its usage', async () => {
    replies.push((res) => { write(res, chunk({ reasoning_content: 'hmm' })); say('Hel', 'lo ', 'wörld')(res); });
    const t = open();
    t.ch.send('u1', 'hi');
    const [r] = await t.results();
    const deltas = t.sdk('stream_event').map((m) => m.event).filter((e) => e.type === 'content_block_delta').map((e) => e.delta);
    expect(deltas[0]).toEqual({ type: 'thinking_delta', thinking: 'hmm' });
    expect(deltas.slice(1).map((d) => d.text)).toEqual(['Hel', 'lo ', 'wörld']);
    expect(t.sdk('assistant')[0].message.content.at(-1)).toEqual({ type: 'text', text: 'Hello wörld' });
    expect(r).toMatchObject({
      subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'Hello wörld', session_id: 'sess',
      usage: { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 7 },
    });
    expect(requests[0].url).toBe('/v1/chat/completions');
    expect(requests[0].body).toMatchObject({ model: 'qwen', stream: true, stream_options: { include_usage: true } });
    expect(requests[0].body.tools.map((x: any) => x.function.name)).toEqual(['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep']);
  });

  it('starts once, and sends the same prefix on every turn', async () => {
    writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Use tabs.' + 'é'.repeat(4096));
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'not this one');
    writeFileSync(path.join(config, 'CLAUDE.md'), 'private prose');
    replies.push(say('one'), say('two'));
    const t = open();
    t.ch.send('u1', 'a');
    await t.results();
    writeFileSync(path.join(cwd, 'CLAUDE.md'), 'changed');
    await t.ch.setModel('other');
    t.ch.send('u2', 'b');
    await t.results(2);
    expect(t.sdk('system').filter((m) => m.subtype === 'init')).toHaveLength(1);
    const [a, b] = requests.map((r) => r.body);
    expect(b.model).toBe('other');
    expect(JSON.stringify(b.messages).startsWith(JSON.stringify(a.messages).slice(0, -1))).toBe(true);
    expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
    const system: string = a.messages[0].content;
    expect(system).toContain('Use tabs.');
    expect(system).not.toMatch(/not this one|private prose|\uFFFD/);
    const base = systemPrompt(cwd, { name: 'bash', file: '', args: () => [] });
    expect(Buffer.byteLength(system)).toBeLessThanOrEqual(Buffer.byteLength(base) + 4096 + 300);
    // About four characters to a token.
    expect(base.length / 4).toBeGreaterThan(600);
    expect(base.length / 4).toBeLessThan(1050);
  });

  it.each<[string, Reply, RegExp]>([
    ['an error status', (res) => { res.writeHead(400); res.end('context too long'); }, /400: context too long/],
    ['an error event', (res) => { write(res, { error: { message: 'model crashed' } }); res.end(); }, /model crashed/],
    ['a stream cut off in a call', (res) => { write(res, chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'Write', arguments: '{"path":"a","content":""}' } }] })); res.end(); }, /ended its answer early/],
  ])('reports %s and goes on with the next turn', async (_name, reply, message) => {
    replies.push(reply, say('fine'));
    const t = open({ permissionMode: 'acceptEdits' });
    t.ch.send('u1', 'a');
    t.ch.send('u2', 'b');
    const [bad, good] = await t.results(2);
    expect(bad).toMatchObject({ is_error: true, terminal_reason: 'model_error' });
    expect(bad.errors[0]).toMatch(message);
    expect(good.terminal_reason).toBe('completed');
    expect(existsSync(path.join(cwd, 'a'))).toBe(false);
  });

  it.each([400, 500])('takes back a message that got no answer but status %i', async (status) => {
    replies.push((res) => { res.writeHead(status); res.end('no'); }, say('fine'));
    const t = open();
    t.ch.send('u1', 'a');
    expect((await t.results())[0].terminal_reason).toBe('model_error');
    t.ch.send('u2', 'b');
    await t.results(2);
    expect(requests[1].body.messages.map((m: any) => m.role)).toEqual(['system', 'user']);
    expect(requests[1].body.messages[1].content).toBe('b');
  });

  it('keeps the calls that ran before an error, but not the steering message after them', async () => {
    replies.push(call(['Write', { path: 'a', content: 'x' }]), (res) => { res.writeHead(500); res.end('no'); }, say('fine'));
    const t = open();
    t.ch.send('u1', 'a');
    const p = await t.permission();
    t.ch.send('u2', 'steer', 'steer');
    t.ch.answer(p.requestId, { behavior: 'allow' });
    expect((await t.results())[0].terminal_reason).toBe('model_error');
    expect(requests[1].body.messages.at(-1)).toEqual({ role: 'user', content: 'steer' });
    t.ch.send('u3', 'b');
    await t.results(2);
    expect(requests[2].body.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(requests[2].body.messages.at(-1).content).toBe('b');
  });

  it.each([
    ['a short', 'overloaded', 'overloaded'],
    ['a long', 'x'.repeat(10_000), 'x'.repeat(1000)],
  ])('does not wait for the end of %s error body', async (_name, body, told) => {
    let gone = false;
    // The server never ends its answer.
    replies.push((res) => { res.on('close', () => { gone = true; }); res.writeHead(503); res.write(body); }, say('fine'));
    const t = open();
    t.ch.send('u1', 'a');
    const [bad] = await t.results();
    expect(bad.errors).toEqual([`the local model server answered 503: ${told}`]);
    await vi.waitFor(() => expect(gone).toBe(true));
    t.ch.send('u2', 'b');
    expect((await t.results(2))[1].terminal_reason).toBe('completed');
  });

  it.each(['\n', '\r\n'])('joins the data lines of one event (line end %j)', async (nl) => {
    replies.push((res) => {
      const json = JSON.stringify(chunk({ content: 'joined' }));
      const cut = json.indexOf('[');
      res.write(`: comment${nl}event: message${nl}data: ${json.slice(0, cut)}${nl}`);
      // The rest arrives on its own, and in the middle of a line end.
      setTimeout(() => res.write(`data: ${json.slice(cut)}${nl.slice(0, -1)}`), 20);
      setTimeout(() => {
        res.write(`\n${nl}data: ${JSON.stringify(chunk({}, 'stop'))}${nl}${nl}`);
        // No blank line after the last event.
        res.end('data: [DONE]');
      }, 40);
    });
    const t = open();
    t.ch.send('u1', 'hi');
    expect((await t.results())[0]).toMatchObject({ terminal_reason: 'completed', result: 'joined' });
  });

  it.each<[string, string, RegExp]>([
    ['malformed JSON', '{"choices": nope}', /JSON/],
    ['an error event', '{"error":{"message":"model crashed"}}', /model crashed/],
  ])('closes the connection after %s', async (_name, data, message) => {
    let gone = false;
    // The server never ends its answer.
    replies.push((res) => { res.on('close', () => { gone = true; }); res.write(`data: ${data}\n\n`); }, say('fine'));
    const t = open();
    t.ch.send('u1', 'a');
    const [bad] = await t.results();
    expect(bad).toMatchObject({ is_error: true, terminal_reason: 'model_error' });
    expect(bad.errors[0]).toMatch(message);
    await vi.waitFor(() => expect(gone).toBe(true));
    t.ch.send('u2', 'b');
    expect((await t.results(2))[1].terminal_reason).toBe('completed');
  });

  it('runs no call of an answer that reached the token limit', async () => {
    writeFileSync(path.join(cwd, 'a.txt'), 'before');
    replies.push((res) => {
      write(res, chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'Write', arguments: '{"path":"a.txt","content":"half"}' } }] }), chunk({}, 'length'));
      finish(res);
    }, say('fine'));
    const t = open({ permissionMode: 'acceptEdits' });
    t.ch.send('u1', 'a');
    const [r] = await t.results();
    expect(r).toMatchObject({ is_error: true, terminal_reason: 'model_error', stop_reason: 'max_tokens' });
    expect(r.errors[0]).toMatch(/token limit/);
    expect(readFileSync(path.join(cwd, 'a.txt'), 'utf8')).toBe('before');
    expect(t.sdk('user')).toHaveLength(0);
    expect(requests).toHaveLength(1);
    t.ch.send('u2', 'b');
    await t.results(2);
    // No open call is left in the history.
    expect(requests[1].body.messages.slice(1)).toEqual([
      { role: 'user', content: 'a' }, { role: 'assistant', content: '[cut off at the token limit]' }, { role: 'user', content: 'b' },
    ]);
  });

  it('is reached through main', async () => {
    replies.push(say('hello'));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = '';
    stdout.on('data', (d) => { out += d; });
    const running = main({ stdin, stdout, versions: async () => ({ sdkVersion: 'x', claudeVersion: null }) });
    for (const c of [{ type: 'go' }, command(), { type: 'send', channelId: 'ch', uuid: 'u', text: 'hi' }]) stdin.write(JSON.stringify(c) + '\n');
    await vi.waitFor(() => expect(out).toContain('"terminal_reason":"completed"'));
    stdin.write(JSON.stringify({ type: 'setMode', channelId: 'ch', mode: 'auto' }) + '\n');
    await vi.waitFor(() => expect(out).toMatch(/"type":"error".*auto mode/));
    stdin.end();
    await running;
    expect(out).toContain('"reason":"requested"');
  });
});

describe('project brief', () => {
  const file = (name: string, text: string) => {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), text);
  };
  const base = () => systemPrompt(cwd, findShell(process.env));
  /** What a chat that starts now adds to the system prompt. */
  const brief = async () => {
    replies.push(say('ok'));
    const t = open();
    t.ch.send('u1', 'a');
    await t.results();
    const system: string = requests.at(-1).body.messages[0].content;
    expect(system.startsWith(base())).toBe(true);
    return { text: system.slice(base().length), errors: t.of('error').map((e) => e.message as string) };
  };
  const node = (id: string, over: object = {}) => ({ id, title: `Title of ${id}`, kind: 'task', status: 'todo', deps: [], ...over });
  const graph = (...nodes: object[]) => file('docs/work-graph.json', JSON.stringify({ nodes }));

  it('holds the rules, the state and the work that can start', async () => {
    file('CLAUDE.md', '\uFEFF# Rules\r\n<!-- a note -->\r\nUse tabs. See C:\\Users\\someone\\notes.md and /home/someone/x.\r\n');
    file('docs/STATUS.md', '# Status\n\nold\n\n## State summary\n\n- **Focus:** the brief\n```\n## not a heading\n```\n### Next\nship\n\n## Session log\n\nsecret log\n');
    graph(
      node('done', { status: 'done' }), node('gone', { status: 'dropped' }),
      node('later', { deps: [{ on: 'ready', hard: true }] }), node('lost', { deps: [{ on: 'nowhere' }] }),
      node('ready', { deps: [{ on: 'done' }, { on: 'gone' }, { on: 'later', hard: false }], done_when: 'E:\\work\\x is there' }),
      node('gate', { kind: 'gate' }), node('now', { status: 'doing' }),
    );
    const { text, errors } = await brief();
    expect(errors).toEqual([]);
    expect(text).toContain('## Rules (CLAUDE.md)\n# Rules\n\nUse tabs. See <LOCAL_PATH> and <LOCAL_PATH>.\n');
    expect(text).toContain('## State summary (docs/STATUS.md)\n- **Focus:** the brief\n```\n## not a heading\n```\n### Next\nship\n');
    expect(text.split('## Unblocked work (docs/work-graph.json)\n')[1].split('\n')).toEqual([
      '- now (doing) Title of now',
      '- ready (todo) Title of ready | Done when: <LOCAL_PATH> is there',
      '- gate (todo, gate) Title of gate',
    ]);
    expect(text).not.toMatch(/someone|a note|secret log|\uFEFF|\r/);
  });

  it('is at most 4096 bytes, shows eight nodes, and keeps its start when the work changes', async () => {
    file('CLAUDE.md', 'é rule é\n'.repeat(2000));
    file('docs/STATUS.md', `## State summary\n${`- ${'state é '.repeat(200)}\n`.repeat(50)}`);
    const many = Array.from({ length: 12 }, (_, i) => node(`N${String(i).padStart(2, '0')}`, { title: 'long title '.repeat(30), done_when: 'x'.repeat(900) }));
    graph(...many);
    const { text: one } = await brief();
    expect(Buffer.byteLength(one.trimStart())).toBeLessThanOrEqual(4096);
    expect(one).not.toContain('\uFFFD');
    expect(one.match(/^- N\d\d /gm)).toEqual(['- N00 ', '- N01 ', '- N02 ', '- N03 ', '- N04 ', '- N05 ', '- N06 ', '- N07 ']);
    expect((await brief()).text).toBe(one);

    const upToWork = one.slice(0, one.indexOf('## Unblocked work'));
    graph(node('other'));
    expect((await brief()).text.startsWith(upToWork)).toBe(true);
    file('docs/work-graph.json', '{ nope');
    const broken = await brief();
    expect(broken.text).toBe(upToWork.trimEnd());
    expect(broken.errors).toEqual([expect.stringMatching(/^docs\/work-graph\.json was left out of the project brief/)]);
  });

  it('closes a code block it cuts off', async () => {
    file('CLAUDE.md', `\`\`\`sh\n${'npm test\n'.repeat(2000)}\`\`\`\n`);
    const { text } = await brief();
    expect(text.match(/^```/gm)).toHaveLength(2);
    expect(text.endsWith('\n```')).toBe(true);
  });

  it('closes a cut block that shows shorter fences with its own fence, within the limit', async () => {
    // Every offset of the cut in the repeated lines, so also in and right after an inner fence.
    for (let pad = 0; pad < 40; pad++) {
      const rules = `Rules.\n\n\`\`\`\`md\n${'x'.repeat(pad)}\n${'```sh\nnpm run example\n```\n'.repeat(400)}\`\`\`\`\nAfter.\n`;
      const text = (await compileBrief(async (name) => (name === 'CLAUDE.md' ? rules : undefined), () => {})) ?? '';
      expect(Buffer.byteLength(text), `pad ${pad}`).toBeLessThanOrEqual(BRIEF_BYTES);
      expect(text.endsWith('\n````'), `pad ${pad}`).toBe(true);
      expect(text.match(/^````/gm), `pad ${pad}`).toHaveLength(2);
    }
  });

  it('does not take a heading in a block that shows shorter fences for the end of the state', async () => {
    const state = '````md\n```\n## inner\n```\n## also inner\n````\nship';
    const status = `## State summary\n${state}\n\n## Session log\nsecret log\n`;
    const text = await compileBrief(async (name) => (name === 'docs/STATUS.md' ? status : undefined), () => {});
    expect(text?.endsWith(`## State summary (docs/STATUS.md)\n${state}`)).toBe(true);
  });

  it('is not there without files, and takes AGENTS.md when CLAUDE.md is missing or empty', async () => {
    expect(await brief()).toEqual({ text: '', errors: [] });
    file('AGENTS.md', 'Agents rule.');
    expect((await brief()).text).toContain('## Rules (AGENTS.md)\nAgents rule.');
    file('CLAUDE.md', ' \n');
    expect((await brief()).text).toContain('Agents rule.');
  });

  it('leaves out what a deny rule covers, what leads out of the project, and what is not a file', async () => {
    file('CLAUDE.md', 'Use tabs.');
    file('docs/STATUS.md', '## State summary\nhidden state');
    mkdirSync(path.join(cwd, 'docs', 'work-graph.json'));
    writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(docs/STATUS.md)'] } }));
    const denied = await brief();
    expect(denied.text).toContain('Use tabs.');
    expect(denied.text).not.toContain('hidden state');
    expect(denied.errors).toHaveLength(1);

    rmSync(path.join(config, 'settings.json'));
    rmSync(path.join(cwd, 'docs'), { recursive: true });
    mkdirSync(path.join(root, 'elsewhere'));
    writeFileSync(path.join(root, 'elsewhere', 'STATUS.md'), '## State summary\nhidden state');
    symlinkSync(path.join(root, 'elsewhere'), path.join(cwd, 'docs'), 'junction');
    expect((await brief()).text).not.toContain('hidden state');
  });

  it('finds local paths as scripts/context-pack does', async () => {
    // @ts-expect-error a script without types
    const { scrubLocalPaths: original } = await import('../../../../scripts/context-pack/compile.mjs');
    for (const text of [
      'at C:\\Users\\Some One\\x y.', '`D:/work/a`, \\\\server\\share\\a', 'file:///C%3A/Users/x/y', '-IC:\\Users\\x', '/Users/Some One/a!',
      '/tmp/x and ./home/x', 'https://example.com/home/x', 'C--Users-someone-project', 'a/b/c src/**/*.ts 10:30 /etc/hosts:',
    ]) expect(scrubLocalPaths(text), text).toBe(original(text));
  });
});

describe('tools', () => {
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  it('runs calls and gives their results to the model', async () => {
    writeFileSync(path.join(cwd, 'a.txt'), 'alpha');
    writeFileSync(path.join(cwd, 'b.txt'), 'beta');
    replies.push(call(['Read', { path: 'a.txt' }], ['Read', { path: 'b.txt' }], ['Nope', {}], ['Read', '{"path":']), say('done'));
    const t = open();
    t.ch.send('u1', 'go');
    const [r] = await t.results();
    expect(r).toMatchObject({ num_turns: 2, result: 'done', usage: { output_tokens: 14 } });
    const [, , assistant, ...tools] = requests[1].body.messages;
    expect(assistant.tool_calls).toHaveLength(4);
    expect(assistant.tool_calls[3].function.arguments).toBe('{}');
    expect(tools.map((m: any) => m.content)).toEqual(['alpha', 'beta', expect.stringMatching(/no tool Nope/), expect.stringMatching(/not a valid JSON/)]);
    expect(tools.map((m: any) => m.tool_call_id)).toEqual(assistant.tool_calls.map((c: any) => c.id));
    expect(t.sdk('assistant')[0].message.content[0]).toMatchObject({ type: 'tool_use', name: 'Read', input: { path: 'a.txt', file_path: path.join(cwd, 'a.txt') } });
    expect(t.sdk('user').map((m) => m.message.content[0].is_error)).toEqual([false, false, true, true]);
    expect(t.of('permission')).toHaveLength(0);
  });

  it('caps Read at 200 lines without a range', async () => {
    writeFileSync(path.join(cwd, 'long.txt'), numbered(450));
    const { content } = await runTool('Read', { path: 'long.txt' });
    const lines = content.split('\n');
    expect(lines).toHaveLength(201);
    expect(lines[199]).toBe('line 200');
    expect(lines[200]).toBe('[truncated: lines 1-200 of 450; pass start_line/end_line to read more]');
  });

  it('reads a range in full', async () => {
    writeFileSync(path.join(cwd, 'long.txt'), numbered(450));
    const { content } = await runTool('Read', { path: 'long.txt', start_line: 11, end_line: 310 });
    expect(content.split('\n')).toHaveLength(300);
    expect(content).toMatch(/^line 11\n[\s\S]*\nline 310$/);
  });

  it('shows the last 80 lines of a command, after asking even in acceptEdits', async () => {
    writeFileSync(path.join(cwd, 'out.cjs'), 'for (let i = 1; i <= 300; i++) console.log("row " + i); process.exitCode = 3;');
    const { content, asked } = await runTool('Bash', { command: 'node out.cjs' }, { over: { permissionMode: 'acceptEdits' }, answer: 'allow' });
    expect(asked).toHaveLength(1);
    const lines = content.split('\n');
    expect(lines[0]).toBe('[truncated: last 80 lines of 300]');
    expect(lines.slice(1, -1)).toHaveLength(80);
    expect(lines[1]).toBe('row 221');
    expect(lines.at(-1)).toBe('[exit code 3]');
  });

  it('cuts the tail to 8 KB on a whole character', () => {
    const out = tailOutput('é'.repeat(10_000) + 'x');
    expect(Buffer.byteLength(out)).toBeLessThan(8300);
    expect(out).not.toContain('\uFFFD');
  });

  it('stops a command at its time limit, and keeps the endpoint key from it', async () => {
    writeFileSync(path.join(cwd, 'wait.cjs'), 'console.log("ANTHROPIC_AUTH_TOKEN" in process.env, process.env.X); setInterval(() => {}, 1000);');
    const key = randomUUID();
    const { content } = await runTool('Bash', { command: 'node wait.cjs', timeout_ms: 1500 }, { over: { env: { ANTHROPIC_AUTH_TOKEN: key, X: '1' } }, answer: 'allow' });
    expect(content).toBe('false 1\n[timed out after 1500 ms]');
    expect(requests[0].headers.authorization).toBe(`Bearer ${key}`);
  });

  it('edits only a unique match, literally, and keeps CRLF', async () => {
    const file = path.join(cwd, 'e.txt');
    writeFileSync(file, 'one\r\ntwo\r\ntwo\r\n');
    const over = { permissionMode: 'acceptEdits' } as const;
    expect((await runTool('Edit', { path: 'e.txt', old_string: 'two', new_string: 'x' }, { over })).content).toMatch(/more than once/);
    expect((await runTool('Edit', { path: 'e.txt', old_string: 'zzz', new_string: 'x' }, { over })).content).toMatch(/is not in/);
    expect(readFileSync(file, 'utf8')).toBe('one\r\ntwo\r\ntwo\r\n');
    const { asked } = await runTool('Edit', { path: 'e.txt', old_string: 'one\ntwo', new_string: "$&\n$'" }, { over });
    expect(asked).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toBe("$&\r\n$'\r\ntwo\r\n");
  });

  it.each([
    ['one line', 'one\r\ntwo\r\n', 'one', 'one\ntwo', 'one\r\ntwo\r\ntwo\r\n'],
    ['the last line, without an end', 'one\r\ntwo', 'two', 'two\nthree', 'one\r\ntwo\r\nthree'],
    ['a match that starts at a line end', 'one\r\ntwo\r\n', '\ntwo', '\nx\ntwo', 'one\r\nx\r\ntwo\r\n'],
    ['an LF file', 'one\ntwo\n', 'one', 'one\nx', 'one\nx\ntwo\n'],
    ['CRLF into an LF file', 'one\ntwo\n', 'one', 'one\r\nx\r\ny', 'one\nx\ny\ntwo\n'],
    ['CRLF at the end of an LF file', 'one\ntwo', 'two', 'two\r\nthree', 'one\ntwo\nthree'],
    ['CRLF over LF lines', 'one\ntwo\nthree\n', 'one\ntwo', '1\r\n2', '1\n2\nthree\n'],
    ['CRLF into a file of one line', 'one', 'one', 'one\r\ntwo', 'one\r\ntwo'],
  ])('keeps the line ends when it inserts lines: %s', async (_name, before, old_string, new_string, after) => {
    const file = path.join(cwd, 'e.txt');
    writeFileSync(file, before);
    await runTool('Edit', { path: 'e.txt', old_string, new_string }, { over: { permissionMode: 'acceptEdits' } });
    expect(readFileSync(file, 'utf8')).toBe(after);
  });

  it.each(['a\nb', 'a\r\nb'])('refuses %j where only the line ends tell two matches apart', async (old_string) => {
    const file = path.join(cwd, 'e.txt');
    writeFileSync(file, 'a\nb\na\r\nb');
    const { content } = await runTool('Edit', { path: 'e.txt', old_string, new_string: 'x' }, { over: { permissionMode: 'acceptEdits' } });
    expect(content).toMatch(/more than once/);
    expect(readFileSync(file, 'utf8')).toBe('a\nb\na\r\nb');
  });

  it('edits a unique match with mixed line ends in its place, and keeps them', async () => {
    const file = path.join(cwd, 'e.txt');
    writeFileSync(file, '1\r\n2\na\r\nb\nc\r\n3\n');
    await runTool('Edit', { path: 'e.txt', old_string: 'a\nb\nc', new_string: 'a\nB\nc' }, { over: { permissionMode: 'acceptEdits' } });
    expect(readFileSync(file, 'utf8')).toBe('1\r\n2\na\r\nB\nc\r\n3\n');
  });

  it('finds files and text, capped at 100 matches', async () => {
    mkdirSync(path.join(cwd, 'src'));
    mkdirSync(path.join(cwd, 'node_modules'));
    writeFileSync(path.join(cwd, 'node_modules', 'x.ts'), 'needle');
    for (let i = 0; i < 120; i++) writeFileSync(path.join(cwd, 'src', `f${String(i).padStart(3, '0')}.ts`), `a\nneedle ${i}\n`);
    const glob = (await runTool('Glob', { pattern: 'src/**/*.{ts,js}' })).content.split('\n');
    expect(glob).toHaveLength(101);
    expect(glob[0]).toBe('src/f000.ts');
    expect(glob[100]).toMatch(/truncated: first 100/);
    const grep = (await runTool('Grep', { pattern: 'needle \\d+$', max_results: 3 })).content.split('\n');
    expect(grep.slice(0, 3)).toEqual(['src/f000.ts:2:needle 0', 'src/f001.ts:2:needle 1', 'src/f002.ts:2:needle 2']);
    expect(grep[3]).toMatch(/truncated: first 3/);
    expect((await runTool('Glob', { pattern: '../*' })).content).toMatch(/must stay inside/);
  });

  it('stops a pattern that backtracks forever', async () => {
    writeFileSync(path.join(cwd, 'a.txt'), 'a'.repeat(60) + '!');
    expect((await runTool('Grep', { pattern: '(a+)+$' })).content).toMatch(/too slow/);
  });
});

describe('permission', () => {
  it('writes after an allow, and shows the file as Claude does', async () => {
    const { asked, content } = await runTool('Write', { path: 'sub/n.txt', content: 'hey' }, { answer: 'allow' });
    expect(asked[0]).toMatchObject({ toolName: 'Write', channelId: 'ch', input: { file_path: path.join(cwd, 'sub', 'n.txt'), content: 'hey' } });
    expect(content).toBe('Wrote 3 bytes to sub/n.txt');
    expect(readFileSync(path.join(cwd, 'sub', 'n.txt'), 'utf8')).toBe('hey');
  });

  it('does nothing after a deny, and tells the model why', async () => {
    const { content, result } = await runTool('Write', { path: 'n.txt', content: 'hey' }, { answer: 'deny' });
    expect(content).toMatch(/did not allow this: no thanks/);
    expect(result.permission_denials).toHaveLength(1);
    expect(existsSync(path.join(cwd, 'n.txt'))).toBe(false);
  });

  it('asks for what is outside the folder, also through a link and in acceptEdits', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 's.txt'), 'faraway');
    symlinkSync(outside, path.join(cwd, 'link'), 'junction');
    const over = { permissionMode: 'acceptEdits' } as const;
    for (const p of ['../outside/s.txt', 'link/s.txt']) {
      const no = await runTool('Read', { path: p }, { answer: 'deny' });
      expect(no.asked[0].blockedPath).toBe(path.join(outside, 's.txt'));
      expect(no.content).not.toContain('faraway');
      expect((await runTool('Read', { path: p }, { answer: 'allow' })).content).toBe('faraway');
      expect((await runTool('Write', { path: p, content: 'x' }, { over, answer: 'deny' })).asked).toHaveLength(1);
    }
    expect((await runTool('Grep', { pattern: 'faraway' })).content).toBe('No matches.');
    expect(readFileSync(path.join(outside, 's.txt'), 'utf8')).toBe('faraway');
  });

  it('asks before git hooks change in acceptEdits, and changes nothing in plan mode', async () => {
    const { asked } = await runTool('Write', { path: '.git/hooks/pre-commit', content: 'x' }, { over: { permissionMode: 'acceptEdits' }, answer: 'deny' });
    expect(asked).toHaveLength(1);
    const plan = await runTool('Write', { path: 'a.txt', content: 'x' }, { over: { permissionMode: 'plan' }, answer: 'allow' });
    expect(plan.asked).toHaveLength(0);
    expect(plan.content).toMatch(/plan mode/);
  });

  it('tells the model what the user made of its call', async () => {
    const written = '{ "path": "a.txt",  "content": "x" }';
    replies.push(call(['Write', written], ['Write', { path: 'b.txt', content: 'x' }], ['Write', { path: 'c.txt', content: 'x' }]), say('done'));
    const t = open({}, (e, ch) => {
      if (e.type !== 'permission') return;
      const input = e.input as Record<string, unknown>;
      const change = input.path === 'b.txt' ? { content: 'mine' }
        : input.path === 'c.txt' ? { file_path: path.join(cwd, 'd.txt') } : {};
      ch.answer(e.requestId, { behavior: 'allow', updatedInput: { ...input, ...change } });
    });
    t.ch.send('u1', 'go');
    await t.results();
    expect(readFileSync(path.join(cwd, 'b.txt'), 'utf8')).toBe('mine');
    expect(existsSync(path.join(cwd, 'c.txt'))).toBe(false);
    expect(readFileSync(path.join(cwd, 'd.txt'), 'utf8')).toBe('x');
    const sent: string[] = requests[1].body.messages[2].tool_calls.map((c: any) => c.function.arguments);
    // One that was only allowed stays as the model wrote it, byte for byte.
    expect(sent[0]).toBe(written);
    expect(JSON.parse(sent[1])).toEqual({ path: 'b.txt', content: 'mine' });
    expect(JSON.parse(sent[2])).toEqual({ path: path.join(cwd, 'd.txt'), content: 'x' });
  });

  it('checks the deny rules again on input the user changed', async () => {
    writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ permissions: { deny: ['Edit(.env)'] } }));
    replies.push(call(['Write', { path: 'ok.txt', content: 'x' }]), say('done'));
    const t = open();
    t.ch.send('u1', 'go');
    const p = await t.permission();
    t.ch.answer(p.requestId, { behavior: 'allow', updatedInput: { path: 'ok.txt', file_path: path.join(cwd, '.env'), content: 'x' } });
    await t.results();
    expect(existsSync(path.join(cwd, '.env'))).toBe(false);
    expect(existsSync(path.join(cwd, 'ok.txt'))).toBe(false);
    expect(t.ch.answer(p.requestId, { behavior: 'allow' })).toBe(false);
  });

  it('says why a destructive command is asked about, and runs it only when allowed', async () => {
    const junk = path.join(cwd, 'junk');
    mkdirSync(junk);
    writeFileSync(path.join(junk, 'a.txt'), 'x');
    const command = findShell(process.env).name === 'cmd.exe' ? 'rd /s /q junk' : 'rm -rf junk';
    const over = { permissionMode: 'acceptEdits' } as const;

    const no = await runTool('Bash', { command }, { over, answer: 'deny' });
    expect(no.asked).toHaveLength(1);
    expect(no.asked[0]).toMatchObject({ toolName: 'Bash', input: { command }, reason: expect.stringMatching(/destructive/i) });
    expect(no.content).toMatch(/did not allow this: no thanks/);
    expect(existsSync(path.join(junk, 'a.txt'))).toBe(true);

    const yes = await runTool('Bash', { command }, { over, answer: 'allow' });
    expect(yes.asked).toHaveLength(1);
    expect(yes.asked[0].reason).toMatch(/destructive/i);
    expect(yes.content).toBe('[no output]');
    expect(existsSync(junk)).toBe(false);
  });

  it('asks about any other command without a reason', async () => {
    const { asked, content } = await runTool('Bash', { command: 'echo hi' }, { answer: 'allow' });
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toBeUndefined();
    expect(content).toBe('hi');
  });
});

describe('destructive commands', () => {
  it.each([
    // Unix
    'rm -rf build', 'rm -fr build', 'rm -r build', 'rm -R build', 'rm -f a.txt', 'rm build --recursive', 'rm --force a.txt', '/bin/rm -rf build',
    'mkfs.ext4 /dev/sdz1', 'mkfs -t ext4 /dev/sdz1', 'shred -u a.txt', 'dd if=/dev/zero of=/dev/sdz bs=1M',
    // Git
    'git clean -f', 'git clean -fdx', 'git clean -d', 'git clean -x', 'git clean --force', 'git clean -fdx -e keep', 'git clean -fdxenode_modules',
    'git reset --hard', 'git reset --hard HEAD~1', 'git push -f', 'git push --force origin feat', 'git push --force-with-lease',
    'git push --force-with-lease=feat origin feat', 'git push origin +feat', 'git branch -D feat', 'git branch -d --force feat',
    'git checkout -- .', 'git checkout .', 'git checkout -f main', 'git restore .', 'git restore --staged --worktree .',
    'git filter-branch --all', 'git filter-repo --path x', 'git -C sub reset --hard', 'git -C "my dir" -c a.b=c reset --hard', 'git --no-pager clean -f',
    // Windows
    'Remove-Item -Recurse -Force build', 'remove-item build -recurse', 'ri -Force a.txt', 'rm -Recurse build', 'del /s /q build', 'DEL /Q *.tmp',
    'erase /s x', 'rd /s /q build', 'rd /s/q build', 'rmdir /s build', 'format Z:', 'format.com Z: /q', 'diskpart', 'diskpart /s script.txt',
  ])('finds %s', (c) => { expect(destructiveCommandReason(c)).toMatch(/destructive/i); });

  it.each([
    'bash -c "rm -rf ./*"', "sh -c 'rm -rf x'", 'bash -lc "cd x && rm -rf y"', 'bash -o pipefail -c "rm -rf x"', 'bash.exe -c "rm -rf x"',
    'sudo rm -rf x', 'sudo -u someone rm -rf x', 'env -u A B=1 rm -rf x', 'A=1 rm -rf x', 'sudo bash -c "rm -rf x"',
    'pwsh -c "Remove-Item -Recurse x"', 'pwsh -NoProfile -Command "ri x -Force"', 'powershell -c "del x -Force"',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& { Remove-Item x -Recurse }"', 'powershell Remove-Item -Recurse x',
    'Get-ChildItem x | Remove-Item -Recurse', 'cmd /c "rd /s /q x"', 'cmd.exe /d /s /c "del /q x"', 'cmd //c "rd //s //q x"',
    'C:\\Windows\\System32\\cmd.exe /c rd /s /q x', 'cmd /c git clean -fdx',
    'npm test && git clean -fdx', 'npm test || rm -rf x', 'cd x; rm -rf y', 'ls & rm -rf x', 'ls | xargs rm -rf', 'cd x\nrm -rf y', 'cd x\r\ngit reset --hard\r\n',
    'echo $(rm -rf x)', 'echo `rm -rf x`', '(rm -rf x)', 'rm \\\n  -rf x', 'for d in a b; do rm -rf $d; done', 'if true; then git reset --hard; fi',
    'find . -name x -exec rm -rf {} +',
  ])('finds what is wrapped or chained in %j', (c) => { expect(destructiveCommandReason(c)).toMatch(/destructive/i); });

  it.each([
    '', 'npm test', 'npm run format', 'npm run clean -- -f', 'ls -rf', 'cat rm', 'mkdir -p x', 'rm a.txt', 'rmdir x', 'del a.txt', 'Remove-Item a.txt',
    'echo rm -rf', 'echo "rm -rf x"', 'grep -rf patterns src', 'grep -E "lint|format" package.json', 'git commit -m "rm -rf build"',
    'git status', 'git diff', 'git log -- .', 'git add .', 'git add -f x', 'git branch -d feat', 'git push origin feat', 'git push -u origin feat',
    'git reset HEAD a.txt', 'git reset --soft HEAD~1', 'git checkout feat', 'git checkout -b feat', 'git restore --staged .', 'git clean -n', 'git clean -ndx',
    'dd if=a of=b', 'dd if=a of=/dev/null', 'bash -c "npm test"', 'pwsh -c "Get-ChildItem -Recurse -Force"', 'cmd /c dir /s', 'sudo ls -rf',
  ])('leaves %j alone', (c) => { expect(destructiveCommandReason(c)).toBeUndefined(); });
});

describe('deny rules', () => {
  const deny = (file: string, rules: string[]) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ permissions: { deny: rules } }));
  };

  it.each(['user', 'local', 'project'])('applies those in the %s settings, without asking', async (where) => {
    deny(where === 'user' ? path.join(config, 'settings.json') : path.join(cwd, '.claude', where === 'local' ? 'settings.local.json' : 'settings.json'),
      ['Read(./.env)', 'Bash(git push:*)', 'Write(locked/**)', 'WebFetch']);
    writeFileSync(path.join(cwd, '.env'), 'marker');
    const cases: [string, unknown][] = [
      ['Read', { path: '.env' }], ['Read', { path: 'x/../.env' }], ['Edit', { path: '.env', old_string: 'marker', new_string: 'x' }],
      ['Write', { path: 'locked/deep/a', content: '' }], ['Bash', { command: 'cd . && git  push --force' }], ['Bash', { command: 'cat .env' }],
    ];
    for (const [name, args] of cases) {
      const { content, asked } = await runTool(name, args, { answer: 'allow' });
      expect(content, `${name} ${JSON.stringify(args)}`).toMatch(/forbidden by a deny rule/);
      expect(asked).toHaveLength(0);
    }
    expect((await runTool('Grep', { pattern: 'marker' })).content).toBe('No matches.');
  });

  it.each(['Read', 'Read(*)'])('%s forbids Grep as well, but not Glob', async (rule) => {
    deny(path.join(config, 'settings.json'), [rule]);
    writeFileSync(path.join(cwd, 'a.txt'), 'marker');
    const cases: [string, unknown][] = [['Read', { path: 'a.txt' }], ['Grep', { pattern: 'mark' }], ['Grep', { pattern: 'mark', path: 'a.txt' }]];
    for (const [name, args] of cases) {
      const { content, asked } = await runTool(name, args, { answer: 'allow' });
      expect(content).toBe(`Error: ${name} is forbidden by a deny rule`);
      expect(asked).toHaveLength(0);
    }
    expect((await runTool('Glob', { pattern: '*.txt' })).content).toBe('a.txt');
  });

  it.runIf(process.platform === 'win32')('is not passed by another Windows name of the file', async () => {
    deny(path.join(config, 'settings.json'), ['Read(.env)']);
    writeFileSync(path.join(cwd, '.env'), 'marker');
    for (const p of ['.ENV', '.env::$DATA', '.env.', '.env ', '\\\\localhost\\c$\\x', '\\\\?\\C:\\x']) {
      const { content } = await runTool('Read', { path: p }, { answer: 'allow' });
      expect(content, p).toMatch(/^Error: /);
      expect(content).not.toContain('marker');
    }
  });

  it.each([
    ['corrupt JSON', '{ nope'],
    ['a list that is not one', '{"permissions":{"deny":"Read"}}'],
    ['a rule for our tool that cannot be read', '{"permissions":{"deny":["Read(.env"]}}'],
  ])('does not open with %s', async (_name, content) => {
    writeFileSync(path.join(config, 'settings.json'), content);
    const t = open();
    t.ch.send('u1', 'hi');
    await vi.waitFor(() => expect(t.of('closed')).toHaveLength(1));
    expect(t.of('closed')[0].reason).toBe('error');
    expect(t.of('error')[0].message).toMatch(/deny rule/);
    expect(requests).toHaveLength(0);
  });

  it('does not open with a deny file that cannot be read', () => {
    mkdirSync(path.join(config, 'settings.json'));
    expect(open().events.map((e) => e.type)).toEqual(['error', 'closed']);
  });

  it('matches commands however they are wrapped', () => {
    const d = new DenyRules(['Bash(rm *)', 'Bash(npm run evil)'], ['/p'], '/c');
    for (const c of ['rm -rf x', 'rm', 'FOO=1 rm x', 'sudo rm x', 'timeout 5 rm x', '/bin/rm x', '"rm" x', 'r\\m x', 'echo $(rm x)', 'a; rm x', "bash -c 'rm x'", 'npm run evil']) {
      expect(d.command(c, cwd), c).toBe(true);
    }
    for (const c of ['rmdir x', 'echo hi', 'npm run evil2']) expect(d.command(c, cwd), c).toBe(false);
  });

  it('matches globs', () => {
    const m = (g: string, p: string) => new RegExp(`^${globSource(g)}$`).test(p);
    expect(m('**/*.ts', 'a.ts') && m('**/*.ts', 'x/y/a.ts') && m('a/**', 'a/b/c') && m('[!a].{js,ts}', 'b.ts')).toBe(true);
    expect(m('*.ts', 'x/a.ts') || m('a.ts', 'abts') || m('[!a].ts', 'a.ts')).toBe(false);
  });
});

describe('control', () => {
  it('interrupts a stream, keeps what was said, and gives back what is queued', async () => {
    let gone = false;
    replies.push((res) => { res.on('close', () => { gone = true; }); write(res, chunk({ content: 'partial' })); }, say('next'));
    const t = open();
    t.ch.send('u1', 'a');
    await vi.waitFor(() => expect(t.sdk('stream_event').some((m) => m.event.delta?.text === 'partial')).toBe(true));
    t.ch.send('u2', 'b', 'queue');
    t.ch.send('u3', 'c', 'queue');
    await t.ch.cancel('u3');
    await t.ch.interrupt();
    const [r] = await t.results();
    expect(r).toMatchObject({ terminal_reason: 'aborted_streaming', is_error: false, user_message_uuids: ['u1'] });
    expect(t.of('stillQueued').map((e) => e.uuids)).toEqual([['u3'], ['u2']]);
    await vi.waitFor(() => expect(gone).toBe(true));
    // The app has put `u2` back in the composer: it is read only when it is sent again.
    await new Promise((done) => setTimeout(done, 60));
    expect(requests).toHaveLength(1);
    t.ch.send('u4', 'b');
    expect((await t.results(2))[1].user_message_uuids).toEqual(['u4']);
    expect(requests[1].body.messages.slice(1)).toEqual([
      { role: 'user', content: 'a' }, { role: 'assistant', content: 'partial' }, { role: 'user', content: 'b' },
    ]);
    expect(t.sdk('command_lifecycle').map((m) => [m.command_uuid, m.state])).toEqual([
      ['u1', 'started'], ['u2', 'queued'], ['u3', 'queued'], ['u3', 'cancelled'], ['u2', 'cancelled'], ['u4', 'started'],
    ]);
  });

  it('withdraws an open question on interrupt', async () => {
    replies.push(call(['Write', { path: 'a', content: '' }], ['Write', { path: 'b', content: '' }]), say('ok'));
    const t = open();
    t.ch.send('u1', 'a');
    const p = await t.permission();
    await t.ch.interrupt();
    expect((await t.results())[0].terminal_reason).toBe('aborted_streaming');
    expect(t.of('withdrawn')).toEqual([{ type: 'withdrawn', channelId: 'ch', requestId: p.requestId }]);
    expect(t.of('permission')).toHaveLength(1);
    t.ch.send('u2', 'b');
    await t.results(2);
    expect(requests[1].body.messages.filter((m: any) => m.role === 'tool')).toHaveLength(2);
    expect(existsSync(path.join(cwd, 'a'))).toBe(false);
  });

  it('interrupts a running command', async () => {
    writeFileSync(path.join(cwd, 'wait.cjs'), 'require("fs").writeFileSync("started", ""); setInterval(() => {}, 1000);');
    replies.push(call(['Bash', { command: 'node wait.cjs' }]));
    const t = open({}, (e, ch) => { if (e.type === 'permission') ch.answer(e.requestId, { behavior: 'allow' }); });
    t.ch.send('u1', 'a');
    await vi.waitFor(() => expect(existsSync(path.join(cwd, 'started'))).toBe(true), { timeout: 4000 });
    await t.ch.interrupt();
    expect((await t.results())[0].terminal_reason).toBe('aborted_streaming');
  });

  it('gives a steering message to the turn that runs', async () => {
    replies.push(call(['Write', { path: 'a', content: '' }]), say('ok'));
    const t = open();
    t.ch.send('u1', 'a');
    const p = await t.permission();
    t.ch.send('u2', 'also this', 'steer');
    t.ch.answer(p.requestId, { behavior: 'allow' });
    await t.results();
    expect(requests[1].body.messages.at(-1)).toEqual({ role: 'user', content: 'also this' });
    expect(requests).toHaveLength(2);
  });

  it('gives steering messages that wait together as one, and leaves a queued one for its own turn', async () => {
    replies.push(call(['Write', { path: 'a', content: '' }]), say('ok'), say('later'));
    const t = open();
    t.ch.send('u1', 'a');
    const p = await t.permission();
    t.ch.send('u2', 'first', 'steer');
    t.ch.send('u3', 'after', 'queue');
    t.ch.send('u4', 'second', 'steer');
    t.ch.answer(p.requestId, { behavior: 'allow' });
    const [steered, queued] = await t.results(2);
    expect(requests[1].body.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(requests[1].body.messages.at(-1)).toEqual({ role: 'user', content: 'first\n\nsecond' });
    expect(requests[2].body.messages.at(-1)).toEqual({ role: 'user', content: 'after' });
    expect(steered.user_message_uuids).toEqual(['u1', 'u2', 'u4']);
    expect(queued.user_message_uuids).toEqual(['u3']);
  });

  it('waits for the checkpoint before the next turn', async () => {
    replies.push(say('one'), say('two'));
    const t = open({ checkpoints: true });
    t.ch.send('u1', 'a');
    t.ch.send('u2', 'b');
    await t.results();
    await new Promise((r) => setTimeout(r, 60));
    expect(requests).toHaveLength(1);
    t.ch.checkpointed();
    await t.results(2);
    expect(requests).toHaveLength(2);
  });

  it('refuses auto mode, and follows a change to acceptEdits', async () => {
    replies.push(call(['Write', { path: 'a', content: 'x' }]), say('ok'));
    const t = open();
    await expect(t.ch.setMode('auto')).rejects.toThrow(/auto mode/);
    await t.ch.setMode('acceptEdits');
    t.ch.send('u1', 'a');
    await t.results();
    expect(t.of('permission')).toHaveLength(0);
    expect(readFileSync(path.join(cwd, 'a'), 'utf8')).toBe('x');
  });

  it('opened in auto mode, asks', async () => {
    const { asked, sdk, of } = await runTool('Write', { path: 'a', content: 'x' }, { over: { permissionMode: 'auto' }, answer: 'allow' });
    expect(asked).toHaveLength(1);
    expect(sdk('system')[0].permissionMode).toBe('default');
    expect(of('error')[0].message).toMatch(/no auto mode/);
  });

  it('answers queries, and closes once while a turn runs', async () => {
    replies.push((res) => { write(res, chunk({ content: 'x' })); });
    const t = open();
    await t.ch.runQuery('q1', 'supportedModels', []);
    await t.ch.runQuery('q2', 'getContextUsage', []);
    expect(t.of('queryResult').map((e) => e.ok)).toEqual([true, false]);
    t.ch.send('u1', 'a');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await t.ch.close();
    await t.ch.close();
    expect(t.of('closed')).toEqual([{ type: 'closed', channelId: 'ch', reason: 'requested' }]);
    expect(t.events.at(-1)?.type).toBe('closed');
  });
});
