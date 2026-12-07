// monitor.mjs: watches a running Vantage over its WebView2 DevTools port, for hours.
//
//   node tools/perf/monitor.mjs <port> <outDir> [--every-min 5 | --every-sec 30] [--gc]
//
// Start it right after `scripts/vantage-daily.ps1 run -DebugPort <port>`. It:
// - starts the sampling heap profiler in the page and in each worker, and keeps it running, so a
//   later dump says where the memory that is still held was allocated;
// - every interval appends one JSON line to <outDir>/samples.ndjson: CPU time and private bytes of
//   every WebView2 process by type (SystemInfo.getProcessInfo), the page's visibilityState and
//   Performance metrics (JS heap, DOM nodes, listeners, script and layout time), and each worker's
//   heap; with --gc, after a forced garbage collection in every target;
// - when the file <outDir>/DUMP appears, writes heap-<target>-<time>.heapprofile for each target and a
//   30-second page CPU profile, then deletes DUMP and carries on. Open them in DevTools or Edge.
// A page or worker that goes away (a reload, a crashed renderer) is logged and picked up again.
// The sampling lives in monitor-lib.mjs.
import { createMonitor } from './monitor-lib.mjs';

const [port, outDir] = process.argv.slice(2);
if (!port || !outDir) {
  console.error('usage: node tools/perf/monitor.mjs <port> <outDir> [--every-min 5 | --every-sec 30] [--gc]');
  process.exit(2);
}
const arg = (name) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : undefined;
};
const everyMs = arg('--every-sec') !== undefined ? arg('--every-sec') * 1000 : (arg('--every-min') ?? 5) * 60_000;
await createMonitor({ port, outDir, everyMs, gc: process.argv.includes('--gc') }).start();
