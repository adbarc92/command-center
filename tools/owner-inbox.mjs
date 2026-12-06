#!/usr/bin/env node
// Owner inbox: everything waiting on the owner, most-blocking first, and a short digest of a run.
// Usage:
//   node tools/owner-inbox.mjs inbox [--json]
//   node tools/owner-inbox.mjs digest --since <ISO time | git ref>
//   node tools/owner-inbox.mjs lint
// No dependencies; shells out to git and gh. See docs/owner-inbox.md.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOC_DIRS = ['docs/superpowers/specs', 'docs/research'];
const GRAPH = 'docs/work-graph.json';
const closed = (n) => n?.status === 'done' || n?.status === 'dropped';
const SECTION_RE = /^(#{2,4})\s+.*\b(open questions|owner questions|questions for the owner)\b/i;

// ---------- parsing ----------

/** True when the doc's status line (and the line after it) says "proposed". */
export function isProposed(md) {
  const lines = md.split(/\r?\n/).slice(0, 25);
  const i = lines.findIndex((l) => /\bstatus\b\**:/i.test(l));
  if (i < 0) return false;
  return /\bproposed\b/i.test(lines[i] + ' ' + (lines[i + 1] ?? ''));
}

const squash = (s) => s.replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** Split at `sepRe` (anchored at ^) outside parentheses, quotes and backticks; keep `keep` chars of it. */
function splitTop(text, sepRe, keep = 0) {
  const parts = [];
  let depth = 0, tick = false, quote = false, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '`') tick = !tick;
    else if (c === '"' && !tick) quote = !quote;
    else if (!tick && !quote && (c === '(' || c === '[')) depth++;
    else if (!tick && !quote && (c === ')' || c === ']')) depth = Math.max(0, depth - 1);
    if (depth || tick || quote) continue;
    const m = sepRe.exec(text.slice(i));
    if (m && m.index === 0) {
      parts.push(text.slice(start, i + keep));
      i += m[0].length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

const sentences = (text) => splitTop(text, /^[.?!](\s+|$)/, 1);
const firstSentence = (text) => sentences(text)[0] ?? '';

/** "A, B or C." / "X; Y; or Z." -> options, when the sentence offers 2-4 of them around one "or". */
function optionsFrom(sentence) {
  const s = sentence.replace(/[.?!]$/, '');
  const byOr = splitTop(s, /^[,;]? or /);
  if (byOr.length !== 2 || /, and /.test(byOr[1])) return null;
  const head = splitTop(byOr[0], /^: /).pop();
  const sep = splitTop(head, /^; /).length > 1 ? /^; / : /^, /;
  const opts = [...splitTop(head, sep), byOr[1]].map((o) => o.replace(/^(or|either) /i, ''));
  if (opts.length < 2 || opts.length > 4 || opts.some((o) => o.length > 160)) return null;
  return opts;
}

function optionsOf(body, recommendation) {
  const explicit = body.match(/\bOptions:\s*([^.]+)\./);
  if (explicit) {
    const o = splitTop(explicit[1], /^; /);
    if (o.length >= 2 && o.length <= 4) return o;
  }
  for (const raw of sentences(body)) {
    const alt = raw.match(/^The alternatives? (?:is |are |was )?(?:to )?[:,]?\s*(.*)$/i);
    if (alt) {
      const rest = optionsFrom(alt[1]) ?? [alt[1].replace(/[.]$/, '')];
      const first = recommendation || (/\?/.test(body) ? 'Yes' : null);
      const o = first ? [first, ...rest] : rest;
      if (o.length >= 2 && o.length <= 4) return o;
      continue;
    }
    const o = optionsFrom(raw);
    if (o) return o;
  }
  return [];
}

/** Parse one item's flattened text into question / recommendation / options. */
function parseItem(text) {
  const bold = text.match(/^\*\*(.+?)\*\*\s*/);
  const plain = text.replace(/\*\*/g, '');
  const skip = bold ? bold[1].length : 0; // a title may itself say 'Recommended'
  const found = plain.slice(skip).search(/\*?\bRecommend(?:ed|ation)?\b/);
  const recAt = found < 0 ? -1 : found + skip;
  const before = (recAt >= 0 ? plain.slice(0, recAt) : plain).replace(/\*+$/, '').trim();
  let recommendation = '';
  if (recAt >= 0) {
    const rest = plain.slice(recAt).replace(/^\*?Recommend(?:ed|ation)?\b\s*:?\s*\*?:?\s*/, '');
    recommendation = squash(firstSentence(rest.replace(/\*/g, ''))).replace(/[:;,]$/, '');
  }
  let question;
  let body = before;
  if (bold) {
    question = bold[1].trim();
    body = before.slice(bold[1].length).trim();
    if (!/\?$/.test(question) && body) question += (/^[,;:]/.test(body) ? '' : ' ') + firstSentence(body);
  } else {
    const q = before.indexOf('?');
    question = q >= 0 ? before.slice(0, q + 1) : firstSentence(before);
  }
  question = squash(question.replace(/\*/g, ''));
  const options = optionsOf(squash(before.replace(/\*/g, '')), recommendation)
    .map((o) => clip(squash(o), 160));
  // Fall back to the tail of an alternatives sentence after the recommendation.
  if (!options.length && recAt >= 0) {
    const tail = plain.slice(recAt).match(/The alternatives?[^.]*\./i);
    if (tail) options.push(...optionsOf(tail[0], recommendation));
  }
  return { question, recommendation, options };
}

/** Questions in the owner-questions section of a doc. Numbered or bulleted items. */
export function parseQuestions(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let level = 0, cur = null;
  const flush = () => { if (cur) out.push(parseItem(squash(cur))); cur = null; };
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s/);
    if (h) {
      if (level && h[1].length <= level) { flush(); level = 0; }
      const s = line.match(SECTION_RE);
      if (s && !level) level = s[1].length;
      continue;
    }
    if (!level) continue;
    const item = line.match(/^(?:\d+\.|[-*])\s+(.*)$/);
    if (item) { flush(); cur = item[1]; continue; }
    if (cur && /^\s+\S/.test(line)) cur += ' ' + line;
    else if (cur && line.trim()) flush();
  }
  flush();
  return out.filter((q) => q.question);
}

