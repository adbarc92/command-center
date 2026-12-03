import { openSession, scratchFolder, isResult, sleep, Recorder, type CaseFn } from '../lib.js';
import { addProjectConfig } from '../scratch-config.js';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface Proc {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
  CreationDate: string;
}

function snapshot(): Proc[] {
  const ps = `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n='CreationDate';e={$_.CreationDate.ToString('o')}} | ConvertTo-Json -Compress`;
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return JSON.parse(out);
}
function descendants(all: Proc[], root: number): Proc[] {
  const out: Proc[] = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.shift()!;
    for (const c of all) if (c.ParentProcessId === p && c.ProcessId !== p && !out.some((o) => o.ProcessId === c.ProcessId)) (out.push(c), queue.push(c.ProcessId));
  }
  return out;
}
function windows(pids: number[]): Record<number, string> {
  if (!pids.length) return {};
  const ps = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object Id,MainWindowTitle | ConvertTo-Json -Compress`;
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
  if (!out) return {};
  const j = JSON.parse(out);
  const arr = Array.isArray(j) ? j : [j];
  return Object.fromEntries(arr.map((x: any) => [x.Id, x.MainWindowTitle]));
}
const short = (p: Proc) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, cmd: (p.CommandLine ?? '').slice(0, 140) });

/** Runs in the child process: one session with a foreground and a background Bash command. */
export async function child(cwd: string) {
  const rec = new Recorder('p06-child-unused');
  const s = await openSession({
    cwd,
    rec,
    permissionMode: 'default',
    canUseTool: async (_n, input) => ({ behavior: 'allow', updatedInput: input }),
  });
  s.send('Do two things in order. First use the Bash tool with run_in_background true to run `ping -n 91 127.0.0.1`. Then use Bash in the foreground to run `ping -n 92 127.0.0.1`. Then say done.');
  await s.waitFor(isResult, 300_000).catch(() => null);
  s.close();
}

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p06');
  await addProjectConfig(cwd);
  const runJs = fileURLToPath(new URL('../run.js', import.meta.url));
  const kid = spawn(process.execPath, [runJs, '--p06-child', cwd], { windowsHide: true, stdio: 'ignore' });
  const kidPid = kid.pid!;
  const start = Date.now();
  let tree: Proc[] = [];
  let sawBg = false;
  let sawFg = false;
  while (Date.now() - start < 120_000) {
    await sleep(2000);
    tree = descendants(snapshot(), kidPid);
    sawBg = tree.some((p) => /ping(\.exe)?\s.*-n 91/i.test(p.CommandLine ?? '') && p.Name.toLowerCase() === 'ping.exe');
    sawFg = tree.some((p) => /-n 92/.test(p.CommandLine ?? '') && p.Name.toLowerCase() === 'ping.exe');
    if (sawBg && sawFg) break;
  }
  const before = tree.slice();
  const win = windows(before.map((p) => p.ProcessId));
  const conhosts = before.filter((p) => p.Name.toLowerCase() === 'conhost.exe' || p.Name.toLowerCase() === 'openconsole.exe');
  rec.rec('out', { __tree_before_kill: before.map(short), kidPid, sawBg, sawFg, windowsOwnedByDescendants: win });
  // the hard kill: the helper parent only, no /T
  let killOut = '';
  try {
    killOut = execFileSync('taskkill', ['/F', '/PID', String(kidPid)], { encoding: 'utf8', windowsHide: true });
  } catch (e) {
    killOut = String(e);
  }
  await sleep(5000);
  const nowAll = snapshot();
  const survivors = before.filter((b) => nowAll.some((n) => n.ProcessId === b.ProcessId && n.CreationDate === b.CreationDate));
  const parentGone = !nowAll.some((n) => n.ProcessId === kidPid);
  rec.rec('out', { __killOut: killOut.trim(), parentGone, survivors: survivors.map(short) });
  // clean up the survivors so the probe leaves no strays
  for (const p of survivors) {
    try {
      execFileSync('taskkill', ['/F', '/PID', String(p.ProcessId)], { windowsHide: true, stdio: 'ignore' });
    } catch {}
  }
  const label = (p: Proc) => `${p.Name}${/-n 9[12]/.test(p.CommandLine ?? '') ? '(' + /-n 9[12]/.exec(p.CommandLine!)![0] + ')' : ''}`;
  return {
    answer: `tree had ${before.length} descendants (${before.map(label).join(', ')}); after taskkill /F /PID (no /T) ${survivors.length} SURVIVED: ${survivors.map(label).join(', ') || 'none'}; console windows: ${Object.keys(win).length} descendants own a window, ${conhosts.length} conhost children`,
    details: { before: before.map(short), survivors: survivors.map(short), windows: win, sawBg, sawFg },
  };
};
