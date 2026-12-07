// monitor.mjs: watches a running Vantage over its WebView2 DevTools port, for hours.
//
//   node tools/perf/monitor.mjs <port> <outDir> [--every-min 5]
//
// Start it right after `scripts/vantage-daily.ps1 run -DebugPort <port>`. It:
// - starts the sampling heap profiler in the page and in each worker, and keeps it running, so a
//   later dump says where the memory that is still held was allocated;
// - every N minutes appends one JSON line to <outDir>/samples.ndjson: CPU time of every WebView2
//   process by type (SystemInfo.getProcessInfo), the page's Performance metrics (JS heap, DOM nodes,
//   listeners, script and layout time), and each worker's heap;
// - when the file <outDir>/DUMP appears, writes heap-<target>-<time>.heapprofile for each target and a
//   30-second page CPU profile, then deletes DUMP and carries on. Open them in DevTools or Edge.
// A page or worker that goes away (a reload, a crashed renderer) is logged and picked up again.
import fs from 'node:fs';
import path from 'node:path';

const [port, outDir] = process.argv.slice(2);
if (!port || !outDir) {
  console.error('usage: node tools/perf/monitor.mjs <port> <outDir> [--every-min 5]');
  process.exit(2);
}
const everyArg = process.argv.indexOf('--every-min');
const everyMs = (everyArg > 0 ? Number(process.argv[everyArg + 1]) : 5) * 60_000;
fs.mkdirSync(outDir, { recursive: true });
const samplesFile = path.join(outDir, 'samples.ndjson');
const dumpFlag = path.join(outDir, 'DUMP');
const log = (line) => fs.appendFileSync(path.join(outDir, 'monitor.log'), `${new Date().toISOString()} ${line}\n`);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/** One DevTools connection. */
async function connect(url) {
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
  const row = { at: new Date().toISOString(), processes: await processes(), targets: [] };
  for (const [id, t] of attached) {
    const entry = { id, kind: t.kind, url: t.url };
    if (t.kind === 'page') {
      const m = await t.conn.send('Performance.getMetrics');
      if (m.result) entry.metrics = Object.fromEntries(m.result.metrics.map((x) => [x.name, x.value]));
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

log(`monitor started: port ${port}, every ${everyMs / 60_000} min`);
// Started together with the app: wait up to two minutes for its page.
for (let i = 0; i < 60 && ![...attached.values()].some((t) => t.kind === 'page'); i++) {
  await attachAll();
  if (![...attached.values()].some((t) => t.kind === 'page')) await new Promise((r) => setTimeout(r, 2_000));
}
await sample();
setInterval(() => void sample().catch((e) => log(`sample failed: ${e.message}`)), everyMs);
let dumping = false;
setInterval(() => {
  if (dumping || !fs.existsSync(dumpFlag)) return;
  dumping = true;
  fs.rmSync(dumpFlag, { force: true });
  dump().catch((e) => log(`dump failed: ${e.message}`)).finally(() => { dumping = false; });
}, 5_000);