// ---------- graph ----------

const openText = (n) => (Array.isArray(n.open) ? n.open.join(' / ') : n.open ?? '');

/** Nodes that transitively hard-depend on `id`, not done. */
export function hardDependents(graph, id) {
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    const at = queue.shift();
    for (const n of graph.nodes) {
      if (seen.has(n.id)) continue;
      if ((n.deps ?? []).some((d) => d.on === at && d.hard)) { seen.add(n.id); queue.push(n.id); }
    }
  }
  return graph.nodes.filter((n) => seen.has(n.id) && !closed(n)).map((n) => n.id);
}

/** Graph nodes whose `writes` or `source` names the path. */
export function nodesForPath(graph, path) {
  return graph.nodes.filter((n) =>
    (n.writes ?? []).some((w) => w === path || (w.endsWith('/') && path.startsWith(w) && w.startsWith('docs/')))
    || (n.source ?? '').includes(path)).map((n) => n.id);
}

// ---------- inbox ----------

/**
 * @param {{docs: {path, md, pr?}[], graph, prs: {number,title,labels?,files?,failing?}[]}} input
 */
export function buildInbox({ docs, graph, prs }) {
  const items = [];
  const unblocksOf = (ids) => [...new Set(ids.flatMap((id) => hardDependents(graph, id)))];

  for (const pr of prs) {
    const files = pr.files ?? [];
    const nodes = [...new Set(files.flatMap((f) => nodesForPath(graph, f)))];
    const pending = nodes.filter((id) => !closed(graph.nodes.find((n) => n.id === id)));
    const gated = pending.some((id) => hardDependents(graph, id)
      .some((d) => graph.nodes.find((n) => n.id === d)?.kind === 'gate'));
    const named = /\bsecurity\b|\bowner(?:'s)? (?:merge|approval|decision)\b/i.test(pr.title)
      || (pr.labels ?? []).some((l) => /owner|security/i.test(l));
    if (!gated && !named) continue;
    items.push({
      id: `PR#${pr.number}`, kind: 'pr', question: `Merge PR #${pr.number}: ${pr.title}?`,
      recommendation: '', options: ['Merge', 'Request changes', 'Hold'],
      source: `PR #${pr.number}`, unblocks: [...new Set([...pending, ...unblocksOf(nodes)])],
    });
  }

  for (const n of graph.nodes) {
    if (closed(n) || (n.kind !== 'gate' && n.kind !== 'decision')) continue;
    items.push({
      id: n.id, kind: n.kind, question: squash(`${n.title}. ${openText(n)}`),
      recommendation: '', options: [], source: GRAPH, unblocks: unblocksOf([n.id]),
    });
  }

  for (const d of docs) {
    if (!isProposed(d.md)) continue;
    const nodes = nodesForPath(graph, d.path);
    const stem = nodes[0] ?? d.path.split('/').pop().replace(/\.md$/, '');
    parseQuestions(d.md).forEach((q, i) => {
      items.push({
        id: `${stem}#q${i + 1}`, kind: 'question', ...q,
        source: d.pr ? `${d.path} (PR #${d.pr})` : d.path, unblocks: unblocksOf(nodes),
      });
    });
  }

  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => b.it.unblocks.length - a.it.unblocks.length || a.i - b.i)
    .map(({ it }) => it);
}

