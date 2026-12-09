import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, slopePer10Min } from './judge.mjs';

const budgets = { idleCorePct: 5, streamingCorePct: 25, heapSlopeMBPer10Min: 50, privateSlopeMBPer10Min: 50 };
const T0 = Date.parse('2026-12-06T10:00:00.000Z');
const MB = 1024 * 1024;

/** One sample `sec` seconds in: renderer CPU seconds so far, JS heap and private bytes in MB. */
function sample(sec, { cpu = 0, heapMB = 30, privateMB = 200, visibility = 'visible', dom = 1000 } = {}) {
  return {
    at: new Date(T0 + sec * 1000).toISOString(),
    visibility,
    processes: [{ id: 1, type: 'browser', cpuTime: 100 }, { id: 2, type: 'renderer', cpuTime: cpu }, { id: 3, type: 'GPU', cpuTime: 50 }],
    privateBytes: { 1: 50 * MB, 2: privateMB * MB, 3: 0 },
    targets: [{ kind: 'page', metrics: { Nodes: dom, JSHeapUsedSize: heapMB * MB }, heap: { usedSize: heapMB * MB } }],
  };
}
const windows = {
  idle: { start: new Date(T0).toISOString(), end: new Date(T0 + 60_000).toISOString() },
  streaming: { start: new Date(T0 + 60_000).toISOString(), end: new Date(T0 + 660_000).toISOString() },
};
/** Samples every 30 s for 11 minutes. */
const series = (f) => Array.from({ length: 23 }, (_, i) => sample(i * 30, f(i * 30)));

test('a flat, quiet run passes', () => {
  const r = judge(series((s) => ({ cpu: s * 0.01 })), budgets, windows);
  assert.equal(r.valid, true);
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.ok(Math.abs(r.metrics.idleCorePct - 1) < 1e-9);
  assert.ok(Math.abs(r.metrics.heapSlopeMBPer10Min) < 1e-9);
});

test('CPU is the renderer cpuTime delta over the window wall time', () => {
  // Idle: 0.6 s of CPU in 60 s (1%). Streaming: 0.3 s of CPU per second (30%), over the budget.
  const r = judge(series((s) => ({ cpu: s <= 60 ? s * 0.01 : 0.6 + (s - 60) * 0.3 })), budgets, windows);
  assert.ok(Math.abs(r.metrics.idleCorePct - 1) < 1e-6);
  assert.ok(Math.abs(r.metrics.streamingCorePct - 30) < 1e-6);
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.includes('streamingCorePct') && l.includes('FAIL')));
});

test('a heap growing 100 MB per 10 minutes fails, named by its budget', () => {
  const r = judge(series((s) => ({ heapMB: 30 + (s / 600) * 100 })), budgets, windows);
  assert.ok(Math.abs(r.metrics.heapSlopeMBPer10Min - 100) < 1e-6);
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.includes('heapSlopeMBPer10Min') && l.includes('FAIL')));
});

test('slopes are least squares over every sample, not end points', () => {
  // A spike at the end does not make a flat series steep.
  const points = Array.from({ length: 11 }, (_, i) => [T0 + i * 60_000, i === 10 ? 500 : 100]);
  const slope = slopePer10Min(points);
  assert.ok(slope < 300, `slope ${slope}`);
  assert.ok(slope > 0);
});

test('a sample whose page was not visible makes the run invalid', () => {
  const samples = series(() => ({}));
  samples[5].visibility = 'hidden';
  const r = judge(samples, budgets, windows);
  assert.equal(r.valid, false);
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => l.includes('INVALID') && l.includes('hidden')));
});
