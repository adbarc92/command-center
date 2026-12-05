import { readdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Recorder, PROJECTS_DIR, SCRATCH_ROOT, SAMPLES_DIR, type CaseFn } from './lib.js';

const CASES = [
  'p01-queue-interrupt',
  'p02-exit-plan-mode',
  'p03-auto-classifier',
  'p04-commands-skill',
  'p05-config-parity',
  'p06-process-tree',
  'p07-resume',
  'p08-identity',
  'p09-auto-mode',
  'p10-failure-usage',
  'p11-idle-memory',
  'p12-priority',
  'p13-fork-session',
  'p14-should-query',
];

async function listProjects(): Promise<Set<string>> {
  try {
    return new Set(await readdir(PROJECTS_DIR));
  } catch {
    return new Set();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--p06-child') {
    const { child } = await import('./cases/p06-process-tree.js');
    await child(args[1]);
    return;
  }
  const only = args.filter((a) => !a.startsWith('--'));
  const before = await listProjects();
  const answers: Record<string, string> = {};
  for (const name of CASES) {
    if (only.length && !only.some((o) => name.startsWith(o))) continue;
    const rec = new Recorder(name);
    let answer: string;
    try {
      const mod = await import(`./cases/${name}.js`);
      const fn: CaseFn = mod.run;
      const r = await fn({ rec });
      answer = r.answer;
      rec.rec('out', { __probe_answer: r.answer, details: r.details ?? null });
    } catch (e) {
      answer = `ERROR: ${(e as Error).stack ?? e}`;
      rec.rec('out', { __probe_answer: answer });
    }
    await rec.save();
    answers[name] = answer;
    console.log(`${name}: ${answer.split('\n')[0]}`);
  }
  const after = await listProjects();
  const created = [...after].filter((p) => !before.has(p) && p.toLowerCase().includes('chat-probe'));
  const manifest = path.join(SCRATCH_ROOT, 'created-projects.json');
  let prev: string[] = [];
  try {
    prev = JSON.parse(await readFile(manifest, 'utf8'));
  } catch {}
  const all = [...new Set([...prev, ...created])];
  await writeFile(manifest, JSON.stringify(all, null, 1));
  console.log(`\n~/.claude/projects folders created (for cleanup), recorded in ${manifest}:`);
  for (const c of all) console.log('  ' + path.join(PROJECTS_DIR, c));
  console.log(`samples in ${SAMPLES_DIR}`);
  await writeFile(path.join(SCRATCH_ROOT, 'last-answers.json'), JSON.stringify(answers, null, 1));
}
main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
