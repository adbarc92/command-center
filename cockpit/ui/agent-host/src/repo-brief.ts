/**
 * What a local model is told of a project when a chat starts: its rules, its state, and the work that
 * can be done next, in few enough bytes that they are cheap to keep in every request.
 *
 * The same files always give the same text, so a server's cached prefix stays valid from one chat to
 * the next. What changes least comes first, and the size of a part depends only on those before it:
 * a change to the work leaves every byte before it as it was.
 *
 * `scripts/context-pack/compile.mjs` makes a longer one by hand; the app does not ship that file.
 */

export const BRIEF_BYTES = 4096;
const RULES_FILES = ['CLAUDE.md', 'AGENTS.md'];
const STATUS_FILE = 'docs/STATUS.md';
const GRAPH_FILE = 'docs/work-graph.json';
/** How much of a file is read. A work graph is of no use in part, so a longer one is left out. */
const TEXT_LIMIT = 128 * 1024;
const GRAPH_LIMIT = 2 * 1024 * 1024;
const FRONTIER_NODES = 8;
const STATUS_LINE_BYTES = 320;

const HEADER = `# Project brief
Taken from files in the project, and shortened: Read a file for the rest of it. Follow the rules where they do not conflict with the above. The state and the work are background: do not start on them unless the user asks.`;

/** The start of a project file, at most `limit` bytes; undefined when it is not there or may not be read. */
export type ReadProjectFile = (name: string, limit: number) => Promise<string | undefined>;

// ---------------------------------------------------------------- text

const bytes = (s: string): number => Buffer.byteLength(s);

/** `text` in at most `max` bytes, ending in `…` when cut, never inside a character. */
function clip(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  let out = '';
  let used = bytes('…');
  for (const ch of text) {
    used += bytes(ch);
    if (used > max) break;
    out += ch;
  }
  return out && `${out.trimEnd()}…`;
}

// The same expression as in scripts/context-pack/compile.mjs; a test holds the two together.
// One character of a path. Quotes, brackets and commas end one; an apostrophe inside a name does not.
const CH = String.raw`(?:[^\s\\/"'` + '`' + String.raw`<>|,;()\[\]{}*]|'(?=\w)|\*+(?=[\\/]|\.\w))`;
// Names with spaces are followed only where a separator proves that the path goes on.
const WORD = String.raw`[^\s\\/:"'` + '`' + String.raw`<>|,;.][^\s\\/:"'` + '`' + String.raw`<>|,;]*`;
const SPACED = String.raw`(?: ${WORD}){1,4}(?=\\)|(?: [A-Z][\w.-]*){1,2}(?=/)`;
const TAIL = String.raw`(?:${CH}|[\\/]|${SPACED})*`;
const COLON = '(?::|%3[Aa])';
const SEP = String.raw`(?:[\\/]|%5[Cc]|%2[Ff])`;
const UNIX_START =
  String.raw`(?:(?<=^|[\s"'` + '`' + String.raw`(<\[{|,;=:“‘–—]|[Ff]ile://|(?:^|\s)-[A-Za-z]|(?<!<[^<>\n]*)>)` +
  String.raw`|(?<=(?:^|\s)\*\*)(?=[^\s*]*[^\s*/]\*\*)` +
  String.raw`|(?<=(?:^|[\s(])\*)(?=[^\s*]*[^\s*/]\*(?![\w*/{\[-]|\.\w)))`;
const NOT_IN_URL = String.raw`(?<!(?:^|[^\w+.-])(?![Ff]ile:)[A-Za-z][\w+.-]*://[^\s"'<>` + '`' + String.raw`]*)`;
const LOCAL_PATH = new RegExp([
  // C:\x, C:/x, file:///C%3A/x, and -IC:\Users\x
  String.raw`(?:(?<![A-Za-z0-9])[A-Za-z]|[A-Za-z](?=${COLON}${SEP}+[Uu]sers))${COLON}${SEP}${TAIL}`,
  // \\server\share\x
  String.raw`(?<![\\\w:])\\{2,4}[\w.$-]+\\{1,2}[\w.$-]+${TAIL}`,
  // /Users/x, /home/x and other absolute Unix roots, but not example.com/home/x or ./home/x
  String.raw`(?:(?<![A-Za-z0-9.~%)\]}]|[A-Za-z0-9]_{1,2}|https?:/)|(?<=(?:^|\s)-[A-Za-z]))`
    + String.raw`/(?:[Uu]sers|home|root|Volumes|mnt|tmp|opt|etc|var|usr|srv|private|[a-zA-Z]/[Uu]sers)(?=[\\/])${TAIL}`,
  // /workspace/x, /media/x: any other root with a separator after it.
  String.raw`${UNIX_START}${NOT_IN_URL}/(?!dev/null\b|api/)${CH}+(?=/)${TAIL}`,
  // C--Users-name-project
  String.raw`(?<![A-Za-z0-9])[A-Za-z]--[Uu]sers-[\w.-]+`,
].join('|'), 'gm');

