// node --test tools/agent-guards.test.mjs tools/lane.test.mjs
// Each case builds a throwaway repo, commits a violation on a branch and expects the guard to go red.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { main } from './agent-guards.mjs';

function repo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guards-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 'Pat Quill');
  g('config', 'user.email', 'pat.quill@corp.test');
  const write = (f, t) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  };
  write('src/a.ts', Array.from({ length: 10 }, (_, i) => `// ${i + 1}`).join('\n') + '\n');
  write('docs/superpowers/specs/old.md', '# Old\n\n**Status:** approved by the owner.\n');
  for (const [f, t] of Object.entries(files.base || {})) write(f, t);
  g('add', '-A');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'lane');
  return {
    dir,
    commit(more) {
      for (const [f, t] of Object.entries(more)) write(f, t);
      g('add', '-A');
      g('commit', '-qm', 'lane work');
    },
  };
}

const guard = (dir, ...args) => {
  const log = console.log;
  const lines = [];
  console.log = (s) => lines.push(String(s));
  try {
    return { code: main(['--base', 'main', ...args], dir), out: lines.join('\n') };
  } finally {
    console.log = log;
  }
};

const QUESTIONS = '## Open questions for the owner\n\n1. Roots? Recommend: parents of known folders.\n2. Depth? Recommend 2.\n';
const spec = (status, body = 'Uses `src/a.ts:2`.', questions = QUESTIONS) =>
  `# Design\n\n**Date:** 2026-12-06 · **Status:** ${status}\n\n${body}\n\n${questions}`;

test('green on a clean proposed spec with valid citations', () => {
  const r = repo();
  r.commit({ 'docs/superpowers/specs/new.md': spec('proposed. The owner decides.', 'See `src/a.ts:3-10` and `a.ts:1`.') });
  const { code, out } = guard(r.dir);
  assert.equal(code, 0, out);
});

test('citation past the end of the file, or to a missing file, is red', () => {
  const r = repo();
  r.commit({ 'docs/superpowers/specs/new.md': spec('proposed', 'See `src/a.ts:8-11` and `src/gone.rs:2`.') });
  const { code, out } = guard(r.dir);
  assert.equal(code, 1);
  assert.match(out, /a\.ts:8-11 past the end/);
  assert.match(out, /no tracked file is named src\/gone\.rs/);
});

test('a new spec without "proposed" is red; a changed old one only needs a known state', () => {
  const r = repo();
  r.commit({
    'docs/superpowers/specs/new.md': spec('draft, being brainstormed'),
    'docs/superpowers/specs/old.md': '# Old\n\n**Status:** approved by the owner; built.\n',
  });
  const { code, out } = guard(r.dir);
  assert.equal(code, 1);
  assert.match(out, /new\.md: a new spec waits for the owner/);
  assert.doesNotMatch(out, /old\.md/);
});

test('a new spec without owner questions that each recommend, or without a path:line, is red', () => {
  const r = repo();
  r.commit({
    'docs/superpowers/specs/q.md': spec('proposed', 'Uses `src/a.ts:2`.', '## Open questions\n\n1. Roots?\n2. Depth? Recommend 2.\n'),
    'docs/superpowers/specs/c.md': spec('proposed', 'Uses `src/a.ts`.'),
  });
  const { code, out } = guard(r.dir);
  assert.equal(code, 1);
  assert.match(out, /q\.md: a new spec needs a "questions" section/);
  assert.match(out, /c\.md: a new spec cites no code/);
  assert.doesNotMatch(out, /c\.md: a new spec needs/);
});

test('home paths and commit-author names or emails are red; placeholders pass', () => {
  const sep = '\\';
  const r = repo();
  r.commit({
    'docs/notes.md': [
      `Run from ${['C:', 'Users', 'pquill', 'repo'].join(sep)}.`,
      `Or ${'/Users/'}pquill/repo, or ${'/home/'}pquill.`,
      `Ask ${'Pat'} ${'Quill'}, or ${'pat.quill'}@corp.test.`,
      `Placeholders pass: ${['C:', 'Users', '<name>'].join(sep)}, ${'/home/'}me, ${'/Users/'}$USER.`,
    ].join('\n'),
  });
  const { code, out } = guard(r.dir);
  assert.equal(code, 1);
  assert.equal((out.match(/home path names a user/g) || []).length, 3, out);
  assert.match(out, /notes\.md:3: names a commit author/);
  assert.doesNotMatch(out, /notes\.md:4/);
});

test('K8: coordinator-only files are red unless --coordinator', () => {
  const r = repo({ base: { 'docs/work-graph.json': '{}\n', 'docs/STATUS.md': 's\n' } });
  r.commit({ 'docs/work-graph.json': '{"nodes":[]}\n', 'docs/handoffs/x.md': 'h\n' });
  const red = guard(r.dir);
  assert.equal(red.code, 1);
  assert.match(red.out, /work-graph\.json: only the coordinator/);
  assert.match(red.out, /handoffs\/x\.md: only the coordinator/);
  assert.equal(guard(r.dir, '--coordinator').code, 0);
});

test('work graph: check must be green and the committed view must equal a fresh render', () => {
  const r = repo({ base: { 'docs/work-graph.json': '{}\n', 'docs/work-graph.md': 'view\n' } });
  const wg = path.join(r.dir, '..', `wg-${path.basename(r.dir)}.mjs`);
  // Stand-in for workgraph.mjs: check fails on "bad"; render writes "view".
  fs.writeFileSync(
    wg,
    `import fs from 'node:fs';const [c,j,m]=process.argv.slice(2);const t=fs.readFileSync(j,'utf8');` +
      `if(t.includes('bad'))process.exit(1);if(c==='render')fs.writeFileSync(m,'view\\n');`,
  );
  r.commit({ 'docs/work-graph.json': '{"bad":1}\n', 'docs/work-graph.md': 'hand edit\n' });
  const { code, out } = guard(r.dir, '--coordinator', '--workgraph', wg);
  assert.equal(code, 1);
  assert.match(out, /workgraph check is not green/);
  r.commit({ 'docs/work-graph.json': '{"ok":1}\n' });
  const second = guard(r.dir, '--coordinator', '--workgraph', wg);
  assert.match(second.out, /differs from what workgraph render writes/);
  r.commit({ 'docs/work-graph.md': 'view\n' });
  assert.equal(guard(r.dir, '--coordinator', '--workgraph', wg).code, 0);
});
