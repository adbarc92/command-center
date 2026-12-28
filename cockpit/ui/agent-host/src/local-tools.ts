import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { PermissionMode } from './protocol.js';

export const TOOL_NAMES = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolArgs = Record<string, unknown>;

const READ_LINES = 200;
const READ_BYTES = 64 * 1024;
const READ_FILE_LIMIT = 20 * 1024 * 1024;
const BASH_LINES = 80;
const OUTPUT_BYTES = 8 * 1024;
const MAX_MATCHES = 100;
const MAX_WALK = 50_000;
const GREP_FILE_LIMIT = 2 * 1024 * 1024;
const GREP_LINE_CHARS = 300;
const GREP_TOTAL_MS = 30_000;
const BASH_TIMEOUT_MS = 120_000;
const BASH_MAX_TIMEOUT_MS = 600_000;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

const isWin = process.platform === 'win32';
const foldCase = isWin || process.platform === 'darwin';

const fn = (name: ToolName, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });

/** Sent with every request. Constant, since it is part of the prefix the server caches. */
export const TOOL_SCHEMAS = [
  fn('Read', 'Read a text file. Shows at most 200 lines unless a range is given.', {
    path: str('File path, relative to the working directory'),
    start_line: int('First line, from 1'), end_line: int('Last line, inclusive'),
  }, ['path']),
  fn('Edit', 'Replace one exact, unique piece of text in a file.', {
    path: str('File path'), old_string: str('Text to replace; must occur exactly once'),
    new_string: str('Replacement text'),
  }, ['path', 'old_string', 'new_string']),
  fn('Write', 'Create a file, or overwrite all of an existing one.', {
    path: str('File path'), content: str('The complete file content'),
  }, ['path', 'content']),
  fn('Bash', 'Run a shell command in the working directory. Shows the last 80 lines of output.', {
    command: str('The command'), timeout_ms: int('Time limit in ms (default 120000, max 600000)'),
  }, ['command']),
  fn('Glob', 'List files by name pattern. Skips .git and node_modules.', {
    pattern: str('Such as src/**/*.ts; a pattern without a slash matches at any depth'),
  }, ['pattern']),
  fn('Grep', 'Search file contents with a JavaScript regular expression. Skips .git and node_modules.', {
    pattern: str('Regular expression'), path: str('File or directory to search (default: all)'),
    max_results: int('At most this many matches (max 100)'),
  }, ['pattern']),
];

/** A failure the model is told about, as the result of its tool call. */
export class ToolError extends Error {}

// ---------------------------------------------------------------- patterns

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The source of a regular expression for a glob over `/`-separated paths. */
export function globSource(glob: string): string {
  let depth = 0;
  let balanced = true;
  for (const c of glob) {
    if (c === '{') depth++;
    else if (c === '}' && --depth < 0) balanced = false;
  }
  if (depth !== 0) balanced = false;
  let out = '';
  let inBraces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      let end = i;
      while (glob[end + 1] === '*') end++;
      if (end === i) out += '[^/]*';
      else if (glob[end + 1] === '/' && (i === 0 || glob[i - 1] === '/')) { out += '(?:.*/)?'; end++; }
      else out += '.*';
      i = end;
    } else if (c === '?') out += '[^/]';
    else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      const body = glob.slice(i + 1, end).replace(/[\\[\]]/g, '\\$&');
      out += `[${body.startsWith('!') ? '^' + body.slice(1) : body}]`;
      i = end;
    } else if (balanced && c === '{') { out += '(?:'; inBraces++; }
    else if (balanced && c === '}') { out += ')'; inBraces--; }
    else if (inBraces > 0 && c === ',') out += '|';
    else out += escapeRe(c);
  }
  return out;
}

const slashes = (p: string) => (isWin ? p.replace(/\\/g, '/') : p);

