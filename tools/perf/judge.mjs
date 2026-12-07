// judge.mjs: the soak run's verdict on monitor samples (readSamples in monitor-lib.mjs) against
// budgets.json.
//
//   node tools/perf/judge.mjs <samples.ndjson> <windows.json> [budgets.json]
//   exit 0 pass, 1 a budget broken, 2 the run was invalid
//
// - CPU: the renderers' cpuTime deltas over a window's wall time, in % of one core; the whole
//   window, not a peak. A renderer that came or went inside the window counts for the samples it
//   was in.
// - Slopes: least squares over every sample, in MB per 10 minutes, of the JS heap (page plus
//   workers) and of the private bytes of all WebView2 processes.
// - Invalid: any sample whose page was not `visible`, or a window with fewer than two samples.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSamples } from './monitor-lib.mjs';

const MB = 1024 * 1024;
const TEN_MIN_MS = 600_000;

/** Least-squares slope of [ms, value] points, per 10 minutes. */
export function slopePer10Min(points) {
  const n = points.length;
  if (n < 2) return 0;
  const mx = points.reduce((s, [x]) => s + x, 0) / n;
  const my = points.reduce((s, [, y]) => s + y, 0) / n;
  let num = 0;
  let den = 0;
  for (const [x, y] of points) { num += (x - mx) * (y - my); den += (x - mx) ** 2; }
  return den === 0 ? 0 : (num / den) * TEN_MIN_MS;
}

const time = (s) => Date.parse(s.at);
const heapBytes = (s) => s.targets.reduce((sum, t) => sum + (t.heap?.usedSize ?? 0), 0);
const privateBytes = (s) => Object.values(s.privateBytes ?? {}).reduce((sum, b) => sum + (b ?? 0), 0);
const domNodes = (s) => s.targets.find((t) => t.kind === 'page')?.metrics?.Nodes;

/** Renderer CPU over a window, in % of a core, and per renderer pid. */
export function windowCpu(samples, window, type = 'renderer') {
  const from = Date.parse(window.start);
  const to = Date.parse(window.end);
  const inside = samples.filter((s) => time(s) >= from && time(s) <= to && Array.isArray(s.processes));
  if (inside.length < 2) return null;
  const wall = (time(inside.at(-1)) - time(inside[0])) / 1000;
  const first = new Map();
  const last = new Map();
  for (const s of inside) {
    for (const p of s.processes) {
      if (p.type.toLowerCase() !== type.toLowerCase()) continue;
      if (!first.has(p.id)) first.set(p.id, p.cpuTime);
      last.set(p.id, p.cpuTime);
    }
  }
  const perPid = {};
  let total = 0;
  for (const [pid, start] of first) {
    const used = Math.max(0, last.get(pid) - start);
    perPid[pid] = (100 * used) / wall;
    total += used;
  }
  return { pct: (100 * total) / wall, perPid, samples: inside.length, wallSec: wall };
}

/** The verdict: { ok, valid, metrics, lines }. */
export function judge(samples, budgets, windows) {
  const lines = [];
  let valid = true;
  const invalid = (why) => { valid = false; lines.push(`INVALID ${why}`); };
  if (samples.length < 2) invalid(`only ${samples.length} samples`);
  const notVisible = samples.filter((s) => s.visibility !== 'visible');
  if (notVisible.length) invalid(`${notVisible.length} samples whose page was not visible (${notVisible[0].visibility ?? 'unknown'} at ${notVisible[0].at}); hidden at first: ${notVisible[0].visibility === 'hidden'}`);

  const metrics = {};
  let ok = true;
  const check = (name, value, budget, unit) => {
    metrics[name] = value;
    const pass = value <= budget;
    if (!pass) ok = false;
    lines.push(`${pass ? 'pass' : 'FAIL'} ${name}: ${value.toFixed(2)} ${unit} (budget ${budget})`);
  };

  for (const [name, budgetName] of [['idle', 'idleCorePct'], ['streaming', 'streamingCorePct']]) {
    const w = windows[name];
    const cpu = w && windowCpu(samples, w);
    if (!cpu) { invalid(`fewer than two samples in the ${name} window`); continue; }
    check(budgetName, cpu.pct, budgets[budgetName], '% of a core');
    const per = Object.entries(cpu.perPid).map(([pid, pct]) => `${pid}: ${pct.toFixed(1)}%`).join(', ');
    lines.push(`  ${name} window: ${cpu.samples} samples over ${cpu.wallSec.toFixed(0)} s; renderers ${per}`);
    const gpu = windowCpu(samples, w, 'GPU');
    if (gpu) lines.push(`  ${name} window: gpu ${gpu.pct.toFixed(1)}%`);
  }

  check('heapSlopeMBPer10Min', slopePer10Min(samples.map((s) => [time(s), heapBytes(s) / MB])), budgets.heapSlopeMBPer10Min, 'MB / 10 min');
  check('privateSlopeMBPer10Min', slopePer10Min(samples.map((s) => [time(s), privateBytes(s) / MB])), budgets.privateSlopeMBPer10Min, 'MB / 10 min');
  const dom = samples.filter((s) => domNodes(s) !== undefined).map((s) => [time(s), domNodes(s)]);
  if (dom.length > 1) {
    metrics.domSlopePer10Min = slopePer10Min(dom);
    lines.push(`info DOM nodes: ${dom[0][1]} -> ${dom.at(-1)[1]}, slope ${metrics.domSlopePer10Min.toFixed(0)} / 10 min`);
  }
  if (samples.length) {
    lines.push(`info JS heap: ${(heapBytes(samples[0]) / MB).toFixed(0)} -> ${(heapBytes(samples.at(-1)) / MB).toFixed(0)} MB; private bytes: ${(privateBytes(samples[0]) / MB).toFixed(0)} -> ${(privateBytes(samples.at(-1)) / MB).toFixed(0)} MB`);
  }
  return { ok: ok && valid, valid, metrics, lines };
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [samplesFile, windowsFile, budgetsFile] = process.argv.slice(2);
  if (!samplesFile || !windowsFile) {
    console.error('usage: node tools/perf/judge.mjs <samples.ndjson> <windows.json> [budgets.json]');
    process.exit(2);
  }
  const budgets = JSON.parse(fs.readFileSync(budgetsFile ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'budgets.json'), 'utf8'));
  const r = judge(readSamples(samplesFile), budgets, JSON.parse(fs.readFileSync(windowsFile, 'utf8')));
  for (const line of r.lines) console.log(line);
  console.log(JSON.stringify(r.metrics));
  process.exit(!r.valid ? 2 : r.ok ? 0 : 1);
}
