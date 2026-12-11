#!/usr/bin/env node
// Token ledger (decision 0011): what each merged PR cost, read from the agents' transcripts on disk.
//
//   node tools/ledger.mjs record --pr <n> [--sessions <id,...>] [--node <id>] [--provider claude|codex|agy]
//   node tools/ledger.mjs report [--since <ref>]
//   node tools/ledger.mjs hook            (Claude Code Stop/SubagentStop on stdin, Codex notify as last arg)
//
// Only counts, model names, ids, branches and times are written. No prompt or response text, ever.
// See docs/runs/ledger.md.

import { createReadStream, openSync, readSync, closeSync, existsSync, readFileSync, readdirSync, appendFileSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = join(REPO, 'docs', 'runs', 'ledger.jsonl');
const home = () => process.env.LEDGER_HOME || homedir();
export const sessionsLog = () => join(home(), '.vantage', 'ledger-sessions.jsonl');
export const lanesLog = () => join(home(), '.vantage', 'lanes.jsonl');

// ---- Prices: parsed from the UI's table so they are kept in one place. ----

export function loadPrices(file = join(REPO, 'cockpit', 'ui', 'src', 'lib', 'sessions', 'metrics.ts')) {
  const src = readFileSync(file, 'utf8');
  const helpers = (src.match(/^const \w+ = \{[^}]*\};$/gm) || []).join('\n');
  const table = src.match(/export const PRICES[^=]*=\s*(\{[\s\S]*?\n\});/);
  const num = (name) => Number(src.match(new RegExp(`${name} = ([\\d.]+)`))[1]);
  if (!table) throw new Error(`no PRICES table in ${file}`);
  return {
    prices: new Function(`${helpers}\nreturn ${table[1]};`)(),
    write5m: num('WRITE_5M'),
    write1h: num('WRITE_1H'),
    asOf: src.match(/PRICES_AS_OF = '([^']+)'/)?.[1] ?? null,
  };
}

const EFFORT_SUFFIX = /-(?:xhigh|high|medium|low)$/;

/** Same rule as metrics.ts costOf: US dollars, or null when the model has no price. */
export function costOf(m, table) {
  if (m.fast) return null;
  const name = m.model.replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2})$/, '');
  let price = Object.hasOwn(table.prices, name) ? table.prices[name] : null;
  if (!price) {
    const base = name.replace(EFFORT_SUFFIX, '');
    if (base !== name && Object.hasOwn(table.prices, base)) price = table.prices[base];
  }
  if (!price) return null;
  const unsaid = Math.max(0, m.cache_write - m.write5m - m.write1h);
  return (
    (m.input * price.input +
      m.output * price.output +
      m.cache_read * price.cacheRead +
      (m.write5m + unsaid) * price.input * table.write5m +
      m.write1h * price.input * table.write1h) /
    1e6
  );
}

// ---- Transcript readers. Each takes lines and adds to a tally: { models: Map, first, last }. ----

export const newTally = () => ({ models: new Map(), first: null, last: null, claude: new Map() });

function stamp(t, at) {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return;
  if (!t.first || ms < Date.parse(t.first)) t.first = at;
  if (!t.last || ms > Date.parse(t.last)) t.last = at;
}

function bucket(t, provider, model, fast = false) {
  const key = `${provider}\0${model}\0${fast}`;
  if (!t.models.has(key)) {
    t.models.set(key, { provider, model, fast, requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, write5m: 0, write1h: 0 });
  }
  return t.models.get(key);
}

