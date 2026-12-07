// sessions.mjs: long Claude Code transcripts for the soak run, in a scratch CLAUDE_CONFIG_DIR.
//
//   node tools/perf/sessions.mjs make <configDir> <cwd> <count> <entries>
//
// Writes <count> transcripts to <configDir>/projects/<cwd key>/<id>.jsonl, as Claude Code writes
// them: the first is one turn of <entries> entries (a question, then calls, results and steps), the
// rest are <entries>/5 entries each in short turns (a question, a call, its result, a step, an
// answer). The shapes are those of `bigSession` in cockpit/ui/src/lib/sessions/testing/big-session.ts.
// Prints the session ids as a JSON array, the long one first.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The folder name Claude Code files a working directory's transcripts under. */
export const cwdKey = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

const STEP_TEXT = (n) =>
  `Step ${n} is done. I read the file and changed **one** function: \`step${n}()\` now returns early when the list is empty.\n\n` +
  `- the test for it passes\n- nothing else uses it\n\nNext I look at step ${n + 1}.`;

/** The lines of one transcript: `entries` of them, in a single turn or in turns of five. */
export function transcriptLines({ sessionId, cwd, entries, shape, startMs = Date.now() - entries * 2000 }) {
  const lines = [];
  let parent = null;
  let n = 0;
  const base = () => ({
    parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId, version: '2.1.0', gitBranch: 'main',
    uuid: randomUUID(), timestamp: new Date(startMs + lines.length * 2000).toISOString(),
  });
  const push = (line) => { lines.push(line); parent = line.uuid; };
  const usage = { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 20000, output_tokens: 120 };
  const assistant = (content, stopReason) => ({
    ...base(), type: 'assistant', requestId: `req_fake_${lines.length}`,
    message: { model: 'claude-opus-5-5', id: `msg_fake_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage },
  });
  const question = (text) => ({ ...base(), type: 'user', permissionMode: 'auto', message: { role: 'user', content: text } });
  const call = (id, k) => assistant([{ type: 'tool_use', id, name: 'Read', input: { file_path: `${cwd}\\src\\step${k}.ts` } }], 'tool_use');
  const result = (id, k) => ({
    ...base(), type: 'user',
    message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: `export function step${k}(list) {\n  return list.map((x) => x + ${k});\n}\n` }] },
  });
  const step = (k, stopReason) => assistant([{ type: 'text', text: STEP_TEXT(k) }], stopReason);

  if (shape === 'one-turn') {
    push(question('Do the big job: go through every step and fix it.'));
    while (lines.length < entries) {
      const id = `toolu_fake_${++n}`;
      for (const next of [() => call(id, n), () => result(id, n), () => step(n, lines.length + 1 >= entries ? 'end_turn' : null)]) {
        if (lines.length < entries) push(next());
      }
    }
  } else {
    while (lines.length < entries) {
      const id = `toolu_fake_${++n}`;
      const turn = [() => question(`Question ${n}: what does step ${n} do?`), () => call(id, n), () => result(id, n), () => step(n, null), () => assistant([{ type: 'text', text: `Answer ${n}: it adds ${n}.` }], 'end_turn')];
      for (const next of turn) if (lines.length < entries) push(next());
    }
  }
  return lines;
}

export function make(configDir, cwd, count, entries) {
  const dir = path.join(configDir, 'projects', cwdKey(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const ids = [];
  for (let i = 0; i < count; i++) {
    const sessionId = randomUUID();
    const lines = transcriptLines({ sessionId, cwd, entries: i === 0 ? entries : Math.max(1, Math.floor(entries / 5)), shape: i === 0 ? 'one-turn' : 'turns' });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    ids.push(sessionId);
  }
  return ids;
}

const [cmd, configDir, cwd, count, entries] = process.argv.slice(2);
if (path.basename(process.argv[1] ?? '') === 'sessions.mjs') {
  if (cmd !== 'make' || !configDir || !cwd || !(Number(count) > 0) || !(Number(entries) > 0)) {
    console.error('usage: node tools/perf/sessions.mjs make <configDir> <cwd> <count> <entries>');
    process.exit(2);
  }
  console.log(JSON.stringify(make(path.resolve(configDir), path.resolve(cwd), Number(count), Number(entries))));
}