/** Where one command in a line of shell may end and another begin. */
const COMMAND_BREAK = /&&|\|\||\$\(|[;|&\n(){}`]/;

/**
 * The permission rules that forbid something. Where a rule can be read two ways, both are forbidden.
 * The constructor throws on a rule for one of our tools that it cannot read.
 */
export class DenyRules {
  private readonly whole = new Set<string>();
  private readonly paths: { tool: string; re: RegExp }[] = [];
  private readonly commands: RegExp[] = [];

  constructor(rules: string[], cwds: string[], configDir: string) {
    for (const raw of rules) {
      const rule = raw.trim();
      const m = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (!m) {
        const name = /^\w+/.exec(rule)?.[0];
        if (name && (TOOL_NAMES as readonly string[]).includes(name)) throw new Error(`cannot read the deny rule "${raw}"`);
        continue;
      }
      const [, tool, spec] = m;
      if (tool !== '*' && !(TOOL_NAMES as readonly string[]).includes(tool)) continue;
      if (tool === '*' || spec === undefined || spec.trim() === '' || spec.trim() === '*') this.whole.add(tool);
      else if (tool === 'Bash') this.commands.push(commandRule(spec.trim()));
      else {
        try { this.paths.push({ tool, re: pathRule(spec.trim(), cwds, configDir) }); } catch {
          throw new Error(`cannot read the deny rule "${raw}"`);
        }
      }
    }
  }

  /** Grep shows what is in files, so a rule against all of `Read` covers it too. Glob only shows names. */
  tool(name: string): boolean {
    return this.whole.has('*') || this.whole.has(name) || (name === 'Write' && this.whole.has('Edit'))
      || (name === 'Edit' && this.whole.has('Write')) || (name === 'Grep' && this.whole.has('Read'));
  }

  /** A `Read` rule covers every file tool; an `Edit` or `Write` rule covers both of those. */
  path(name: ToolName, ...candidates: string[]): boolean {
    const edits = name === 'Edit' || name === 'Write';
    return this.paths.some(({ tool, re }) =>
      (tool === name || tool === 'Read' || (edits && (tool === 'Edit' || tool === 'Write')))
      && candidates.some((c) => re.test(slashes(c))));
  }

  command(command: string, cwd: string): boolean {
    const parts = [command, ...command.split(COMMAND_BREAK)];
    if (parts.flatMap(commandForms).some((c) => this.commands.some((re) => re.test(c)))) return true;
    // `cat .env` reads what `Read(.env)` forbids. A best effort: the user still sees every command.
    return command.split(/[\s"'`<>|&;()=]+/).some((word) =>
      word !== '' && !word.startsWith('-') && this.path('Read', path.resolve(cwd, word)));
  }
}