const parse = (line) => {
  if (typeof line !== 'string') return line;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/**
 * Claude Code: one line per reply block, each with its request's usage; a request counts once, max of
 * each field, across every file read into the tally (as metrics.rs). Counted when summarized.
 */
export function tallyClaude(lines, t = newTally()) {
  const seen = t.claude;
  for (const line of lines) {
    const o = parse(line);
    if (!o) continue;
    stamp(t, o.timestamp);
    const msg = o.message;
    if (o.type !== 'assistant' || !msg?.usage) continue;
    const u = msg.usage;
    const c = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cache_read: u.cache_read_input_tokens ?? 0,
      cache_write: u.cache_creation_input_tokens ?? 0,
      write5m: u.cache_creation?.ephemeral_5m_input_tokens ?? 0,
      write1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    };
    const model = msg.model ?? '';
    if (model === '<synthetic>' || !(c.input || c.output || c.cache_read || c.cache_write)) continue;
    const id = msg.id || o.requestId || null;
    const prev = id && seen.get(id);
    if (prev) {
      for (const k of Object.keys(c)) prev.c[k] = Math.max(prev.c[k], c[k]);
    } else {
      const req = { model, fast: u.speed === 'fast', c };
      seen.set(id ?? Symbol(), req);
    }
  }
  return t;
}

function add(t, provider, { model, fast, c }) {
  const m = bucket(t, provider, model, fast);
  m.requests += 1;
  m.input += c.input;
  m.output += c.output;
  m.cache_read += c.cache_read;
  m.cache_write += c.cache_write;
  const w5 = Math.min(c.write5m ?? 0, c.cache_write);
  m.write5m += w5;
  m.write1h += Math.min(c.write1h ?? 0, c.cache_write - w5);
}

/** Codex: token_count events; last_token_usage is one request, input includes the cached part. */
export function tallyCodex(lines, t = newTally()) {
  let model = '';
  let lastTotal = null;
  for (const line of lines) {
    const o = parse(line);
    if (!o) continue;
    stamp(t, o.timestamp);
    const p = o.payload;
    if (o.type === 'turn_context' && p?.model) model = p.model;
    if (o.type !== 'event_msg' || p?.type !== 'token_count' || !p.info?.last_token_usage) continue;
    const total = p.info.total_token_usage ? JSON.stringify(p.info.total_token_usage) : null;
    if (total && total === lastTotal) continue; // the same count, sent again
    lastTotal = total;
    const u = p.info.last_token_usage;
    const cached = u.cached_input_tokens ?? 0;
    add(t, 'codex', { model, fast: false, c: { input: Math.max(0, (u.input_tokens ?? 0) - cached), output: u.output_tokens ?? 0, cache_read: cached, cache_write: 0 } });
  }
  return t;
}

/** Antigravity: planner steps carry input (uncached), output and cache-read tokens. */
export function tallyAgy(lines, t = newTally()) {
  const steps = new Set();
  for (const line of lines) {
    const o = parse(line);
    if (!o) continue;
    stamp(t, o.created_at);
    if (o.input_tokens == null && o.output_tokens == null) continue;
    if (o.step_index != null) {
      if (steps.has(o.step_index)) continue;
      steps.add(o.step_index);
    }
    add(t, 'agy', { model: o.model ?? '', fast: false, c: { input: o.input_tokens ?? 0, output: o.output_tokens ?? 0, cache_read: o.cache_read_tokens ?? 0, cache_write: 0 } });
  }
  return t;
}

const TALLY = { claude: tallyClaude, codex: tallyCodex, agy: tallyAgy };

/** Reads a transcript, keeping of each line only the fields the readers use: no text is held. */
async function tallyFile(provider, file, t) {
  const kept = [];
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    const o = parse(line);
    if (!o) continue;
    const m = o.message;
    if (provider === 'claude') kept.push({ type: o.type, timestamp: o.timestamp, requestId: o.requestId, message: m && { id: m.id, model: m.model, usage: m.usage } });
    else if (provider === 'codex') kept.push({ type: o.type, timestamp: o.timestamp, payload: o.type === 'turn_context' ? { model: o.payload?.model } : o.payload?.type === 'token_count' ? { type: 'token_count', info: o.payload.info && { total_token_usage: o.payload.info.total_token_usage, last_token_usage: o.payload.info.last_token_usage } } : null });
    else kept.push({ created_at: o.created_at, step_index: o.step_index, model: o.model, input_tokens: o.input_tokens, output_tokens: o.output_tokens, cache_read_tokens: o.cache_read_tokens });
  }
  TALLY[provider](kept, t);
}

// ---- Finding a session's transcripts. ----

