// node --test tools/ledger.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from './ledger.mjs';

const jl = (...objs) => objs.map((o) => JSON.stringify(o));
const SCRIPT = fileURLToPath(new URL('./ledger.mjs', import.meta.url));

test('prices are parsed from metrics.ts', () => {
  const t = L.loadPrices();
  assert.deepEqual(t.prices['claude-opus-5-5'], { input: 4, output: 20, cacheRead: 0.2 });
  assert.equal(t.write5m, 1.25);
  assert.equal(t.write1h, 2);
  assert.match(t.asOf, /^\d{4}-\d{2}-\d{2}$/);
});

test('claude: a request counts once, with the largest of each field', () => {
  const u = (o, extra = {}) => ({ input_tokens: 10, output_tokens: o, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 }, ...extra });
  const t = L.tallyClaude(
    jl(
      { type: 'user', timestamp: '2026-12-06T10:00:00.000Z', message: { content: 'secret prompt' } },
      { type: 'assistant', timestamp: '2026-12-06T10:00:01.000Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: u(5), content: [{ text: 'secret reply' }] } },
      { type: 'assistant', timestamp: '2026-12-06T10:00:02.000Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: u(40) } },
      { type: 'assistant', timestamp: '2026-12-06T10:00:03.000Z', requestId: 'r2', message: { model: 'claude-opus-5-5', usage: u(7) } },
      { type: 'assistant', timestamp: '2026-12-06T10:00:04.000Z', message: { id: 'm3', model: '<synthetic>', usage: u(9) } },
      { type: 'assistant', timestamp: '2026-12-06T10:01:00.000Z', message: { id: 'm4', model: 'claude-sonnet-5-5', usage: u(1, { speed: 'fast' }) } },
    ),
  );
  const s = L.summarize(t, L.loadPrices());
  const opus = s.models.find((m) => m.model === 'claude-opus-5-5');
  assert.equal(opus.requests, 2);
  assert.equal(opus.output, 47);
  assert.equal(opus.input, 20);
  assert.equal(opus.cache_read, 200);
  assert.equal(opus.cache_write, 100);
  // 20 in + 47 out + 200 read, 40 written 5m, 60 written 1h, at 4/20/0.2 per million.
  const want = (20 * 4 + 47 * 20 + 200 * 0.2 + 40 * 4 * 1.25 + 60 * 4 * 2) / 1e6;
  assert.equal(opus.cost_usd, Math.round(want * 100) / 100);
  assert.deepEqual(s.unpriced, ['claude-sonnet-5-5 (fast)']);
  assert.equal(s.wall_seconds, 60);
  assert.ok(!JSON.stringify(s).includes('secret'));
});

test('claude: a request seen in two files counts once; PR cost sums unrounded costs', () => {
  const t = L.newTally();
  const line = (id, model, out) => jl({ type: 'assistant', message: { id, model, usage: { input_tokens: 1, output_tokens: out } } });
  L.tallyClaude(line('m1', 'claude-opus-5-5', 100), t);
  L.tallyClaude(line('m1', 'claude-opus-5-5', 200), t);
  L.tallyClaude(line('m2', 'claude-sonnet-5-5', 200), t);
  const s = L.summarize(t, L.loadPrices());
  assert.equal(s.models.find((m) => m.model === 'claude-opus-5-5').output, 200);
  assert.equal(s.models.find((m) => m.model === 'claude-opus-5-5').requests, 1);
  // 0.004004 + 0.002002: each rounds to 0.00, together 0.01.
  assert.equal(s.cost_usd, 0.01);
});

test('codex: token_count per request, cached input split out, repeats skipped', () => {
  const tc = (total, last) => ({ timestamp: '2026-12-03T19:10:00Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } });
  const a = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 };
  const b = { input_tokens: 300, cached_input_tokens: 80, output_tokens: 30 };
  const s = L.summarize(
    L.tallyCodex(jl({ timestamp: '2026-12-03T19:09:00Z', type: 'turn_context', payload: { model: 'gpt-5.4' } }, tc(a, a), tc(a, a), tc(b, { input_tokens: 200, cached_input_tokens: 80, output_tokens: 20 }))),
    L.loadPrices(),
  );
  assert.deepEqual(s.models, [{ provider: 'codex', model: 'gpt-5.4', requests: 2, input: 220, output: 30, cache_read: 80, cache_write: null, cost_usd: null }]);
});

test('agy: planner steps, each step once', () => {
  const step = (i, n) => ({ step_index: i, created_at: '2026-12-06T21:35:11Z', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: n, output_tokens: 5, cache_read_tokens: 7, content: 'secret' });
  const s = L.summarize(L.tallyAgy(jl({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-06T21:35:00Z' }, step(1, 100), step(1, 100), step(2, 50))), L.loadPrices());
  assert.equal(s.models[0].requests, 2);
  assert.equal(s.models[0].input, 150);
  assert.equal(s.models[0].cache_read, 14);
  assert.equal(s.wall_seconds, 11);
  assert.deepEqual(s.unpriced, []);
});

test('costOf resolves reasoning-effort suffixes identically to metrics.ts', () => {
  const table = L.loadPrices();
  const base = { fast: false, input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0, write5m: 0, write1h: 0 };
  // gemini-4-neon: $3/M input + $15/M output => $4.50
  assert.equal(L.costOf({ ...base, model: 'gemini-4-neon-high' }, table), 4.5);
  assert.equal(L.costOf({ ...base, model: 'gemini-4-neon-xhigh' }, table), 4.5);
  assert.equal(L.costOf({ ...base, model: 'gemini-4-neon-low' }, table), 4.5);
  // claude-opus-5-5: $4/M input + $20/M output => $6.00
  assert.equal(L.costOf({ ...base, model: 'claude-opus-5-5-high' }, table), 6);
  assert.equal(L.costOf({ ...base, model: 'claude-opus-5-5-2026-12-01' }, table), 6);
  // fast mode stays unpriced
  assert.equal(L.costOf({ ...base, fast: true, model: 'claude-opus-5-5-high' }, table), null);
});

test('transcripts are found per provider', () => {
  const home = mkdtempSync(join(tmpdir(), 'ledger-'));
  process.env.LEDGER_HOME = home;
  const proj = join(home, '.claude', 'projects', 'p');
  mkdirSync(join(proj, 's1', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 's1.jsonl'), '');
  writeFileSync(join(proj, 's1', 'subagents', 'agent-x1.jsonl'), '');
  writeFileSync(join(proj, 's1', 'subagents', 'agent-x1.meta.json'), '');
  assert.equal(L.transcriptsOf('claude', 's1').length, 2);
  assert.deepEqual(L.transcriptsOf('claude', 'agent-x1'), [join(proj, 's1', 'subagents', 'agent-x1.jsonl')]);
  const day = join(home, '.codex', 'sessions', '2026', '12', '03');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-12-03T12-09-58-c1.jsonl'), '');
  assert.equal(L.transcriptsOf('codex', 'c1').length, 1);
  const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  for (const id of ['g1', 'g2']) mkdirSync(join(brain, id, '.system_generated', 'logs'), { recursive: true }), writeFileSync(join(brain, id, '.system_generated', 'logs', 'transcript.jsonl'), '');
  mkdirSync(join(brain, 'g1', '.system_generated', 'subagents'));
  writeFileSync(join(brain, 'g1', '.system_generated', 'subagents', 'g2.json'), JSON.stringify({ conversationId: 'g2' }));
  assert.equal(L.transcriptsOf('agy', 'g1').length, 2);
  assert.deepEqual(L.transcriptsOf('claude', 'nope'), []);
  delete process.env.LEDGER_HOME;
});

test('hook: detects the provider by shape and keeps no text', () => {
  const branch = () => 'feat/x';
  const claude = L.hookRecord({ session_id: 's1', transcript_path: '/missing', cwd: '/w', hook_event_name: 'SubagentStop', agent_id: 'x1', last_assistant_message: 'secret' }, 'T', branch);
  assert.deepEqual(claude, { provider: 'claude', session_id: 's1', cwd: '/w', event: 'SubagentStop', start: null, agent_id: 'x1', branch: 'feat/x', end: 'T' });
  const codex = L.hookRecord({ type: 'agent-turn-complete', 'thread-id': 't1', cwd: '/w', 'input-messages': ['secret'], 'last-assistant-message': 'secret' }, 'T', branch);
  assert.deepEqual(codex, { provider: 'codex', session_id: 't1', cwd: '/w', event: 'agent-turn-complete', start: null, branch: 'feat/x', end: 'T' });
  assert.equal(L.hookRecord({ type: 'agent-turn-complete', cwd: '/w' }), null);
  assert.equal(L.hookRecord({ hello: 1 }), null);
  assert.equal(L.hookRecord(null), null);
});

test('hook CLI appends a record; record finds sessions by branch', () => {
  const home = mkdtempSync(join(tmpdir(), 'ledger-'));
  const t = join(home, 't.jsonl');
  writeFileSync(t, JSON.stringify({ type: 'user', timestamp: '2026-12-06T10:00:00.000Z' }) + '\n');
  const env = { ...process.env, LEDGER_HOME: home };
  execFileSync('node', [SCRIPT, 'hook'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: t, cwd: home, hook_event_name: 'Stop' }) });
  execFileSync('node', [SCRIPT, 'hook', JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'c1', cwd: home })], { env, input: '' });
  const log = readFileSync(join(home, '.vantage', 'ledger-sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 2);
  assert.equal(log[0].start, '2026-12-06T10:00:00.000Z');

  const f = join(home, 'log.jsonl');
  const rec = (o) => JSON.stringify({ provider: 'claude', branch: 'feat/x', ...o });
  writeFileSync(f, [rec({ session_id: 's1', agent_id: 'a1' }), rec({ session_id: 's2', agent_id: 'a2' }), rec({ session_id: 's2' }), rec({ session_id: 's3', branch: 'main' }), 'not json'].join('\n'));
  assert.deepEqual(L.sessionsOnBranch('feat/x', f), [
    { id: 'agent-a1', provider: 'claude' },
    { id: 's2', provider: 'claude' },
  ]);
});

test('report: per PR, per node, totals', () => {
  const row = (pr, node, input, cost) => ({ pr, node, totals: { input, output: 10, cache_read: 0, cache_write: 0 }, cost_usd: cost, wall_seconds: 600 });
  const text = L.reportText([row(1, 'O1', 1000, 1.5), row(2, 'O1', 2000, null), row(3, null, 3000, 2)]);
  assert.match(text, /#1 O1/);
  assert.match(text, /per node\nO1\s+3k\s+20\s+0\s+0\s+\$1\.50\s+20m/);
  assert.match(text, /total \(3 PR\)\s+6k\s+30\s+0\s+0\s+\$3\.50\s+30m/);
});

function initRepoWithWorktree(laneName, branch) {
  const top = mkdtempSync(join(tmpdir(), 'ledger-wt-'));
  const repo = join(top, 'repo');
  const wt = join(top, 'wt', laneName);
  mkdirSync(repo, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('-c', 'user.name=t', '-c', 'user.email=t@t.test', 'commit', '-q', '--allow-empty', '-m', 'base');
  g('worktree', 'add', '-q', '-b', branch, wt, 'main');
  return { top, repo, wt, g };
}

test('SubagentStop from main attributes to linked worktree via file_path, Bash command, or cwd', () => {
  const { top, repo, wt } = initRepoWithWorktree('o15', 'feat/o15');
  const home = join(top, 'home');
  mkdirSync(home, { recursive: true });
  const mainT = join(top, 'main.jsonl');
  writeFileSync(mainT, jl({ type: 'user', timestamp: '2026-12-11T10:00:00.000Z' }).join('\n') + '\n');

  // 1) file_path via Edit tool_use through the hook CLI + sessionsOnBranch
  const subEdit = join(top, 'agent-a1.jsonl');
  writeFileSync(
    subEdit,
    jl(
      { type: 'user', cwd: repo, timestamp: '2026-12-11T10:01:00.000Z', message: { content: 'secret prompt' } },
      {
        type: 'assistant',
        cwd: repo,
        message: {
          content: [
            { type: 'text', text: 'secret prose' },
            { type: 'tool_use', name: 'Edit', input: { file_path: join(wt, 'src', 'app.ts') } },
          ],
        },
      },
    ).join('\n') + '\n',
  );
  const env = { ...process.env, LEDGER_HOME: home };
  execFileSync('node', [SCRIPT, 'hook'], {
    env,
    input: JSON.stringify({ session_id: 's1', transcript_path: mainT, agent_transcript_path: subEdit, cwd: repo, hook_event_name: 'SubagentStop', agent_id: 'a1' }),
  });
  const logFile = join(home, '.vantage', 'ledger-sessions.jsonl');
  const rawLog = readFileSync(logFile, 'utf8');
  assert.ok(!rawLog.includes('secret'));
  const logged = JSON.parse(rawLog.trim());
  assert.equal(logged.branch, 'feat/o15');
  assert.deepEqual(L.sessionsOnBranch('feat/o15', logFile), [{ id: 'agent-a1', provider: 'claude' }]);

  // 2) Bash command referencing the linked worktree
  const subBash = join(top, 'agent-a2.jsonl');
  writeFileSync(
    subBash,
    jl({ type: 'assistant', cwd: repo, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `cd "${wt}" && node --test` } }] } }).join('\n') + '\n',
  );
  // 3) o.cwd directly inside the linked worktree
  const subCwd = join(top, 'agent-a3.jsonl');
  writeFileSync(subCwd, jl({ type: 'assistant', cwd: wt, message: { content: [] } }).join('\n') + '\n');

  const prevHome = process.env.LEDGER_HOME;
  process.env.LEDGER_HOME = home;
  try {
    const rBash = L.hookRecord({ session_id: 's1', transcript_path: mainT, agent_transcript_path: subBash, cwd: repo, hook_event_name: 'SubagentStop', agent_id: 'a2' }, 'T');
    assert.equal(rBash.branch, 'feat/o15');
    const rCwd = L.hookRecord({ session_id: 's1', transcript_path: mainT, agent_transcript_path: subCwd, cwd: repo, hook_event_name: 'SubagentStop', agent_id: 'a3' }, 'T');
    assert.equal(rCwd.branch, 'feat/o15');
  } finally {
    if (prevHome === undefined) delete process.env.LEDGER_HOME;
    else process.env.LEDGER_HOME = prevHome;
  }
});

test('inferSubagentBranch: Windows backslash, case-insensitivity, boundary safety, and prose ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-infer-'));
  const writeT = (name, ...objs) => {
    const f = join(dir, name);
    writeFileSync(f, jl(...objs).join('\n') + '\n');
    return f;
  };
  const tu = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

  const winWts = [{ path: 'E:\\MajorProjects\\vantage-wt\\O15', branch: 'feat/o15' }];
  assert.equal(L.inferSubagentBranch(writeT('win-fp.jsonl', tu('Read', { file_path: 'e:/majorprojects/vantage-wt/o15/src/a.ts' })), winWts, 'main'), 'feat/o15');
  assert.equal(L.inferSubagentBranch(writeT('win-cmd.jsonl', tu('Bash', { command: 'cd E:\\majorprojects\\vantage-wt\\o15 && git status' })), winWts, 'main'), 'feat/o15');
  assert.equal(L.inferSubagentBranch(writeT('win-msys.jsonl', tu('Bash', { command: 'git -C /e/majorprojects/vantage-wt/o15 status' })), winWts, 'main'), 'feat/o15');

  const posixWts = [{ path: '/wt/o15', branch: 'feat/o15' }];
  assert.equal(L.inferSubagentBranch(writeT('bound-fp.jsonl', tu('Read', { file_path: '/wt/o15a/file.ts' })), posixWts, 'main'), 'main');
  assert.equal(L.inferSubagentBranch(writeT('bound-path.jsonl', tu('Grep', { path: '/wt/o15a' })), posixWts, 'main'), 'main');
  assert.equal(L.inferSubagentBranch(writeT('bound-cmd.jsonl', tu('Bash', { command: 'cat /wt/o15a/file.ts' })), posixWts, 'main'), 'main');
  assert.equal(L.inferSubagentBranch(writeT('bound-lead.jsonl', tu('Bash', { command: 'cat /other/wt/o15/file.ts' })), posixWts, 'main'), 'main');
  assert.equal(
    L.inferSubagentBranch(writeT('prose.jsonl', { type: 'assistant', message: { content: [{ type: 'text', text: 'see /wt/o15/file.ts' }] } }), posixWts, 'main'),
    'main',
  );

  const siblingWts = [
    { path: '/wt/o15', branch: 'feat/o15' },
    { path: '/wt/o15a', branch: 'feat/o15a' },
  ];
  assert.equal(L.inferSubagentBranch(writeT('sibling.jsonl', tu('Read', { file_path: '/wt/o15a/file.ts' })), siblingWts, 'main'), 'feat/o15a');
});

