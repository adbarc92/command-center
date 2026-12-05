import { openSession, scratchFolder, isResult, readTranscript, sleep, type CaseFn } from '../lib.js';
import { randomUUID } from 'node:crypto';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p01');
  const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow });
  const timeline: Record<string, number> = {};
  // Part A: a message sent during a long Bash call
  s.send('Run `ping -n 16 127.0.0.1` with the Bash tool (foreground), then reply with the single word done.');
  await s.waitFor((m) => m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use' && b.name === 'Bash'));
  timeline.bashToolUseSeen = rec.now();
  await sleep(3000);
  const u2 = randomUUID();
  timeline.midTurnSent = rec.now();
  s.send('Also include the word BANANA in your final reply.', u2);
  const sawU2 = s.waitFor((m) => JSON.stringify(m).includes(u2)).then(() => (timeline.firstStreamMentionOfU2 = rec.now()), () => {});
  const toolResult = s.waitFor((m) => m.type === 'user' && Array.isArray(m.message?.content) && m.message.content.some((b: any) => b.type === 'tool_result'));
  await toolResult;
  timeline.bashToolResultSeen = rec.now();
  const res1 = (await s.waitFor(isResult)) as any;
  timeline.firstResultSeen = rec.now();
  await sleep(500);
  const finalText = s.messages.filter((m: any) => m.type === 'assistant').map((m: any) => m.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('')).join(' | ');
  const results = s.messages.filter(isResult).length;
  // Part B: send while busy, then interrupt with a message queued
  const nResultsBefore = results;
  s.send('Run `ping -n 20 127.0.0.1` with the Bash tool (foreground), then reply done2.');
  await s.waitFor((m) => m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use' && b.name === 'Bash') && m !== s.messages.find((x: any) => x.type === 'assistant' && x.message?.content?.some((b: any) => b.type === 'tool_use')));
  await sleep(1500);
  const u3 = randomUUID();
  const u4 = randomUUID();
  s.send('QUEUED-THREE: say three', u3);
  s.send('QUEUED-FOUR: say four', u4);
  await sleep(500);
  timeline.interruptCalled = rec.now();
  let intr: unknown;
  try {
    intr = await s.q.interrupt();
  } catch (e) {
    intr = `ERR ${e}`;
  }
  timeline.interruptReturned = rec.now();
  rec.rec('out', { __interrupt_return: intr ?? null, u3, u4 });
  // wait for things to settle
  await sleep(15000);
  const after = s.messages.slice();
  const resultsAfter = after.filter(isResult).length;
  // Part C: interrupt({cancelQueued:true}) (a runtime option the typed signature does not show)
  const nBeforeC = s.messages.length;
  s.send('Run `ping -n 20 127.0.0.1` with the Bash tool (foreground), then reply doneC.');
  await s.waitFor((m) => s.messages.indexOf(m) >= nBeforeC && m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use' && b.name === 'Bash'));
  await sleep(1500);
  const u5 = randomUUID();
  const u6 = randomUUID();
  s.send('QUEUED-FIVE: say five', u5);
  s.send('QUEUED-SIX: say six', u6);
  await sleep(500);
  let intrC: unknown;
  try {
    intrC = await (s.q as any).interrupt({ cancelQueued: true });
  } catch (e) {
    intrC = `ERR ${e}`;
  }
  rec.rec('out', { __interrupt_cancelQueued_return: intrC ?? null, u5, u6 });
  await sleep(8000);
  const ranAfterC = s.messages.slice(nBeforeC).filter((m: any) => m.type === 'result').length;
  const lifecycleC = s.messages.slice(nBeforeC).filter((m: any) => m.type === 'command_lifecycle').map((m: any) => `${String(m.command_uuid).slice(0, 6)}:${m.state}`);
  s.close();
  await s.pump;
  const tr = await readTranscript(cwd, s.sessionId).catch(() => []);
  const mergedEntries = tr.filter((e: any) => e.type === 'user' && typeof e.message?.content === 'string' && /QUEUED-THREE/.test(e.message.content));
  rec.rec('out', { __merged_batch_check: { sentUuids: [u3, u4], entries: mergedEntries.map((e: any) => ({ uuid: e.uuid, content: e.message.content })), equal_uuid_is_last: mergedEntries.some((e: any) => e.uuid === u4), equal_uuid_is_first: mergedEntries.some((e: any) => e.uuid === u3), anyEntryWithFirstUuid: tr.some((e: any) => e.uuid === u3) } });
  const trKinds = tr.map((e: any) => `${e.type}${e.attachment ? ':' + e.attachment.type + (e.attachment.commandMode ? '/' + e.attachment.commandMode : '') : ''}`);
  const details = {
    timeline,
    finalTextPartA: finalText,
    sentU2: u2,
    resultSubtypeA: res1.subtype,
    interruptReturn: intr ?? null,
    interruptReturnType: Array.isArray(intr) ? 'array' : typeof intr,
    u3,
    u4,
    resultsBeforePartB: nResultsBefore,
    resultsAfterInterruptSettle: resultsAfter,
    transcriptKinds: trKinds,
    cancelQueued: { return: intrC ?? null, u5, u6, resultsAfterInterruptC: ranAfterC, lifecycle: lifecycleC },
  };
  const bananaInA = /banana/i.test(finalText);
  return {
    answer: `mid-turn msg ${bananaInA ? 'REACHED agent before turn end (BANANA in same turn reply)' : 'did NOT affect the same turn'}; interrupt() returned ${JSON.stringify(intr)}`,
    details,
  };
};