const safeDir = (d) => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};
const isFile = (f) => {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
};

export function transcriptsOf(provider, id, visited = new Set()) {
  const h = home();
  if (provider === 'claude') {
    const root = join(h, '.claude', 'projects');
    // A subagent alone (a fan-out worker): `agent-<id>`, found under any session's subagents folder.
    if (id.startsWith('agent-')) {
      for (const project of safeDir(root)) {
        for (const session of safeDir(join(root, project))) {
          const f = join(root, project, session, 'subagents', `${id}.jsonl`);
          if (isFile(f)) return [f];
        }
      }
      return [];
    }
    for (const project of safeDir(root)) {
      const main = join(root, project, `${id}.jsonl`);
      if (!isFile(main)) continue;
      const sub = join(root, project, id, 'subagents');
      return [main, ...safeDir(sub).filter((f) => /^agent-.*\.jsonl$/.test(f)).map((f) => join(sub, f))];
    }
    return [];
  }
  if (provider === 'codex') {
    const found = [];
    const walk = (d) => {
      for (const e of safeDir(d)) {
        const p = join(d, e);
        if (e.startsWith('rollout-') && e.endsWith(`-${id}.jsonl`)) found.push(p);
        else if (!e.includes('.')) walk(p);
      }
    };
    walk(join(h, '.codex', 'sessions'));
    return found;
  }
  if (provider === 'agy') {
    for (const store of ['antigravity-cli', 'antigravity']) {
      const brain = join(h, '.gemini', store, 'brain');
      const log = join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!isFile(log) || visited.has(id)) continue;
      visited.add(id);
      const subs = join(brain, id, '.system_generated', 'subagents');
      const children = safeDir(subs).flatMap((f) => {
        let child = null;
        try {
          child = parse(readFileSync(join(subs, f), 'utf8'))?.conversationId;
        } catch {}
        return child ? transcriptsOf('agy', child, visited) : [];
      });
      return [log, ...children];
    }
    return [];
  }
  return [];
}

// ---- record ----

export function summarize(t, table) {
  for (const req of t.claude.values()) add(t, 'claude', req);
  t.claude.clear();
  let total = null;
  const models = [...t.models.values()]
    .map((m) => {
      const cost = costOf(m, table);
      if (cost !== null) total = (total ?? 0) + cost;
      const row = { provider: m.provider, model: m.model, requests: m.requests, input: m.input, output: m.output, cache_read: m.cache_read, cache_write: m.provider === 'claude' ? m.cache_write : null };
      if (m.fast) row.fast = true;
      row.cost_usd = cost === null ? null : Math.round(cost * 100) / 100;
      return row;
    })
    .sort((a, b) => b.input + b.output + b.cache_read + b.cache_write - (a.input + a.output + a.cache_read + a.cache_write));
  const sum = (k) => models.reduce((s, m) => s + (m[k] ?? 0), 0);
  return {
    models,
    totals: { input: sum('input'), output: sum('output'), cache_read: sum('cache_read'), cache_write: sum('cache_write') },
    cost_usd: total === null ? null : Math.round(total * 100) / 100,
    unpriced: models.filter((m) => m.cost_usd === null).map((m) => m.model + (m.fast ? ' (fast)' : '')),
    started_at: t.first,
    ended_at: t.last,
    wall_seconds: t.first && t.last ? Math.round((Date.parse(t.last) - Date.parse(t.first)) / 1000) : null,
  };
}

const UNMEASURED = {
  codex: 'cache_write: Codex logs report no cache writes; cost: no OpenAI prices in metrics.ts',
  agy: 'cache_write: Antigravity transcripts report no cache writes; cost: no Gemini prices in metrics.ts',
};

/**
 * Sessions the hook saw on a branch, each once. A subagent's stop names the agent, so only its own
 * transcript is counted, unless its whole session was seen on the branch too (that one includes it).
 */
