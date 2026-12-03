import { openSession, scratchFolder, isResult, readTranscript, sleep, type CaseFn } from '../lib.js';

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p04');
  // Before any message: does supportedCommands() answer on a session that has been opened but not sent to?
  const s0 = await openSession({ cwd: await scratchFolder('p04pre'), rec, permissionMode: 'default' });
  const early = await Promise.race([
    s0.q.supportedCommands().then((c: any[]) => `answered with ${c.length} entries`).catch((e: unknown) => `error ${e}`),
    sleep(25_000).then(() => 'no answer in 25s'),
  ]);
  s0.close();
  rec.rec('out', { __supportedCommands_before_first_message: early });
  const s = await openSession({
    cwd,
    rec,
    permissionMode: 'default',
    // deny every tool: we only need to see that the skill is invoked, not let it write files
    canUseTool: async () => ({ behavior: 'deny', message: 'probe p04: tools are denied, just stop' }),
  });
  // supportedCommands() needs the session started: send the skill as text, then ask for the list.
  s.send('/handoff');
  const init = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
  const cmds = await s.q.supportedCommands();
  rec.rec('out', { __supportedCommands: cmds });
  await sleep(6000);
  try {
    await s.q.interrupt();
  } catch {}
  await s.waitFor(isResult, 120_000).catch(() => null);
  s.close();
  await s.pump;
  const userMsgs = s.messages
    .filter((m: any) => m.type === 'user')
    .map((m: any) => (typeof m.message.content === 'string' ? m.message.content : JSON.stringify(m.message.content)).slice(0, 300));
  const assist = s.messages
    .filter((m: any) => m.type === 'assistant')
    .map((m: any) => JSON.stringify(m.message.content.map((b: any) => ({ type: b.type, name: b.name, input: b.input && JSON.stringify(b.input).slice(0, 120), text: b.text?.slice(0, 120) }))));
  const tr = await readTranscript(cwd, s.sessionId).catch(() => []);
  const trUser = tr.filter((e: any) => e.type === 'user').map((e: any) => JSON.stringify(e.message?.content).slice(0, 300));
  const handoff = cmds.find((c: any) => c.name === 'handoff');
  return {
    answer: `before first message: ${early}; supportedCommands: ${cmds.length} entries, keys ${Object.keys(cmds[0] ?? {}).join(',')}; handoff=${JSON.stringify(handoff)}; skill expansion seen in stream user msgs: ${userMsgs.some((u) => /command-name|handoff/i.test(u))}`,
    details: { initSlashCommands: init.slash_commands, initSkills: init.skills, firstCommands: cmds.slice(0, 5), handoff, userMsgs, assist, transcriptUser: trUser },
  };
};
