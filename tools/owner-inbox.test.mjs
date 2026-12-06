// Run: node --test tools/owner-inbox.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isProposed, parseQuestions, buildInbox, hardDependents, statusDiff, formatDigest, lintDocs,
} from './owner-inbox.mjs';

const fx = (name) => readFileSync(new URL(`./owner-inbox-fixtures/${name}`, import.meta.url), 'utf8');

const graph = {
  nodes: [
    { id: 'A', kind: 'task', status: 'doing', deps: [], writes: ['docs/superpowers/specs/numbered-spec.md'] },
    { id: 'G-A', kind: 'gate', status: 'todo', deps: [{ on: 'A', hard: true }], open: ['Approve A?'], title: 'Gate A' },
    { id: 'A2', kind: 'task', status: 'todo', deps: [{ on: 'G-A', hard: true }] },
    { id: 'A3', kind: 'task', status: 'todo', deps: [{ on: 'A2', hard: true }] },
    { id: 'Soft', kind: 'task', status: 'todo', deps: [{ on: 'A', hard: false }] },
    { id: 'R', kind: 'task', status: 'done', deps: [], writes: ['docs/research/bullet-research.md'] },
    { id: 'R2', kind: 'task', status: 'todo', deps: [{ on: 'R', hard: true }] },
    { id: 'D', kind: 'decision', status: 'done', deps: [], open: 'Old?', title: 'Done decision' },
    { id: 'X', kind: 'gate', status: 'dropped', deps: [{ on: 'A', hard: true }], title: 'Dropped gate' },
  ],
};

test('status line: proposed vs approved, across two lines', () => {
  assert.equal(isProposed(fx('numbered-spec.md')), true);
  assert.equal(isProposed(fx('bullet-research.md')), true);
  assert.equal(isProposed(fx('approved-spec.md')), false);
});

test('numbered questions with bold titles, Recommend and options', () => {
  const q = parseQuestions(fx('numbered-spec.md'));
  assert.equal(q.length, 4);
  assert.deepEqual(q[0].options, ['A (the app without a window)', 'B (a small separate program the app starts)', 'C (an OS-registered service)']);
  assert.equal(q[0].recommendation, 'B.');
  assert.equal(q[1].question, 'Who can spawn?');
  assert.equal(q[1].recommendation, 'both you and the agent; the agent only after you press Start.');
  assert.deepEqual(q[2].options, ['approve as written', 'approve with changes', 'hold']);
  assert.match(q[2].recommendation, /^approve: it is the smallest change/);
  assert.deepEqual(q[3].options, ["Steer (today's behaviour)", 'queue']);
  assert.ok(!q.some((x) => /Not a question|preamble/.test(x.question)));
});

test('a title that says Recommended is not the recommendation', () => {
  const [q] = parseQuestions('**Status:** proposed.\n\n## Owner questions\n\n1. **Recommended timeout?** 5s or 10s. Recommend: 5s.\n');
  assert.equal(q.question, 'Recommended timeout?');
  assert.equal(q.recommendation, '5s.');
  assert.deepEqual(q.options, ['5s', '10s']);
});

test('a heading that mentions status is not the status line', () => {
  assert.equal(isProposed('# Session status view\n\n**Status:** proposed.\n'), true);
});

test('bullet questions without recommendations, alternatives as options', () => {
  const q = parseQuestions(fx('bullet-research.md'));
  assert.equal(q.length, 2);
  assert.deepEqual(q[0].options, ["Show the desktop app's conversations", "the CLI's", 'both']);
  assert.equal(q[0].recommendation, '');
  assert.deepEqual(q[1].options, ['Yes', 'the documented status line', 'the undocumented cache']);
});

test('hard dependents are transitive, skip soft edges and done nodes', () => {
  assert.deepEqual(hardDependents(graph, 'A'), ['G-A', 'A2', 'A3']);
});

test('inbox ranks by nodes unblocked and skips approved docs and done nodes', () => {
  const docs = ['numbered-spec.md', 'approved-spec.md'].map((f) => ({ path: `docs/superpowers/specs/${f}`, md: fx(f) }))
    .concat([{ path: 'docs/research/bullet-research.md', md: fx('bullet-research.md') }]);
  const prs = [
    { number: 7, title: 'docs(spec): something', files: ['docs/superpowers/specs/numbered-spec.md'] },
    { number: 8, title: 'fix: unrelated', files: ['src/x.ts'] },
  ];
  const items = buildInbox({ docs, graph, prs });
  assert.equal(items[0].id, 'PR#7');
  assert.deepEqual(items[0].unblocks, ['A', 'G-A', 'A2', 'A3']);
  assert.ok(!items.some((i) => i.id === 'PR#8' || i.id === 'D' || i.id === 'X' || /Already answered/.test(i.question)));
  assert.equal(items.find((i) => i.id === 'A#q1').unblocks.length, 3);
  assert.deepEqual(items.find((i) => i.id === 'G-A').unblocks, ['A2', 'A3']);
  assert.equal(items.at(-1).id, 'R#q2');
  assert.equal(items.filter((i) => i.kind === 'question').length, 6);
});

test('lint flags a proposed spec with no readable owner questions', () => {
  const docs = ['numbered-spec.md', 'approved-spec.md', 'no-section-spec.md']
    .map((f) => ({ path: `docs/superpowers/specs/${f}`, md: fx(f) }));
  assert.deepEqual(lintDocs(docs).map((d) => d.path), ['docs/superpowers/specs/no-section-spec.md']);
});

test('digest: newly done nodes and at most 8 lines', () => {
  const before = { nodes: [{ id: 'X', status: 'todo' }, { id: 'Y', status: 'done' }] };
  const after = { nodes: [{ id: 'X', status: 'done' }, { id: 'Y', status: 'done' }, { id: 'Z', status: 'done' }] };
  const done = statusDiff(before, after);
  assert.deepEqual(done, ['X', 'Z']);
  const out = formatDigest({
    since: 'abc', merged: [{ number: 1, title: 'feat(ui): add a thing' }, { number: 2, title: 'docs: b' }],
    newlyDone: done, waiting: [3], inboxCount: 9, failing: [{ number: 4, checks: ['cargo test'] }],
  });
  const lines = out.split('\n');
  assert.ok(lines.length <= 8);
  assert.equal(lines[1], 'Merged (2): #1 add a thing; #2 b');
  assert.equal(lines.at(-1), 'Failures: #4 (cargo test)');
});

test('digest: gh unavailable says unknown, never a false all-clear', () => {
  const out = formatDigest({ since: 'abc', merged: null, newlyDone: ['X'], waiting: null, inboxCount: 3, failing: null });
  assert.match(out, /^Merged: unknown \(gh unavailable\)$/m);
  assert.match(out, /^PRs waiting for the owner: unknown/m);
  assert.match(out, /^Failures: unknown/m);
});
