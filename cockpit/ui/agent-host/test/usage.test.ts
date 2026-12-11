import { describe, it, expect } from 'vitest';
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

  it('starts nothing for a request it does not understand', async () => {
    for (const request of ['not json', '{"type":"go"}', JSON.stringify({ type: 'usage', claudePath: '', cwd: 'C:/x' }), JSON.stringify({ type: 'usage', claudePath: 'C:/c.exe' })]) {
      const { line, fake } = await run(request, async () => answer(null));
      expect(line).toMatchObject({ type: 'planUsage', ok: false });
      expect(fake.calls).toHaveLength(0);
    }
  });
});
