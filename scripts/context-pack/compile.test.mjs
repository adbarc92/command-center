import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRepoContext, compileRepoContext, findLocalPaths, readyNodes, scrubLocalPaths } from './compile.mjs';

const CLI = fileURLToPath(new URL('./compile.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

const RULES = '# Rules\n\n- Never push to `main`.\n- Logs live in C:\\Users\\sample\\logs\\app.log today.\n\n## Build\n\n```sh\nmake test\n```\n';
const STATUS = '# Status\n\n## State summary\n\n- Parser is green. Cache: E:\\cache\\x.\n\n## Log\n\n- old entry\n';
const GRAPH = {
  nodes: [
    { id: 'base', status: 'done', title: 'Base' },
    { id: 'ready', status: 'todo', title: 'Ready thing', priority: 1, deps: ['base'], done_when: 'see /home/sample/out' },
    { id: 'blocked', status: 'todo', title: 'Blocked thing', deps: ['ready'] },
  ],
};

function fakeRepo(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-pack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const all = { 'CLAUDE.md': RULES, 'docs/STATUS.md': STATUS, 'docs/work-graph.json': JSON.stringify(GRAPH), ...files };
  for (const [name, text] of Object.entries(all)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('compiles rules, state summary and ready work', (t) => {
  const r = compileRepoContext({ repoDir: fakeRepo(t) });
  assert.match(r.brief, /Never push to `main`/);
  assert.match(r.brief, /make test/);
  assert.match(r.brief, /Parser is green/);
  assert.doesNotMatch(r.brief, /old entry/);
  assert.deepEqual(r.frontier, ['ready']);
  assert.deepEqual(r.sources, ['CLAUDE.md', 'docs/STATUS.md', 'docs/work-graph.json']);
  assert.equal(r.bytes, Buffer.byteLength(r.brief));
  assert.deepEqual(r.warnings, []);
});

test('is byte-identical across runs, folders and line endings', (t) => {
  const one = compileRepoContext({ repoDir: fakeRepo(t) });
  const crlf = fakeRepo(t, { 'CLAUDE.md': `\ufeff${RULES.replaceAll('\n', '\r\n')}` });
  assert.equal(compileRepoContext({ repoDir: crlf }).brief, one.brief);
  assert.equal(run('--repo', crlf).stdout, one.brief);
});

test('a work graph edit leaves the earlier bytes unchanged', (t) => {
  const prefix = (graph) => {
    const { brief } = compileRepoContext({ repoDir: fakeRepo(t, { 'docs/work-graph.json': JSON.stringify(graph) }) });
    return brief.slice(0, brief.indexOf('## Ready work'));
  };
  assert.equal(prefix(GRAPH), prefix({ nodes: [{ id: 'other', status: 'doing', title: 'x'.repeat(500) }] }));
});

test('a broken work graph leaves the earlier bytes unchanged', (t) => {
  // Long enough that both sections are cut to their share of the budget.
  const long = Array.from({ length: 300 }, (_, i) => `- Always check rule ${i}.`).join('\n');
  const files = { 'CLAUDE.md': long, 'docs/STATUS.md': long };
  const valid = compileRepoContext({ repoDir: fakeRepo(t, files) }).brief;
  const prefix = valid.slice(0, valid.indexOf('\n## Ready work'));
  assert.match(prefix, /more in CLAUDE\.md[\s\S]*more in docs\/STATUS\.md/);
  for (const text of ['{ nope', '', '[]', '{"nodes":{}}']) {
    const broken = compileRepoContext({ repoDir: fakeRepo(t, { ...files, 'docs/work-graph.json': text }) });
    assert.equal(broken.brief, prefix, text);
    assert.equal(broken.warnings.length, 1, text);
  }
  // A folder in the file's place cannot be read on any platform.
  const unreadable = fakeRepo(t, { ...files, 'docs/work-graph.json': null });
  fs.mkdirSync(path.join(unreadable, 'docs/work-graph.json'));
  const r = compileRepoContext({ repoDir: unreadable });
  assert.equal(r.brief, prefix);
  assert.match(r.warnings.join(), /cannot read/);
});

test('stays inside the byte budget with multibyte text',(t) => {
  const many = Array.from({ length: 300 }, (_, i) => `- Always check rule ${i} → “naïve” 日本語 ${'x'.repeat(i)}`).join('\n');
  const nodes = Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, status: 'todo', title: '日本'.repeat(80) }));
  const repoDir = fakeRepo(t, { 'CLAUDE.md': many, 'docs/STATUS.md': many, 'docs/work-graph.json': JSON.stringify({ nodes }) });
  for (const maxBytes of [256, 257, 500, 1000, 3001, 6000, 20000]) {
    const r = compileRepoContext({ repoDir, maxBytes });
    assert.ok(r.bytes <= maxBytes, `${r.bytes} > ${maxBytes}`);
    assert.ok(!r.brief.includes('\ufffd'));
  }
});

test('scrubs local absolute paths', (t) => {
  for (const p of [
    'C:\\Users\\sample\\a.txt',
    'c:/Users/sample/a.txt',
    'E:\\work\\repo\\x.ts',
    'C:\\\\Users\\\\sample\\\\x',
    '/Users/sample/a',
    '/home/sample/a',
    '/c/Users/sample/a',
    '\\\\server\\share\\x',
    'file:///C:/Users/sample/a',
    'C:\\Program Files\\Thing\\x.exe',
  ]) {
    const out = scrubLocalPaths(`see "${p}" now`);
    assert.ok(out.includes('<LOCAL_PATH>') && !/sample|work|share|Thing/.test(out), `${p} -> ${out}`);
    assert.equal(findLocalPaths(out).length, 0);
  }
  for (const p of [
    '/tmp/project/build', '/opt/team/config', '/etc/project/x.conf', '/var/log/project', '/usr/local/project', '/srv/project/x',
    '/private/etc/project', '/home/project/x', '/Users/project/x', '/root/project', '/Volumes/project/x', '/mnt/project/x',
  ]) {
    assert.deepEqual(findLocalPaths(`see ${p} now`), [p]);
    assert.equal(scrubLocalPaths(`"${p}", **${p}** and ${p}.`), '"<LOCAL_PATH>", **<LOCAL_PATH>** and <LOCAL_PATH>.');
    assert.match(scrubLocalPaths(`file://${p}`), /^fil.*<LOCAL_PATH>$/);
  }
  for (const s of [
    'https://example.com/home/x', './home/x', 'src/lib/a.ts', 'note: fine', 'and/or', './tmp/x', '../opt/x', 'src/etc/a.ts',
    '__tests__/tmp/x', 'https://example.com/usr/x', 'http://localhost:8080/var/x', 'https://opt/x',
  ]) {
    assert.equal(scrubLocalPaths(s), s);
  }
  const { brief } = compileRepoContext({ repoDir: fakeRepo(t) });
  assert.match(brief, /<LOCAL_PATH>/);
  assert.doesNotMatch(brief, /sample|E:\\/);
});

test('orders ready nodes and treats unknown dependencies as unmet', () => {
  const nodes = [
    { id: 'late', status: 'todo', priority: 'low' },
    { id: 'lost', status: 'todo', priority: 0, deps: ['missing'] },
    { id: 'soft', status: 'todo', priority: 'P1', deps: [{ on: 'late', hard: false }] },
    { id: 'active', status: 'doing', priority: 1 },
  ];
  assert.deepEqual(readyNodes({ nodes }).map((n) => n.id), ['active', 'soft', 'late']);
});

test('follows a CLAUDE.md pointer to AGENTS.md and falls back to it', (t) => {
  const files = { 'CLAUDE.md': '@AGENTS.md\n', 'AGENTS.md': '- Always run `lint`.\n' };
  assert.match(compileRepoContext({ repoDir: fakeRepo(t, files) }).brief, /Always run `lint`/);
  assert.deepEqual(compileRepoContext({ repoDir: fakeRepo(t, { ...files, 'CLAUDE.md': null }) }).sources[0], 'AGENTS.md');
});

test('check reports unusable sources', (t) => {
  assert.deepEqual(checkRepoContext({ repoDir: fakeRepo(t) }).problems, []);
  const broken = checkRepoContext({ repoDir: fakeRepo(t, { 'docs/work-graph.json': '{ nope' }) });
  assert.deepEqual(broken.problems, ['docs/work-graph.json skipped: not valid JSON']);
  const empty = fakeRepo(t, { 'CLAUDE.md': null, 'docs/STATUS.md': null, 'docs/work-graph.json': null });
  assert.deepEqual(checkRepoContext({ repoDir: empty }).problems, ['no context sources found']);
});

test('CLI output and exit codes', (t) => {
  const repo = fakeRepo(t);
  const json = JSON.parse(run('--repo', repo, '--json').stdout);
  assert.equal(json.brief, compileRepoContext({ repoDir: repo }).brief);
  assert.equal(json.maxBytes, 6000);
  assert.equal(run('--repo', repo, '--check').status, 0);
  assert.equal(JSON.parse(run('--repo', repo, '--check', '--json').stdout).ok, true);
  assert.equal(run('--repo', fakeRepo(t, { 'docs/work-graph.json': '[]' }), '--check').status, 1);
  for (const args of [['--max-bytes', '10'], ['--max-bytes', '1e4'], ['--repo', path.join(repo, 'none')], ['--nope']]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});
