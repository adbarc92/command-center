#!/usr/bin/env node
// compile.mjs: compile a repository's working context into one small Markdown brief for a local LLM.
//
//   node scripts/context-pack/compile.mjs [--repo <dir>] [--max-bytes 6000] [--json] [--check] [--live-git]
//
// Reads CLAUDE.md (or AGENTS.md), docs/STATUS.md and docs/work-graph.json; a missing file is skipped.
//
// The brief is made for prompt (KV) caching. It holds no timestamp, folder name or other fact about
// the machine, and the sources run from least to most volatile: rules, state, ready work. Each
// section's size depends only on the sections before it, so editing the work graph leaves every byte
// of the rules and state sections, and therefore their cached prefix, unchanged. That holds even while
// the graph is broken: its share of the budget stays reserved as long as the file exists.
//
// --live-git adds the branch, the number of changed files and the last commit subjects as the very
// last section: git state changes most often, so nothing cached may come after it. Its room is a fixed
// amount taken from the section before it, so no earlier byte depends on what git says.
//
// Absolute local paths are replaced with <LOCAL_PATH> before anything else happens to the text.
//
// --check prints no brief. It exits 1 if a source is unreadable, none exist, the budget is exceeded,
// a local path survived or two compiles differ. Exit 2 is a usage error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_MAX_BYTES = 6000;
export const MIN_MAX_BYTES = 256;
export const LOCAL_PATH_TOKEN = '<LOCAL_PATH>';
const FRONTIER_LIMIT = 8;
const ITEM_CAP = 640;
const SHARES = { rules: 0.45, status: 0.25, frontier: 0.3 };
const LIVE_SHARE = 0.1;
const LIVE_COMMITS = 5;
const HEADER = '# Repo context\n';
const STATUS_FILE = 'docs/STATUS.md';
const GRAPH_FILE = 'docs/work-graph.json';

export const bytes = (s) => Buffer.byteLength(s, 'utf8');

// ---------------------------------------------------------------------------------------------
// Local path scrubbing

// One path character. Quotes, brackets and commas end a path; an apostrophe inside a name does not.
const CH = String.raw`(?:[^\s\\/"'` + '`' + String.raw`<>|,;()\[\]{}*]|'(?=\w)|\*+(?=[\\/]|\.\w))`;
// Names with spaces are followed only where a separator proves the path goes on: up to four words
// before a backslash, up to two capitalised words before a slash. An unquoted path that ENDS in a
// name with a space loses only its first word; taking more would eat prose such as "Never".
const WORD = String.raw`[^\s\\/:"'` + '`' + String.raw`<>|,;.][^\s\\/:"'` + '`' + String.raw`<>|,;]*`;
const SPACED = String.raw`(?: ${WORD}){1,4}(?=\\)|(?: [A-Z][\w.-]*){1,2}(?=/)`;
const TAIL = String.raw`(?:${CH}|[\\/]|${SPACED})*`;
const COLON = '(?::|%3[Aa])';
const SEP = String.raw`(?:[\\/]|%5[Cc]|%2[Ff])`;

// What may stand right before an absolute Unix path whose root is not a well-known one: the start of a
// line, a space, an opening quote or bracket, a separator, a flag letter (-I/x), file://, a redirect
// (but not the ">" that closes a <placeholder>), or bold or emphasis marks that also close. A closing
// mark that runs on into a name, a separator or an extension is a glob (*/lib/x*.ts), not emphasis.
const UNIX_START =
  String.raw`(?:(?<=^|[\s"'` + '`' + String.raw`(<\[{|,;=:“‘–—]|[Ff]ile://|(?:^|\s)-[A-Za-z]|(?<!<[^<>\n]*)>)` +
  String.raw`|(?<=(?:^|\s)\*\*)(?=[^\s*]*[^\s*/]\*\*)` +
  String.raw`|(?<=(?:^|[\s(])\*)(?=[^\s*]*[^\s*/]\*(?![\w*/{\[-]|\.\w)))`;
const NOT_IN_URL = String.raw`(?<!(?:^|[^\w+.-])(?![Ff]ile:)[A-Za-z][\w+.-]*://[^\s"'<>` + '`' + String.raw`]*)`;

