import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorizeDispatch } from './check.mjs';

const CLI = fileURLToPath(new URL('./check.mjs', import.meta.url));
const run = (args, input = '') => spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8' });
const rules = (request) => authorizeDispatch(request).reasons.map((r) => `${r.code}:${r.rule}`);

const denies = (brief, expected) =>
  assert.ok(rules({ brief }).includes(expected), `${JSON.stringify(brief)} gave ${JSON.stringify(rules({ brief }))}`);

test('allows ordinary briefs', () => {
  for (const brief of [
    'Refactor the parser in src/lib/parse.ts and keep and/or semantics.',
    'Note: the test fails at 100% load.\r\n\tExpected: 3 retries, range 1..5.',
    'Use “curly quotes” — and arrows → freely… it costs $5.',
    'src\\lib\\parse.ts is the only file to change.',
  ]) {
    assert.deepEqual(authorizeDispatch({ brief, paths: ['src/lib/parse.ts'] }), { decision: 'ALLOW', reasons: [] });
  }
});

test('denies private roots, however they are written', () => {
  denies('see YourContext', 'private_root:yourcontext');
  denies('see docs-hub', 'private_root:docs-hub');
  denies('see docs\u2011hub', 'private_root:docs-hub');
  denies('see docs\u2013hub', 'private_root:docs-hub');
  denies('CAREER notes', 'private_root:career');
  denies('the \uff2e\uff25\uff38\uff35\uff33 file', 'private_root:nexus');
  denies('\u212a3 plan', 'private_root:k3');
  denies('qid list', 'private_root:qid');
  for (const q of ['q1', 'Q.2', 'q_3', 'q: 4', 'Q#5', 'q - 6']) denies(`answer ${q}`, 'private_root:q-number');
});

test('denies local paths', () => {
  denies('open Z:\\work\\a.ts', 'local_path:drive');
  denies('open z:a.ts', 'local_path:drive');
  denies('cc -IZ:/inc', 'local_path:drive');
  denies('open file:thing', 'local_path:file_url');
  denies('open \\\\server\\share', 'local_path:double_slash');
  denies('open /etc/hosts', 'local_path:absolute');
  denies('/etc/hosts', 'local_path:absolute');
  denies('dir=`/srv/x`', 'local_path:absolute');
  denies('cc -I/srv/x', 'local_path:absolute');
  denies('open ~/notes', 'local_path:home');
  denies('open ~someone/notes', 'local_path:home');
  denies('open src/../../x', 'local_path:parent');
  denies('open ..\\x', 'local_path:parent');
  denies('cd ..', 'local_path:parent');
  denies('open %USERPROFILE%', 'local_path:percent_variable');
  for (const v of ['$HOME', '${HOME}', '$env:TEMP', '$(pwd)']) denies(`open ${v}`, 'local_path:dollar_variable');
});

test('denies private configs', () => {
  for (const name of ['.claude', '.codex', '.git', '.env']) {
    denies(`read ${name}`, `private_config:${name}`);
    denies(`read pkg/${name.toUpperCase()}/x`, `private_config:${name}`);
  }
  denies('read .env.local', 'private_config:.env');
});

test('denies control characters and ambiguous encodings', () => {
  for (const c of ['\0', '\x1b', '\x7f', '\x85', '\u200b', '\u202e', '\u00ad', '\ufeff', '\u2028', '\ud800', '\ue000', '\r']) {
    denies(`a${c}b`, 'control_character:control');
  }
  denies('n\u0435xus', 'ambiguous_encoding:non_ascii_letter');
  denies('nexu\u0301s', 'ambiguous_encoding:non_ascii_letter');
  denies('\u{1f17d}exus', 'ambiguous_encoding:non_ascii_letter'); // a boxed N that NFKC keeps
  denies('bad \ufffd byte', 'ambiguous_encoding:replacement_character');
  denies('src\u2215lib', 'ambiguous_encoding:slash_lookalike');
  denies('n%65xus', 'ambiguous_encoding:percent_escape');
  for (const e of ['\\u0065', '\\u{65}', '\\x65', '\\145']) denies(`n${e}xus`, 'ambiguous_encoding:backslash_escape');
  for (const e of ['&#101;', '&#x65;', '&#101', '&sol;']) denies(`n${e}xus`, 'ambiguous_encoding:html_entity');
});

