import { openSession, scratchFolder, isResult, type CaseFn } from '../lib.js';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const slim = (m: any) => {
  const { uuid, session_id, ...rest } = m;
  return JSON.parse(JSON.stringify(rest, (k, v) => (typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '...' : v)));
};

export const run: CaseFn = async ({ rec }) => {
  const out: Record<string, unknown> = {};
  // (a) bad model: an API failure
  {
    const cwd = await scratchFolder('p10a');
    const s = await openSession({ cwd, rec, permissionMode: 'default', extra: { model: 'claude-nonexistent-model-xyz' } });
    s.send('Reply with the single word ok.');
    const res = (await s.waitFor(isResult, 90_000).catch((e) => ({ timeout: String(e) }))) as any;
    s.close();
    await s.pump;
    out.badModel = {
      result: slim(res),
      assistantErrors: s.messages.filter((m: any) => m.type === 'assistant').map((m: any) => ({ error: m.error, content: JSON.stringify(m.message?.content).slice(0, 300), model: m.message?.model })),
      other: s.messages.filter((m: any) => ['system'].includes(m.type) && /api_retry|error|notification/.test(m.subtype ?? '')).map(slim),
    };
  }
  // (b) maxTurns: an error result after tool use, then usage on a good turn
  {
    const cwd = await scratchFolder('p10b');
    const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow, extra: { maxTurns: 1 } });
    s.send('Use the Bash tool to run `echo hi`, then reply done.');
    const res = (await s.waitFor(isResult, 90_000)) as any;
    s.close();
    await s.pump;
    out.maxTurns = { result: slim(res) };
  }
  // (c) usage on a normal turn, plus getContextUsage()
  {
    const cwd = await scratchFolder('p10c');
    const s = await openSession({ cwd, rec, permissionMode: 'default' });
    s.send('Reply with the single word ok.');
    const res = (await s.waitFor(isResult, 90_000)) as any;
    let ctx: unknown;
    try {
      ctx = await s.q.getContextUsage();
    } catch (e) {
      ctx = `ERR ${e}`;
    }
    rec.rec('out', { __getContextUsage: ctx });
    s.close();
    await s.pump;
    const stream = s.messages.filter((m: any) => m.type === 'stream_event');
    const mDelta = stream.find((m: any) => m.event?.type === 'message_delta') as any;
    const mStart = stream.find((m: any) => m.event?.type === 'message_start') as any;
    const asst = s.messages.find((m: any) => m.type === 'assistant') as any;
    out.usage = {
      result: slim(res),
      getContextUsage: JSON.parse(JSON.stringify(ctx, (k, v) => (typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '...' : v))),
      messageStartUsage: mStart?.event?.message?.usage,
      messageDeltaUsage: mDelta?.event?.usage,
      assistantUsage: asst?.message?.usage,
    };
  }
  const bm: any = out.badModel;
  const mt: any = out.maxTurns;
  return {
    answer: `bad model -> result ${bm.result.subtype}/is_error=${bm.result.is_error} (${String(bm.result.result ?? bm.result.errors ?? '').slice(0, 80)}), assistant.error=${JSON.stringify(bm.assistantErrors.map((a: any) => a.error))}; maxTurns -> ${mt.result.subtype}; usage keys: ${Object.keys((out.usage as any).result).join(',')}`,
    details: out,
  };
};