const LOCAL_PATH = new RegExp(
  [
    // C:\x, C:/x, file:///C%3A/x, and -IC:\Users\x where a flag is glued to the drive letter.
    String.raw`(?:(?<![A-Za-z0-9])[A-Za-z]|[A-Za-z](?=${COLON}${SEP}+[Uu]sers))${COLON}${SEP}${TAIL}`,
    // \\server\share\x
    String.raw`(?<![\\\w:])\\{2,4}[\w.$-]+\\{1,2}[\w.$-]+${TAIL}`,
    // /Users/x, /home/x, /tmp/x and other well-known Unix roots, wherever they stand. Not example.com/home/x, ./home/x,
    // __tests__/tmp/x or a URL whose host is named like a root (https://opt/x).
    String.raw`(?:(?<![A-Za-z0-9.~%)\]}]|[A-Za-z0-9]_{1,2}|https?:/)|(?<=(?:^|\s)-[A-Za-z]))` +
      String.raw`/(?:[Uu]sers|home|root|Volumes|mnt|tmp|opt|etc|var|usr|srv|private|[a-zA-Z]/[Uu]sers)(?=[\\/])${TAIL}`,
    // /workspace/x, /media/x: any other root with a separator after it. A lone /word is more often a
    // slash command than a path; /dev/null and an /api/ route say nothing about the machine.
    String.raw`${UNIX_START}${NOT_IN_URL}/(?!dev/null\b|api/)${CH}+(?=/)${TAIL}`,
    // C--Users-name-project: a path folded into a folder name.
    String.raw`(?<![A-Za-z0-9])[A-Za-z]--[Uu]sers-[\w.-]+`,
  ].join('|'),
  'gm',
);

/** Every absolute local path in `text`. */
export const findLocalPaths = (text) => text.match(LOCAL_PATH) ?? [];

/** `text` with every absolute local path replaced by <LOCAL_PATH>. */
export const scrubLocalPaths = (text) =>
  text.replace(LOCAL_PATH, (m) => LOCAL_PATH_TOKEN + (/(?<![.\\/])[.:!?]$/.exec(m)?.[0] ?? ''));

// ---------------------------------------------------------------------------------------------
// Markdown

export const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

/** `text` cut to at most `max` UTF-8 bytes, ending in … when cut, never inside a character. */
export function clip(text, max) {
  if (bytes(text) <= max) return text;
  let out = '';
  let used = bytes('…');
  for (const ch of text) {
    used += bytes(ch);
    if (used > max) break;
    out += ch;
  }
  const space = out.lastIndexOf(' ');
  if (space > out.length * 0.6) out = out.slice(0, space);
  // Do not leave a code span open.
  if (out.split('`').length % 2 === 0) out = out.slice(0, out.lastIndexOf('`'));
  return `${out.trimEnd()}…`;
}

function clipFence(lines, max) {
  const close = /^\s*(`{3,}|~{3,})/.exec(lines[0])[1];
  const full = [...lines, close].join('\n');
  if (bytes(full) <= max) return full;
  const kept = [lines[0]];
  for (const line of lines.slice(1)) {
    if (bytes([...kept, line, '…', close].join('\n')) > max) break;
    kept.push(line);
  }
  return [...kept, '…', close].join('\n');
}

/** Split Markdown into headings, list items, code fences and paragraphs, in document order. */
function parseBlocks(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '').replace(/<!--[\s\S]*?-->/g, '');
  const blocks = [];
  let open = null; // the item or paragraph that the next plain line continues
  let fence = null;
  for (const line of body.split('\n')) {
    if (fence) {
      const end = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (end && end[1].startsWith(fence.mark)) fence = null;
      else fence.lines.push(line.trimEnd());
      continue;
    }
    const fenceStart = /^\s*(`{3,}|~{3,})/.exec(line);
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    const item = /^(\s*)((?:[-*+]|\d+[.)])\s+.*)$/.exec(line);
    if (fenceStart) {
      fence = { type: 'fence', mark: fenceStart[1], lines: [line.trimEnd()] };
      blocks.push(fence);
      open = null;
    } else if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      open = null;
    } else if (item) {
      open = { type: 'item', indent: item[1].replace(/\t/g, '  '), text: item[2].trimEnd() };
      blocks.push(open);
    } else if (!line.trim()) {
      open = null;
    } else if (open) {
      // Table rows keep their line breaks; wrapped prose is joined.
      open.text += (line.trimStart().startsWith('|') ? '\n' : ' ') + line.trim();
    } else {
      open = { type: 'para', text: line.trim() };
      blocks.push(open);
    }
  }
  return blocks;
}

