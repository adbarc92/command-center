import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STATUS_MAX_BYTES, wrapRepo } from './wrap.mjs';

const CLI = fileURLToPath(new URL('./wrap.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const NOW = new Date(2030, 4, 6, 12);

const GRAPH = {
  repo: 'sample',
  updated: '2030-01-01',
  nodes: [
    { id: 'base', title: 'Base', status: 'done', deps: [] },
    { id: 'core', title: 'Core', status: 'todo', deps: [{ on: 'base' }] },
    { id: 'ui', title: 'UI', status: 'todo', deps: [{ on: 'core' }] },
    { id: 'ship', title: 'Ship', kind: 'gate', status: 'todo', deps: [{ on: 'ui' }] },
  ],
};
const STATUS = `---
stage: Build
updated: "2030-01-01"
---

# Sample

Intro text.

## State summary

<!-- marker -->

- **Updated:** 2030-01-01
- **Branch:** \`old\`
- **Focus:** Old focus
- **Open PRs:** one
  - nested note

## Reference

Keep me.

## Session log

### 2030-01-01 — First

- did a thing

\`\`\`md
### not a heading
\`\`\`
`;

function git(cwd, ...args) {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
  const r = spawnSync('git', [...identity, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function fakeRepo(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const all = { 'docs/STATUS.md': STATUS, 'docs/work-graph.json': `${JSON.stringify(GRAPH, null, 2)}\n`, ...files };
  for (const [name, text] of Object.entries(all)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'first commit');
  return dir;
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
/** Every file outside .git with its content. */
const snapshot = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))
      .filter((name) => !name.startsWith('.git/'))
      .map((name) => [name, read(dir, name)]),
  );

test('marks nodes done with proof and recomputes the frontier', (t) => {
  const repoDir = fakeRepo(t);
  const head = git(repoDir, 'rev-parse', '--short', 'HEAD');
  const r = wrapRepo({ repoDir, done: ['core'], pr: 12, now: NOW });
  const expected = structuredClone(GRAPH);
  expected.updated = '2030-05-06';
  Object.assign(expected.nodes[1], { status: 'done', proof: { commit: head, pr: 12 } });
  assert.equal(read(repoDir, 'docs/work-graph.json'), `${JSON.stringify(expected, null, 2)}\n`);
  assert.deepEqual(r.graph, { marked: ['core'], done: 2, unblocked: 1, next: ['ui'], newlyUnblocked: ['ui'] });
  assert.deepEqual(r.git, { branch: 'feat/x', head, dirty: 0, commits: [{ sha: head, subject: 'first commit' }] });
  assert.deepEqual(r.warnings, []);
});

test('earlier proof stands when a done node is named again', (t) => {
  const repoDir = fakeRepo(t);
  wrapRepo({ repoDir, done: 'core', now: NOW });
  const first = JSON.parse(read(repoDir, 'docs/work-graph.json')).nodes[1].proof;
  git(repoDir, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'second');
  assert.deepEqual(wrapRepo({ repoDir, done: 'core', pr: 9, now: NOW }).graph.marked, []);
  assert.deepEqual(JSON.parse(read(repoDir, 'docs/work-graph.json')).nodes[1].proof, { ...first, pr: 9 });
});

test('rewrites its own summary bullets and keeps everything else', (t) => {
  const repoDir = fakeRepo(t);
  const head = git(repoDir, 'rev-parse', '--short', 'HEAD');
  wrapRepo({ repoDir, done: ['core'], focus: 'New focus in /workspace/project/x', now: NOW });
  const text = read(repoDir, 'docs/STATUS.md');
  const summary = `## State summary

<!-- marker -->

- **Updated:** 2030-05-06
- **Branch:** \`feat/x\` (HEAD \`${head}\`)
- **Focus:** New focus in <LOCAL_PATH>
- **Done / unblocked:** 2 done, 1 unblocked todo
- **Next unblocked:**
  - \`ui\`: UI
- **Open PRs:** one
  - nested note

## Reference

Keep me.

## Session log

### 2030-05-06 — New focus in <LOCAL_PATH>
`;
  assert.ok(text.includes(summary), text);
  assert.ok(text.startsWith('---\nstage: Build\nupdated: "2030-05-06"\n---\n\n# Sample\n\nIntro text.\n'));
  assert.ok(text.endsWith(STATUS.slice(STATUS.indexOf('### 2030-01-01'))));
});

test('keeps what a person wrote right below a managed bullet', (t) => {
  const status = `# S

## State summary

- **Updated:** 2030-01-01
### Deployment notes
Roll out on Friday.
- **Branch:** \`old\`
  - old nested line
Plain paragraph.
- **Focus:** Old focus
~~~sh
make deploy
~~~

## Session log
`;
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': status });
  const options = { repoDir, focus: 'New', now: NOW };
  wrapRepo(options);
  const text = read(repoDir, 'docs/STATUS.md');
  const kept = '\n\n### Deployment notes\nRoll out on Friday.\n\nPlain paragraph.\n\n~~~sh\nmake deploy\n~~~\n\n## Session log';
  assert.ok(text.includes(kept), text);
  assert.doesNotMatch(text, /2030-01-01|old nested line|Old focus/);
  assert.deepEqual(wrapRepo(options).writes, []);
});

test('keeps a fenced block with blank lines whole', (t) => {
  const block = '```md\nfirst\n\n\n- **Focus:** an example\n\n<!-- example -->\n\nlast\n```';
  const status = `# S\n\n## State summary\n\n- **Focus:** Old\n\n<!-- marker -->\n\n${block}\n\nAfter.\n\n## Session log\n`;
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': status });
  const options = { repoDir, focus: 'New', now: NOW };
  wrapRepo(options);
  const text = read(repoDir, 'docs/STATUS.md');
  assert.ok(text.includes(`\n\n${block}\n\nAfter.\n\n## Session log`), text);
  assert.ok(text.includes('## State summary\n\n<!-- marker -->\n\n- **Updated:**'), text);
  assert.deepEqual(wrapRepo(options).writes, []);
});

test('keeps an indented fenced block below a managed bullet whole', (t) => {
  const one = ' ```sh\n make one\n ```';
  const example = '  ~~~md\n- **Branch:** an example\nplain\n  ~~~';
  const two = ' ```sh\n make two\n ```';
  const status = `# S

## State summary

- **Updated:** 2030-01-01
${one}
- **Focus:** Old focus
${example}
- **Branch:** \`old\`

${two}

## Session log
`;
  for (const focus of ['New', undefined]) {
    const repoDir = fakeRepo(t, { 'docs/STATUS.md': status });
    const options = { repoDir, focus, now: NOW };
    wrapRepo(options);
    const text = read(repoDir, 'docs/STATUS.md');
    assert.ok(text.includes(`\n\n${one}\n\n${example}\n\n${two}\n\n## Session log`), text);
    assert.ok(text.includes(`\n- **Focus:** ${focus ?? 'Old focus'}\n- **Done`), text);
    assert.doesNotMatch(text, /2030-01-01|`old`/);
    assert.deepEqual(wrapRepo(options).writes, []);
  }
});

// The invalid UTF-8 byte shows that bytes are kept, not decoded text.
const ODD_STATUS = Buffer.concat([Buffer.from(STATUS), Buffer.from([0xff, 0x0a])]);
const failure = (code) => Object.assign(new Error(code), { code });

test('a disk that stays full leaves every original untouched and no staged files', (t) => {
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': ODD_STATUS });
  const before = snapshot(repoDir);
  const write = fs.writeFileSync;
  // Three new files and two backups: let the disk fill up at each of those five writes in turn.
  for (let room = 0; room < 5; room++) {
    const written = [];
    const writes = t.mock.method(fs, 'writeFileSync', (file, data) => {
      written.push(path.basename(file));
      if (written.length <= room) return write(file, data);
      write(file, data.slice(0, 10)); // cut off halfway, and every later write fails too
      throw failure('ENOSPC');
    });
    const renames = t.mock.method(fs, 'renameSync');
    assert.throws(() => wrapRepo({ repoDir, done: ['core'], pauseTitle: 'Stop', now: NOW }), /ENOSPC; every file is back as it was$/);
    const renamed = renames.mock.callCount();
    writes.mock.restore();
    renames.mock.restore();
    assert.equal(renamed, 0);
    assert.equal(written.length, room + 1);
    for (const name of written) assert.match(name, /\.(tmp|bak)\.\d+\.\d+$/); // never a document itself
    assert.deepEqual(snapshot(repoDir), before);
    assert.ok(fs.readFileSync(path.join(repoDir, 'docs/STATUS.md')).equals(ODD_STATUS));
  }
  // With room for all five it succeeds, and leaves nothing behind but the documents.
  wrapRepo({ repoDir, done: ['core'], pauseTitle: 'Stop', now: NOW });
  assert.deepEqual(Object.keys(snapshot(repoDir)).sort(), [...Object.keys(before), 'docs/handoffs/stop.md'].sort());
});

test('a failed replacement undoes the earlier ones, even on a full disk', (t) => {
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': ODD_STATUS });
  const before = snapshot(repoDir);
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const replaced = [];
  let full = false;
  const writes = t.mock.method(fs, 'writeFileSync', (file, data) => {
    if (full) throw failure('ENOSPC');
    write(file, data);
  });
  const renames = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'work-graph.json') {
      full = true;
      throw failure('EPERM');
    }
    replaced.push(path.basename(to));
    rename(from, to);
  });
  assert.throws(() => wrapRepo({ repoDir, done: ['core'], pauseTitle: 'Stop', now: NOW }), /EPERM; every file is back as it was$/);
  writes.mock.restore();
  renames.mock.restore();
  assert.deepEqual(replaced, ['STATUS.md', 'stop.md', 'STATUS.md']); // two replaced, then one restored
  assert.deepEqual(snapshot(repoDir), before);
  assert.ok(fs.readFileSync(path.join(repoDir, 'docs/STATUS.md')).equals(ODD_STATUS));
});

