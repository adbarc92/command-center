#!/usr/bin/env node
// agent-guards.mjs: mechanical checks for mistakes agent runs have made in this repo.
// Checks what the branch adds since it left main, so older history is not re-judged.
//
//   node tools/agent-guards.mjs [--base <ref>] [--coordinator] [--rust] [--workgraph <workgraph.mjs>]
//
//   always       citations   path:line in docs/superpowers/specs/ names a tracked file, range within it
//                private     no home paths (C:\Users\<name>, /Users/<name>, /home/<name>, the
//                            C--Users-<name>- slug, %5CUsers%5C<name>) and no author full name,
//                            surname or email from git history in added lines
//                spec-status a spec added on the branch says "proposed" in its status line, cites
//                            code as path:line and has a numbered list of owner questions that
//                            each recommend an option; a changed spec has a known state
//                k8          docs/work-graph.*, docs/STATUS.md, docs/ROADMAP.md, docs/handoffs/
//                            change only with --coordinator (CI: the PR carries the label
//                            "coordinator")
//   --rust       when .rs files changed: cargo fmt --check (clippy stays in CI); skipped with a
//                warning when cargo is not on PATH
//   --workgraph  when docs/work-graph.* changed: workgraph check, and render must equal the
//                committed docs/work-graph.md
//
// Exit 1 when any check fails. .githooks/pre-push runs it with --rust and --workgraph.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SPECS = 'docs/superpowers/specs/';
const COORDINATOR_ONLY = [/^docs\/work-graph\.(json|md)$/, /^docs\/STATUS\.md$/, /^docs\/ROADMAP\.md$/, /^docs\/handoffs\//];
// Files whose job is to carry the author's identity.
const IDENTITY_OK = [/^LICENSE$/, /(^|\/)\.claude-plugin\/[^/]+\.json$/];
const GENERIC_USERS = new Set(
  ['me', 'you', 'user', 'username', 'name', 'dev', 'runner', 'example', 'someone', 'public', 'default', 'shared', 'admin', 'test', 'alice', 'bob', 'x', '...', '…', '*'].map((s) => s.toLowerCase()),
);
const SPEC_STATES = /\b(proposed|approved|built|superseded|withdrawn|rejected|decided|implemented)\b/i;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });

export function changes(cwd, base) {
  const mb = git(cwd, 'merge-base', base, 'HEAD').trim();
  const status = new Map();
  for (const line of git(cwd, 'diff', '--name-status', '--no-renames', mb, 'HEAD').split('\n')) {
    const [s, f] = line.split('\t');
    if (f) status.set(f, s[0]);
  }
  // Added lines per file, with their line numbers in the new file.
  const added = new Map();
  let file = null;
  let n = 0;
  for (const line of git(cwd, 'diff', '-U0', '--no-renames', '--no-color', mb, 'HEAD').split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice(6);
      if (file && !added.has(file)) added.set(file, []);
    } else if (line.startsWith('@@')) {
      n = Number(/\+(\d+)/.exec(line)[1]);
    } else if (file && line.startsWith('+')) {
      added.get(file).push({ n, text: line.slice(1) });
      n++;
    }
  }
  return { status, added };
}

// `path/to/file.ext:12` or `file.ext:12-30`; bare names and partial paths match by suffix.
const CITE = /(?<![\w./@~:-])((?:[\w.@~-]+\/)*[\w@~-][\w.@~-]*\.[A-Za-z][A-Za-z0-9]*):(\d+)(?:\s?[-–]\s?(\d+))?(?![\w])/g;