export function sessionsOnBranch(branch, file = sessionsLog()) {
  if (!existsSync(file)) return [];
  const found = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const r = parse(line);
    if (r?.branch !== branch || !r.session_id) continue;
    const id = r.agent_id ? `agent-${String(r.agent_id).replace(/^agent-/, '')}` : r.session_id;
    found.set(`${r.provider}:${id}`, { id, provider: r.provider, parent: r.agent_id ? r.session_id : null });
  }
  const whole = new Set([...found.values()].filter((s) => !s.parent).map((s) => s.id));
  return [...found.values()].filter((s) => !whole.has(s.parent)).map(({ id, provider }) => ({ id, provider }));
}

const gh = (...args) => JSON.parse(execFileSync('gh', args, { cwd: REPO, encoding: 'utf8' }));

async function record(opts) {
  const pr = Number(opts.pr);
  if (!pr) throw new Error('--pr <n> is required');
  const info = gh('pr', 'view', String(pr), '--json', 'headRefName,mergedAt,comments,reviews');
  const inline = execFileSync('gh', ['api', '--paginate', `repos/{owner}/{repo}/pulls/${pr}/comments`, '--jq', 'length'], { cwd: REPO, encoding: 'utf8' })
    .split('\n')
    .reduce((n, l) => n + (Number(l) || 0), 0);
  let sessions = opts.sessions
    ? opts.sessions.split(',').map((id) => ({ id: id.trim(), provider: opts.provider ?? null }))
    : sessionsOnBranch(info.headRefName);
  if (!sessions.length) throw new Error(`no sessions given and none logged on branch ${info.headRefName} (${sessionsLog()})`);

  const t = newTally();
  const read = new Set();
  const out = [];
  for (const s of sessions) {
    const providers = s.provider ? [s.provider] : ['claude', 'codex', 'agy'];
    let files = [];
    let provider = s.provider;
    for (const p of providers) {
      files = transcriptsOf(p, s.id);
      if (files.length) {
        provider = p;
        break;
      }
    }
    files = files.filter((f) => !read.has(f));
    for (const f of files) read.add(f), await tallyFile(provider, f, t);
    out.push(files.length ? { id: s.id, provider, files: files.length } : { id: s.id, provider, files: 0, tokens: null, reason: 'no transcript found on this machine' });
  }
  const table = loadPrices();
  const sum = summarize(t, table);
  const providers = new Set(out.map((s) => s.provider));
  const row = {
    pr,
    node: opts.node ?? null,
    branch: info.headRefName,
    merged_at: info.mergedAt ?? null,
    sessions: out,
    ...sum,
    prices_as_of: table.asOf,
    review: { reviews: info.reviews.length, comments: info.comments.length, inline },
    unmeasured: [...providers].filter((p) => UNMEASURED[p]).map((p) => ({ provider: p, what: UNMEASURED[p] })),
    recorded_at: new Date().toISOString(),
  };
  const line = JSON.stringify(row);
  if (!opts['dry-run']) appendFileSync(opts.out ?? LEDGER, line + '\n');
  console.log(line);
}

// ---- report ----

export function reportText(rows) {
  const fmt = (n) => (n == null ? '-' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n));
  const usd = (n) => (n == null ? '-' : `$${n.toFixed(2)}`);
  const line = (label, r) =>
    [label.padEnd(14), ...['input', 'output', 'cache_read', 'cache_write'].map((k) => fmt(r.totals[k]).padStart(8)), usd(r.cost_usd).padStart(9), (r.wall_seconds == null ? '-' : `${Math.round(r.wall_seconds / 60)}m`).padStart(6)].join(' ');
  const head = ['', 'input', 'output', 'c.read', 'c.write'].map((h, i) => (i ? h.padStart(8) : h.padEnd(14))).join(' ') + '     cost   wall';
  const merge = (list) => {
    const totals = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    let cost = null;
    let wall = null;
    for (const r of list) {
      for (const k of Object.keys(totals)) totals[k] += r.totals[k] ?? 0;
      if (r.cost_usd != null) cost = (cost ?? 0) + r.cost_usd;
      if (r.wall_seconds != null) wall = (wall ?? 0) + r.wall_seconds;
    }
    return { totals, cost_usd: cost, wall_seconds: wall };
  };
  const out = [head, ...rows.map((r) => line(`#${r.pr}${r.node ? ` ${r.node}` : ''}`, r))];
  const nodes = [...new Set(rows.map((r) => r.node).filter(Boolean))];
  if (nodes.length) out.push('', 'per node', ...nodes.map((n) => line(n, merge(rows.filter((r) => r.node === n)))));
  out.push('', line(`total (${rows.length} PR)`, merge(rows)));
  return out.join('\n');
}

