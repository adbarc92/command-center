import { describe, it, expect, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { main } from '../src/main.js';
import { makeFake, openCmd } from './fake.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function harness() {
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
  const done = main({ stdin, stdout, queryFn: fake.queryFn, versions: async () => ({ sdkVersion: '9.9.9', claudeVersion: '1.2.3' }) });
  const send = (o: unknown) => stdin.write(JSON.stringify(o) + '\n');
  return { stdin, lines, fake, done, send };
}

afterEach(() => vi.restoreAllMocks());

describe('main', () => {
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
    h.send({ type: 'send', channelId: 'c1', uuid: 'u1', text: 'hi' });
    h.stdin.write('not json\n');
    h.send({ type: 'send', channelId: 'nope', uuid: 'u2', text: 'hi' });
    await tick();
    expect(h.fake.calls[0].query.received[0].uuid).toBe('u1');
    expect(h.lines.filter((l) => l.type === 'error')).toHaveLength(2);
    h.send({ type: 'close', channelId: 'c1' });
    await tick();
    expect(h.lines).toContainEqual({ type: 'closed', channelId: 'c1', reason: 'requested' });
    h.stdin.end();
    await h.done;
  });
});
