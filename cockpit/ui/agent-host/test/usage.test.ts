import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { main } from '../src/main.js';
import { adaptUsage, readPlanUsage, usageOptions, USAGE_METHOD } from '../src/usage.js';
import { FakeQuery } from './fake.js';

// Every figure here is made up: synthetic percentages and reset times, in the shape the SDK types
// (`SDKControlGetUsageResponse`) describe.

const RESET_5H = '2030-01-01T05:00:00.000Z';
const RESET_WEEK = '2030-01-06T00:00:00.000Z';

const answer = (limits: unknown, over: Record<string, unknown> = {}) => ({
  session: { total_cost_usd: 0 },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: limits,
  behaviors: null,
  ...over,
});

const windowsOf = (raw: unknown) => {
  const line = adaptUsage(raw);
  if (!line.ok || !line.available) throw new Error(`not windows: ${JSON.stringify(line)}`);
  return line.windows;
};

const reasonOf = (raw: unknown) => {
  const line = adaptUsage(raw);
  if (line.ok) throw new Error(`not unavailable: ${JSON.stringify(line)}`);
  return line.error;
};

describe('adaptUsage: the shape check', () => {
  it('passes on the windows that are in use, and nothing else of the answer', () => {
    const line = adaptUsage(answer({
      five_hour: { utilization: 42, utilization_precise: 41.6, resets_at: RESET_5H },
      seven_day: { utilization: 80, resets_at: RESET_WEEK },
      seven_day_oauth_apps: { utilization: 3, resets_at: RESET_WEEK },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: 12, utilization_precise: null, resets_at: null },
      model_scoped: [{ display_name: 'Fable', utilization: 100, utilization_precise: 99.9, resets_at: RESET_WEEK }],
      extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 1, utilization: 2 },
    }));
    expect(line).toEqual({
      type: 'planUsage',
      ok: true,
      available: true,
      windows: [
        { kind: 'fiveHour', label: null, utilization: 42, utilizationPrecise: 41.6, resetsAtMs: Date.parse(RESET_5H) },
        { kind: 'sevenDay', label: null, utilization: 80, utilizationPrecise: null, resetsAtMs: Date.parse(RESET_WEEK) },
        { kind: 'sevenDaySonnet', label: null, utilization: 12, utilizationPrecise: null, resetsAtMs: null },
        { kind: 'model', label: 'Fable', utilization: 100, utilizationPrecise: 99.9, resetsAtMs: Date.parse(RESET_WEEK) },
      ],
    });
    // Not the account's subscription, cost or extra usage: only what the panel shows.
    expect(JSON.stringify(line)).not.toMatch(/max|cost|credits|oauth/);
  });

  it('shows no row for a window that is null, absent, or has no usage figure', () => {
    expect(windowsOf(answer({ five_hour: null, seven_day: { utilization: 7, resets_at: RESET_WEEK } })).map((w) => w.kind)).toEqual(['sevenDay']);
    expect(windowsOf(answer({ five_hour: null, seven_day: null }))).toEqual([]);
    expect(windowsOf(answer({ five_hour: { utilization: null, resets_at: null } }))).toEqual([]);
    expect(windowsOf(answer({ seven_day: null, model_scoped: [] }))).toEqual([]);
  });

  it('says there are no plan limits when the login has none', () => {
    expect(adaptUsage(answer(null, { rate_limits_available: false, subscription_type: null }))).toEqual({ type: 'planUsage', ok: true, available: false });
  });

  it('is unavailable, never a guess, for any shape it does not know', () => {
    const odd: unknown[] = [
      null,
      'usage',
      [],
      {},
      { rate_limits_available: 'yes', rate_limits: {} },
      answer(null),
      answer([]),
      // Every window renamed: it must not read as "nothing used".
      answer({ fiveHour: { utilization: 42, resets_at: RESET_5H } }),
      answer({ five_hour: 42 }),
      answer({ five_hour: { utilization: '42', resets_at: RESET_5H } }),
      answer({ five_hour: { utilization: Number.NaN, resets_at: RESET_5H } }),
      answer({ five_hour: { utilization: -1, resets_at: RESET_5H } }),
      answer({ five_hour: { utilization: 4200, resets_at: RESET_5H } }),
      answer({ five_hour: { utilization: 42, utilization_precise: '41.6', resets_at: RESET_5H } }),
      // A fraction beside a percentage: one of them is not what it was.
      answer({ five_hour: { utilization: 42, utilization_precise: 0.42, resets_at: RESET_5H } }),
      // Epoch seconds, as `rate_limit_event` has them, are not what this field holds.
      answer({ five_hour: { utilization: 42, resets_at: 1893474000 } }),
      answer({ five_hour: { utilization: 42, resets_at: 'soon' } }),
      answer({ five_hour: { utilization: 42 } }),
      answer({ seven_day: null, model_scoped: {} }),
      answer({ seven_day: null, model_scoped: [{ utilization: 5, resets_at: RESET_WEEK }] }),
      answer({ seven_day: null, model_scoped: [{ display_name: '  ', utilization: 5, resets_at: RESET_WEEK }] }),
      answer({ seven_day: null, model_scoped: [{ display_name: 'Fable', utilization: 'much', resets_at: RESET_WEEK }] }),
      // A precise figure is a percentage too.
      answer({ five_hour: { utilization: 0, utilization_precise: -0.5, resets_at: RESET_5H } }),
      answer({ five_hour: { utilization: 200, utilization_precise: 200.5, resets_at: RESET_5H } }),
      // Not an ISO 8601 time with its zone: `Date.parse` would read each of these as some date.
      answer({ five_hour: { utilization: 42, resets_at: '1' } }),
      answer({ five_hour: { utilization: 42, resets_at: '2030' } }),
      answer({ five_hour: { utilization: 42, resets_at: 'foo 1' } }),
      answer({ five_hour: { utilization: 42, resets_at: '2030-01-01' } }),
      answer({ five_hour: { utilization: 42, resets_at: 'Tue, 01 Jan 2030 05:00:00 GMT' } }),
      // No zone: it would be read on this machine's clock.
      answer({ five_hour: { utilization: 42, resets_at: '2030-01-01T05:00:00' } }),
      answer({ five_hour: { utilization: 42, resets_at: '2030-01-01T05:00:00.000' } }),
      // Before 1970 is not when a window resets.
      answer({ five_hour: { utilization: 42, resets_at: '1969-12-31T23:59:59Z' } }),
      // A date that is not one.
      answer({ five_hour: { utilization: 42, resets_at: '2030-13-45T05:00:00Z' } }),
    ];
    for (const raw of odd) {
      const line = adaptUsage(raw);
      expect(line.ok, JSON.stringify(raw)).toBe(false);
      expect(reasonOf(raw)).toMatch(/shape this version does not know/);
    }
  });

  it('keeps a model name to one short line', () => {
    const [w] = windowsOf(answer({ model_scoped: [{ display_name: ` Fa\nble ${'x'.repeat(80)}`, utilization: 5, resets_at: null }] }));
    expect(w.label).toMatch(/^Fa ble x+$/);
    expect(w.label!.length).toBe(40);
  });

  it('reads a reset time in any ISO 8601 form that names its zone', () => {
    const at = (resets_at: string) => windowsOf(answer({ five_hour: { utilization: 42, resets_at } }))[0].resetsAtMs;
    const instant = Date.UTC(2030, 0, 1, 5, 0, 0);
    expect(at('2030-01-01T05:00:00Z')).toBe(instant);
    expect(at('2030-01-01T05:00:00.000Z')).toBe(instant);
    expect(at('2030-01-01T05:00:00.000000+00:00')).toBe(instant);
    expect(at('2030-01-01T00:00:00-05:00')).toBe(instant);
    expect(at('2030-01-01T10:30:00.5+05:30')).toBe(instant + 500);
  });

  it('refuses a date that is not on the calendar, and does not roll it over', () => {
    const at = (resets_at: string) => answer({ five_hour: { utilization: 42, resets_at } });
    for (const day of ['2030-02-29', '2030-02-30', '2030-04-31', '2100-02-29', '2030-00-10', '2030-01-00']) {
      for (const zone of ['Z', '+05:30', '-05:00']) {
        expect(reasonOf(at(`${day}T05:00:00${zone}`)), day + zone).toMatch(/resets_at is not a time/);
      }
    }
    const read = (resets_at: string) => windowsOf(at(resets_at))[0].resetsAtMs;
    expect(read('2028-02-29T05:00:00Z')).toBe(Date.UTC(2028, 1, 29, 5));
    expect(read('2030-04-30T05:00:00Z')).toBe(Date.UTC(2030, 3, 30, 5));
    // In UTC these are on another day than the one written, and as good a time for it.
    expect(read('2028-02-29T22:00:00-05:00')).toBe(Date.UTC(2028, 2, 1, 3));
    expect(read('2030-03-01T02:00:00+05:30')).toBe(Date.UTC(2030, 1, 28, 20, 30));
  });

  // The app's side (`PlanWindow::is_sound`, and serde_json) refuses a control character in a name,
  // a name over 40 characters, and half of a surrogate pair: none of them is passed on.
  it('leaves no control character, and no half of a character, in a name or in an error', () => {
    const labelOf = (display_name: string) => windowsOf(answer({ model_scoped: [{ display_name, utilization: 5, resets_at: null }] }))[0].label!;
    // C1 controls (U+0080 to U+009F) are control characters too.
    expect(labelOf('Fa\u0085ble\u009f')).toBe('Fa ble');
    // The 40th character is outside the basic plane: it is kept whole, not cut in two.
    const cut = labelOf(`${'x'.repeat(39)}\u{1F600}${'y'.repeat(20)}`);
    expect(Array.from(cut)).toHaveLength(40);
    expect(cut.endsWith('\u{1F600}')).toBe(true);
    // Half a pair that came that way is not passed on.
    expect(labelOf('Fa\ud83dble')).toBe('Fa ble');
    expect(labelOf('Fable\udc00')).toBe('Fable');
    for (const name of [`${'x'.repeat(39)}\u{1F600}y`, 'Fa\ud83dble', '\udc00Fable\ud83d']) {
      const line = JSON.stringify(adaptUsage(answer({ model_scoped: [{ display_name: name, utilization: 5, resets_at: null }] })));
      // A lone half is written by JSON as a `\ud83d` escape.
      expect(line).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    }
    // A name that is nothing but those is no name.
    expect(reasonOf(answer({ model_scoped: [{ display_name: '\u0085\ud83d', utilization: 5, resets_at: null }] }))).toMatch(/display_name/);
  });
});

