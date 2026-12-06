import { openSession, closing, scratchFolder, isResult, readTranscript, sleep, type CaseFn } from '../lib.js';
import { randomUUID } from 'node:crypto';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const MODEL = 'haiku';
const text = (m: any) => (Array.isArray(m.message?.content) ? m.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') : '');

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p14');
  const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow, extra: { model: MODEL } });
  const u = randomUUID();
  const { init, turnStarted, quietResults, quietKinds, res, answer } = await closing(s, async () => {
    s.send('p14 probe. Reply with the single word ok.');
    const init = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
    await s.waitFor(isResult, 120_000);
    // A message appended with shouldQuery:false: it should start no turn.
    const n1 = s.messages.length;
    s.send('Context note from the host: the secret word is PAPAYA.', u, { shouldQuery: false });
    await sleep(8000);
    const quiet = s.messages.slice(n1);
    // The CLI may still emit a bare result frame; a model call shows as assistant output or num_turns > 0.
    const turnStarted = quiet.some((m: any) => m.type === 'assistant' || (isResult(m) && (m.num_turns ?? 0) > 0));
    const quietResults = quiet.filter(isResult).map((m: any) => ({ subtype: m.subtype, result: m.result, num_turns: m.num_turns, duration_api_ms: m.duration_api_ms, output_tokens: m.usage?.output_tokens }));
    const quietKinds = quiet.map((m: any) => `${m.type}${m.subtype ? ':' + m.subtype : ''}`);
    // The next ordinary message: does the model see the note?
    const n2 = s.messages.length;
    s.send('What is the secret word from the host note? Reply with just the word, or NONE if there was no note.');
    const res = (await s.waitFor((m) => s.messages.indexOf(m) >= n2 && isResult(m), 120_000)) as any;
    const answer = s.messages.slice(n2).filter((m: any) => m.type === 'assistant').map(text).join(' ').trim();
    return { init, turnStarted, quietResults, quietKinds, res, answer };
  });
  const tr = await readTranscript(cwd, s.sessionId).catch(() => []);
  const entries = tr.filter((e: any) => JSON.stringify(e.message?.content ?? e.attachment ?? '').includes('PAPAYA') && e.type !== 'assistant');
  const entryInfo = entries.map((e: any) => ({ type: e.type, uuidMatches: e.uuid === u, attachment: e.attachment?.type ?? null, content: JSON.stringify(e.message?.content ?? e.attachment).slice(0, 160) }));
  const sawIt = /papaya/i.test(answer);
  const emptyResult = quietResults.length ? ` (but the CLI emitted ${quietResults.length} empty result frame(s), num_turns ${quietResults.map((r) => r.num_turns).join(',')})` : '';
  const verdict = !turnStarted && sawIt ? `CONFIRMED: appended without a model call, seen by the next turn${emptyResult}` : `NOT as documented (turn started ${turnStarted}, next answer "${answer}")`;
  return {
    answer: `CLI ${init.claude_code_version}; shouldQuery:false ${verdict}; transcript entries with the note: ${entryInfo.map((e) => `${e.type}${e.attachment ? ':' + e.attachment : ''}${e.uuidMatches ? '(same uuid)' : ''}`).join(',') || 'none'}`,
    details: { quietKinds, quietResults, turnStarted, answer, resultSubtype: res.subtype, entryInfo, sessionId: s.sessionId, cwd },
  };
};
