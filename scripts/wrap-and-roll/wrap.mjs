#!/usr/bin/env node
// wrap.mjs: close out a work session in one deterministic step, with no model involved.
//
//   node scripts/wrap-and-roll/wrap.mjs [--repo <dir>] [--done <id1,id2>] [--pr <num>] [--focus "<line>"]
//     [--pause-title "<title>"] [--priority P0|P1|P2|P3] [--next "<step>"] [--dry-run] [--json]
//
//   docs/work-graph.json      nodes named by --done become done, with proof { commit, pr }
//   docs/STATUS.md            state summary rewritten, one session log entry added, kept <= 6,000 bytes
//   docs/Status-<date>.md     receives, word for word, whatever no longer fits in STATUS.md
//   docs/handoffs/<slug>.md   with --pause-title: an open brief that Vantage lists in Ready to resume
//
// The whole plan is computed before the first write, so a bad argument or an unusable file changes
// nothing, and --dry-run is that same plan without the writes. Every new file is staged next to its
// destination before the first one is replaced: if staging fails, no document was touched, and if a
// replacement fails, the earlier ones are undone. Running the same wrap twice on the same commit and
// day changes nothing the second time.
//
// The summary's own bullets (Updated, Branch, Focus, Done / unblocked, Next unblocked) are replaced.
// Anything else a person wrote in that section is kept. Local paths in generated text are scrubbed.
//
// Exit 2 on any error. Nothing here commits or pushes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bytes, clip, oneLine, readGitState, readyNodes, scrubLocalPaths } from '../context-pack/compile.mjs';

export const STATUS_MAX_BYTES = 6000;
const NEXT_LIMIT = 5;
const STATUS_FILE = 'docs/STATUS.md';
const GRAPH_FILE = 'docs/work-graph.json';
const GRAPH_RENDER = 'docs/work-graph.md';
const NEW_STATUS = '# Status\n\n## State summary\n\n## Session log\n';

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const clean = (v) => oneLine(scrubLocalPaths(String(v ?? '')));
const code = (v) => `\`${v}\``;

// ---------------------------------------------------------------------------------------------
// Files

/** A file's text with LF line endings, and how to write it back the way it was; null when missing. */
function readText(root, name) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(root, name), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`cannot read ${name}: ${e.code ?? 'unknown error'}`);
  }
  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : '';
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  return { raw, text: raw.slice(bom.length).replaceAll('\r\n', '\n'), encode: (s) => bom + s.replaceAll('\n', eol) };
}

const asIs = (s) => s;

/**
 * Write every file, or leave everything as it was. All new contents, and a backup of each file to be
 * replaced, are on disk next to their destination before the first rename. So a full disk stops this
 * before any document is touched, and undoing a failed rename needs no room for file contents.
 * @returns {string[]} names of staged files that could not be removed
 */
function writeAll(root, files) {
  const staged = new Set();
  const stage = (file, data, mode) => {
    staged.add(file); // before the write: one that fails halfway needs removing too
    fs.writeFileSync(file, data);
    if (mode !== undefined) fs.chmodSync(file, mode);
  };
  const cleanUp = () => {
    const left = [];
    for (const file of staged) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        left.push(path.basename(file));
      }
    }
    return left;
  };

  const targets = [];
  const replaced = [];
  try {
    for (const [i, { name, raw, old }] of files.entries()) {
      const file = path.join(root, name);
      const exists = old !== undefined;
      // Renaming onto a symlink would replace the link, so aim at the file it names.
      const dest = exists ? fs.realpathSync(file) : file;
      const temp = `${dest}.tmp.${process.pid}.${i}`;
      const backup = exists ? `${dest}.bak.${process.pid}.${i}` : null;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const mode = exists ? fs.statSync(dest).mode : undefined;
      // Bytes, not text, so a restored file is exactly the original.
      if (backup) stage(backup, fs.readFileSync(dest), mode);
      stage(temp, raw, mode);
      targets.push({ name, dest, temp, backup });
    }
    for (const t of targets) {
      fs.renameSync(t.temp, t.dest);
      replaced.unshift(t);
    }
  } catch (cause) {
    const stuck = [];
    for (const { name, dest, backup } of replaced) {
      try {
        if (backup) fs.renameSync(backup, dest);
        else fs.rmSync(dest, { force: true });
      } catch (e) {
        if (backup) staged.delete(backup); // now the only copy of the original
        const where = backup ? `, original kept in ${path.basename(backup)}` : '';
        stuck.push(`${name} (${e.code ?? 'unknown error'}${where})`);
      }
    }
    const left = cleanUp();
    const outcome = stuck.length ? `could not restore ${stuck.join(', ')}` : 'every file is back as it was';
    const litter = left.length ? `; could not remove ${left.join(', ')}` : '';
    throw new Error(`write failed: ${cause.code ?? 'unknown error'}; ${outcome}${litter}`, { cause });
  }
  return cleanUp();
}

