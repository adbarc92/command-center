import { openSession, closing, scratchFolder, isResult, readTranscript, sleep, type CaseFn, type Recorder } from '../lib.js';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const MODEL = 'haiku';
const text = (m: any) => (Array.isArray(m.message?.content) ? m.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') : '');
const blockText = (b: any) => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => c.text ?? '').join('') : '');

interface PartOut {
  mode: string;
  pingSeconds: number;
  cliVersion: string | null;
  sentAt: number;
  markerAt: number | null;
  markerBeforeFirstResult: boolean;
  bashResultAt: number | null;
  bashResult: string;
  bashIsError: boolean | null;
  bashOutcome: 'completed' | 'backgrounded' | 'interrupted' | 'unknown';
  results: { t: number; subtype: string; hasMarker: boolean }[];
  systemSubtypes: string[];
  transcriptEntry: unknown;
  verdict: string;
}

/**
 * 'later' as documented: the running turn still wrote its own reply ("done"), and only then did the
 * message run, as a turn of its own (a second result).
 */
export function laterVerdict(markerBeforeFirstResult: boolean, firstReply: string, resultCount: number): string {
  const replied = /done/i.test(firstReply);
  return !markerBeforeFirstResult && replied && resultCount >= 2
    ? 'CONFIRMED: waited for the end of the turn, then ran as its own turn'
    : `NOT as documented (same turn ${markerBeforeFirstResult}, first reply "${firstReply.slice(0, 20)}", results ${resultCount})`;
}

/**
 * One SDKUserMessage sent with `extra` while a foreground Bash `ping` runs, in a fresh session.
 * Reports when the marker word first appeared in assistant text, what happened to the Bash call,
 * and how many turns (results) the session ran.
 */