/** Turn parsed blocks into sized entries that remember the heading they sit under. */
function toEntries(blocks, cap) {
  const entries = [];
  let heading = null;
  for (const b of blocks) {
    if (b.type === 'heading') {
      heading = b.level === 1 ? null : { text: clip(oneLine(b.text), 120) };
      continue;
    }
    const text = b.type === 'fence' ? clipFence(b.lines, cap) : (b.indent ?? '') + clip(b.text, cap);
    entries.push({ type: b.type, text, heading, index: entries.length });
  }
  return entries;
}

/**
 * Render as many entries as fit in `limit` bytes, taking them in `rank` order and printing them in
 * document order. Returns '' when not even one fits.
 */
function fitSection(title, entries, limit, source, rank = () => 0) {
  const render = (picked) => {
    const lines = [`\n## ${title}\n`];
    let prev = null;
    for (const e of picked) {
      if (e.heading !== (prev?.heading ?? null) && e.heading) {
        if (prev) lines.push('');
        lines.push(`### ${e.heading.text}`, '');
      } else if (prev && !(prev.type === 'item' && e.type === 'item')) {
        lines.push('');
      }
      lines.push(e.text);
      prev = e;
    }
    const left = entries.length - picked.length;
    if (left) lines.push('', `(${left} more in ${source})`);
    return `${lines.join('\n')}\n`;
  };
  let picked = [];
  for (const e of [...entries].sort((a, b) => rank(b) - rank(a) || a.index - b.index)) {
    const next = [...picked, e].sort((a, b) => a.index - b.index);
    if (bytes(render(next)) <= limit) picked = next;
  }
  return picked.length ? render(picked) : '';
}

// ---------------------------------------------------------------------------------------------
// The three sections