function report(opts) {
  const rows = existsSync(opts.out ?? LEDGER) ? readFileSync(opts.out ?? LEDGER, 'utf8').split('\n').map(parse).filter(Boolean) : [];
  let since = null;
  if (opts.since) since = execFileSync('git', ['log', '-1', '--format=%cI', opts.since], { cwd: REPO, encoding: 'utf8' }).trim();
  const latest = [...new Map(rows.map((r) => [r.pr, r])).values()]; // a re-recorded PR: its newest row
  const kept = since ? latest.filter((r) => r.merged_at && Date.parse(r.merged_at) >= Date.parse(since)) : latest;
  console.log(reportText(kept));
}

// ---- hook ----

/** The session record for a hook payload, or null when the payload is neither provider's. No text is kept. */
export function hookRecord(payload, now = new Date().toISOString(), branchOf = gitBranch, worktreesOf = gitWorktrees) {
  let r = null;
  if (payload?.session_id && payload.transcript_path) {
    r = { provider: 'claude', session_id: payload.session_id, cwd: payload.cwd ?? null, event: payload.hook_event_name ?? null, start: firstStamp(payload.agent_transcript_path || payload.transcript_path) };
    if (payload.agent_id) r.agent_id = payload.agent_id;
  } else if (payload?.['thread-id']) {
    r = { provider: 'codex', session_id: payload['thread-id'], cwd: payload.cwd ?? null, event: payload.type ?? null, start: null };
  }
  if (!r) return null;
  r.branch = r.cwd ? branchOf(r.cwd) : null;
  if (r.provider === 'claude' && r.agent_id && payload.agent_transcript_path && (!r.branch || r.branch === 'main' || r.branch === 'master')) {
    r.branch = inferSubagentBranch(payload.agent_transcript_path, worktreesOf(r.cwd), r.branch);
  }
  r.end = now;
  return r;
}

function gitBranch(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'branch', '--show-current'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

const isWinDrive = (p) => /^[a-zA-Z]:\//.test(p);
const normPath = (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
const pathKey = (p) => {
  const s = normPath(p);
  return process.platform === 'win32' || isWinDrive(s) ? s.toLowerCase() : s;
};
const realPath = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Linked git worktrees [{ path, branch }], excluding main/master/cwd's branch, merged with lanes.jsonl fallback. */
export function gitWorktrees(cwd) {
  const cwdKeys = typeof cwd === 'string' && cwd ? [...new Set([pathKey(cwd), pathKey(realPath(cwd))])] : [];
  let mainKey = null;
  let cwdBranch = null;
  const blocks = [];

  if (cwd) {
    try {
      const out = execFileSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let cur = null;
      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) {
          if (cur) blocks.push(cur);
          cur = null;
          continue;
        }
        if (line.startsWith('worktree ')) {
          if (cur) blocks.push(cur);
          cur = { path: line.slice('worktree '.length), branch: null };
        } else if (cur && line.startsWith('branch refs/heads/')) {
          cur.branch = line.slice('branch refs/heads/'.length);
        }
      }
      if (cur) blocks.push(cur);
    } catch {}
  }

  const canonKey = (p) => pathKey(realPath(p));

  if (blocks.length > 0) {
    mainKey = canonKey(blocks[0].path);
    let bestLen = -1;
    for (const b of blocks) {
      const bk = canonKey(b.path);
      if (cwdKeys.some((ck) => ck === bk || ck.startsWith(bk + '/')) && bk.length > bestLen) {
        bestLen = bk.length;
        cwdBranch = b.branch;
      }
    }
  }

  const excluded = (p, b) => {
    if (!p || !b) return true;
    if (b === 'main' || b === 'master') return true;
    if (cwdBranch && b === cwdBranch) return true;
    const k = canonKey(p);
    if (mainKey && k === mainKey) return true;
    if (cwdKeys.includes(k)) return true;
    return false;
  };

  // Seed from lanes.jsonl (covers worktrees pruned before SubagentStop), then let live git worktrees win per canonical path.
  const byKey = new Map();
  const lf = lanesLog();
  if ((!cwd || blocks.length > 0) && existsSync(lf)) {
    try {
      for (const line of readFileSync(lf, 'utf8').split('\n')) {
        const o = parse(line);
        if (typeof o?.worktree !== 'string' || typeof o?.branch !== 'string') continue;
        if (mainKey && typeof o.repo === 'string' && canonKey(o.repo) !== mainKey) continue;
        if (excluded(o.worktree, o.branch)) continue;
        const k = canonKey(o.worktree);
        byKey.set(k, { path: o.worktree, branch: o.branch, aliases: [realPath(o.worktree)] });
      }
    } catch {}
  }

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const k = canonKey(b.path);
    if (i === 0 || excluded(b.path, b.branch)) byKey.delete(k);
    else {
      const prev = byKey.get(k);
      const aliases = prev ? [...new Set([prev.path, ...(prev.aliases ?? []), realPath(b.path)])] : [realPath(b.path)];
      byKey.set(k, { path: b.path, branch: b.branch, aliases });
    }
  }

  return [...byKey.values()];
}