/** `text` with every absolute path on this machine replaced by `<LOCAL_PATH>`. */
export const scrubLocalPaths = (text: string): string =>
  text.replace(LOCAL_PATH, (m) => '<LOCAL_PATH>' + (/(?<![.\\/])[.:!?]$/.exec(m)?.[0] ?? ''));

/** Line ends and a byte order mark differ between checkouts, and comments are not for the model. */
function plain(text: string): string {
  let rest = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let out = '';
  for (;;) {
    const start = rest.indexOf('<!--');
    const end = start < 0 ? -1 : rest.indexOf('-->', start);
    if (end < 0) break;
    out += rest.slice(0, start);
    rest = rest.slice(end + 3);
  }
  return (out + rest).replace(/\n\s*\n/g, '\n\n').trim();
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * The fence that is open after `line`, given the one open before it. Only a line with nothing but at
 * least as many of the same character closes one, so a block can show shorter fences.
 */
function fenceAfter(line: string, open: string | undefined): string | undefined {
  const m = FENCE.exec(line);
  if (!m) return open;
  const mark = m[1];
  if (!open) {
    // CommonMark: a backtick fence's info string cannot contain backticks (ignores inline spans like ```one```).
    if (mark[0] === '`' && line.slice(m[0].length).includes('`')) return undefined;
    return mark;
  }
  return mark.startsWith(open) && line.trim() === mark ? undefined : open;
}

/** A part of the brief in at most `limit` bytes: as many lines of `body` as fit, or '' when none does. */
function section(title: string, body: string, limit: number): string {
  const head = `\n\n## ${title}\n`;
  let left = limit - bytes(head);
  let fence: string | undefined;
  const kept: string[] = [];
  for (const line of body.split('\n')) {
    // A code block that is cut off is closed, or the rest of the prompt would be in it. The room for
    // that is kept free: as much as the open fence needs, or the one that this line opens.
    const room = left - bytes(`\n${fence ?? fenceAfter(line, fence) ?? '```'}`);
    const shown = room > 0 ? clip(line, room) : '';
    if (!shown && (line || room <= 0)) break;
    kept.push(shown);
    left -= bytes(shown) + 1;
    fence = fenceAfter(shown, fence);
    if (shown !== line) break;
  }
  const text = kept.join('\n').trimEnd();
  return text && `${head}${text}${fence ? `\n${fence}` : ''}`;
}

/** What is under the heading `State summary`, up to the next heading of its level. */
function stateSummary(text: string): string {
  const out: string[] = [];
  let level = 0;
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    fence = fenceAfter(line, fence);
    const heading = fence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (!level) {
      if (heading && /\bstate summary\b/i.test(heading[2])) level = heading[1].length;
    } else if (heading && heading[1].length <= level) break;
    else out.push(clip(line, STATUS_LINE_BYTES));
  }
  return out.join('\n').trim();
}

// ---------------------------------------------------------------- work graph

type GraphNode = Record<string, unknown> & { id: string };

const WORD_ORDER = new Map([['critical', 0], ['urgent', 0], ['high', 1], ['medium', 2], ['normal', 2], ['low', 3]]);

/** The place of a priority or wave such as 1, "P1", "wave-2" or "high": lower is sooner, none is last. */
function orderOf(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return Infinity;
  const digits = /\d+/.exec(value)?.[0];
  return WORD_ORDER.get(value.trim().toLowerCase()) ?? (digits ? Number(digits) : Infinity);
}

/**
 * The nodes to do or being done whose hard dependencies are all done or dropped, soonest first: by
 * priority, wave, work under way, tasks before what waits on a person, and how many nodes wait for it.
 */
function unblocked(text: string): GraphNode[] {
  const all: unknown = JSON.parse(text)?.nodes;
  if (!Array.isArray(all)) throw new Error('it has no nodes');
  const nodes = all.filter((n): n is GraphNode => typeof n?.id === 'string');
  const status = new Map(nodes.map((n) => [n.id, n.status]));
  const waiting = new Map<unknown, number>();
  const hardDeps = (n: GraphNode): unknown[] =>
    (Array.isArray(n.deps) ? n.deps : []).filter((d) => d?.hard !== false).map((d) => (typeof d === 'string' ? d : d?.on));
  for (const n of nodes) for (const on of hardDeps(n)) waiting.set(on, (waiting.get(on) ?? 0) + 1);
  // One that is not in the graph is not known to be done.
  const met = (on: unknown) => ['done', 'dropped'].includes(status.get(on as string) as string);
  return nodes
    .filter((n) => (n.status === 'todo' || n.status === 'doing') && hardDeps(n).every(met))
    .map((node) => ({
      node,
      key: [
        orderOf(node.priority), orderOf(node.wave), node.status === 'doing' ? 0 : 1,
        (node.kind ?? 'task') === 'task' ? 0 : 1, -(waiting.get(node.id) ?? 0), node.id,
      ],
    }))
    .sort((a, b) => {
      const at = a.key.findIndex((k, i) => k !== b.key[i]);
      return at < 0 ? 0 : a.key[at] < b.key[at] ? -1 : 1;
    })
    .map(({ node }) => node);
}

function workSection(ready: GraphNode[], limit: number): string {
  const field = (v: unknown, max: number) =>
    (typeof v === 'string' ? clip(scrubLocalPaths(v.slice(0, 2000)).replace(/\s+/g, ' ').trim(), max) : '');
  const line = (n: GraphNode, detail: boolean) => {
    const kind = field(n.kind, 20);
    const done = detail ? field(n.done_when, 160) : '';
    return `- ${field(n.id, 40)} (${n.status}${kind && kind !== 'task' ? `, ${kind}` : ''}) ${field(n.title, 100)}${done && ` | Done when: ${done}`}`;
  };
  const top = ready.slice(0, FRONTIER_NODES);
  const render = (count: number, detail: boolean) =>
    `\n\n## Unblocked work (${GRAPH_FILE})\n${top.slice(0, count).map((n) => line(n, detail)).join('\n')}`;
  // All of them in short say more than a few in full.
  if (top.length && bytes(render(top.length, true)) <= limit) return render(top.length, true);
  for (let count = top.length; count > 0; count--) {
    if (bytes(render(count, false)) <= limit) return render(count, false);
  }
  return '';
}

// ---------------------------------------------------------------- brief

/**
 * The brief, at most `BRIEF_BYTES` long, or undefined when the project has nothing for one. A file that
 * is missing is passed over; one that cannot be used is too, and `onProblem` is told.
 */
export async function compileBrief(read: ReadProjectFile, onProblem: (message: string) => void): Promise<string | undefined> {
  const leftOut = (name: string, why: string) => onProblem(`${name} was left out of the project brief: ${why}`);
  const get = async (name: string, limit: number): Promise<string> => {
    try { return await read(name, limit) ?? ''; } catch (err) {
      leftOut(name, (err as NodeJS.ErrnoException).code ?? 'it cannot be read');
      return '';
    }
  };

  /** Each part with the share of the space that is kept for it until its turn. */
  const parts: { share: number; render: (limit: number) => string }[] = [];
  for (const name of RULES_FILES) {
    const rules = scrubLocalPaths(plain(await get(name, TEXT_LIMIT)));
    if (!rules) continue;
    parts.push({ share: 0.45, render: (limit) => section(`Rules (${name})`, rules, limit) });
    break;
  }
  const state = stateSummary(scrubLocalPaths(plain(await get(STATUS_FILE, TEXT_LIMIT))));
  if (state) parts.push({ share: 0.25, render: (limit) => section(`State summary (${STATUS_FILE})`, state, limit) });
  const graph = await get(GRAPH_FILE, GRAPH_LIMIT);
  if (graph) {
    let ready: GraphNode[] = [];
    // The error of JSON.parse quotes the file, so it is not repeated.
    try { ready = unblocked(graph.replace(/^\uFEFF/, '')); } catch { leftOut(GRAPH_FILE, 'it is not a valid work graph, or too large'); }
    // Its share is kept while the file is there, so that a broken one does not move the parts before it.
    parts.push({ share: 0.3, render: (limit) => workSection(ready, limit) });
  }

  const room = BRIEF_BYTES - bytes(HEADER);
  let kept = parts.reduce((sum, p) => sum + p.share, 0);
  let body = '';
  for (const { share, render } of parts) {
    kept = Math.max(0, kept - share);
    body += render(Math.floor(room * (1 - kept)) - bytes(body));
  }
  return body ? HEADER + body : undefined;
}
