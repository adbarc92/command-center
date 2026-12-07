// monitor-lib.mjs: the monitor's sampling (see monitor.mjs for the CLI) and readSamples for the judge.
//
// One sample is one JSON line in <outDir>/samples.ndjson:
//   { at, processes: [{ id, type, cpuTime }], visibility, privateBytes: { [pid]: bytes },
//     targets: [{ id, kind, url, metrics?, heap? }] }
// `processes` are WebView2's (SystemInfo.getProcessInfo; cpuTime in seconds), `visibility` is the
// page's document.visibilityState, `privateBytes` the private memory of each of those processes.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Every sample in an ndjson file. A line that does not parse (a half-written last one) is skipped. */
export function readSamples(file) {
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    rows.push({ ...row, privateBytes: row.privateBytes ?? {}, processes: row.processes ?? [], targets: row.targets ?? [] });
  }
  return rows;
}

/** `pid bytes` lines, as the PowerShell below prints them. */
export function parsePrivateBytes(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m) out[Number(m[1])] = Number(m[2]);
  }
  return out;
}

/** Private bytes of each pid still running, with one PowerShell. */
export function privateBytesOf(pids) {
  if (!pids.length) return Promise.resolve({});
  const script = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64)" }`;
  return new Promise((resolve) => {
    execFile('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30_000 },
      (_err, out) => resolve(parsePrivateBytes(String(out ?? ''))));
  });
}

/** One DevTools connection. */
export async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const waiting = new Map();
  const conn = { ws, closed: false };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const done = msg.id !== undefined && waiting.get(msg.id);
    if (done) { waiting.delete(msg.id); done(msg); }
  };
  ws.onclose = () => {
    conn.closed = true;
    for (const done of waiting.values()) done({ error: { message: 'closed' } });
    waiting.clear();
  };
  conn.send = (method, params = {}) => new Promise((resolve) => {
    if (conn.closed) return resolve({ error: { message: 'closed' } });
    const id = ++seq;
    waiting.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  return conn;
}

/**
 * The monitor of one app: `start()` waits for its page, samples every `everyMs`, and dumps profiles
 * when <outDir>/DUMP appears. `gc` forces a garbage collection in every target before each sample.
 */
export function createMonitor({ port, outDir, everyMs, gc = false }) {
  fs.mkdirSync(outDir, { recursive: true });
  const samplesFile = path.join(outDir, 'samples.ndjson');
  const dumpFlag = path.join(outDir, 'DUMP');
  const log = (line) => fs.appendFileSync(path.join(outDir, 'monitor.log'), `${new Date().toISOString()} ${line}\n`);
  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
  const json = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
  /** Attached targets by DevTools id: { kind, url, conn }. */
  const attached = new Map();

  async function attachAll() {
    let targets;
    try { targets = await json('/json'); } catch (e) { log(`no DevTools port: ${e.message}`); return; }
    for (const [id, t] of attached) if (t.conn.closed) { log(`gone: ${t.kind} ${t.url}`); attached.delete(id); }
    for (const t of targets) {
      if (attached.has(t.id) || !['page', 'worker', 'service_worker'].includes(t.type) || !t.webSocketDebuggerUrl) continue;
      try {
        const conn = await connect(t.webSocketDebuggerUrl);
        if (t.type === 'page') await conn.send('Performance.enable');
        await conn.send('HeapProfiler.enable');
        const r = await conn.send('HeapProfiler.startSampling', { samplingInterval: 64 * 1024 });
        attached.set(t.id, { kind: t.type, url: t.url, conn });
        log(`attached: ${t.type} ${t.url}${r.error ? ` (sampling: ${r.error.message})` : ''}`);
      } catch (e) {
        log(`attach failed: ${t.type} ${t.url}: ${e.message}`);
      }
    }
  }

  async function processes() {
    try {
      const version = await json('/json/version');
      const browser = await connect(version.webSocketDebuggerUrl);
      const r = await browser.send('SystemInfo.getProcessInfo');
      browser.ws.close();
      return r.result?.processInfo ?? null;
    } catch {
      return null;
    }
  }

  async function sample() {
    await attachAll();
    if (gc) for (const t of attached.values()) await t.conn.send('HeapProfiler.collectGarbage');
    const at = new Date().toISOString();
    const procs = await processes();
    const row = { at, processes: procs, visibility: null, privateBytes: await privateBytesOf((procs ?? []).map((p) => p.id)), targets: [] };
    for (const [id, t] of attached) {
      const entry = { id, kind: t.kind, url: t.url };
      if (t.kind === 'page') {
        const m = await t.conn.send('Performance.getMetrics');
        if (m.result) entry.metrics = Object.fromEntries(m.result.metrics.map((x) => [x.name, x.value]));
        const v = await t.conn.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true });
        entry.visibility = v.result?.result?.value ?? null;
        row.visibility ??= entry.visibility;
      }
      const h = await t.conn.send('Runtime.getHeapUsage');
      if (h.result) entry.heap = h.result;
      row.targets.push(entry);
    }
    fs.appendFileSync(samplesFile, `${JSON.stringify(row)}\n`);
  }

  async function dump() {
    const at = stamp();
    for (const [id, t] of attached) {
      const r = await t.conn.send('HeapProfiler.getSamplingProfile');
      if (r.result) fs.writeFileSync(path.join(outDir, `heap-${t.kind}-${id.slice(0, 8)}-${at}.heapprofile`), JSON.stringify(r.result.profile));
      else log(`heap dump failed for ${t.kind}: ${r.error?.message}`);
    }
    const page = [...attached.values()].find((t) => t.kind === 'page');
    if (page) {
      await page.conn.send('Profiler.enable');
      await page.conn.send('Profiler.setSamplingInterval', { interval: 500 });
      await page.conn.send('Profiler.start');
      await new Promise((r) => setTimeout(r, 30_000));
      const r = await page.conn.send('Profiler.stop');
      if (r.result) fs.writeFileSync(path.join(outDir, `cpu-page-${at}.cpuprofile`), JSON.stringify(r.result.profile));
    }
    log(`dumped ${at}`);
  }

  async function start() {
    log(`monitor started: port ${port}, every ${everyMs / 1000} s${gc ? ', gc' : ''}`);
    // Started together with the app: wait up to two minutes for its page.
    const hasPage = () => [...attached.values()].some((t) => t.kind === 'page');
    for (let i = 0; i < 60 && !hasPage(); i++) {
      await attachAll();
      if (!hasPage()) await new Promise((r) => setTimeout(r, 2_000));
    }
    await sample();
    // Samples never overlap: a slow one (a long GC) delays the next instead of piling up.
    let sampling = false;
    setInterval(() => {
      if (sampling) return;
      sampling = true;
      sample().catch((e) => log(`sample failed: ${e.message}`)).finally(() => { sampling = false; });
    }, everyMs);
    let dumping = false;
    setInterval(() => {
      if (dumping || !fs.existsSync(dumpFlag)) return;
      dumping = true;
      fs.rmSync(dumpFlag, { force: true });
      dump().catch((e) => log(`dump failed: ${e.message}`)).finally(() => { dumping = false; log('dump done'); });
    }, 5_000);
  }

  return { start, sample, dump };
}