// ---------------------------------------------------------------------------------------------
// Work graph

function planGraph(root, ids, commit, pr, date, warnings) {
  const file = readText(root, GRAPH_FILE);
  if (!file) {
    if (ids.length) warnings.push(`${GRAPH_FILE} does not exist, so --done marked nothing`);
    return null;
  }
  let graph;
  try {
    graph = JSON.parse(file.text);
    if (!Array.isArray(graph?.nodes)) throw new Error('no nodes array');
  } catch (e) {
    // A JSON.parse message quotes the file, so it is not repeated here.
    const why = `${GRAPH_FILE}: ${e instanceof SyntaxError ? 'not valid JSON' : e.message}`;
    if (ids.length) throw new Error(why);
    warnings.push(`${why}; left out of the summary`);
    return null;
  }

  const nodes = graph.nodes.filter((n) => isObject(n) && typeof n.id === 'string');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) throw new Error(`--done names nodes that are not in ${GRAPH_FILE}: ${unknown.join(', ')}`);
  if (ids.length && !commit) throw new Error('--done needs a commit as proof, and this repository has none');

  const frontier = () => readyNodes(graph).filter((n) => n.status === 'todo');
  const before = new Set(frontier().map((n) => n.id));
  const proof = { commit, ...(pr ? { pr } : {}) };
  const marked = [];
  let changed = false;
  for (const node of ids.map((id) => byId.get(id))) {
    const old = JSON.stringify([node.status, node.proof]);
    if (node.status !== 'done') {
      node.status = 'done';
      node.proof = { ...(isObject(node.proof) ? node.proof : {}), ...proof };
      marked.push(node.id);
    } else if (node.proof === undefined || isObject(node.proof)) {
      node.proof = { ...proof, ...node.proof }; // done earlier: what was recorded then stands
    }
    changed ||= old !== JSON.stringify([node.status, node.proof]);
  }

  const depsOf = (n) => (Array.isArray(n.deps) ? n.deps : []);
  for (const id of marked) {
    const unmet = depsOf(byId.get(id))
      .filter((d) => d?.hard !== false)
      .map((d) => (typeof d === 'string' ? d : d?.on))
      .filter((on) => !['done', 'dropped'].includes(byId.get(on)?.status));
    if (unmet.length) warnings.push(`${id} is marked done, but it depends on ${unmet.join(', ')}, not done yet`);
    if (depsOf(byId.get(id)).some((d) => d?.hard === false)) {
      warnings.push(`${id} has soft deps, which order nothing once it is done: move them to its dependents if needed`);
    }
  }

  let text = null;
  if (changed) {
    if (typeof graph.updated === 'string') graph.updated = date;
    const indent = /^[{[]\n([ \t]+)/.exec(file.text)?.[1] ?? (file.text.trimEnd().includes('\n') ? 2 : 0);
    text = file.encode(JSON.stringify(graph, null, indent) + /\n*$/.exec(file.text)[0]);
    if (fs.existsSync(path.join(root, GRAPH_RENDER))) warnings.push(`${GRAPH_RENDER} is now out of date: render it again`);
  }
  const ready = frontier();
  return {
    raw: text,
    marked,
    doneCount: nodes.filter((n) => n.status === 'done').length,
    ready,
    newlyUnblocked: ready.map((n) => n.id).filter((id) => !before.has(id)),
  };
}

// ---------------------------------------------------------------------------------------------
// STATUS.md

/**
 * Cut Markdown before every line that `starts` matches, ignoring lines inside code fences.
 * With `afterBlank`, only where the line before it is blank.
 */
function cutBefore(text, starts, afterBlank = false) {
  const parts = [[]];
  let fence = null;
  let blank = false;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
    } else {
      if (starts.test(line) && (blank || !afterBlank)) parts.push([]);
      if (mark) fence = mark;
    }
    parts.at(-1).push(line);
    blank = !line.trim();
  }
  return parts.map((lines) => lines.join('\n'));
}

