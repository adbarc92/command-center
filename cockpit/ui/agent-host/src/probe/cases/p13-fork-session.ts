import { openSession, closing, scratchFolder, isResult, readTranscript, type CaseFn, type Recorder } from '../lib.js';
import { forkSession } from '@anthropic-ai/claude-agent-sdk';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const MODEL = 'haiku';
const text = (m: any) => (Array.isArray(m.message?.content) ? m.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') : '');
const ASK = 'What was the secret word? Reply with just the word.';

/** Resume `id` (optionally with extra options), ask for the secret word, report the session id the CLI ran as. */
async function askIn(rec: Recorder, cwd: string, id: string, extra: Partial<Options> = {}) {
  const s = await openSession({ cwd, rec, resume: id, permissionMode: 'default', canUseTool: allow, extra: { model: MODEL, ...extra } });
  const { init, res } = await closing(s, async () => {
    s.send(ASK);
    const init = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
    const res = (await s.waitFor(isResult, 120_000)) as any;
    return { init, res };
  });
  return { ranAs: init.session_id as string, resultSessionId: res.session_id as string, answer: s.messages.filter((m: any) => m.type === 'assistant').map(text).join(' ').trim() };
}

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p13');
  const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow, extra: { model: MODEL } });
  const init0 = await closing(s, async () => {
    s.send('p13 probe: remember the secret word MANGO. Reply with the single word ok.');
    const init0 = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
    await s.waitFor(isResult, 120_000);
    return init0;
  });
  const sid = s.sessionId;
  const len = async (id: string) => (await readTranscript(cwd, id).catch(() => [])).length;
  const origEntries0 = await len(sid);

  // A: the forkSession() function
  let a: Record<string, unknown>;
  try {
    const forked = await forkSession(sid, { dir: cwd, title: 'p13 fork (probe)' });
    const forkEntries = await len(forked.sessionId);
    const asked = await askIn(rec, cwd, forked.sessionId);
    a = { ok: true, forkId: forked.sessionId, newId: forked.sessionId !== sid, forkEntriesBeforeAsk: forkEntries, ...asked, origEntriesAfter: await len(sid) };
  } catch (e) {
    a = { ok: false, error: String(e) };
  }
  const origAfterA = await len(sid);

  // B: Options.forkSession with resume
  let b: Record<string, unknown>;
  try {
    const asked = await askIn(rec, cwd, sid, { forkSession: true });
    b = { ok: true, ...asked, newId: asked.ranAs !== sid, forkEntries: await len(asked.ranAs) };
  } catch (e) {
    b = { ok: false, error: String(e) };
  }
  const origAfterB = await len(sid);

  const verdict = (x: any, label: string) =>
    !x.ok
      ? `${label} ERRORED in SDK (${String(x.error).slice(0, 80)})`
      : x.newId && /mango/i.test(String(x.answer))
        ? `${label} CONFIRMED (new id, fork remembers "${x.answer}")`
        : `${label} NOT as documented (new id ${x.newId}, answer "${x.answer}")`;
  const origUntouched = origAfterA === origEntries0 && origAfterB === origEntries0;
  return {
    answer: `CLI ${init0.claude_code_version}; ${verdict(a, 'forkSession()')}; ${verdict(b, 'Options.forkSession+resume')}; original transcript ${origUntouched ? 'untouched' : 'CHANGED'} (${origEntries0}->${origAfterA}->${origAfterB} entries)`,
    details: { sid, cwd, origEntries0, origAfterA, origAfterB, a, b },
  };
};
