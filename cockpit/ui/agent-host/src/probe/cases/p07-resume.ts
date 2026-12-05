import { openSession, scratchFolder, isResult, readTranscript, transcriptPath, PROJECTS_DIR, encodeCwd, type CaseFn } from '../lib.js';
import { resolveClaude } from '../../claude-path.js';
import { renameSession } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const text = (m: any) => (m.message?.content ?? []).filter?.((b: any) => b.type === 'text').map((b: any) => b.text).join('') ?? '';
const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });

interface CliRun {
  text: string;
  initSessionId: string | null;
  resultSeen: boolean;
  ms: number;
  stderr: string;
}

/**
 * Run `claude -p` and return once the first assistant text arrives, then kill it. In this environment the
 * CLI's -p process lingers after answering (a `result` line can take over a minute), so waiting for exit
 * only times out. Reports what the CLI said and which session id its init line carried.
 */
function cli(claude: string, cwd: string, args: string[]): Promise<CliRun> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(claude, [...args, '--output-format', 'stream-json', '--verbose'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let out = '';
    let initSessionId: string | null = null;
    let resultSeen = false;
    let stderr = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        p.kill();
      } catch {}
      setTimeout(() => resolve({ text: out, initSessionId, resultSeen, ms: Date.now() - t0, stderr: stderr.slice(0, 300) }), 1500);
    };
    p.stderr.on('data', (d) => (stderr += d));
    p.stdout.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line);
          if (m.type === 'system' && m.subtype === 'init') initSessionId = m.session_id;
          if (m.type === 'assistant') {
            const tx = text(m);
            if (tx) {
              out += tx;
              finish();
            }
          }
          if (m.type === 'result') {
            resultSeen = true;
            finish();
          }
        } catch {}
      }
    });
    p.on('close', finish);
    setTimeout(finish, 100_000);
  });
}

const sessionFiles = (cwd: string) => {
  try {
    return readdirSync(path.join(PROJECTS_DIR, encodeCwd(cwd))).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
};

export const run: CaseFn = async ({ rec }) => {
  const claude = await resolveClaude();
  // ---- Part A: a session the CLI wrote, resumed by the helper
  const cwdA = await scratchFolder('p07a');
  const sidA = randomUUID();
  const cliWrite = await cli(claude, cwdA, ['-p', 'Remember the secret word PINEAPPLE. Reply with the single word ok.', '--session-id', sidA]);
  const filesAfterCliWrite = sessionFiles(cwdA);
  const sA = await openSession({ cwd: cwdA, rec, resume: sidA, permissionMode: 'default', canUseTool: allow });
  sA.send('What was the secret word? Reply with just the word.');
  const initA = (await sA.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
  const resA = (await sA.waitFor(isResult, 120_000)) as any;
  sA.close();
  await sA.pump;
  const answerA = sA.messages.filter((m: any) => m.type === 'assistant').map(text).join(' ').trim();
  const filesAfterResume = sessionFiles(cwdA);

  // ---- Part B: a session the helper wrote, resumed by `claude --resume <id> -p ...`
  const cwdB = await scratchFolder('p07-owner-check');
  const sidB = randomUUID();
  const sB = await openSession({ cwd: cwdB, rec, sessionId: sidB, permissionMode: 'default', canUseTool: allow });
  sB.send('p07 probe: remember the secret word PINEAPPLE. Reply with the single word ok.');
  await sB.waitFor(isResult, 120_000);
  sB.close();
  await sB.pump;
  let renamed: string;
  try {
    await renameSession(sidB, 'p07 resume check (probe)', { dir: cwdB });
    renamed = 'renamed to "p07 resume check (probe)"';
  } catch (e) {
    renamed = `renameSession failed: ${e}`;
  }
  const filesBefore = sessionFiles(cwdB);
  const entriesBefore = (await readTranscript(cwdB, sidB)).length;
  const cliResume = await cli(claude, cwdB, ['--resume', sidB, '-p', 'Say ok, then repeat the secret word I told you earlier.']);
  const filesAfter = sessionFiles(cwdB);
  const trAfter = await readTranscript(cwdB, sidB).catch(() => []);
  const details = {
    partA: { cliWrite, sidA, helperInitSessionId: initA.session_id, helperAnswer: answerA, resultSubtype: resA.subtype, filesAfterCliWrite, filesAfterResume },
    partB: { sidB, cwdB, renamed, filesBefore, filesAfter, entriesBefore, entriesAfter: trAfter.length, cliResume, transcriptPath: transcriptPath(cwdB, sidB) },
  };
  return {
    answer: `A (CLI wrote, helper resumed): helper answered "${answerA}", extra files: ${filesAfterResume.length - filesAfterCliWrite.length}; B (helper wrote, CLI resumed): same session id ${cliResume.initSessionId === sidB}, files ${filesBefore.length}->${filesAfter.length}, entries ${entriesBefore}->${trAfter.length}, CLI said "${cliResume.text.slice(0, 60)}"; owner check folder ${cwdB} session ${sidB}`,
    details,
  };
};