/** A fake SDK query whose usage call answers `usage`, or is missing when that is undefined. */
function fakeQuery(usage: ((opts: unknown) => Promise<unknown>) | undefined) {
  const calls: { params: any; query: FakeQuery; closed: boolean }[] = [];
  const queryFn: any = (params: any) => {
    const q = new FakeQuery(params, [{ type: 'system', subtype: 'hook_started' }]) as any;
    const call = { params, query: q, closed: false };
    if (usage) q[USAGE_METHOD] = usage;
    q.close = () => { call.closed = true; q.end(); };
    calls.push(call);
    return q;
  };
  return { queryFn, calls };
}

const REQ = { claudePath: 'C:/tools/claude.exe', cwd: 'C:/data/plan-usage' };

/** A stand-in for the `claude` process the SDK starts through `spawnClaudeCodeProcess`. */
function fakeChild() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
}

/** What the SDK hands `spawnClaudeCodeProcess`. */
const SPAWN = { command: 'C:/tools/claude.exe', args: ['--output-format', 'stream-json'], cwd: REQ.cwd, env: { PATH: 'C:/bin', MADE_UP: '1' }, signal: new AbortController().signal };

/** A fake SDK query that starts its process as the SDK does, then answers `usage`. */
function spawningQuery(usage: (opts: unknown) => Promise<unknown>, onClose: () => void = () => {}) {
  const queryFn: any = (params: any) => {
    const q = new FakeQuery(params, []) as any;
    q.child = params.options.spawnClaudeCodeProcess(SPAWN);
    q[USAGE_METHOD] = usage;
    q.close = () => { q.end(); onClose(); };
    return q;
  };
  return queryFn;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('readPlanUsage', () => {
  it('asks once, without the transcript scan, on a query that loads and saves nothing of the operator\'s', async () => {
    const asked: unknown[] = [];
    const fake = fakeQuery(async (opts) => {
      asked.push(opts);
      return answer({ five_hour: { utilization: 42, resets_at: RESET_5H }, seven_day: null });
    });
    const line = await readPlanUsage(REQ, fake.queryFn);
    expect(line).toMatchObject({ ok: true, available: true, windows: [{ kind: 'fiveHour', utilization: 42 }] });
    expect(asked).toEqual([{ skipBehaviors: true }]);
    expect(fake.calls).toHaveLength(1);
    const { options } = fake.calls[0].params;
    expect(options).toMatchObject({
      cwd: REQ.cwd,
      pathToClaudeCodeExecutable: REQ.claudePath,
      settingSources: [],
      persistSession: false,
      strictMcpConfig: true,
      mcpServers: {},
      plugins: [],
      tools: [],
    });
    expect(options.resume).toBeUndefined();
    expect(options.sessionId).toBeUndefined();
    // No prompt was ever sent, and the query was closed.
    expect(fake.calls[0].query.received).toEqual([]);
    expect(fake.calls[0].closed).toBe(true);
  });

  it('denies any tool, should one ever be asked for', async () => {
    const options = usageOptions(REQ, (() => ({})) as any) as any;
    await expect(options.canUseTool('Bash', {}, {})).resolves.toMatchObject({ behavior: 'deny' });
  });

  it('is unavailable when the SDK has no usage call, the call fails, or it never answers', async () => {
    const missing = fakeQuery(undefined);
    expect(await readPlanUsage(REQ, missing.queryFn)).toMatchObject({ ok: false, error: expect.stringMatching(/no usage call/) });
    expect(missing.calls[0].closed).toBe(true);

    const failing = fakeQuery(async () => { throw new Error('not logged in\nrun /login'); });
    expect(await readPlanUsage(REQ, failing.queryFn)).toEqual({ type: 'planUsage', ok: false, error: 'not logged in run /login' });
    expect(failing.calls[0].closed).toBe(true);

    const silent = fakeQuery(() => new Promise(() => {}));
    const line = await readPlanUsage({ ...REQ, timeoutMs: 30 }, silent.queryFn);
    expect(line).toMatchObject({ ok: false, error: expect.stringMatching(/did not answer/) });
    expect(silent.calls[0].closed).toBe(true);

    const throwing: any = () => { throw new Error('cannot start'); };
    expect(await readPlanUsage(REQ, throwing)).toMatchObject({ ok: false, error: 'cannot start' });
  });

  it('is unavailable when Claude Code stops before it answers', async () => {
    const fake = fakeQuery(() => new Promise(() => {}));
    const reading = readPlanUsage(REQ, fake.queryFn);
    await new Promise((r) => setTimeout(r, 10));
    fake.calls[0].query.end();
    expect(await reading).toMatchObject({ ok: false, error: expect.stringMatching(/stopped before it answered/) });
  });

  it('is unavailable, and leaves no rejection unhandled, when the usage call throws at once', async () => {
    const unhandled: unknown[] = [];
    const heard = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', heard);
    try {
      const fake = fakeQuery((() => { throw new Error('thrown, not rejected'); }) as any);
      expect(await readPlanUsage(REQ, fake.queryFn)).toEqual({ type: 'planUsage', ok: false, error: 'thrown, not rejected' });
      expect(fake.calls[0].closed).toBe(true);
      // An unhandled rejection is reported after the turn it was left in.
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', heard);
    }
  });

  it('is unavailable when the stream of the query fails', async () => {
    const queryFn: any = () => ({
      // eslint-disable-next-line require-yield
      async *[Symbol.asyncIterator]() { throw new Error('the stream broke\u0085here'); },
      [USAGE_METHOD]: () => new Promise(() => {}),
      close() {},
    });
    expect(await readPlanUsage(REQ, queryFn)).toEqual({ type: 'planUsage', ok: false, error: 'the stream broke here' });
  });

  it('starts claude hidden, with pipes it reads, in the folder and environment it was given', async () => {
    const child = fakeChild();
    const spawned: any[][] = [];
    const spawnFn: any = (...args: any[]) => { spawned.push(args); return child; };
    const queryFn = spawningQuery(async () => answer({ five_hour: null }), () => child.emit('exit', 0));
    expect(await readPlanUsage(REQ, queryFn, spawnFn)).toMatchObject({ ok: true, available: true, windows: [] });
    expect(spawned).toHaveLength(1);
    const [command, args, options] = spawned[0];
    expect([command, args]).toEqual([SPAWN.command, SPAWN.args]);
    expect(options).toMatchObject({ cwd: SPAWN.cwd, env: SPAWN.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    expect(options.signal).toBe(SPAWN.signal);
    // What it says on stderr is read and dropped, so a full pipe never blocks it.
    expect(child.stderr.readableFlowing).toBe(true);
  });

  it('answers once claude has exited, and waits no longer than that', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const order: string[] = [];
    const queryFn = spawningQuery(
      async () => answer({ five_hour: null }),
      () => setTimeout(() => { order.push('claude exited'); child.emit('exit', 0); }, 300),
    );
    const reading = readPlanUsage(REQ, queryFn, (() => child) as any).then((line) => { order.push('answered'); return line; });
    await vi.advanceTimersByTimeAsync(299);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['claude exited', 'answered']);
    expect(await reading).toMatchObject({ ok: true });
    // No timer of its own is left running: not the answer's, not the wait for the exit.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait for the exit of a claude that could not be started', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    // As Node does for a program that is not there: 'error', and never 'exit'.
    const failed = new Error('spawn C:/tools/claude.exe ENOENT');
    const queryFn = spawningQuery(() => new Promise((_, reject) => setTimeout(() => { child.emit('error', failed); reject(failed); }, 5)));
    let line: unknown = null;
    void readPlanUsage(REQ, queryFn, (() => child) as any).then((l) => (line = l));
    await vi.advanceTimersByTimeAsync(10);
    expect(line).toEqual({ type: 'planUsage', ok: false, error: 'spawn C:/tools/claude.exe ENOENT' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a claude that does not exit two seconds, then answers anyway', async () => {
    vi.useFakeTimers();
    let line: unknown = null;
    void readPlanUsage(REQ, spawningQuery(async () => answer({ five_hour: null })), (() => fakeChild()) as any).then((l) => (line = l));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(line).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(line).toMatchObject({ ok: true });
  });
});

describe('main --usage', () => {
  async function run(request: string, usage?: (opts: unknown) => Promise<unknown>) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const fake = fakeQuery(usage);
    const done = main({ argv: ['--usage'], stdin, stdout, queryFn: fake.queryFn });
    // Nothing starts before the request line.
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.calls).toHaveLength(0);
    stdin.write(request + '\n');
    await done;
    const text = String(stdout.read());
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trim().split('\n')).toHaveLength(1);
    return { line: JSON.parse(text), fake };
  }

  it('answers one request with one line, without go', async () => {
    const { line, fake } = await run(
      JSON.stringify({ type: 'usage', ...REQ }),
      async () => answer(null, { rate_limits_available: false }),
    );
    expect(line).toEqual({ type: 'planUsage', ok: true, available: false });
    expect(fake.calls).toHaveLength(1);
  });

  it('starts nothing, and says so, when its input ends with no request', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const fake = fakeQuery(async () => answer(null));
    const done = main({ argv: ['--usage'], stdin, stdout, queryFn: fake.queryFn });
    stdin.end();
    await done;
    expect(JSON.parse(String(stdout.read()))).toEqual({ type: 'planUsage', ok: false, error: 'The plan usage request was not understood.' });
    expect(fake.calls).toHaveLength(0);
  });

  it('gives claude as long as the request says, and its own 45 seconds when that is not a time', async () => {
    const silent = () => new Promise(() => {});
    const { line } = await run(JSON.stringify({ type: 'usage', ...REQ, timeoutMs: 40 }), silent);
    expect(line).toEqual({ type: 'planUsage', ok: false, error: 'Claude Code did not answer within 0 s.' });

    for (const timeoutMs of [0, -5, '40', null, Number.NaN]) {
      vi.useFakeTimers();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const done = main({ argv: ['--usage'], stdin, stdout, queryFn: fakeQuery(silent).queryFn });
      stdin.write(JSON.stringify({ type: 'usage', ...REQ, timeoutMs }) + '\n');
      await vi.advanceTimersByTimeAsync(44_999);
      expect(stdout.read(), String(timeoutMs)).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(JSON.parse(String(stdout.read()))).toEqual({ type: 'planUsage', ok: false, error: 'Claude Code did not answer within 45 s.' });
      vi.useRealTimers();
    }
  });

  it('starts nothing for a request it does not understand', async () => {
    for (const request of ['not json', '{"type":"go"}', JSON.stringify({ type: 'usage', claudePath: '', cwd: 'C:/x' }), JSON.stringify({ type: 'usage', claudePath: 'C:/c.exe' })]) {
      const { line, fake } = await run(request, async () => answer(null));
      expect(line).toMatchObject({ type: 'planUsage', ok: false });
      expect(fake.calls).toHaveLength(0);
    }
  });
});