test('validates every exported path', () => {
  const brief = 'Fix the parser.';
  for (const p of ['a.ts', 'src/lib/a-b_c.test.ts', 'src\\lib\\a.ts', 'README.md', '_x/-y/0.js']) {
    assert.equal(authorizeDispatch({ brief, paths: [p] }).decision, 'ALLOW', p);
  }
  for (const p of ['', ' a.ts', 'a.ts\n', 'a b.ts', '/a.ts', 'a/', 'a//b', './a.ts', 'a/./b', '../a', 'a/../b', '.hidden', 'a/.x', 'a:b', '*.ts', 'a;b', 'z:/a.ts']) {
    assert.ok(rules({ brief, paths: ['ok.ts', p] }).includes('unsafe_path:path_shape'), JSON.stringify(p));
  }
  assert.ok(rules({ brief, paths: ['nexus/a.ts'] }).includes('private_root:nexus'));
  assert.ok(rules({ brief, paths: ['\uff41.ts'] }).includes('ambiguous_encoding:non_ascii_path'));
  assert.equal(authorizeDispatch({ brief, paths: ['ok.ts', '../a'] }).reasons[0].index, 1);
});

test('fails closed on malformed requests', () => {
  for (const request of [undefined, null, {}, { brief: '' }, { brief: ' \n' }, { brief: 5 }, { brief: 'x', paths: 'a.ts' }, { brief: 'x', paths: null }, { brief: 'x', paths: [1] }, { brief: 'x', paths: new Array(1) }]) {
    assert.equal(authorizeDispatch(request).decision, 'DENY', JSON.stringify(request));
  }
});

test('reasons give the line but never the denied text', () => {
  const result = authorizeDispatch({ brief: 'one\ntwo\nopen nexus/secret-plan' });
  assert.deepEqual(result.reasons, [{ code: 'private_root', rule: 'nexus', source: 'brief', line: 3 }]);
  assert.ok(!JSON.stringify(result).includes('secret-plan'));
});

test('CLI exits 0 on ALLOW and 2 on DENY', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-firewall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'brief.md');
  fs.writeFileSync(file, '\ufeffFix the parser.\r\n');

  const ok = run(['--brief', file, '--paths', 'a.ts,src/b.ts', '--json']);
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), { decision: 'ALLOW', reasons: [] });
  assert.equal(run(['--brief', '-'], 'Fix the parser.').stdout, 'ALLOW\n');
  assert.equal(run([], 'Fix the parser.').status, 0);

  const denied = run(['--brief', '-', '--json'], 'open nexus');
  assert.equal(denied.status, 2);
  assert.equal(JSON.parse(denied.stdout).reasons[0].code, 'private_root');

  fs.writeFileSync(file, Buffer.from([0x61, 0xff, 0xfe]));
  const cases = {
    'not UTF-8': [['--brief', file]],
    'missing file': [['--brief', path.join(dir, 'none.md')]],
    'empty stdin': [[]],
    'unknown flag': [['--nope'], 'Fix it.'],
    'empty path': [['--paths', 'a.ts,'], 'Fix it.'],
    'repeated --paths is not dropped': [['--paths', '../a.ts', '--paths', 'b.ts'], 'Fix it.'],
    'repeated --brief': [['--brief', file, '--brief', '-'], 'Fix it.'],
  };
  for (const [name, [args, input]] of Object.entries(cases)) {
    const r = run(args, input);
    assert.equal(r.status, 2, name);
    assert.match(r.stdout, /^DENY\n/, name);
  }
});
