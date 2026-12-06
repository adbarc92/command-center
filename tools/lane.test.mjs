import { execFile, execFileSync } from 'node:child_process';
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
  const env = { ...process.env, LANE_WT_ROOT: path.join(top, 'wt'), LANE_SCRATCH_ROOT: path.join(top, 'scratch') };
  const lane = (name, branch) =>
    new Promise((resolve) =>
      execFile('node', [LANE, 'new', name, branch, '--base', 'main'], { cwd: dir, env }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      ),
    );
  return { top, dir, lane };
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
  assert.equal(execFileSync('git', ['config', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).trim(), '.githooks');
});

test('a lane name already in use is refused, so scratch folders are never shared', async () => {
  const { lane } = setup();
  assert.equal((await lane('x', 'feat/x')).code, 0);
  const again = await lane('x', 'feat/x2');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /lane "x" exists/);
});
