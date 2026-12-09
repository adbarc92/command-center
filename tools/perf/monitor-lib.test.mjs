import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSamples, parsePrivateBytes } from './monitor-lib.mjs';

const row = (at, extra) => JSON.stringify({
  at,
  processes: [{ id: 10, type: 'browser', cpuTime: 1 }, { id: 11, type: 'renderer', cpuTime: 2 }],
  targets: [],
  ...extra,
});

test('readSamples returns every row with its private bytes and visibility', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-lib-'));
  const file = path.join(dir, 'samples.ndjson');
  fs.writeFileSync(file, [
    row('2026-12-06T10:00:00.000Z', { visibility: 'visible', privateBytes: { 10: 100, 11: 200 } }),
    row('2026-12-06T10:00:10.000Z', { visibility: 'visible', privateBytes: { 10: 110 } }),
    '',
  ].join('\n'));
  const samples = readSamples(file);
  assert.equal(samples.length, 2);
  assert.equal(samples[0].visibility, 'visible');
  assert.equal(samples[0].privateBytes[11], 200);
  // A process that had gone by the time it was asked about has no entry: undefined, not a throw.
  assert.equal(samples[1].privateBytes[11], undefined);
  assert.equal(samples[1].privateBytes[10], 110);
});

test('readSamples skips a half-written last line and gives old rows an empty privateBytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-lib-'));
  const file = path.join(dir, 'samples.ndjson');
  fs.writeFileSync(file, `${row('2026-12-06T10:00:00.000Z', {})}\n{"at":"2026-12-06T10:0`);
  const samples = readSamples(file);
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].privateBytes, {});
  assert.equal(samples[0].visibility, undefined);
});

test('parsePrivateBytes reads "pid bytes" lines and ignores the rest', () => {
  assert.deepEqual(parsePrivateBytes('10 1000\r\n11 2000\r\nwarning: something\r\n'), { 10: 1000, 11: 2000 });
});