function pathRule(spec: string, cwds: string[], configDir: string): RegExp {
  let s = slashes(spec).replace(/^!/, '');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  const roots: string[] = [];
  const under = (root: string, rest: string) => {
    let base = slashes(root).replace(/\/$/, '');
    while (rest.startsWith('../') || rest.startsWith('./')) {
      if (rest.startsWith('../')) { base = path.posix.dirname(base); rest = rest.slice(3); } else rest = rest.slice(2);
    }
    roots.push(`${escapeRe(base.replace(/\/$/, ''))}/${globSource(rest)}`);
  };
  if (/^[A-Za-z]:\//.test(s)) roots.push(globSource(s));
  else if (s.startsWith('//')) roots.push(globSource(isWin ? s.slice(2).replace(/^([A-Za-z]):?\//, '$1:/') : s.slice(1)));
  else if (s === '~' || s.startsWith('~/')) under(homedir(), s.slice(2));
  else if (s.startsWith('/')) {
    // Relative to the settings file it is in, which is not known here; or meant as absolute.
    for (const root of [...cwds, configDir, path.dirname(configDir)]) under(root, s.slice(1));
    roots.push(globSource(s));
  } else if (!s.includes('/')) roots.push(`(?:.*/)?${globSource(s)}`);
  else if (s.startsWith('**/')) roots.push(globSource(s));
  else for (const root of cwds) under(root, s);
  return new RegExp(`^(?:${roots.join('|')})(?:/.*)?$`, foldCase ? 'is' : 's');
}

function commandRule(spec: string): RegExp {
  const prefix = /^([\s\S]*?)(?::\*| \*)$/.exec(spec)?.[1];
  const src = (s: string) => s.split('*').map(escapeRe).join('.*');
  return new RegExp(prefix !== undefined ? `^${src(prefix)}(?:\\s.*)?$` : `^${src(spec)}$`, foldCase ? 'is' : 's');
}

/** The ways one command may be written, so that a rule on it is not passed by quoting or a wrapper. */
function commandForms(part: string): string[] {
  const forms = new Set<string>();
  const wrapper = /^(?:\w+=\S*|(?:sudo|nohup|time|command|exec|env|xargs|nice|builtin)(?:\s+-\S+)*|timeout(?:\s+-\S+)*\s+\S+|(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c)\s+/;
  for (const base of [part, part.replace(/["'\\]/g, ''), part.replace(/["']/g, '').replace(/\\/g, '/')]) {
    let s = base.trim().replace(/\s+/g, ' ');
    for (;;) {
      if (s) forms.add(s).add(s.replace(/^\S*\/(?=[^\s/])/, '').replace(/^(\S+)\.exe(?=\s|$)/i, '$1'));
      const next = s.replace(wrapper, '');
      if (next === s) break;
      s = next;
    }
  }
  return [...forms];
}

/** What may stand before the command that really runs, besides the wrappers `commandForms` takes off. */
const LAUNCHERS = [
  /^(?:then|do|else|elif|if|while|until|!)\s+/,
  /^(?:sudo|env)(?:\s+-[ugCDhpRrTtU]\s+[^-\s]\S*|\s+-\S+)*\s+/,
  /^(?:ba|z|da)?sh(?:\s+-\S+(?:\s+[^-\s]\S*)?)*?\s+-\w*c\s+/,
  /^find\s.*?\s-(?:exec|execdir|ok|okdir)\s+/,
  /^(?:pwsh|powershell)(?:\s+-(?!c(?:ommand)?\b)\S+(?:\s+[^-\s]\S*)?)*(?:\s+-c(?:ommand)?)?\s+/i,
  // Git Bash needs `cmd //c`, or it takes `/c` for a path.
  /^cmd(?:\s+\/\/?\w+(?::\w+)?)*?\s+\/\/?[ck]\s+/i,
];
const GIT_GLOBALS = /^git(?:\s+(?:-c|--git-dir|--work-tree|--namespace)\s+(?:"[^"]*"|'[^']*'|[^-\s"']\S*)|\s+-\S+)*\s+/i;
const WINDOWS_FORCE = /^(?:-(?:r(?:ec(?:urse)?)?|f(?:o(?:rce)?)?)(?::\S*)?|(?:\/\/?[a-z])*\/\/?[sqf](?:\/\/?[a-z])*)$/i;

function gitDestroys(form: string): boolean {
  const [sub, ...args] = form.replace(GIT_GLOBALS, '').split(' ');
  const dash = args.indexOf('--');
  const opts = dash < 0 ? args : args.slice(0, dash);
  const flag = (short: string, long?: string) =>
    opts.some((a) => a === long || (/^-[A-Za-z]/.test(a) && a.includes(short)));
  const dry = opts.some((a) => a === '--dry-run' || /^-[a-df-zA-Z]*n/.test(a));
  const wholeTree = args.some((a) => /^(?:\.\/?|:\/|\*)$/.test(a));
  const hasPath = (dash >= 0 && dash < args.length - 1) || opts.some((a) => a && !a.startsWith('-'));
  switch (sub) {
    case 'clean':
      // A dry run wins over `-f`. Options only count before `--`.
      return !dry && (flag('f', '--force') || flag('d') || flag('x') || flag('X'));
    case 'reset': return opts.includes('--hard');
    // `+ref` forces that one ref; dry-run pushes do not update remote refs.
    case 'push':
      return !dry && (flag('f', '--force') || opts.some((a) => a.startsWith('--force-with-lease')) || args.some((a) => /^\+\S/.test(a)));
    case 'branch': return flag('D') || (flag('d', '--delete') && flag('f', '--force'));
    case 'checkout': return wholeTree || flag('f', '--force') || (dash >= 0 && dash < args.length - 1);
    // With `--staged` alone the files stay as they are; any worktree restore discards unstaged edits.
    case 'restore': return hasPath && (!flag('S', '--staged') || flag('W', '--worktree'));
    case 'filter-branch': case 'filter-repo': return true;
    default: return false;
  }
}

function destroys(form: string): boolean {
  const [first, ...args] = form.split(' ');
  const head = first.toLowerCase().replace(/\.com$/, '');
  const has = (re: RegExp) => args.some((a) => re.test(a));
  switch (head) {
    case 'rm': return has(/^(?:-[a-z]*[rf][a-z]*|--(?:recursive|force))$/i);
    case 'remove-item': case 'ri': case 'del': case 'erase': case 'rd': case 'rmdir': return has(WINDOWS_FORCE);
    // Only with a drive: the word is common in searches such as `grep "lint|format"`.
    case 'format': return has(/^[a-z]:[\\/]?$/i);
    case 'diskpart': return true;
    case 'shred': return args.length > 0;
    case 'dd': return has(/^of=\/dev\/(?!null$)/);
    case 'git': return gitDestroys(form);
    default: return /^mkfs(?:\..+)?$/.test(head) && args.length > 0;
  }
}

/**
 * Why a command deserves a second look before it is allowed, if it does. A best effort that only words the
 * question: every command is asked about, and none is refused here. Quotes do not protect a separator, so
 * text that merely holds `; rm -rf x` is matched too.
 */
export function destructiveCommandReason(command: string): string | undefined {
  for (const segment of command.replace(/\\\r?\n/g, ' ').split(COMMAND_BREAK)) {
    const forms = new Set(commandForms(segment));
    // Forms added on the way are visited as well, so wrappers may be nested.
    for (const form of forms) {
      if (destroys(form)) return 'Destructive shell command: may delete files or discard work';
      for (const launcher of LAUNCHERS) {
        const inner = form.replace(launcher, '');
        if (inner !== form) for (const f of commandForms(inner)) forms.add(f);
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- output

/** The last `BASH_LINES` lines and `OUTPUT_BYTES` bytes of `text`, which already lost `dropped` lines. */
export function tailOutput(text: string, dropped = 0): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const total = lines.length + dropped;
  let kept = lines.slice(-BASH_LINES).join('\n');
  let cut = '';
  const bytes = Buffer.from(kept);
  if (bytes.length > OUTPUT_BYTES) {
    let from = bytes.length - OUTPUT_BYTES;
    while (from < bytes.length && (bytes[from] & 0xc0) === 0x80) from++;
    kept = bytes.subarray(from).toString();
    cut = ', cut to 8 KB';
  }
  const shown = kept.split('\n').length;
  return shown < total || cut ? `[truncated: last ${shown} lines of ${total}${cut}]\n${kept}` : kept;
}

/** Match lines up to the caps on their number and size, saying so when some are left out. */
class Matches {
  readonly lines: string[] = [];
  private bytes = 0;
  full = false;
  constructor(private readonly max: number) {}
  add(line: string): boolean {
    const size = Buffer.byteLength(line) + 1;
    if (this.lines.length >= this.max || this.bytes + size > OUTPUT_BYTES) { this.full = true; return false; }
    this.lines.push(line);
    this.bytes += size;
    return true;
  }
  text(notes: string[]): string {
    const out = this.lines.length ? [...this.lines] : ['No matches.'];
    if (this.full) out.push(`[truncated: first ${this.lines.length} matches; narrow the search to see others]`);
    return [...out, ...notes].join('\n');
  }
}

// ---------------------------------------------------------------- shell

export interface Shell { name: string; file: string; args: (command: string) => string[]; verbatim?: boolean }

/** Bash, or `cmd.exe` on a Windows without Git Bash. A `bash` on PATH there may be WSL's, so it is not used. */
export function findShell(env: NodeJS.ProcessEnv): Shell {
  const bash = (file: string): Shell => ({ name: 'bash', file, args: (c) => ['-c', c] });
  if (!isWin) return existsSync('/bin/bash') ? bash('/bin/bash') : { ...bash('/bin/sh'), name: 'sh' };
  const found = [
    env.CLAUDE_CODE_GIT_BASH_PATH,
    ...[env.ProgramFiles, process.env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]
      .map((dir) => dir && path.join(dir, 'Git', 'bin', 'bash.exe')),
  ].find((p) => p && path.isAbsolute(p) && existsSync(p));
  if (found) return bash(found);
  const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  return { name: 'cmd.exe', file: cmd, args: (c) => ['/d', '/s', '/c', `"${c}"`], verbatim: true };
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (isWin) {
    const killer = nodeSpawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

// ---------------------------------------------------------------- tools

interface Located { abs: string; real: string; rel: string; outside: boolean; guarded: boolean }

export interface AskRequest { toolName: ToolName; input: ToolArgs; toolUseId: string; reason?: string; blockedPath?: string }
/** `args`: what the call was run with, when the user changed it. */
export interface ToolOutcome { content: string; isError: boolean; denied?: boolean; stop?: boolean; args?: ToolArgs }

export interface ToolContext {
  /** The real path of the chat's folder. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: Shell;
  deny: DenyRules;
  mode: () => PermissionMode;
  ask: (request: AskRequest) => Promise<PermissionResult>;
  spawnFn: typeof nodeSpawn;
}

const isInside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

const text = (args: ToolArgs, key: string): string => {
  const v = args[key];
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`);
  return v;
};

const whole = (args: ToolArgs, key: string): number | undefined => {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ToolError(`${key} must be a whole number from 1`);
  return n;
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class LocalTools {
  constructor(private readonly ctx: ToolContext) {}

  /** A tool's input as the app shows it: Claude's tools name their file `file_path`. */
  shown(name: string, args: ToolArgs): ToolArgs {
    return (name === 'Read' || name === 'Edit' || name === 'Write') && typeof args.path === 'string'
      ? { ...args, file_path: path.resolve(this.ctx.cwd, args.path) } : args;
  }

  /** Run one call: what is forbidden first, then the user's answer where one is needed, then the tool. */
  async run(name: string, args: ToolArgs, toolUseId: string, signal: AbortSignal): Promise<ToolOutcome> {
    let own: { args?: ToolArgs } = {};
    try {
      if (!(TOOL_NAMES as readonly string[]).includes(name)) throw new ToolError(`there is no tool ${name}`);
      const tool = name as ToolName;
      let place = await this.check(tool, args);
      const why = this.needsAnswer(tool, args, place);
      if (why) {
        const answer = await this.ctx.ask({
          toolName: tool, input: this.shown(tool, args), toolUseId, reason: why.reason,
          ...(place?.outside ? { blockedPath: place.real } : {}),
        });
        if (signal.aborted) return { content: 'Interrupted by the user.', isError: true };
        if (answer.behavior !== 'allow') {
          return { content: `The user did not allow this: ${answer.message || 'denied'}`, isError: true, denied: true, stop: answer.interrupt };
        }
        const before = place;
        const changed = this.answered(tool, args, answer.updatedInput);
        if (JSON.stringify(changed.args) !== JSON.stringify(args)) own = { args: changed.args };
        args = changed.args;
        // The user may have changed the input, and the files may have changed while they decided.
        place = await this.check(tool, args);
        if (!changed.path && place?.real !== before?.real) throw new ToolError('the path now leads elsewhere; try again');
      }
      if (signal.aborted) return { content: 'Interrupted by the user.', isError: true, ...own };
      return { ...await this.execute(tool, args, place, signal), ...own };
    } catch (err) {
      return { content: `Error: ${errorText(err)}`, isError: true, ...own };
    }
  }

  private answered(tool: ToolName, args: ToolArgs, updated?: ToolArgs): { args: ToolArgs; path: boolean } {
    if (!updated) return { args, path: false };
    const { file_path: shownPath, ...rest } = updated;
    const next: ToolArgs = { ...args, ...rest };
    if (typeof shownPath === 'string' && shownPath !== this.shown(tool, args).file_path) next.path = shownPath;
    return { args: next, path: next.path !== args.path };
  }

  private needsAnswer(tool: ToolName, args: ToolArgs, place?: Located): { reason?: string } | undefined {
    if (tool === 'Bash') {
      const reason = destructiveCommandReason(String(args.command ?? ''));
      return reason ? { reason } : {};
    }
    if (place?.outside) return { reason: `${place.real} is outside the chat's folder` };
    if (tool !== 'Edit' && tool !== 'Write') return undefined;
    // Files there can run commands (hooks) or lift rules, so they are not plain edits.
    if (place?.guarded) return { reason: `${place.rel} configures git or the agent` };
    return this.ctx.mode() === 'acceptEdits' ? undefined : {};
  }

  /** Throws when the call is forbidden or cannot work, before the user is asked about it. */
  private async check(tool: ToolName, args: ToolArgs): Promise<Located | undefined> {
    const { deny, cwd } = this.ctx;
    if (deny.tool(tool)) throw new ToolError(`${tool} is forbidden by a deny rule`);
    if (tool === 'Bash') {
      const command = text(args, 'command');
      if (!command.trim()) throw new ToolError('command is empty');
      whole(args, 'timeout_ms');
      if (deny.command(command, cwd)) throw new ToolError('this command is forbidden by a deny rule');
      return undefined;
    }
    if (tool === 'Glob') { text(args, 'pattern'); return undefined; }
    if (tool === 'Grep') text(args, 'pattern');
    const place = await this.locate(tool === 'Grep' ? args.path || '.' : args.path);
    if (deny.path(tool, place.abs, place.real)) throw new ToolError(`${args.path} is forbidden by a deny rule`);
    if (tool === 'Edit' || tool === 'Write') {
      if (this.ctx.mode() === 'plan') throw new ToolError('plan mode: files may not be changed. Describe the change instead');
      if (tool === 'Write') text(args, 'content');
      // Outside the folder, nothing of the file is told before the user allows it.
      else if (!place.outside) await this.edited(place, args);
      else { text(args, 'old_string'); text(args, 'new_string'); }
    }
    return place;
  }

  /** Where a path really leads, through links, also when its last parts do not exist yet. */
  private async locate(raw: unknown): Promise<Located> {
    if (typeof raw !== 'string' || !raw.trim()) throw new ToolError('path must be a non-empty string');
    if (raw.includes('\0')) throw new ToolError('path is not valid');
    const { cwd } = this.ctx;
    const abs = path.resolve(cwd, raw);
    if (isWin) {
      const { root } = path.parse(abs);
      // Looking at a network path already signs in to its server, so it is refused unseen.
      if (root.startsWith('\\\\') && root.toLowerCase() !== path.parse(cwd).root.toLowerCase()) throw new ToolError('network and device paths are not allowed');
      const rest = abs.slice(root.length);
      // `x::$DATA` and `x.` name the file `x`, past the rules on it.
      if (rest.includes(':') || rest.split('\\').some((s) => /[. ]$/.test(s))) throw new ToolError('path is not a plain file name');
    }
    const tail: string[] = [];
    let real = '';
    for (let at = abs; ; at = path.dirname(at)) {
      try { real = path.join(await realpath(at), ...tail); break; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at) throw err;
        if (await lstat(at).then(() => true, () => false)) throw new ToolError(`${raw} goes through a broken link`);
        tail.unshift(path.basename(at));
      }
    }
    const rel = slashes(path.relative(cwd, real)) || '.';
    const guarded = rel.split('/').some((s) => ['.git', '.claude'].includes(s.toLowerCase()));
    return { abs, real, rel, outside: !isInside(cwd, real), guarded };
  }

  private execute(tool: ToolName, args: ToolArgs, place: Located | undefined, signal: AbortSignal): Promise<ToolOutcome> {
    const ok = async (p: Promise<string>): Promise<ToolOutcome> => ({ content: await p, isError: false });
    switch (tool) {
      case 'Read': return ok(this.read(place!, args));
      case 'Edit': return ok(this.edit(place!, args));
      case 'Write': return ok(this.write(place!, args));
      case 'Glob': return ok(this.glob(args, signal));
      case 'Grep': return ok(this.grep(place!, args, signal));
      case 'Bash': return this.bash(args, signal);
    }
  }

  private async load(place: Located): Promise<string> {
    const info = await stat(place.real);
    if (!info.isFile()) throw new ToolError(`${place.rel} is not a file`);
    if (info.size > READ_FILE_LIMIT) throw new ToolError(`${place.rel} is too large (${info.size} bytes)`);
    const bytes = await readFile(place.real);
    try {
      if (bytes.subarray(0, 8192).includes(0)) throw new Error();
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch { throw new ToolError(`${place.rel} is not a UTF-8 text file`); }
  }

  private async read(place: Located, args: ToolArgs): Promise<string> {
    const start = whole(args, 'start_line');
    const end = whole(args, 'end_line');
    const content = await this.load(place);
    if (content === '') return '[empty file]';
    const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const from = start ?? 1;
    if (from > lines.length) throw new ToolError(`start_line ${from} is past the end; the file has ${lines.length} lines`);
    if (end !== undefined && end < from) throw new ToolError('end_line is before start_line');
    // Only a range with both ends is read in full.
    const wanted = Math.min(lines.length, end ?? lines.length);
    let to = start !== undefined && end !== undefined ? wanted : Math.min(wanted, from + READ_LINES - 1);
    let out = lines.slice(from - 1, to).join('\n');
    if (Buffer.byteLength(out) > READ_BYTES) {
      let bytes = 0;
      let count = 0;
      while (from - 1 + count < to && (bytes += Buffer.byteLength(lines[from - 1 + count]) + 1) <= READ_BYTES) count++;
      if (count === 0) return `${lines[from - 1].slice(0, READ_BYTES / 4)}\n[truncated: line ${from} of ${lines.length} is too long to show]`;
      to = from - 1 + count;
      out = lines.slice(from - 1, to).join('\n');
    }
    return to < wanted
      ? `${out}\n[truncated: lines ${from}-${to} of ${lines.length}; pass start_line/end_line to read more]` : out;
  }

  private async edited(place: Located, args: ToolArgs): Promise<string> {
    const from = text(args, 'old_string');
    const to = text(args, 'new_string');
    if (from === '') throw new ToolError('old_string is empty; use Write to create a file');
    // Read shows every line end as a plain one, so the text is looked for in that form.
    const plain = (s: string) => s.replace(/\r\n/g, '\n');
    if (plain(from) === plain(to)) throw new ToolError('old_string and new_string are the same');
    const content = await this.load(place);
    const seen = plain(content);
    const wanted = plain(from);
    const at = seen.indexOf(wanted);
    if (at < 0) throw new ToolError(`old_string is not in ${place.rel}; Read the file and copy the text exactly`);
    if (seen.indexOf(wanted, at + 1) >= 0) throw new ToolError(`old_string occurs more than once in ${place.rel}; include more of the lines around it`);
    /** The place in the file of a place in `seen`: one further for each CRLF before it. */
    const inFile = (pos: number) => {
      for (let cr = content.indexOf('\r\n'); cr >= 0 && cr < pos; cr = content.indexOf('\r\n', cr + 2)) pos++;
      return pos;
    };
    const start = inFile(at);
    const stop = inFile(at + wanted.length);
    // Lines end like those they replace. Further ones end like the first from the match on, or else like the
    // others in the file; only in a file of one line do they keep their own.
    const ends = content.slice(start, stop).match(/\r?\n/g) ?? [];
    const end = (/\r?\n/.exec(content.slice(start)) ?? /\r?\n/.exec(content))?.[0];
    let line = 0;
    const replacement = to.replace(/\r?\n/g, (own) => ends[line++] ?? end ?? own);
    return content.slice(0, start) + replacement + content.slice(stop);
  }

  private async edit(place: Located, args: ToolArgs): Promise<string> {
    await writeFile(place.real, await this.edited(place, args));
    return `Edited ${place.rel}`;
  }

  private async write(place: Located, args: ToolArgs): Promise<string> {
    const content = text(args, 'content');
    await mkdir(path.dirname(place.real), { recursive: true });
    await writeFile(place.real, content);
    return `Wrote ${Buffer.byteLength(content)} bytes to ${place.rel}`;
  }

  /** The files under `root`, in a fixed order, without links and what may not be read. */
  private async *walk(root: string, tool: ToolName, signal: AbortSignal, notes: string[]): AsyncGenerator<string> {
    const pending = [root];
    let seen = 0;
    let unreadable = 0;
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      if (signal.aborted) throw new ToolError('interrupted by the user');
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => { unreadable++; return []; });
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      const dirs: string[] = [];
      for (const e of entries) {
        if (++seen > MAX_WALK) { notes.push(`[stopped after ${MAX_WALK} files; search a smaller directory]`); return; }
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!SKIPPED_DIRS.has(e.name)) dirs.push(p); }
        else if (e.isFile() && !this.ctx.deny.path(tool, p)) yield p;
      }
      pending.push(...dirs.reverse());
    }
    if (unreadable) notes.push(`[${unreadable} directories could not be read]`);
  }

  private async glob(args: ToolArgs, signal: AbortSignal): Promise<string> {
    const { cwd } = this.ctx;
    let pattern = slashes(text(args, 'pattern')).replace(/^(?:\.\/)+/, '');
    if (!pattern) throw new ToolError('pattern is empty');
    if (path.isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || pattern.split('/').includes('..')) {
      throw new ToolError('pattern must stay inside the working directory');
    }
    if (!pattern.includes('/')) pattern = `**/${pattern}`;
    let re: RegExp;
    try { re = new RegExp(`^${globSource(pattern)}$`, foldCase ? 'i' : ''); } catch { throw new ToolError('pattern is not valid'); }
    const found = new Matches(MAX_MATCHES);
    const notes: string[] = [];
    for await (const file of this.walk(cwd, 'Glob', signal, notes)) {
      const rel = slashes(path.relative(cwd, file));
      if (re.test(rel) && !found.add(rel)) break;
    }
    return found.text(notes);
  }

  private async grep(place: Located, args: ToolArgs, signal: AbortSignal): Promise<string> {
    const { cwd } = this.ctx;
    const max = Math.min(whole(args, 'max_results') ?? MAX_MATCHES, MAX_MATCHES);
    const raw = text(args, 'pattern');
    const source = raw.replace(/^\(\?i\)/, '');
    const flags = source === raw ? '' : 'i';
    try { new RegExp(source, flags); } catch (err) { throw new ToolError(errorText(err)); }
    // One process serves every chat, so a pattern that backtracks forever must be stoppable.
    const context = vm.createContext({ source, flags, max: max + 1, text: '' });
    const search = new vm.Script(`(() => {
      const re = new RegExp(source, flags), out = [], lines = text.split('\\n');
      for (let i = 0; i < lines.length && out.length < max; i++) if (re.test(lines[i])) out.push(i);
      return out;
    })()`);
    const found = new Matches(max);
    const notes: string[] = [];
    let large = 0;
    const deadline = Date.now() + GREP_TOTAL_MS;
    const single = (await stat(place.real)).isFile();
    const files = single ? [place.real] : this.walk(place.real, 'Grep', signal, notes);
    search: for await (const file of files) {
      if (signal.aborted) throw new ToolError('interrupted by the user');
      if (Date.now() > deadline) { notes.push('[stopped after 30 s; search a smaller directory]'); break; }
      let content: string;
      try {
        if ((await stat(file)).size > GREP_FILE_LIMIT) { large++; continue; }
        const bytes = await readFile(file);
        if (bytes.subarray(0, 8192).includes(0)) continue;
        content = bytes.toString('utf8').replace(/\r\n/g, '\n');
      } catch { continue; }
      context.text = content;
      let hits: number[];
      try { hits = search.runInContext(context, { timeout: 1000 }); } catch (err) {
        throw new ToolError((err as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'the pattern is too slow; use a simpler one' : errorText(err));
      }
      if (!hits.length) continue;
      const lines = content.split('\n');
      const name = isInside(cwd, file) ? slashes(path.relative(cwd, file)) : slashes(file);
      for (const i of hits) {
        const line = lines[i].length > GREP_LINE_CHARS ? lines[i].slice(0, GREP_LINE_CHARS) + '…' : lines[i];
        if (!found.add(`${name}:${i + 1}:${line}`)) break search;
      }
    }
    if (large) notes.push(`[${large} files over 2 MB were not searched]`);
    return found.text(notes);
  }

  private bash(args: ToolArgs, signal: AbortSignal): Promise<ToolOutcome> {
    const { cwd, env, shell, spawnFn } = this.ctx;
    const limit = Math.min(whole(args, 'timeout_ms') ?? BASH_TIMEOUT_MS, BASH_MAX_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const child = spawnFn(shell.file, shell.args(text(args, 'command')), {
        cwd, env, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: shell.verbatim,
      });
      let out = '';
      let dropped = 0;
      let ended: string | undefined;
      let grace: NodeJS.Timeout | undefined;
      for (const stream of [child.stdout!, child.stderr!]) {
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
          out += chunk;
          if (out.length > 512 * 1024) {
            const cut = out.length - 256 * 1024;
            dropped += out.slice(0, cut).split('\n').length - 1;
            out = out.slice(cut);
          }
        });
      }
      const stop = (why: string) => { ended ??= why; killTree(child); };
      const onAbort = () => stop('interrupted by the user');
      const timer = setTimeout(() => stop(`timed out after ${limit} ms`), limit);
      const cleanup = () => { clearTimeout(timer); clearTimeout(grace); signal.removeEventListener('abort', onAbort); };
      const finish = (code: number | null, killed: NodeJS.Signals | null) => {
        cleanup();
        child.stdout!.destroy();
        child.stderr!.destroy();
        const status = ended ?? (code === 0 ? undefined : `exit code ${code ?? killed}`);
        const body = out ? tailOutput(out, dropped) : '[no output]';
        resolve({ content: status ? `${body}\n[${status}]` : body, isError: status !== undefined });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      child.on('error', (err) => { cleanup(); reject(err); });
      child.on('close', finish);
      // Something left running in the background keeps the pipes open; the command itself is done.
      child.on('exit', (code, killed) => { grace = setTimeout(() => finish(code, killed), 1000); });
    });
  }
}