const CMD_BEFORE = /[\s"'`=(;{&|,<>]/;
const CMD_AFTER = /[/\\\s"'`);}&|,<>]/;
const MAX_SCAN_LINE_CHARS = 2 * 1024 * 1024;

function hasPathInCommand(hay, needle) {
  let pos = 0;
  while ((pos = hay.indexOf(needle, pos)) !== -1) {
    const before = pos === 0 ? '' : hay[pos - 1];
    const after = pos + needle.length >= hay.length ? '' : hay[pos + needle.length];
    if ((!before || CMD_BEFORE.test(before)) && (!after || CMD_AFTER.test(after))) return true;
    pos += 1;
  }
  return false;
}

/**
 * Streams a subagent transcript line-by-line (never retaining text), matching normalized paths in
 * o.cwd and tool_use inputs (file_path, path, command, cwd) against linked worktrees.
 * Fail-closed: returns the branch only when exactly one linked worktree branch matches.
 */
export function inferSubagentBranch(transcriptFile, worktrees, fallbackBranch = null) {
  if (!transcriptFile || !Array.isArray(worktrees) || !worktrees.length) return fallbackBranch;
  const candidates = [];
  for (const wt of worktrees) {
    if (typeof wt?.path !== 'string' || typeof wt?.branch !== 'string') continue;
    const branch = wt.branch.trim();
    if (!branch) continue;
    const rawPaths = [wt.path, ...(Array.isArray(wt.aliases) ? wt.aliases : []), realPath(wt.path)];
    const needles = [];
    let ci = process.platform === 'win32';
    for (const raw of rawPaths) {
      if (typeof raw !== 'string') continue;
      const slash = normPath(raw.trim());
      if (!slash || slash === '/' || /^[a-zA-Z]:$/.test(slash)) continue;
      const isCi = ci || isWinDrive(slash);
      if (isCi) ci = true;
      const norm = isCi ? slash.toLowerCase() : slash;
      if (!needles.includes(norm)) needles.push(norm);
      if (isWinDrive(slash)) {
        const msys = `/${slash[0].toLowerCase()}${norm.slice(2)}`;
        if (!needles.includes(msys)) needles.push(msys);
      }
    }
    if (!needles.length) continue;
    candidates.push({ branch, ci, needles });
  }
  if (!candidates.length) return fallbackBranch;

  const matched = new Set();

  const checkDirect = (raw) => {
    if (typeof raw !== 'string' || !raw) return;
    const forms = [raw];
    const rp = realPath(raw);
    if (rp && rp !== raw) forms.push(rp);
    for (const form of forms) {
      const slash = normPath(form);
      const lower = slash.toLowerCase();
      for (const c of candidates) {
        if (matched.has(c.branch)) continue;
        const v = c.ci ? lower : slash;
        for (const needle of c.needles) {
          if (v === needle || v.startsWith(needle + '/')) {
            matched.add(c.branch);
            break;
          }
        }
      }
    }
  };

  const checkCommand = (raw) => {
    if (typeof raw !== 'string' || !raw) return;
    const slash = raw.replace(/\\+(?! )/g, '/');
    const lower = slash.toLowerCase();
    for (const c of candidates) {
      if (matched.has(c.branch)) continue;
      const hay = c.ci ? lower : slash;
      for (const needle of c.needles) {
        if (hasPathInCommand(hay, needle)) {
          matched.add(c.branch);
          break;
        }
      }
    }
  };

  const scanLine = (line) => {
    if (!line) return;
    const o = parse(line);
    if (!o || typeof o !== 'object') return;
    checkDirect(o.cwd);
    const content = o.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type !== 'tool_use' || !b.input || typeof b.input !== 'object') continue;
      checkDirect(b.input.file_path);
      checkDirect(b.input.path);
      checkDirect(b.input.cwd);
      checkCommand(b.input.command);
    }
  };

  let fd;
  try {
    fd = openSync(transcriptFile, 'r');
    const decoder = new StringDecoder('utf8');
    const buf = Buffer.alloc(64 * 1024);
    let parts = [];
    let lineLen = 0;
    let skipLine = false;
    const consumeChunk = (chunk) => {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf('\n', start);
        if (nl === -1) {
          if (!skipLine) {
            const tail = start === 0 ? chunk : chunk.slice(start);
            lineLen += tail.length;
            if (lineLen > MAX_SCAN_LINE_CHARS) {
              parts = [];
              skipLine = true;
            } else if (tail) {
              parts.push(tail);
            }
          }
          break;
        }
        if (skipLine) {
          skipLine = false;
          lineLen = 0;
          parts = [];
        } else {
          const piece = chunk.slice(start, nl);
          if (lineLen + piece.length <= MAX_SCAN_LINE_CHARS) {
            parts.push(piece);
            scanLine(parts.join(''));
          }
          parts = [];
          lineLen = 0;
          if (matched.size > 1) return true;
        }
        start = nl + 1;
      }
      return false;
    };
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      if (consumeChunk(decoder.write(buf.subarray(0, n)))) return fallbackBranch;
    }
    const end = decoder.end();
    if (end && consumeChunk(end)) return fallbackBranch;
    if (!skipLine && parts.length) scanLine(parts.join(''));
  } catch {
    return fallbackBranch;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  return matched.size === 1 ? [...matched][0] : fallbackBranch;
}

/** The first line's timestamp in the transcript's first 256 KB, if it is a date. */
function firstStamp(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      const at = parse(line)?.timestamp;
      if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) return at;
    }
  } catch {
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return null;
}

async function hook() {
  // Codex passes its payload as the last argument; Claude Code on stdin.
  let text = process.argv.length > 3 ? process.argv.at(-1) : '';
  if (!text && !process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    for await (const c of process.stdin) text += c;
  }
  const r = hookRecord(parse(text));
  if (!r) return;
  mkdirSync(dirname(sessionsLog()), { recursive: true });
  appendFileSync(sessionsLog(), JSON.stringify(r) + '\n');
}

// ---- main ----

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return o;
}

if (process.argv[1] && basename(process.argv[1]) === 'ledger.mjs') {
  const [cmd, ...rest] = process.argv.slice(2);
  const run = { record: () => record(args(rest)), report: () => report(args(rest)), hook: () => hook().catch(() => {}) }[cmd];
  if (!run) {
    console.error('usage: ledger.mjs record --pr <n> [--sessions <id,...>] [--node <id>] [--provider claude|codex|agy] | report [--since <ref>] | hook');
    process.exit(2);
  }
  Promise.resolve(run()).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
