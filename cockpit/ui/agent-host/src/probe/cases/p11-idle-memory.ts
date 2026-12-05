import { openSession, scratchFolder, isResult, sleep, type CaseFn } from '../lib.js';
import { execFileSync } from 'node:child_process';

function procs(rootPid: number) {
  const ps = `$all = Get-CimInstance Win32_Process; function D($p){ $all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { $_; D $_.ProcessId } }; $mine = @($all | Where-Object { $_.ProcessId -eq ${rootPid} }) + @(D ${rootPid}); $mine | Select-Object ProcessId,Name,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress`;
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const j = JSON.parse(out);
  return (Array.isArray(j) ? j : [j]).map((p: any) => ({ pid: p.ProcessId, name: p.Name, workingSetMB: Math.round(p.WorkingSetSize / 1048576), privateMB: Math.round(p.PrivatePageCount / 1048576) }));
}

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p11');
  const base = procs(process.pid);
  const s = await openSession({ cwd, rec, permissionMode: 'default' });
  s.send('Reply with the single word ok.');
  await s.waitFor(isResult, 90_000);
  const samples: { atSec: number; procs: ReturnType<typeof procs> }[] = [];
  const total = (ps: ReturnType<typeof procs>) => ps.reduce((a, p) => a + p.workingSetMB, 0);
  for (const at of [2, 30, 60, 120, 180]) {
    const wait = at * 1000 - (samples.length ? samples[samples.length - 1].atSec * 1000 : 0);
    await sleep(wait);
    samples.push({ atSec: at, procs: procs(process.pid) });
  }
  s.close();
  await s.pump;
  const claudeOnly = (ps: ReturnType<typeof procs>) => ps.filter((p) => p.name !== 'node.exe' || p.pid !== process.pid).reduce((a, p) => a + p.workingSetMB, 0);
  const line = samples.map((x) => `${x.atSec}s=${claudeOnly(x.procs)}MB`).join(' ');
  return {
    answer: `idle channel (children of helper): ${line}; helper node itself ${base[0]?.workingSetMB}MB baseline`,
    details: { base, samples, childProcessNames: samples[0].procs.map((p) => p.name) },
  };
};
