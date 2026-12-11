import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const LANE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lane.mjs');

function setup() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'lanes-'));
  const dir = path.join(top, 'repo');
  fs.mkdirSync(dir);
  const g = (...a) => execFileSync('git', a, { cwd: dir });
  g('init', '-q', '-b', 'main');
  g('-c', 'user.name=t', '-c', 'user.email=t@t.test', 'commit', '-q', '--allow-empty', '-m', 'base');
  const home = path.join(top, 'home');
  const env = { ...process.env, LANE_WT_ROOT: path.join(top, 'wt'), LANE_SCRATCH_ROOT: path.join(top, 'scratch'), LEDGER_HOME: home };
  const lane = (name, branch, extraEnv = {}) =>
    new Promise((resolve) =>
      execFile('node', [LANE, 'new', name, branch, '--base', 'main'], { cwd: dir, env: { ...env, ...extraEnv } }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      ),
    );
  return { top, dir, home, lane };
}

test('parallel lanes all get their own worktree and scratch folder', async () => {
  const { top, dir, lane } = setup();
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const results = await Promise.all(names.map((n) => lane(n, `feat/${n}`)));
  results.forEach((r) => assert.equal(r.code, 0, r.stderr));
  for (const n of names) {
    assert.ok(fs.existsSync(path.join(top, 'wt', n, '.git')));
    assert.ok(fs.existsSync(path.join(top, 'scratch', n)));
  }
  // The hook is on in each lane's worktree only; the main checkout is untouched.
  assert.equal(execFileSync('git', ['config', 'core.hooksPath'], { cwd: path.join(top, 'wt', 'a'), encoding: 'utf8' }).trim(), '.githooks');
  assert.throws(() => execFileSync('git', ['config', 'core.hooksPath'], { cwd: dir, stdio: 'pipe' }));
});

test('a lock left by a process that has exited is stale and is taken over', async () => {
  const { dir, lane } = setup();
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(dir, '.git', 'lane.lock'), String(dead));
  const t = Date.now();
  const r = await lane('s', 'feat/s');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(Date.now() - t < 20000);
});

test('a lane name already in use is refused, so scratch folders are never shared', async () => {
  const { lane } = setup();
  assert.equal((await lane('x', 'feat/x')).code, 0);
  const again = await lane('x', 'feat/x2');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /lane "x" exists/);
});

test('newLane appends lane metadata to lanes.jsonl and ignores unwritable LEDGER_HOME', async () => {
  const { top, home, lane } = setup();
  const r1 = await lane('l1', 'feat/l1');
  assert.equal(r1.code, 0, r1.stderr);
  const logFile = path.join(home, '.vantage', 'lanes.jsonl');
  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lane, 'l1');
  assert.equal(rows[0].branch, 'feat/l1');
  assert.equal(rows[0].worktree, path.join(top, 'wt', 'l1'));
  assert.ok(!Number.isNaN(Date.parse(rows[0].created_at)));

  // Unwritable LEDGER_HOME (file where a directory is expected) must not break lane creation.
  const badHome = path.join(top, 'not-a-dir');
  fs.writeFileSync(badHome, 'x');
  const r2 = await lane('l2', 'feat/l2', { LEDGER_HOME: badHome });
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(top, 'wt', 'l2', '.git')));
});
