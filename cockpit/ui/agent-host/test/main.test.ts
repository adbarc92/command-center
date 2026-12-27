import { describe, it, expect, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { main, readSdkVersion } from '../src/main.js';
import { makeFake, openCmd } from './fake.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function harness(extra: Record<string, unknown> = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines: any[] = [];
  let buf = '';
  stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const fake = makeFake();
  const done = main({ stdin, stdout, queryFn: fake.queryFn, versions: async () => ({ sdkVersion: '9.9.9', claudeVersion: '1.2.3' }), ...extra });
  const send = (o: unknown) => stdin.write(JSON.stringify(o) + '\n');
  return { stdin, lines, fake, done, send };
}

afterEach(() => vi.restoreAllMocks());

describe('main', () => {
  it('--version prints and exits', async () => {
    const stdout = new PassThrough();
    // stdin stays open: it must not be waited on.
    await main({ argv: ['--version'], stdin: new PassThrough(), stdout });
    expect(String(stdout.read())).toBe(readSdkVersion() + '\n');
    expect(readSdkVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('ignores everything before go, then logs ready', async () => {
    const h = harness();
    h.send(openCmd());
    await tick();
    expect(h.fake.calls).toHaveLength(0);
    expect(h.lines).toEqual([]);
    h.send({ type: 'go' });
    await tick();
    expect(h.lines).toEqual([{ type: 'ready', sdkVersion: '9.9.9', claudeVersion: '1.2.3' }]);
    h.send(openCmd());
    await tick();
    expect(h.fake.calls).toHaveLength(1);
    h.stdin.end();
    await h.done;
  });

  it('exits when stdin closes', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.stdin.end();
    await expect(h.done).resolves.toBeUndefined();
  });

  it('console.log goes to stderr', async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const h = harness();
    console.log('x');
    expect(out.mock.calls.some((c) => String(c[0]).includes('x'))).toBe(false);
    expect(err.mock.calls.some((c) => String(c[0]).includes('x'))).toBe(true);
    h.stdin.end();
    await h.done;
  });

  it('routes send, answer and close to the channel and reports bad lines', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.send(openCmd());
    h.send({ type: 'send', channelId: 'c1', uuid: 'u1', text: 'hi', delivery: 'queue' });
    h.stdin.write('not json\n');
    h.send({ type: 'send', channelId: 'nope', uuid: 'u2', text: 'hi' });
    await tick();
    expect(h.fake.calls[0].query.received[0]).toMatchObject({ uuid: 'u1', priority: 'later' });
    expect(h.lines.filter((l) => l.type === 'error')).toHaveLength(2);
    h.send({ type: 'close', channelId: 'c1' });
    await tick();
    expect(h.lines).toContainEqual({ type: 'closed', channelId: 'c1', reason: 'requested' });
    h.stdin.end();
    await h.done;
  });

  it('a query on a channel that is gone fails as a query, with no error for the chat', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.send({ type: 'query', channelId: 'gone', callId: 'q1', method: 'getContextUsage', args: [{ detail: 'summary' }] });
    await tick();
    expect(h.lines.filter((l) => l.type === 'error')).toEqual([]);
    expect(h.lines).toContainEqual({ type: 'queryResult', channelId: 'gone', callId: 'q1', ok: false, error: 'no such channel for query' });
    h.stdin.end();
    await h.done;
  });

  it('routes checkpointed to the channel, and lets it be for one that has ended meanwhile', async () => {
    const fake = makeFake([{ type: 'result', subtype: 'success' }]);
    const h = harness({ queryFn: fake.queryFn });
    h.send({ type: 'go' });
    h.send({ type: 'checkpointed', channelId: 'gone' });
    h.send(openCmd({ checkpoints: true }));
    await tick();
    let may = false;
    void fake.calls[0].params.options.hooks.PreToolUse[0].hooks[0]().then(() => (may = true));
    await tick();
    expect(may).toBe(false);
    h.send({ type: 'checkpointed', channelId: 'c1' });
    await tick();
    expect(may).toBe(true);
    // The chat is shown every `error`: a checkpoint saved after the chat ended is not one.
    expect(h.lines.filter((l) => l.type === 'error')).toEqual([]);
    h.stdin.end();
    await h.done;
  });

  it('main survives non-object JSON lines', async () => {
    const h = harness();
    h.stdin.write('null\n42\n"x"\n{"noType":1}\n');
    await tick();
    expect(h.lines).toEqual([]);
    h.send({ type: 'go' });
    await tick();
    h.stdin.write('null\n42\n"x"\n');
    await tick();
    expect(h.lines.filter((l) => l.type === 'error' && l.message === 'invalid command')).toHaveLength(3);
    h.stdin.end();
    await h.done;
  });

  it('unknown command type emits error', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.send({ type: 'bogus', channelId: 'nope' });
    h.send(openCmd());
    h.send({ type: 'bogus2', channelId: 'c1' });
    await tick();
    const msgs = h.lines.filter((l) => l.type === 'error').map((l) => l.message);
    expect(msgs).toEqual(['unknown command type: bogus', 'unknown command type: bogus2']);
    h.stdin.end();
    await h.done;
  });

  it('stdin close exits even when a command hangs', async () => {
    const h = harness({ shutdownMs: 50 });
    h.send({ type: 'go' });
    h.send(openCmd());
    await tick();
    h.fake.calls[0].query.interrupt = () => new Promise(() => {});
    h.send({ type: 'interrupt', channelId: 'c1' });
    await tick();
    h.stdin.end();
    await expect(Promise.race([h.done.then(() => 'done'), tick(1000).then(() => 'hung')])).resolves.toBe('done');
  });

  it('open and go in one chunk: open is ignored', async () => {
    const h = harness();
    h.stdin.write(JSON.stringify(openCmd()) + '\n' + JSON.stringify({ type: 'go' }) + '\n');
    await tick();
    expect(h.fake.calls).toHaveLength(0);
    expect(h.lines).toEqual([{ type: 'ready', sdkVersion: '9.9.9', claudeVersion: '1.2.3' }]);
    h.stdin.end();
    await h.done;
  });

  it('a second go does not emit ready twice', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.send({ type: 'go' });
    await tick();
    expect(h.lines.filter((l) => l.type === 'ready')).toHaveLength(1);
    h.stdin.end();
    await h.done;
  });

  it('routes cancel to the channel', async () => {
    const h = harness();
    h.send({ type: 'go' });
    h.send(openCmd());
    h.send({ type: 'cancel', channelId: 'c1', uuid: 'u-drop' });
    await tick();
    expect(h.fake.calls[0].query.cancelArgs).toEqual(['u-drop']);
    expect(h.lines).toContainEqual({ type: 'stillQueued', channelId: 'c1', uuids: ['u-drop'] });
    h.stdin.end();
    await h.done;
  });
});