export function formatInbox(items) {
  const lines = [`${items.length} items waiting on the owner, most-blocking first`];
  items.forEach((it, i) => {
    const ub = it.unblocks.length ? `unblocks ${it.unblocks.length}: ${it.unblocks.join(', ')}` : 'unblocks 0';
    lines.push(`${String(i + 1).padStart(2)}. ${it.id} [${it.kind}] ${clip(it.question, 150)}`);
    lines.push(`    ${it.recommendation ? `rec: ${clip(it.recommendation, 110)} | ` : ''}${it.source} | ${clip(ub, 90)}`);
  });
  return lines.join('\n');
}

// ---------- digest ----------

export function statusDiff(before, after) {
  const was = new Map((before?.nodes ?? []).map((n) => [n.id, n.status]));
  return after.nodes.filter((n) => n.status === 'done' && was.get(n.id) !== 'done').map((n) => n.id);
}

const shortTitle = (t) => clip(t.replace(/^\w+(\([^)]*\))?!?:\s*/, ''), 50);

// null means gh was unavailable: say so rather than print a false all-clear.
const UNKNOWN = 'unknown (gh unavailable)';

export function formatDigest({ since, merged, newlyDone, waiting, inboxCount, failing }) {
  return [
    `Since ${since}`,
    merged == null ? `Merged: ${UNKNOWN}`
      : `Merged (${merged.length}): ${merged.map((p) => `#${p.number} ${shortTitle(p.title)}`).join('; ') || 'none'}`,
    `Nodes done: ${newlyDone.join(', ') || 'none'}`,
    waiting == null ? `PRs waiting for the owner: ${UNKNOWN}`
      : `PRs waiting for the owner: ${waiting.length}${waiting.length ? ` (${waiting.map((p) => `#${p}`).join(', ')})` : ''}`,
    `Inbox items: ${inboxCount}`,
    failing == null ? `Failures: ${UNKNOWN}`
      : `Failures: ${failing.map((p) => `#${p.number} (${p.checks.join(', ')})`).join('; ') || 'none'}`,
  ].join('\n');
}

// ---------- I/O ----------

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20, timeout: 120_000, ...opts });
}
const trySh = (cmd, args) => { try { return sh(cmd, args); } catch { return null; } };

function readGraph(ref) {
  if (!ref) return JSON.parse(readFileSync(GRAPH, 'utf8'));
  const txt = trySh('git', ['show', `${ref}:${GRAPH}`]);
  return txt ? JSON.parse(txt) : null;
}

function localDocs() {
  return DOC_DIRS.filter(existsSync).flatMap((dir) => readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ path: `${dir}/${f}`, md: readFileSync(join(dir, f), 'utf8') })));
}

