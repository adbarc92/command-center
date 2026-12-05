import { openSession, scratchFolder, isResult, type CaseFn } from '../lib.js';

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p02');
  const calls: any[] = [];
  const s = await openSession({
    cwd,
    rec,
    permissionMode: 'plan',
    canUseTool: async (toolName, input, opts) => {
      const { signal, ...rest } = opts as any;
      calls.push({ toolName, input, opts: rest });
      return { behavior: 'allow', updatedInput: input };
    },
  });
  s.send('Make a tiny 2-step plan to add one line to README.md. Only plan, then present the plan for approval using ExitPlanMode.');
  const res = (await s.waitFor(isResult, 180_000)) as any;
  s.close();
  await s.pump;
  const exit = calls.find((c) => c.toolName === 'ExitPlanMode');
  const names = s.messages
    .filter((m: any) => m.type === 'assistant')
    .flatMap((m: any) => m.message.content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.name));
  const toolResults = s.messages
    .filter((m: any) => m.type === 'user')
    .flatMap((m: any) => (Array.isArray(m.message.content) ? m.message.content.filter((b: any) => b.type === 'tool_result') : []));
  // Second part: AskUserQuestion, answered programmatically through canUseTool.
  const cwd2 = await scratchFolder('p02q');
  const qcalls: any[] = [];
  const s2 = await openSession({
    cwd: cwd2,
    rec,
    permissionMode: 'default',
    canUseTool: async (toolName, input, opts) => {
      const { signal, ...rest } = opts as any;
      qcalls.push({ toolName, input, opts: rest });
      if (toolName === 'AskUserQuestion') {
        const questions = (input as any).questions as any[];
        const answers: Record<string, string> = {};
        for (const q of questions) answers[q.question] = q.options?.[0]?.label ?? 'x';
        return { behavior: 'allow', updatedInput: { ...input, answers } };
      }
      return { behavior: 'allow', updatedInput: input };
    },
  });
  s2.send('Use the AskUserQuestion tool to ask me whether I prefer red or blue (two options), then reply with my choice only.');
  await s2.waitFor(isResult, 180_000);
  s2.close();
  await s2.pump;
  const q = qcalls.find((c) => c.toolName === 'AskUserQuestion');
  const qResults = s2.messages
    .filter((m: any) => m.type === 'user')
    .flatMap((m: any) => (Array.isArray(m.message.content) ? m.message.content.filter((b: any) => b.type === 'tool_result') : []));
  rec.rec('out', { __askUserQuestion: { call: q ?? null, toolResults: qResults, finalText: s2.messages.filter((m: any) => m.type === 'assistant').map((m: any) => JSON.stringify(m.message.content)).slice(-1) } });
  return {
    answer: `AskUserQuestion via canUseTool: ${q ? 'YES, input keys ' + Object.keys(q.input).join(',') + '; question keys ' + Object.keys(q.input.questions[0]).join(',') : 'NO'}. ` + (exit
      ? `ExitPlanMode ARRIVES via canUseTool: input keys ${Object.keys(exit.input).join(',')}; opts keys ${Object.keys(exit.opts).join(',')}`
      : `ExitPlanMode did NOT reach canUseTool (calls: ${calls.map((c) => c.toolName).join(',') || 'none'}; tool_use names: ${names.join(',')})`),
    details: { calls, toolUseNames: names, toolResults, resultSubtype: res.subtype, mode: res.permission_mode ?? null },
  };
};