const OWN_BULLET = /^[-*+] \*\*(Updated|Branch|Focus|Done \/ unblocked|Next unblocked):?\*\*/i;

/** The section's lead comment, the previous focus bullet, and everything this tool does not write. */
function readSummary(body) {
  // A bullet with its indented lines, or a paragraph.
  const chunks = cutBefore(body, /^[-*+] /)
    .flatMap((c) => cutBefore(c, /^\S/, true))
    .flatMap((c) => {
      // One of our bullets owns only its indented lines: a heading or text right below it is a person's,
      // and so is a code block, however far it is indented.
      const end = OWN_BULLET.test(c) ? c.search(/\n(?=\S|[ \t]*(?:`{3}|~{3}))/) : -1;
      return end < 0 ? [c] : [c.slice(0, end), c.slice(end + 1)];
    });
  const kept = { comments: [], focus: null, notes: [] };
  for (const chunk of chunks.map((c) => c.replace(/^(?:[ \t]*\n)+/, '').trimEnd()).filter(Boolean)) {
    const own = OWN_BULLET.exec(chunk)?.[1].toLowerCase();
    if (own === 'focus') kept.focus = chunk;
    else if (/^<!--[\s\S]*-->$/.test(chunk.trim())) kept.comments.push(chunk);
    else if (!own) kept.notes.push(chunk);
  }
  return kept;
}

/** Paragraphs apart, bullets together. */
function joinChunks(chunks) {
  const isBullet = (c) => /^[-*+] /.test(c);
  return chunks.reduce((out, c, i) => out + (i === 0 ? '' : isBullet(c) && isBullet(chunks[i - 1]) ? '\n' : '\n\n') + c, '');
}

const POINTER = /\n*^_Older entries: \[(.+?)\]\(.+?\)\._\s*$(?![\s\S])/m;

function planStatus(root, { date, git, focus, graph, entry }) {
  const file = readText(root, STATUS_FILE);
  const encode = file?.encode ?? asIs;
  let text = file?.text.trim() ? file.text : NEW_STATUS;
  text = text.replace(/^(---\n(?:(?!---).*\n)*?updated:[ \t]*)(["']?)\d{4}-\d{2}-\d{2}\2(?=[ \t]*\n)/, (_, head, quote) => head + quote + date + quote);

  const sections = cutBefore(text, /^#{1,2}\s/);
  const locate = (re) => sections.findIndex((s) => re.test(s));
  const SUMMARY = /^##\s+State summary\b/i;
  const LOG = /^##\s+Session log\b/i;
  if (locate(SUMMARY) < 0) {
    const first = locate(/^##\s/);
    sections.splice(first < 0 ? sections.length : first, 0, '## State summary');
  }
  if (locate(LOG) < 0) sections.push('## Session log');
  const summaryAt = locate(SUMMARY);
  const logAt = locate(LOG);
  const split = (section) => {
    const [heading, ...body] = section.split('\n');
    return [heading, body.join('\n')];
  };

  const [summaryHeading, summaryBody] = split(sections[summaryAt]);
  const old = readSummary(summaryBody);
  const own = [
    `- **Updated:** ${date}`,
    `- **Branch:** ${git.branch ? code(clean(git.branch)) : 'detached HEAD'} (HEAD ${git.head ? code(git.head) : 'has no commit yet'})`,
    focus ? `- **Focus:** ${focus}` : (old.focus ?? '- **Focus:** not set'),
  ];
  if (graph) {
    own.push(`- **Done / unblocked:** ${graph.doneCount} done, ${graph.ready.length} unblocked todo`);
    const next = graph.ready.slice(0, NEXT_LIMIT).map((n) => `\n  - ${describeNode(n)}`);
    own.push(`- **Next unblocked:**${next.join('') || ' none'}`);
  }

  const [logHeading, rawLog] = split(sections[logAt]);
  const oldPointer = POINTER.exec(rawLog);
  let [intro, ...entries] = cutBefore(rawLog.replace(POINTER, ''), /^###\s/).map((s) => s.trim());
  if (!entries.length) {
    // A log kept as a plain list: the list becomes one entry below the new one.
    const [lead, ...items] = cutBefore(intro, /^[-*+] /);
    if (items.length) {
      entries = [`### Earlier entries\n\n${items.join('\n')}`];
      intro = lead.trim();
    }
  }
  if (!entries.includes(entry)) entries.unshift(entry);

  const archiveName = `Status-${date}.md`;
  const moved = [];
  let notes = old.notes;
  let movedNotes = null;
  const render = () => {
    const hasMoved = moved.length || movedNotes;
    const pointer = hasMoved ? `_Older entries: [${archiveName}](${archiveName})._` : oldPointer?.[0].trim();
    const out = [...sections];
    out[summaryAt] = `${summaryHeading}\n\n${joinChunks([...old.comments, ...own, ...notes])}`;
    out[logAt] = [logHeading, intro, ...entries, pointer].filter(Boolean).join('\n\n');
    return encode(`${out.map((s) => s.trimEnd()).filter(Boolean).join('\n\n')}\n`);
  };

  const dateOf = (e) => /^###.*?(\d{4}-\d{2}-\d{2})/.exec(e)?.[1] ?? '';
  while (bytes(render()) > STATUS_MAX_BYTES && entries.length > 1) {
    // The oldest goes first; among equals, the one furthest down.
    let oldest = -1;
    entries.forEach((e, i) => {
      if (e !== entry && (oldest < 0 || dateOf(e) <= dateOf(entries[oldest]))) oldest = i;
    });
    moved.unshift(...entries.splice(oldest, 1));
  }
  if (bytes(render()) > STATUS_MAX_BYTES && notes.length) {
    movedNotes = `### State summary notes, moved here ${date}\n\n${joinChunks(notes)}`;
    notes = [];
  }
  const raw = render();
  if (bytes(raw) > STATUS_MAX_BYTES) {
    throw new Error(
      `${STATUS_FILE} would be ${bytes(raw)} bytes, over ${STATUS_MAX_BYTES}, with every older log entry archived: ` +
        'shorten --focus or the parts outside the state summary and session log',
    );
  }

  let archive = null;
  if (moved.length || movedNotes) {
    const name = `docs/${archiveName}`;
    const existing = readText(root, name);
    const link = oldPointer && oldPointer[1] !== archiveName ? oldPointer[0].trim() : null;
    const added = [movedNotes, ...moved, link].filter(Boolean).join('\n\n');
    const start = existing ? existing.text.trimEnd() : `# Status archive, ${date}\n\nMoved word for word from [STATUS.md](STATUS.md).`;
    archive = { name, raw: (existing?.encode ?? asIs)(`${start}\n\n${added}\n`), entries: moved.length, notes: movedNotes !== null };
  }
  return { raw, archive, summary: joinChunks(own) };
}

function describeNode(node) {
  const kind = (node.kind ?? 'task') === 'task' ? '' : ` (${clean(node.kind)})`;
  return `${code(clean(node.id))}${kind}: ${clip(clean(node.title), 100)}`;
}

// ---------------------------------------------------------------------------------------------
// Handoff

function slugOf(title) {
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  // Vantage lists a file named spinoff-* as a spinoff, not as paused work.
  return slug.startsWith('spinoff-') ? `pause-${slug}` : slug || 'handoff';
}

function planHandoff(root, { title, priority, nextStep, focus, date, git }) {
  const branch = git.branch && (/^[\w./-]+$/.test(git.branch) ? git.branch : JSON.stringify(git.branch));
  // Vantage's scanner (handoffs.rs) shows `goal`; without it the row would be named after the file.
  const front = [
    'type: handoff',
    `title: ${JSON.stringify(title)}`,
    `goal: ${JSON.stringify(title)}`,
    'status: open',
    `priority: ${priority}`,
    `updated: ${date}`,
    ...(branch ? [`branch: ${branch}`] : []),
    `next_step: ${JSON.stringify(nextStep)}`,
  ];
  const state = [`- HEAD: ${git.head ? code(git.head) : 'no commit yet'}`, ...(focus ? [`- Focus: ${focus}`] : []), '- State: [STATUS.md](../STATUS.md)'];
  const raw = `---\n${front.join('\n')}\n---\n\n# ${title}\n\n## Next step\n\n${nextStep}\n\n## State\n\n${state.join('\n')}\n`;
  // Another brief with this name is somebody's work: never overwrite it.
  const slug = slugOf(title);
  for (let n = 1; ; n++) {
    const name = `docs/handoffs/${slug}${n > 1 ? `-${n}` : ''}.md`;
    const existing = readText(root, name);
    if (!existing || existing.raw === raw) return { name, raw };
  }
}

// ---------------------------------------------------------------------------------------------
// Wrap

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * Close out a session in the git repository that contains `repoDir`.
 * @param {{ repoDir?: string, done?: string[] | string, pr?: number | string, focus?: string,
 *   pauseTitle?: string, priority?: string, next?: string, dryRun?: boolean, now?: Date }} [options]
 * @returns what was read, computed and written (with `dryRun`, what would have been written)
 */
export function wrapRepo({ repoDir = process.cwd(), done = [], pr, focus, pauseTitle, priority = 'P2', next, dryRun = false, now = new Date() } = {}) {
  const ids = [...new Set((Array.isArray(done) ? done : String(done).split(',')).map((id) => id.trim()).filter(Boolean))];
  const prNumber = pr === undefined || pr === null ? null : Number(/^#?(\d+)$/.exec(String(pr))?.[1]);
  if (prNumber !== null && !(Number.isSafeInteger(prNumber) && prNumber > 0)) throw new Error('--pr must be a pull request number');
  const level = String(priority).toUpperCase();
  if (!/^P[0-3]$/.test(level)) throw new Error('--priority must be P0, P1, P2 or P3');
  const title = pauseTitle === undefined ? null : clean(pauseTitle);
  if (title === '') throw new Error('--pause-title is empty');
  if (!fs.statSync(repoDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('repo is not a directory');
  const git = readGitState(repoDir);
  if (!git) throw new Error('repo is not a git repository');

  const { root } = git;
  const date = localDate(now);
  const warnings = [];
  const focusLine = clean(focus);
  const graph = planGraph(root, ids, git.head, prNumber, date, warnings);
  if (graph?.marked.length && git.dirty) {
    warnings.push(`${git.dirty} uncommitted changes are not part of the proof commit ${git.head}`);
  }

  let nextStep = clean(next);
  let handoff = null;
  if (title) {
    nextStep ||= graph?.ready.length ? `Start ${describeNode(graph.ready[0])}` : 'Read docs/STATUS.md and pick the next step.';
    handoff = planHandoff(root, { title, priority: level, nextStep, focus: focusLine, date, git });
  }

  const finished = graph ? ids.map((id) => code(clean(id))).join(', ') : '';
  const topic = title ? `Paused: ${title}` : focusLine || (finished ? `Done: ${finished}` : 'Session wrap');
  const entry = [
    `### ${date} — ${clip(topic, 120)}`,
    `- **Branch:** ${git.branch ? code(clean(git.branch)) : 'detached HEAD'}${git.head ? ` at ${code(git.head)}` : ''}${prNumber ? `, PR #${prNumber}` : ''}`,
    ...(finished ? [`- **Done:** ${finished}`] : []),
    ...(handoff ? [`- **Handoff:** [${handoff.name.split('/').pop()}](${handoff.name.slice('docs/'.length)}) (${level})`] : []),
    ...(nextStep ? [`- **Next:** ${nextStep}`] : []),
    ...(git.commits.length ? ['- **Last commits:**', ...git.commits.map((c) => `  - ${code(c.sha)} ${clip(clean(c.subject), 80)}`)] : []),
  ].join('\n');
  const status = planStatus(root, { date, git, focus: focusLine, graph, entry });

  // The archive goes first: even a crash after it leaves a duplicate, never a loss.
  const plan = [status.archive, { name: STATUS_FILE, raw: status.raw }, handoff, graph?.raw && { name: GRAPH_FILE, raw: graph.raw }]
    .filter(Boolean)
    .map(({ name, raw }) => ({ name, raw, old: readText(root, name)?.raw }))
    .filter((f) => f.raw !== f.old);
  const left = dryRun ? [] : writeAll(root, plan);
  if (left.length) warnings.push(`could not remove temporary files: ${left.join(', ')}`);

  return {
    dryRun,
    date,
    git: { branch: git.branch, head: git.head, dirty: git.dirty, commits: git.commits },
    graph: graph && {
      marked: graph.marked,
      done: graph.doneCount,
      unblocked: graph.ready.length,
      next: graph.ready.slice(0, NEXT_LIMIT).map((n) => n.id),
      newlyUnblocked: graph.newlyUnblocked,
    },
    summary: status.summary,
    statusBytes: bytes(status.raw),
    archive: status.archive && { file: status.archive.name, entries: status.archive.entries, notes: status.archive.notes },
    handoff: handoff?.name ?? null,
    writes: plan.map((f) => ({ file: f.name, action: f.old === undefined ? 'create' : 'update', bytes: bytes(f.raw) })),
    warnings,
  };
}

function report(r) {
  const lines = [
    `${r.dryRun ? 'Dry run, nothing written: ' : ''}${r.git.branch ?? 'detached HEAD'} at ${r.git.head ?? 'no commit'}, ${r.git.dirty} dirty`,
    '',
    r.summary,
    '',
  ];
  if (r.graph?.marked.length) lines.push(`Marked done: ${r.graph.marked.join(', ')}`);
  if (r.graph?.newlyUnblocked.length) lines.push(`Newly unblocked: ${r.graph.newlyUnblocked.join(', ')}`);
  if (r.archive) lines.push(`Archived: ${r.archive.entries} log entries${r.archive.notes ? ' and the summary notes' : ''} to ${r.archive.file}`);
  for (const w of r.writes) lines.push(`${r.dryRun ? 'Would ' : ''}${w.action} ${w.file} (${w.bytes} B)`);
  if (!r.writes.length) lines.push('Nothing to change.');
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string', default: '.' },
        done: { type: 'string', default: '' },
        pr: { type: 'string' },
        focus: { type: 'string' },
        'pause-title': { type: 'string' },
        priority: { type: 'string' },
        next: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
    const { repo, 'pause-title': pauseTitle, 'dry-run': dryRun, json, ...rest } = values;
    const result = wrapRepo({ ...rest, repoDir: path.resolve(repo), pauseTitle, dryRun });
    process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : report(result));
    for (const w of result.warnings) process.stderr.write(`wrap: ${w}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`wrap: ${e.message}\n`);
    return 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