function openPrs() {
  const txt = trySh('gh', ['pr', 'list', '--state', 'open', '--limit', '100',
    '--json', 'number,title,headRefName,labels,files,statusCheckRollup']);
  if (!txt) { console.error('owner-inbox: gh pr list failed; PRs left out'); return null; }
  return JSON.parse(txt).map((p) => ({
    number: p.number, title: p.title, branch: p.headRefName,
    labels: p.labels.map((l) => l.name), files: p.files.map((f) => f.path),
    checks: (p.statusCheckRollup ?? [])
      .filter((c) => ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR'].includes(c.conclusion ?? c.state))
      .map((c) => c.name ?? c.context),
  }));
}

function prDocs(prs) {
  const out = [];
  for (const pr of prs) {
    const files = pr.files.filter((f) => f.endsWith('.md') && DOC_DIRS.some((d) => f.startsWith(d + '/')));
    if (!files.length || trySh('git', ['fetch', '-q', 'origin', `pull/${pr.number}/head`]) == null) continue;
    for (const f of files) {
      const md = trySh('git', ['show', `FETCH_HEAD:${f}`]);
      if (md != null) out.push({ path: f, md, pr: pr.number });
    }
  }
  return out;
}

function gatherInbox() {
  const graph = readGraph();
  const prs = openPrs();
  const fromPrs = prDocs(prs ?? []);
  const docs = localDocs().filter((d) => !fromPrs.some((p) => p.path === d.path));
  const items = buildInbox({ docs: [...docs, ...fromPrs], graph, prs: prs ?? [] });
  return { items, prs };
}

function cmdDigest(since) {
  if (!since) { console.error('usage: owner-inbox.mjs digest --since <ISO time | git ref>'); return 2; }
  const isTime = /^\d{4}-\d{2}-\d{2}/.test(since);
  if (isTime && Number.isNaN(Date.parse(since))) { console.error(`owner-inbox: bad time ${since}`); return 2; }
  const iso = isTime ? new Date(since).toISOString()
    : trySh('git', ['log', '-1', '--format=%cI', '--end-of-options', since])?.trim();
  if (!iso) { console.error(`owner-inbox: cannot resolve ${since}`); return 2; }
  const when = new Date(iso).toISOString();
  const ref = isTime ? trySh('git', ['rev-list', '-1', `--before=${when}`, 'HEAD'])?.trim() : since;
  const baseline = ref ? readGraph(ref) : null;
  const mergedTxt = trySh('gh', ['pr', 'list', '--state', 'merged', '--limit', '100',
    '--search', `merged:>=${when}`, '--json', 'number,title,mergedAt']);
  if (!mergedTxt) console.error('owner-inbox: gh pr list --state merged failed; merged PRs left out');
  const merged = mergedTxt ? JSON.parse(mergedTxt)
    .filter((p) => new Date(p.mergedAt) > new Date(when))
    .sort((a, b) => a.number - b.number) : null;
  const { items, prs } = gatherInbox();
  console.log(formatDigest({
    since,
    merged,
    newlyDone: baseline ? statusDiff(baseline, readGraph('HEAD') ?? readGraph()) : [`unknown (no ${GRAPH} at ${since})`],
    waiting: prs ? items.filter((i) => i.kind === 'pr').map((i) => Number(i.id.slice(3))) : null,
    inboxCount: items.length,
    failing: prs ? prs.filter((p) => p.checks.length) : null,
  }));
  return 0;
}

/** Proposed specs whose owner questions the parser cannot read. */
export const lintDocs = (docs) => docs
  .filter((d) => d.path.startsWith('docs/superpowers/specs/') && isProposed(d.md))
  .filter((d) => parseQuestions(d.md).length === 0);

function cmdLint() {
  const bad = lintDocs(localDocs());
  for (const d of bad) {
    console.error(`${d.path}: proposed spec has no owner-questions section the parser can read `
      + '(a heading like "## Open questions for the owner" followed by a numbered or bulleted list)');
  }
  if (!bad.length) console.log('owner-inbox lint: ok');
  return bad.length ? 1 : 0;
}

function main(argv) {
  const root = trySh('git', ['rev-parse', '--show-toplevel'])?.trim();
  if (root) process.chdir(root);
  const [cmd, ...rest] = argv;
  if (cmd === 'inbox') {
    const { items } = gatherInbox();
    console.log(rest.includes('--json') ? JSON.stringify(items, null, 2) : formatInbox(items));
    return 0;
  }
  if (cmd === 'digest') return cmdDigest(rest.includes('--since') ? rest[rest.indexOf('--since') + 1] : null);
  if (cmd === 'lint') return cmdLint();
  console.error('usage: owner-inbox.mjs inbox [--json] | digest --since <ISO time | git ref> | lint');
  return 2;
}

const samePath = (a, b) => {
  const [x, y] = [a, b].map((p) => realpathSync(p));
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};
if (process.argv[1] && samePath(fileURLToPath(import.meta.url), process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
