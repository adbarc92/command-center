import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const claude = path.join(here, 'fake-claude', 'claude.js');
const sessions = path.join(here, 'sessions.mjs');
/** The key Claude Code files a folder's transcripts under. */
const cwdKey = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  const config = path.join(root, 'config');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  return { config, cwd };
}

test('the fake claude answers initialize, streams a turn and writes it to the transcript', async () => {
  const { config, cwd } = scratch();
  const [id] = JSON.parse(execFileSync(process.execPath, [sessions, 'make', config, cwd, '1', '50'], { encoding: 'utf8' }));
  const file = path.join(config, 'projects', cwdKey(cwd), `${id}.jsonl`);
  const before = fs.readFileSync(file, 'utf8').trim().split('\n').length;
  assert.equal(before, 50);

  const child = spawn(process.execPath, [claude, '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--resume', id], {
    cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: config, FAKE_CLAUDE_RATE: '1000' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const out = [];
  const lines = createInterface({ input: child.stdout });
  const gotResult = new Promise((resolve) => lines.on('line', (line) => {
    const msg = JSON.parse(line);
    out.push(msg);
    if (msg.type === 'result') resolve();
  }));
  // As the SDK sends them.
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'req_1', request: { subtype: 'initialize', hooks: {} } })}\n`);
  child.stdin.write(`${JSON.stringify({ type: 'user', uuid: 'u-1', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: 'Go on' } })}\n`);
  await gotResult;
  child.stdin.end();
  await new Promise((resolve) => child.on('exit', resolve));

  const init = out.find((m) => m.type === 'control_response');
  assert.equal(init?.response.request_id, 'req_1');
  assert.equal(init?.response.subtype, 'success');
  assert.ok(Array.isArray(init?.response.response.commands));
  assert.ok(out.filter((m) => m.type === 'stream_event').length >= 200);
  assert.equal(out.filter((m) => m.type === 'result').length, 1);
  assert.equal(out.find((m) => m.type === 'system' && m.subtype === 'init')?.session_id, id);
  const after = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(after.length, before + 2);
  assert.equal(JSON.parse(after.at(-2)).type, 'user');
  assert.equal(JSON.parse(after.at(-1)).type, 'assistant');
});

test('sessions make writes one long single turn and shorter ones in turns', () => {
  const { config, cwd } = scratch();
  const ids = JSON.parse(execFileSync(process.execPath, [sessions, 'make', config, cwd, '3', '100'], { encoding: 'utf8' }));
  assert.equal(ids.length, 3);
  const read = (id) => fs.readFileSync(path.join(config, 'projects', cwdKey(cwd), `${id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const big = read(ids[0]);
  assert.equal(big.length, 100);
  // One question; everything after it is the agent's or a tool result.
  const questions = (lines) => lines.filter((l) => l.type === 'user' && typeof l.message.content === 'string').length;
  assert.equal(questions(big), 1);
  const small = read(ids[1]);
  assert.equal(small.length, 20);
  assert.ok(questions(small) > 1);
  assert.ok(big.every((l) => l.sessionId === ids[0] && l.cwd === cwd));
});

test('the fake claude refuses to run without CLAUDE_CONFIG_DIR, so it never writes to ~/.claude', () => {
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  assert.throws(() => execFileSync(process.execPath, [claude, '--resume', '00000000-0000-4000-8000-000000000000'], { env, input: '', stdio: 'pipe' }));
});