test('ambiguous transcript touching 2 linked worktrees fails closed to main', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-ambig-'));
  const sub = join(dir, 'agent-ambig.jsonl');
  writeFileSync(
    sub,
    jl(
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/wt/o15/a.ts' } }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/wt/o16/b.ts' } }] } },
    ).join('\n') + '\n',
  );
  const wts = [
    { path: '/wt/o15', branch: 'feat/o15' },
    { path: '/wt/o16', branch: 'feat/o16' },
  ];
  const r = L.hookRecord(
    { session_id: 's1', transcript_path: '/missing', agent_transcript_path: sub, cwd: '/repo', hook_event_name: 'SubagentStop', agent_id: 'ambig' },
    'T',
    () => 'main',
    () => wts,
  );
  assert.equal(r.branch, 'main');
});

test('non-subagent Stop does not override r.branch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-stop-'));
  const t = join(dir, 't.jsonl');
  writeFileSync(t, jl({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/wt/o15/a.ts' } }] } }).join('\n') + '\n');
  let called = false;
  const r = L.hookRecord(
    { session_id: 's1', transcript_path: t, agent_transcript_path: t, cwd: '/repo', hook_event_name: 'Stop' },
    'T',
    () => 'main',
    () => {
      called = true;
      return [{ path: '/wt/o15', branch: 'feat/o15' }];
    },
  );
  assert.equal(r.branch, 'main');
  assert.equal(called, false);
});

test('gitWorktrees falls back to lanes.jsonl when a worktree was pruned before SubagentStop', () => {
  const { top, repo, wt, g } = initRepoWithWorktree('pruned', 'feat/pruned');
  const home = join(top, 'home');
  mkdirSync(join(home, '.vantage'), { recursive: true });
  writeFileSync(
    join(home, '.vantage', 'lanes.jsonl'),
    jl(
      { lane: 'main-ignored', branch: 'main', worktree: join(top, 'wt', 'm'), created_at: '2026-12-11T00:00:00.000Z' },
      { lane: 'pruned', branch: 'feat/pruned', worktree: wt, created_at: '2026-12-11T00:00:00.000Z' },
    ).join('\n') + '\n',
  );
  g('worktree', 'remove', '--force', wt);

  const sub = join(top, 'agent-p1.jsonl');
  writeFileSync(
    sub,
    jl({ type: 'assistant', cwd: repo, message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: join(wt, 'src', 'x.ts') } }] } }).join('\n') + '\n',
  );

  const prevHome = process.env.LEDGER_HOME;
  process.env.LEDGER_HOME = home;
  try {
    const wts = L.gitWorktrees(repo);
    assert.deepEqual(wts.map(({ path, branch }) => ({ path, branch })), [{ path: wt, branch: 'feat/pruned' }]);
    const r = L.hookRecord({ session_id: 's1', transcript_path: sub, agent_transcript_path: sub, cwd: repo, hook_event_name: 'SubagentStop', agent_id: 'p1' }, 'T');
    assert.equal(r.branch, 'feat/pruned');
  } finally {
    if (prevHome === undefined) delete process.env.LEDGER_HOME;
    else process.env.LEDGER_HOME = prevHome;
  }
});

test('inferSubagentBranch skips oversized (>2 MiB) lines in O(N) and handles trailing backslash + aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-large-'));
  try {
    const wt = join(dir, 'wt-large');
    mkdirSync(wt, { recursive: true });
    const file = join(dir, 'huge.jsonl');
    const hugeBlob = 'x'.repeat(2 * 1024 * 1024 + 50_000);
    const lines = [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: hugeBlob }] } }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `cd ${wt}\\ && git status` } }] },
      }),
    ];
    writeFileSync(file, lines.join('\n') + '\n');
    assert.equal(
      L.inferSubagentBranch(file, [{ path: wt, branch: 'feat/large', aliases: ['/alias/wt-large'] }], 'main'),
      'feat/large',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