test('keeps the focus when none is given, and a second identical wrap changes nothing', (t) => {
  const repoDir = fakeRepo(t);
  const options = { repoDir, done: ['core'], pauseTitle: 'Stop here', now: NOW };
  wrapRepo(options);
  assert.match(read(repoDir, 'docs/STATUS.md'), /- \*\*Focus:\*\* Old focus\n/);
  const after = snapshot(repoDir);
  assert.deepEqual(wrapRepo(options).writes, []);
  assert.deepEqual(snapshot(repoDir), after);
});

test('creates a clean STATUS.md, also without a work graph', (t) => {
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': null, 'docs/work-graph.json': null });
  const r = wrapRepo({ repoDir, done: ['core'], now: NOW });
  assert.deepEqual(r.writes.map((w) => [w.file, w.action]), [['docs/STATUS.md', 'create']]);
  assert.match(r.warnings.join(), /does not exist/);
  assert.match(read(repoDir, 'docs/STATUS.md'), /^# Status\n\n## State summary\n\n- \*\*Updated:\*\* 2030-05-06\n[\s\S]*\n## Session log\n\n### 2030-05-06 — Session wrap\n/);
  assert.doesNotMatch(read(repoDir, 'docs/STATUS.md'), /unblocked|Done/);
});

test('archives the oldest entries word for word to stay inside the byte limit', (t) => {
  const entry = (day) => `### 2030-02-${String(day).padStart(2, '0')} — Day ${day}\n\n- “naïve” 日本語 ${'x'.repeat(500)}\n\n\n  - trailing ${day}`;
  const entries = Array.from({ length: 20 }, (_, i) => entry(20 - i));
  const log = `# S\n\n## Session log\n\nNewest first.\n\n${entries.join('\n\n')}\n`;
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': log });
  const r = wrapRepo({ repoDir, now: NOW });
  const status = read(repoDir, 'docs/STATUS.md');
  const archive = read(repoDir, 'docs/Status-2030-05-06.md');
  assert.ok(Buffer.byteLength(status) <= STATUS_MAX_BYTES);
  assert.equal(r.statusBytes, Buffer.byteLength(status));
  assert.match(status, /Newest first\.\n\n### 2030-05-06[\s\S]*### 2030-02-20[\s\S]*_Older entries: \[Status-2030-05-06\.md\]/);
  // Every entry is in exactly one of the two files, and the archive holds the oldest ones in order.
  assert.ok(r.archive.entries > 0 && r.archive.entries < 20);
  entries.forEach((e, i) => {
    const old = i >= 20 - r.archive.entries;
    assert.equal(status.includes(e), !old, `day ${20 - i}`);
    assert.equal(archive.includes(e), old, `day ${20 - i}`);
  });
  assert.ok(archive.endsWith(`${entries.slice(-r.archive.entries).join('\n\n')}\n`));

  // The same day again: the archive grows, and keeps what it had.
  wrapRepo({ repoDir, focus: 'y'.repeat(900), now: NOW });
  const grown = read(repoDir, 'docs/Status-2030-05-06.md');
  assert.ok(grown.startsWith(archive.trimEnd()) && grown.length > archive.length);
  // Another day: the new archive links to the one before.
  wrapRepo({ repoDir, focus: 'z'.repeat(1900), now: new Date(2030, 4, 7) });
  assert.match(read(repoDir, 'docs/Status-2030-05-07.md'), /_Older entries: \[Status-2030-05-06\.md\]/);
  assert.equal(read(repoDir, 'docs/STATUS.md').match(/_Older entries/g).length, 1);
});

test('moves summary notes once the log is spent, and refuses when that is not enough', (t) => {
  const note = `- **Notes:** ${'n'.repeat(5800)}`;
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': `# S\n\n## State summary\n\n${note}\n\n## Session log\n` });
  assert.equal(wrapRepo({ repoDir, now: NOW }).archive.notes, true);
  assert.ok(read(repoDir, 'docs/Status-2030-05-06.md').includes(note));
  assert.ok(Buffer.byteLength(read(repoDir, 'docs/STATUS.md')) <= STATUS_MAX_BYTES);

  const big = fakeRepo(t, { 'docs/STATUS.md': `# S\n\n${'word '.repeat(1300)}\n\n## Session log\n\n### 2030-01-01 — a\n\n- b\n` });
  const before = snapshot(big);
  assert.throws(() => wrapRepo({ repoDir: big, done: ['core'], pauseTitle: 'x', now: NOW }), /over 6000/);
  assert.deepEqual(snapshot(big), before);
});

test('a log kept as a plain list is kept below the new entry', (t) => {
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': '# S\n\n## Session log\n\nNotes.\n\n- one\n- two\n' });
  wrapRepo({ repoDir, now: NOW });
  assert.match(read(repoDir, 'docs/STATUS.md'), /## Session log\n\nNotes\.\n\n### 2030-05-06[\s\S]*\n\n### Earlier entries\n\n- one\n- two\n$/);
});

test('a list inside a fenced block of the log intro is not taken for entries', (t) => {
  const intro = 'Format:\n\n```md\n- example\n```';
  const fenced = fakeRepo(t, { 'docs/STATUS.md': `# S\n\n## Session log\n\n${intro}\n` });
  wrapRepo({ repoDir: fenced, now: NOW });
  const text = read(fenced, 'docs/STATUS.md');
  assert.ok(text.includes(`## Session log\n\n${intro}\n\n### 2030-05-06`), text);
  assert.doesNotMatch(text, /Earlier entries/);

  // A real list after the block still becomes the earlier entry.
  const mixed = fakeRepo(t, { 'docs/STATUS.md': `# S\n\n## Session log\n\n${intro}\n\n- one\n- two\n` });
  wrapRepo({ repoDir: mixed, now: NOW });
  const both = read(mixed, 'docs/STATUS.md');
  assert.ok(both.includes(`## Session log\n\n${intro}\n\n### 2030-05-06`), both);
  assert.ok(both.endsWith('\n\n### Earlier entries\n\n- one\n- two\n'), both);
});

test('keeps CRLF line endings and a byte order mark', (t) => {
  const crlf = (s) => String.fromCharCode(0xfeff) + s.replaceAll('\n', '\r\n');
  const repoDir = fakeRepo(t, { 'docs/STATUS.md': crlf(STATUS), 'docs/work-graph.json': crlf(JSON.stringify(GRAPH, null, '\t')) });
  wrapRepo({ repoDir, done: ['core'], now: NOW });
  for (const name of ['docs/STATUS.md', 'docs/work-graph.json']) assert.doesNotMatch(read(repoDir, name), /[^\r]\n/, name);
  assert.match(read(repoDir, 'docs/work-graph.json'), /^﻿\{\r\n\t"repo"/);
  assert.match(read(repoDir, 'docs/STATUS.md'), /updated: "2030-05-06"\r\n/);
});

test('writes a handoff that the Vantage scanner reads', (t) => {
  const repoDir = fakeRepo(t);
  const options = { repoDir, pauseTitle: 'Café: "retry" # limits', priority: 'p1', next: 'Run it: then # stop', now: NOW };
  assert.equal(wrapRepo(options).handoff, 'docs/handoffs/cafe-retry-limits.md');
  const [, front] = read(repoDir, 'docs/handoffs/cafe-retry-limits.md').split('---\n');
  // Flat `key: value` lines, quoted values as JSON strings: what parse_front_matter in handoffs.rs takes.
  const fields = Object.fromEntries(
    front.trimEnd().split('\n').map((line) => {
      const [, key, value] = /^([a-z_]+): (.+)$/.exec(line);
      return [key, value.startsWith('"') ? JSON.parse(value) : value];
    }),
  );
  assert.deepEqual(fields, {
    type: 'handoff',
    title: 'Café: "retry" # limits',
    goal: 'Café: "retry" # limits',
    status: 'open',
    priority: 'P1',
    updated: '2030-05-06',
    branch: 'feat/x',
    next_step: 'Run it: then # stop',
  });
  assert.match(read(repoDir, 'docs/STATUS.md'), /\[cafe-retry-limits\.md\]\(handoffs\/cafe-retry-limits\.md\) \(P1\)/);
  // A different brief under the same name is left alone.
  assert.equal(wrapRepo({ ...options, next: 'Other' }).handoff, 'docs/handoffs/cafe-retry-limits-2.md');
  assert.equal(wrapRepo({ repoDir, pauseTitle: 'Spinoff idea', now: NOW }).handoff, 'docs/handoffs/pause-spinoff-idea.md');
  assert.equal(wrapRepo({ repoDir, pauseTitle: '日本', now: NOW }).handoff, 'docs/handoffs/handoff.md');
  assert.match(read(repoDir, 'docs/handoffs/handoff.md'), /next_step: "Start `core`: Core"/);
});

test('a dry run reports the real plan and touches nothing', (t) => {
  const repoDir = fakeRepo(t);
  const options = { repoDir, done: ['core'], pauseTitle: 'Stop', now: NOW };
  const before = snapshot(repoDir);
  const dry = wrapRepo({ ...options, dryRun: true });
  assert.deepEqual(snapshot(repoDir), before);
  assert.deepEqual(dry.writes.map((w) => w.file), ['docs/STATUS.md', 'docs/handoffs/stop.md', 'docs/work-graph.json']);
  assert.deepEqual(wrapRepo(options), { ...dry, dryRun: false });
  for (const w of dry.writes) assert.equal(fs.statSync(path.join(repoDir, w.file)).size, w.bytes);
});

test('warns about proof and graph loose ends', (t) => {
  const graph = structuredClone(GRAPH);
  graph.nodes[2].deps.push({ on: 'base', hard: false });
  const repoDir = fakeRepo(t, { 'docs/work-graph.json': JSON.stringify(graph), 'docs/work-graph.md': 'render' });
  fs.writeFileSync(path.join(repoDir, 'new.txt'), 'x');
  const all = wrapRepo({ repoDir, done: ['ui'], now: NOW }).warnings.join('\n');
  for (const re of [/depends on core/, /soft deps/, /work-graph\.md is now out of date/, /1 uncommitted changes/]) assert.match(all, re);
  assert.doesNotMatch(read(repoDir, 'docs/work-graph.json'), /\n/);
});

test('bad input changes nothing and exits 2', (t) => {
  const repo = fakeRepo(t);
  const before = snapshot(repo);
  for (const args of [
    ['--done', 'core,nope'], ['--pr', 'abc'], ['--pr', '0'], ['--pause-title', ' '], ['--pause-title', 'x', '--priority', 'P4'], ['--nope'],
  ]) {
    const r = run('--repo', repo, ...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^wrap: /);
  }
  assert.deepEqual(snapshot(repo), before);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'wrap-nogit-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.match(run('--repo', plain).stderr, /not a git repository/);
  const broken = fakeRepo(t, { 'docs/work-graph.json': '{ nope' });
  assert.match(run('--repo', broken, '--done', 'core').stderr, /not valid JSON/);
  assert.equal(run('--repo', broken).status, 0);
});

test('CLI prints the plan as text and JSON, and works from a subfolder', (t) => {
  const repo = fakeRepo(t);
  const args = ['--repo', path.join(repo, 'docs'), '--done', 'core', '--pr', '7', '--focus', 'F', '--pause-title', 'T', '--priority', 'P0', '--next', 'N'];
  const text = run(...args, '--dry-run').stdout;
  assert.match(text, /^Dry run, nothing written: feat\/x at /);
  assert.match(text, /- \*\*Focus:\*\* F\n[\s\S]*Marked done: core\nNewly unblocked: ui\nWould update docs\/STATUS\.md/);
  const json = JSON.parse(run(...args, '--json').stdout);
  assert.equal(json.dryRun, false);
  assert.equal(json.handoff, 'docs/handoffs/t.md');
  assert.ok(fs.existsSync(path.join(repo, 'docs/handoffs/t.md')));
  assert.ok(!fs.existsSync(path.join(repo, 'docs/docs')));
});