/** Prohibitions and commands first, then other bullets, then prose. */
function ruleRank(e) {
  let score = e.type === 'fence' ? 4 : e.type === 'item' ? 1 : 0;
  if (/\b(never|must|always|do not|don['’]t|only|required?|forbidden|avoid|before)\b/i.test(e.text)) score += 3;
  if (e.type !== 'fence' && /`[^`]+`/.test(e.text)) score += 2;
  return score;
}

function rulesSection(source, limit) {
  const entries = toEntries(parseBlocks(source.text), Math.min(ITEM_CAP, limit));
  return fitSection(`Rules and commands (${source.name})`, entries, limit, source.name, ruleRank);
}

function statusSection(text, limit) {
  const blocks = parseBlocks(text);
  const find = (re) => blocks.findIndex((b) => b.type === 'heading' && b.level > 1 && re.test(b.text));
  let at = find(/\bstate summary\b/i);
  if (at < 0) at = find(/^(?:current\s+)?(?:status|state|summary|now)\b/i);
  let picked = blocks;
  if (at >= 0) {
    const end = blocks.findIndex((b, i) => i > at && b.type === 'heading' && b.level <= blocks[at].level);
    picked = blocks.slice(at + 1, end < 0 ? undefined : end);
  }
  return fitSection(`State summary (${STATUS_FILE})`, toEntries(picked, Math.min(ITEM_CAP, limit)), limit, STATUS_FILE);
}

const WORD_PRIORITY = { critical: 0, urgent: 0, high: 1, medium: 2, normal: 2, low: 3 };

/** Order value of a priority or wave: 1, "P1", "wave-2" or "high". Lower is sooner, absent is last. */
function orderOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return Infinity;
  const word = WORD_PRIORITY[value.trim().toLowerCase()];
  if (word !== undefined) return word;
  const digits = /\d+(?:\.\d+)?/.exec(value);
  return digits ? Number(digits[0]) : Infinity;
}

const ascending = (a, b) => (a === b ? 0 : a < b ? -1 : 1);

/**
 * The todo and doing nodes whose hard dependencies are all done or dropped, soonest first: priority,
 * wave, work in progress, tasks before nodes that wait on a person, most work unblocked, then id.
 * A dependency that is not in the graph has not been met.
 */
export function readyNodes(graph) {
  const nodes = graph.nodes.filter((n) => n && typeof n.id === 'string');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const hardDeps = (n) =>
    (Array.isArray(n.deps) ? n.deps : [])
      .filter((d) => typeof d === 'string' || d?.hard !== false)
      .map((d) => (typeof d === 'string' ? d : d?.on));
  const dependents = new Map();
  for (const n of nodes) {
    for (const on of hardDeps(n)) dependents.set(on, [...(dependents.get(on) ?? []), n.id]);
  }
  const unblocks = (id) => {
    const seen = new Set([id]);
    for (const at of seen) for (const next of dependents.get(at) ?? []) seen.add(next);
    return seen.size - 1;
  };
  const met = (id) => ['done', 'dropped'].includes(byId.get(id)?.status);
  return nodes
    .filter((n) => (n.status === 'todo' || n.status === 'doing') && hardDeps(n).every(met))
    .map((n) => ({
      node: n,
      key: [
        orderOf(n.priority),
        orderOf(n.wave),
        n.status === 'doing' ? 0 : 1,
        (n.kind ?? 'task') === 'task' ? 0 : 1,
        -unblocks(n.id),
        n.id,
      ],
    }))
    .sort((a, b) => a.key.reduce((r, k, i) => r || ascending(k, b.key[i]), 0))
    .map((r) => r.node);
}

/** `detail` 0 prints one line of facts per node; higher levels add how it ends and what it writes. */
function nodeEntry(node, detail, index) {
  const text = (v, max) => clip(oneLine(scrubLocalPaths(String(v))), max);
  const facts = [node.status];
  if (node.priority !== undefined) facts.push(`priority ${text(node.priority, 20)}`);
  if (node.wave !== undefined) facts.push(`wave ${text(node.wave, 20)}`);
  if ((node.kind ?? 'task') !== 'task') facts.push(`${text(node.kind, 20)}: waits on a person or outside event`);
  const lines = [`- **${text(node.id, 60)}** (${facts.join(', ')}) ${text(node.title ?? '', 160)}`];
  if (detail >= 1 && node.done_when) lines.push(`  - Done when: ${text(node.done_when, 240)}`);
  if (detail >= 2 && node.verify) lines.push(`  - Verify: ${text(node.verify, 160)}`);
  if (detail >= 2 && Array.isArray(node.writes) && node.writes.length) {
    lines.push(`  - Writes: ${text(node.writes.join(', '), 160)}`);
  }
  return { type: 'item', text: lines.join('\n'), heading: null, index };
}

function frontierSection(ready, limit) {
  const title = `Ready work (${GRAPH_FILE})`;
  if (!ready.length) {
    const none = `\n## ${title}\n\nNo todo or doing node is unblocked.\n`;
    return { text: bytes(none) <= limit ? none : '', shown: [] };
  }
  const top = ready.slice(0, FRONTIER_LIMIT);
  // Listing every node beats describing a few of them, so drop detail before dropping nodes.
  for (const detail of [2, 1, 0]) {
    for (let count = top.length; count > 0; count--) {
      const entries = ready.map((n, i) => (i < count ? nodeEntry(n, detail, i) : { index: i, type: 'item' }));
      const lines = entries.slice(0, count).map((e) => e.text);
      const left = ready.length - count;
      if (left) lines.push('', `(${left} more in ${GRAPH_FILE})`);
      const text = `\n## ${title}\n\n${lines.join('\n')}\n`;
      if (bytes(text) <= limit) return { text, shown: top.slice(0, count).map((n) => scrubLocalPaths(n.id)) };
      if (detail > 0) break;
    }
  }
  return { text: '', shown: [] };
}

// ---------------------------------------------------------------------------------------------
// Git

/** Output of a read-only git command without its final newline, or null when it fails. */
function git(cwd, ...args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Set inside a git hook, these would point git at another repository than `cwd`.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
  // Only the newline: a folder name may itself end in whitespace.
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : null;
}

/**
 * Branch, HEAD, number of changed files and newest commits, or null outside a git worktree.
 * `branch` is null on a detached HEAD; `head` is null before the first commit.
 */
export function readGitState(repoDir) {
  const root = git(repoDir, 'rev-parse', '--show-toplevel');
  if (!root) return null;
  const status = git(repoDir, 'status', '--porcelain', '--untracked-files=normal');
  if (status === null) throw new Error('git status failed');
  const log = git(repoDir, 'log', `-${LIVE_COMMITS}`, '--no-show-signature', '--no-color', '--format=%h%x09%s');
  return {
    root,
    branch: git(repoDir, 'symbolic-ref', '--short', '-q', 'HEAD') || null,
    head: git(repoDir, 'rev-parse', '--short', '-q', '--verify', 'HEAD') || null,
    dirty: status ? status.split('\n').length : 0,
    commits: (log ? log.split('\n') : []).map((line) => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    }),
  };
}

function liveGitSection(state, limit) {
  const text = (v) => clip(oneLine(scrubLocalPaths(v)), 80);
  const facts = [
    '\n## Live git\n',
    `- Branch: ${state.branch ? text(state.branch) : '(detached HEAD)'}`,
    `- Dirty files: ${state.dirty}`,
  ];
  // Drop the oldest commits first when room is short.
  for (let n = state.commits.length; n >= 0; n--) {
    const commits = state.commits.slice(0, n).map((c) => `  - ${text(c.subject)}`);
    const section = `${[...facts, ...(n ? ['- Last commits:', ...commits] : [])].join('\n')}\n`;
    if (bytes(section) <= limit) return section;
  }
  return '';
}

// ---------------------------------------------------------------------------------------------
// Compile

/** File text with a BOM and CRLF removed, so a checkout's line endings never change the brief. */
function readSource(repoDir, name) {
  try {
    return fs.readFileSync(path.join(repoDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`cannot read ${name}: ${e.code ?? 'unknown error'}`);
  }
}

function readRules(repoDir) {
  const claude = readSource(repoDir, 'CLAUDE.md');
  const agents = readSource(repoDir, 'AGENTS.md');
  const pointer = /^@(?:\.\/)?AGENTS\.md[ \t]*$/m;
  if (claude !== null && agents !== null && pointer.test(claude)) {
    return { name: 'CLAUDE.md, AGENTS.md', files: ['CLAUDE.md', 'AGENTS.md'], text: claude.replace(pointer, () => `\n${agents}\n`) };
  }
  if (claude !== null) return { name: 'CLAUDE.md', files: ['CLAUDE.md'], text: claude };
  if (agents !== null) return { name: 'AGENTS.md', files: ['AGENTS.md'], text: agents };
  return null;
}

/**
 * Compile the context brief for one repository.
 * @param {{ repoDir?: string, maxBytes?: number, liveGit?: boolean }} [options]
 * @returns {{ brief: string, bytes: number, maxBytes: number, sha256: string, sources: string[],
 *   frontier: string[], warnings: string[] }}
 */
export function compileRepoContext({ repoDir = process.cwd(), maxBytes = DEFAULT_MAX_BYTES, liveGit = false } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_MAX_BYTES) {
    throw new RangeError(`maxBytes must be a whole number of at least ${MIN_MAX_BYTES}`);
  }
  if (!fs.statSync(repoDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('repo is not a directory');

  const warnings = [];
  const rules = readRules(repoDir);
  const status = readSource(repoDir, STATUS_FILE);
  let hasGraph = true;
  let ready = null; // stays null when the graph is missing or unusable
  try {
    const graphText = readSource(repoDir, GRAPH_FILE);
    hasGraph = graphText !== null;
    if (hasGraph) {
      const graph = JSON.parse(graphText);
      if (!Array.isArray(graph?.nodes)) throw new Error('no nodes array');
      ready = readyNodes(graph);
    }
  } catch (e) {
    // A JSON.parse message quotes the file, so it is not repeated here.
    warnings.push(`${GRAPH_FILE} skipped: ${e instanceof SyntaxError ? 'not valid JSON' : e.message}`);
  }

  let shown = [];
  const sections = [
    rules && {
      share: SHARES.rules,
      render: (limit) => rulesSection({ name: rules.name, text: scrubLocalPaths(rules.text) }, limit),
    },
    status !== null && { share: SHARES.status, render: (limit) => statusSection(scrubLocalPaths(status), limit) },
    hasGraph && {
      share: SHARES.frontier,
      render: (limit) => {
        if (!ready) return '';
        const section = frontierSection(ready, limit);
        shown = section.shown;
        return section.text;
      },
    },
  ].filter(Boolean);

  // Each section may use everything except the shares kept back for the sections after it.
  const room = maxBytes - bytes(HEADER);
  const fileRoom = room - (liveGit ? Math.floor(room * LIVE_SHARE) : 0);
  let brief = HEADER;
  let reserved = sections.reduce((sum, s) => sum + s.share, 0);
  for (const s of sections) {
    reserved -= s.share;
    const used = bytes(brief) - bytes(HEADER);
    brief += s.render(Math.min(fileRoom, Math.floor(room * (1 - Math.max(0, reserved)))) - used);
  }
  if (!sections.length) brief += '\nNo context sources found.\n';
  if (liveGit) {
    const state = readGitState(repoDir);
    const section = state ? liveGitSection(state, maxBytes - bytes(brief)) : '';
    if (!section) warnings.push(`live git skipped: ${state ? 'no room in the budget' : 'not a git repository'}`);
    brief += section;
  }

  return {
    brief,
    bytes: bytes(brief),
    maxBytes,
    sha256: createHash('sha256').update(brief).digest('hex'),
    sources: [...(rules?.files ?? []), ...(status !== null ? [STATUS_FILE] : []), ...(ready ? [GRAPH_FILE] : [])],
    frontier: shown,
    warnings,
  };
}

/** Everything wrong with a compile of this repository; empty when it is sound. */
export function checkRepoContext(options) {
  const first = compileRepoContext(options);
  const problems = [...first.warnings];
  if (!first.sources.length) problems.push('no context sources found');
  if (first.bytes > first.maxBytes) problems.push(`brief is ${first.bytes} B, over the ${first.maxBytes} B budget`);
  if (findLocalPaths(first.brief).length) problems.push('brief contains an absolute local path');
  if (compileRepoContext(options).brief !== first.brief) problems.push('two compiles of the same repository differ');
  return { ...first, problems };
}

function main(argv) {
  let options;
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string', default: '.' },
        'max-bytes': { type: 'string', default: String(DEFAULT_MAX_BYTES) },
        json: { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        'live-git': { type: 'boolean', default: false },
      },
    }));
    if (!/^\d+$/.test(values['max-bytes'])) throw new RangeError('--max-bytes must be a whole number');
    options = { repoDir: path.resolve(values.repo), maxBytes: Number(values['max-bytes']), liveGit: values['live-git'] };
    const result = values.check ? checkRepoContext(options) : compileRepoContext(options);
    const problems = result.problems ?? [];
    if (values.json) {
      const { brief, ...facts } = result;
      process.stdout.write(`${JSON.stringify(values.check ? { ok: !problems.length, ...facts } : { ...facts, brief }, null, 2)}\n`);
    } else if (values.check) {
      if (!problems.length) process.stdout.write(`ok: ${result.bytes}/${result.maxBytes} B, sha256 ${result.sha256}\n`);
    } else {
      process.stdout.write(result.brief);
    }
    for (const p of values.check ? problems : result.warnings) process.stderr.write(`context-pack: ${p}\n`);
    return problems.length ? 1 : 0;
  } catch (e) {
    process.stderr.write(`context-pack: ${e.message}\n`);
    return 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
