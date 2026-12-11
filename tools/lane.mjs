#!/usr/bin/env node
// lane.mjs: create one parallel lane, safely while other lanes are being created.
//
//   node tools/lane.mjs new <lane> <branch> [--base origin/main]
//
// Under a lock in the repository's git dir: makes the worktree <repo>-wt/<lane> on a new branch
// from the base, and the lane's own scratch folder <tmp>/vantage-lanes/<lane>/. Refuses a lane
// whose worktree or scratch folder exists, so no two lanes share either. Points core.hooksPath at
// .githooks in the new worktree's own config (extensions.worktreeConfig), so the pre-push guards
// run there and the main checkout is untouched. Prints the paths as JSON.
// LANE_WT_ROOT and LANE_SCRATCH_ROOT override the two parent folders.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

function withLock(lockPath, fn, timeoutMs = 120000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      // EPERM: Windows, while another process is deleting the lock.
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(lockPath, 'utf8'));
      } catch {}
      // A lock whose process has exited is stale.
      if (holder > 0 && !alive(holder)) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() > until) throw new Error(`lock held too long: ${lockPath} (delete it if no lane is being made)`);
      sleep(200);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

export function newLane(cwd, lane, branch, base = 'origin/main') {
  if (!/^[\w.-]+$/.test(lane)) throw new Error(`lane name "${lane}": use letters, digits, . _ -`);
  const common = path.resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'));
  const mainRoot = path.dirname(common);
  const wtRoot = process.env.LANE_WT_ROOT || `${mainRoot}-wt`;
  const scratchRoot = process.env.LANE_SCRATCH_ROOT || path.join(os.tmpdir(), 'vantage-lanes');
  const worktree = path.join(wtRoot, lane);
  const scratch = path.join(scratchRoot, lane);
  return withLock(path.join(common, 'lane.lock'), () => {
    for (const p of [worktree, scratch]) if (fs.existsSync(p)) throw new Error(`lane "${lane}" exists: ${p}`);
    fs.mkdirSync(wtRoot, { recursive: true });
    git(mainRoot, 'worktree', 'add', '-q', '-b', branch, worktree, base);
    fs.mkdirSync(scratch, { recursive: true });
    git(mainRoot, 'config', 'extensions.worktreeConfig', 'true');
    git(worktree, 'config', '--worktree', 'core.hooksPath', '.githooks');
    try {
      const log = path.join(process.env.LEDGER_HOME || os.homedir(), '.vantage', 'lanes.jsonl');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, JSON.stringify({ lane, branch, worktree, repo: mainRoot, created_at: new Date().toISOString() }) + '\n');
    } catch {}
    return { lane, branch, base, worktree, scratch };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, lane, branch, flag, base] = process.argv.slice(2);
  if (cmd !== 'new' || !lane || !branch || (flag && flag !== '--base')) {
    console.error('usage: node tools/lane.mjs new <lane> <branch> [--base origin/main]');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(newLane(process.cwd(), lane, branch, base || 'origin/main'), null, 2));
    } catch (e) {
      console.error(String(e.stderr || e.message).trim());
      process.exitCode = 1;
    }
  }
}