async function part(rec: Recorder, mode: string, pingSeconds: number, extra: Partial<SDKUserMessage>, settleMs: number): Promise<PartOut> {
  const cwd = await scratchFolder(`p12-${mode}`);
  const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow, extra: { model: MODEL } });
  rec.rec('out', { __part: mode });
  const n0 = s.messages.length;
  const marker = `MARK${mode.replace(/[^A-Z]/gi, '').toUpperCase()}`;
  const u = randomUUID();
  const stamps = new Map<unknown, number>();
  const stampAll = () => s.messages.forEach((m) => stamps.has(m) || stamps.set(m, rec.now()));
  let ticker: ReturnType<typeof setInterval> | undefined;
  const { bashId, sentAt, nSend } = await closing(s, async () => {
    s.send(`Run \`ping -n ${pingSeconds} 127.0.0.1\` with the Bash tool in the foreground (do not run it in the background), then reply with the single word done.`);
    const bashUse = await s.waitFor((m) => s.messages.indexOf(m) >= n0 && m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use' && b.name === 'Bash'));
    const bashId: string = bashUse.message.content.find((b: any) => b.type === 'tool_use' && b.name === 'Bash').id;
    await sleep(2500);
    const sentAt = rec.now();
    const nSend = s.messages.length;
    ticker = setInterval(stampAll, 50);
    s.send(`Reply with the single word ${marker} and nothing else.`, u, extra);
    try {
      await s.waitFor((m) => s.messages.indexOf(m) >= nSend && isResult(m), 120_000);
    } catch {}
    stampAll();
    // Let later turns (a 'later' message, a background-task notification) run.
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline) {
      await sleep(500);
      stampAll();
      if (mode === 'later' && s.messages.slice(nSend).filter(isResult).length >= 2) break;
    }
    clearInterval(ticker);
    stampAll();
    return { bashId, sentAt, nSend };
  }).finally(() => clearInterval(ticker));
  const init = s.messages.find((m: any) => m.type === 'system' && m.subtype === 'init') as any;
  const after = s.messages.slice(n0);
  const tOf = (m: unknown) => stamps.get(m) ?? -1;
  const markerMsg = after.find((m: any) => m.type === 'assistant' && text(m).toUpperCase().includes(marker));
  const resultMsgs = after.filter(isResult) as any[];
  const firstResultAfterSend = resultMsgs.find((m) => s.messages.indexOf(m) >= nSend);
  const bashResMsg = after.find((m: any) => m.type === 'user' && Array.isArray(m.message?.content) && m.message.content.some((b: any) => b.type === 'tool_result' && b.tool_use_id === bashId)) as any;
  const bashBlock = bashResMsg?.message.content.find((b: any) => b.type === 'tool_result' && b.tool_use_id === bashId);
  const bashResult = bashBlock ? blockText(bashBlock).slice(0, 300) : '';
  const bashOutcome: PartOut['bashOutcome'] = !bashBlock
    ? 'unknown'
    : /background/i.test(bashResult) || bashResMsg?.tool_use_result?.backgroundTaskId
      ? 'backgrounded'
      : /interrupt/i.test(bashResult)
        ? 'interrupted'
        : /reply from|packets|bytes=/i.test(bashResult)
          ? 'completed'
          : 'unknown';
  const markerAt = markerMsg ? tOf(markerMsg) : null;
  const markerBeforeFirstResult = !!markerMsg && !!firstResultAfterSend && s.messages.indexOf(markerMsg) < s.messages.indexOf(firstResultAfterSend);
  const results = resultMsgs.map((r) => ({ t: tOf(r), subtype: r.subtype, hasMarker: String(r.result ?? '').toUpperCase().includes(marker) }));
  const systemSubtypes = after.filter((m: any) => m.type === 'system' && m.subtype !== 'init').map((m: any) => `${m.subtype}${m.task_type ? ':' + m.task_type : ''}${m.status ? ':' + m.status : ''}`);
  const tr = await readTranscript(cwd, s.sessionId).catch(() => []);
  const entry = tr.find((e: any) => e.uuid === u || JSON.stringify(e).includes(marker) && e.type !== 'assistant');
  const transcriptEntry = entry ? { type: entry.type, attachment: entry.attachment?.type ?? null, commandMode: entry.attachment?.commandMode ?? null, uuidMatches: entry.uuid === u, origin: entry.origin ?? null, content: JSON.stringify(entry.message?.content ?? entry.attachment?.prompt ?? null).slice(0, 160) } : null;
  const pingEndsAt = sentAt + (pingSeconds - 1) * 1000 - 2500;
  const bashResultAt = bashResMsg ? tOf(bashResMsg) : null;
  let verdict: string;
  if (!markerMsg) verdict = 'marker never answered';
  else if (mode === 'next') verdict = markerBeforeFirstResult && bashOutcome === 'completed' && !!bashResMsg && s.messages.indexOf(markerMsg) > s.messages.indexOf(bashResMsg) ? 'CONFIRMED: read in the same turn after the running tool call finished' : `NOT as documented (same turn ${markerBeforeFirstResult}, bash ${bashOutcome})`;
  else if (mode === 'later') verdict = laterVerdict(markerBeforeFirstResult, String(resultMsgs[0]?.result ?? ''), results.length);
  else {
    // Did the turn running when the message arrived still write its own reply ("done")?
    const first = resultMsgs[0];
    const firstTurn = first && /done/i.test(String(first.result ?? '')) ? 'original turn finished its reply' : `original turn ended WITHOUT its reply (result "${String(first?.result ?? '').slice(0, 20)}")`;
    verdict = `bash ${bashOutcome}; ${firstTurn}; marker ${markerAt! - sentAt} ms after send (ping would end ~${Math.max(0, pingEndsAt - sentAt)} ms) = ${markerAt! < pingEndsAt ? 'read AT ONCE' : 'read only after the tool call finished'}`;
  }
  return { mode, pingSeconds, cliVersion: init?.claude_code_version ?? null, sentAt, markerAt, markerBeforeFirstResult, bashResultAt, bashResult, bashIsError: bashBlock?.is_error ?? null, bashOutcome, results, systemSubtypes, transcriptEntry, verdict };
}

export const run: CaseFn = async ({ rec }) => {
  const next = await part(rec, 'next', 10, { priority: 'next' }, 3000);
  const later = await part(rec, 'later', 10, { priority: 'later' }, 60_000);
  const nowHuman = await part(rec, 'now-human', 30, { priority: 'now', origin: { kind: 'human' } }, 35_000);
  const nowBare = await part(rec, 'now-bare', 30, { priority: 'now' }, 10_000);
  const parts = { next, later, nowHuman, nowBare };
  return {
    answer: `CLI ${next.cliVersion}; next: ${next.verdict}; later: ${later.verdict}; now+human: ${nowHuman.verdict}; now (no origin): ${nowBare.verdict}`,
    details: parts,
  };
};