export function checkCitations(cwd, { added }, tracked) {
  const errors = [];
  const lineCount = new Map();
  const lines = (f) => {
    if (!lineCount.has(f)) {
      const t = fs.readFileSync(path.join(cwd, f), 'utf8');
      lineCount.set(f, t.split('\n').length - (t.endsWith('\n') ? 1 : 0));
    }
    return lineCount.get(f);
  };
  for (const [file, rows] of added) {
    if (!file.startsWith(SPECS) || !file.endsWith('.md')) continue;
    for (const { n, text } of rows) {
      for (const m of text.matchAll(CITE)) {
        const [whole, cited, a, b] = m;
        if (/^https?:|:\/\//.test(text.slice(Math.max(0, m.index - 8), m.index + whole.length))) continue;
        const start = Number(a);
        const end = b ? Number(b) : start;
        const c = cited.replace(/^\.\//, '');
        const candidates = tracked.filter((t) => t === c || t.endsWith('/' + c));
        // host:port (api.github.com:443): one segment, no slash, and no tracked file of that name.
        if (!c.includes('/') && candidates.length === 0) continue;
        const where = `${file}:${n}`;
        if (candidates.length === 0) errors.push(`${where}: cites ${whole} but no tracked file is named ${c}`);
        else if (start < 1 || end < start) errors.push(`${where}: cites ${whole}: bad line range`);
        else if (!candidates.some((f) => lines(f) >= end)) {
          const counts = candidates.map((f) => `${f} has ${lines(f)}`).join('; ');
          errors.push(`${where}: cites ${whole} past the end of the file (${counts})`);
        }
      }
    }
  }
  return errors;
}

export function identities(cwd) {
  const out = new Set();
  for (const s of git(cwd, 'log', '--format=%an%n%ae%n%cn%n%ce').split('\n')) {
    const v = s.trim();
    if (!v || /noreply|\[bot\]/i.test(v)) continue;
    if (v.includes('@')) out.add(v);
    // A one-word name is a login, public in every repository URL. Of a full name the surname counts
    // too; a first name alone is fine (older records quote the owner by it).
    else if (v.includes(' ')) for (const p of [v, v.split(/\s+/).pop()]) if (p.length >= 4) out.add(p);
  }
  return [...out];
}

// Case-sensitive, so github.com/users/<x> and /users/42 pass. Also the C--Users-<name>- slug and
// the URL-encoded %5CUsers%5C<name>.
const HOME = /(?:[\\/]+Users[\\/]+|\/home\/|%5[Cc]Users%5[Cc])([^\\/\s'"`<>()[\]{},;:|%]+)|\b[A-Za-z]--Users-([^\\/\s'"`<>()[\]{},;:|%-]+)/g;

export function checkPrivate(cwd, { added }, ids) {
  const errors = [];
  const idRes = ids.map((id) => ({ id, re: id.includes('@') ? new RegExp(esc(id), 'i') : new RegExp(`\\b${esc(id)}\\b`) }));
  for (const [file, rows] of added) {
    const identityOk = IDENTITY_OK.some((r) => r.test(file));
    for (const { n, text } of rows) {
      for (const m of text.matchAll(HOME)) {
        const user = m[1] ?? m[2];
        if (GENERIC_USERS.has(user.toLowerCase()) || /^[<%$]/.test(user)) continue;
        errors.push(`${file}:${n}: home path names a user ("${m[0].replace(/[\\/]+/g, '/')}"): write <name> or a path relative to the repo`);
      }
      if (identityOk) continue;
      for (const { re } of idRes) {
        if (re.test(text)) {
          errors.push(`${file}:${n}: names a commit author (name or email): write "the owner" instead`);
          break;
        }
      }
    }
  }
  return errors;
}

export function checkSpecStatus(cwd, { status }) {
  const errors = [];
  for (const [file, s] of status) {
    if (!file.startsWith(SPECS) || !file.endsWith('.md') || s === 'D') continue;
    const head = fs.readFileSync(path.join(cwd, file), 'utf8').split('\n').slice(0, 15);
    const line = head.find((l) => /\bstatus\b\**\s*:/i.test(l));
    if (!line) errors.push(`${file}: no "Status:" line in the first 15 lines`);
    else if (s === 'A' && !/\bproposed\b/i.test(line)) errors.push(`${file}: a new spec waits for the owner: its status line must say "proposed"`);
    else if (!SPEC_STATES.test(line)) errors.push(`${file}: status line names no known state (proposed, approved, built, superseded, ...)`);
    if (s === 'A') errors.push(...checkNewSpecBody(file, fs.readFileSync(path.join(cwd, file), 'utf8')));
  }
  return errors;
}

// The ablation eval (2026-12-06) saw runs leave both out; the brief's lines asking for them are kept too.
export function checkNewSpecBody(file, text) {
  const errors = [];
  const lines = text.split('\n');
  let items = null;
  let ok = false;
  for (const l of [...lines, '# end']) {
    if (/^#{1,6}\s/.test(l)) {
      if (items && items.length >= 2 && items.every((i) => /recommend/i.test(i))) ok = true;
      items = /question/i.test(l) ? [] : null;
    } else if (items) {
      if (/^\s*\d+\.\s/.test(l)) items.push(l);
      else if (items.length && l.trim()) items[items.length - 1] += ' ' + l;
    }
  }
  if (!ok) errors.push(`${file}: a new spec needs a "questions" section: a numbered list of the owner's questions, each recommending an option`);
  if (![...text.matchAll(CITE)].length) errors.push(`${file}: a new spec cites no code as path:line`);
  return errors;
}

export function checkCoordinatorOnly({ status }) {
  return [...status.keys()]
    .filter((f) => COORDINATOR_ONLY.some((r) => r.test(f)))
    .map((f) => `${f}: only the coordinator edits this (K8); drop the change, or on a coordinator PR put the label "coordinator" (local push: VANTAGE_COORDINATOR=1 git push)`);
}

function run(cmd, args, cwd, stdio = 'inherit') {
  const r = spawnSync(cmd, args, { cwd, stdio, shell: process.platform === 'win32' });
  return r.status === 0;
}

// Only the fast fmt check; clippy is a full build and stays in CI.
export function checkRust(cwd, { status }, { cargo = 'cargo', runner = run } = {}) {
  if (![...status.keys()].some((f) => f.endsWith('.rs'))) return [];
  if (!runner(cargo, ['--version'], cwd, 'ignore')) {
    console.log('WARN cargo is not on PATH: cargo fmt --check skipped (CI runs it)');
    return [];
  }
  if (runner(cargo, ['fmt', '--all', '--', '--check'], path.join(cwd, 'cockpit/ui/src-tauri'))) return [];
  return ['cargo fmt --check failed: run cargo fmt in cockpit/ui/src-tauri'];
}

export function checkWorkgraph(cwd, { status }, workgraph) {
  if (![...status.keys()].some((f) => /^docs\/work-graph\.(json|md)$/.test(f))) return [];
  if (!workgraph || !fs.existsSync(workgraph)) return [`docs/work-graph.* changed but workgraph.mjs was not found (${workgraph || 'none given'})`];
  // Through a symlinked skills folder workgraph.mjs does not see itself as the entry point and exits 0 silently.
  workgraph = fs.realpathSync(workgraph);
  const errors = [];
  if (!run('node', [workgraph, 'check', 'docs/work-graph.json'], cwd)) errors.push('workgraph check is not green (K10: a node marked done drops its soft edges; move them to its dependents)');
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wg-')), 'work-graph.md');
  if (run('node', [workgraph, 'render', 'docs/work-graph.json', tmp], cwd)) {
    if (fs.readFileSync(tmp, 'utf8') !== fs.readFileSync(path.join(cwd, 'docs/work-graph.md'), 'utf8')) {
      errors.push('docs/work-graph.md differs from what workgraph render writes: re-render, never hand-edit');
    }
  }
  return errors;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function defaultWorkgraph() {
  return [process.env.WORKGRAPH_MJS, path.join(os.homedir(), '.claude/skills/work-graph/workgraph.mjs')].find((p) => p && fs.existsSync(p));
}

export function main(argv, cwd = process.cwd()) {
  const opt = { base: 'origin/main', coordinator: false, rust: false, workgraph: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opt.base = argv[++i];
    else if (a === '--coordinator') opt.coordinator = true;
    else if (a === '--rust') opt.rust = true;
    else if (a === '--workgraph') opt.workgraph = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : defaultWorkgraph() || '';
    else {
      console.error(`unknown argument ${a}`);
      return 2;
    }
  }
  const root = git(cwd, 'rev-parse', '--show-toplevel').trim();
  const ch = changes(root, opt.base);
  const tracked = git(root, 'ls-files').split('\n').filter(Boolean);
  const errors = [
    ...checkCitations(root, ch, tracked),
    ...checkPrivate(root, ch, identities(root)),
    ...checkSpecStatus(root, ch),
    ...(opt.coordinator ? [] : checkCoordinatorOnly(ch)),
    ...(opt.rust ? checkRust(root, ch) : []),
    ...(opt.workgraph !== null ? checkWorkgraph(root, ch, opt.workgraph) : []),
  ];
  for (const e of errors) console.log(`FAIL ${e}`);
  console.log(errors.length ? `agent-guards: ${errors.length} failure(s)` : 'agent-guards: green');
  return errors.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
