// PLAN USAGE (C7b): one reading of the Claude plan's rate-limit windows, asked of the `claude` CLI
// through the Agent SDK's experimental usage call. This file is the only place that call is made and
// the only place its answer is read: `adaptUsage` checks the shape and passes on the few fields the
// panel shows, or says the reading is unavailable. A shape it does not know is never guessed at.
//
// The query that carries the call sends no prompt, so no model is asked anything. It loads no
// settings from disk (so no hooks and no plugins), no MCP servers and no tools, and saves no session.
// Nothing here reads a token or a credential file: the CLI uses its own login.

import { spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { query, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { buildChildEnv } from './adapter.js';
import { InputQueue } from './input-queue.js';

/** The experimental SDK call. Its name will change when it is made stable. */
export const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';

/** How long the CLI is given to answer. */
export const USAGE_TIMEOUT_MS = 45_000;
/** How long a closed query's `claude` is given to exit before the helper does. */
const EXIT_GRACE_MS = 2_000;
/** A utilization is a percentage; allow for one over the limit, and nothing wilder. */
const MAX_PERCENT = 200;
/** A precise figure further than this from the whole one is not the same figure. */
const PRECISE_TOLERANCE = 1;
const LABEL_MAX_CHARS = 40;
const ERROR_MAX_CHARS = 200;

export type PlanWindowKind = 'fiveHour' | 'sevenDay' | 'sevenDayOpus' | 'sevenDaySonnet' | 'model';

export interface PlanWindow {
  kind: PlanWindowKind;
  /** The server's name for a per-model window; null for the others. */
  label: string | null;
  /** Percent of the window used, 0 to 100 (over 100 when past the limit). Thresholds use this. */
  utilization: number;
  /** The same to one decimal, for the label, when the CLI gives it. */
  utilizationPrecise: number | null;
  /** When the window resets, in Unix milliseconds. */
  resetsAtMs: number | null;
}

/** The one line the helper prints in `--usage` mode. */
export type PlanUsageLine =
  | { type: 'planUsage'; ok: true; available: false }
  | { type: 'planUsage'; ok: true; available: true; windows: PlanWindow[] }
  | { type: 'planUsage'; ok: false; error: string };

export interface UsageRequest {
  claudePath: string;
  /** A folder of the app's own: the query runs there, and nowhere the operator works. */
  cwd: string;
  timeoutMs?: number;
}

const FIXED_WINDOWS: readonly (readonly [string, PlanWindowKind])[] = [
  ['five_hour', 'fiveHour'],
  ['seven_day', 'sevenDay'],
  ['seven_day_opus', 'sevenDayOpus'],
  ['seven_day_sonnet', 'sevenDaySonnet'],
];
const KNOWN_KEYS = [...FIXED_WINDOWS.map(([key]) => key), 'model_scoped'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const unavailable = (error: string): PlanUsageLine => ({ type: 'planUsage', ok: false, error: oneLine(error) });

// Control characters (C0, DEL and C1: what Rust's `char::is_control` refuses) and halves of a
// surrogate pair on their own (which JSON would carry as an escape that Rust refuses).
const NOT_TEXT = /[\u0000-\u001f\u007f-\u009f]+|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** On one line, without control characters, and no longer than `max` characters (not half of one). */
function oneLine(text: string, max: number = ERROR_MAX_CHARS): string {
  return Array.from(text.replace(NOT_TEXT, ' ').trim()).slice(0, max).join('').trim();
}

/** An ISO 8601 date and time with its zone, which is what `resets_at` holds. Nothing looser. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Whether the date an ISO time begins with is on the calendar. `Date.parse` rolls one that is not
 * over into the next month (30 February reads as 2 March). It is checked as written, not in UTC,
 * where the zone's offset may rightly put the time on another day.
 */
function isCalendarDate(iso: string): boolean {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A percentage, allowing for one over the limit. */
const isPercent = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_PERCENT;

type Figures = Pick<PlanWindow, 'utilization' | 'utilizationPrecise' | 'resetsAtMs'>;

/** One window's figures; null when it has no usage to show; a string saying what is wrong with it. */
function figuresOf(raw: unknown): Figures | null | string {
  if (!isObject(raw)) return 'is not an object';
  const used = raw.utilization;
  if (used === null) return null;
  if (!isPercent(used)) return 'utilization is not a percentage';
  const precise = raw.utilization_precise;
  let utilizationPrecise: number | null = null;
  if (precise !== undefined && precise !== null) {
    if (!isPercent(precise)) return 'utilization_precise is not a percentage';
    if (Math.abs(precise - used) > PRECISE_TOLERANCE) return 'utilization_precise disagrees with utilization';
    utilizationPrecise = precise;
  }
  const resets = raw.resets_at;
  let resetsAtMs: number | null = null;
  if (resets !== null) {
    // `Date.parse` alone reads "1" and "2030" as dates, and a time with no zone as a local one.
    if (typeof resets !== 'string' || !ISO_TIME.test(resets) || !isCalendarDate(resets)) return 'resets_at is not a time';
    resetsAtMs = Date.parse(resets);
    if (!Number.isFinite(resetsAtMs) || resetsAtMs < 0) return 'resets_at is not a time';
  }
  return { utilization: used, utilizationPrecise, resetsAtMs };
}

/**
 * The shape check. What the SDK's usage call answered goes in; the windows the panel shows come
 * out, or `ok: false` with what did not fit. Fields this does not name are never passed on.
 */
export function adaptUsage(raw: unknown): PlanUsageLine {
  const odd = (what: string) => unavailable(`The usage answer has a shape this version does not know (${what}).`);
  if (!isObject(raw)) return odd('not an object');
  const available = raw.rate_limits_available;
  if (typeof available !== 'boolean') return odd('rate_limits_available');
  if (!available) return { type: 'planUsage', ok: true, available: false };
  const limits = raw.rate_limits;
  if (!isObject(limits)) return odd('rate_limits');
  // Renamed windows would otherwise read as "nothing used".
  if (!KNOWN_KEYS.some((key) => key in limits)) return odd('no known window');

  const windows: PlanWindow[] = [];
  for (const [key, kind] of FIXED_WINDOWS) {
    const value = limits[key];
    if (value === undefined || value === null) continue;
    const figures = figuresOf(value);
    if (typeof figures === 'string') return odd(`${key} ${figures}`);
    if (figures) windows.push({ kind, label: null, ...figures });
  }
  const scoped = limits.model_scoped;
  if (scoped !== undefined) {
    if (!Array.isArray(scoped)) return odd('model_scoped');
    for (const row of scoped) {
      const name = isObject(row) && typeof row.display_name === 'string' ? oneLine(row.display_name, LABEL_MAX_CHARS) : '';
      if (!name) return odd('model_scoped display_name');
      const figures = figuresOf(row);
      if (typeof figures === 'string') return odd(`model_scoped ${figures}`);
      if (figures) windows.push({ kind: 'model', label: name, ...figures });
    }
  }
  return { type: 'planUsage', ok: true, available: true, windows };
}

/** The options of the query that carries the call: nothing of the operator's is loaded or saved. */
export function usageOptions(req: UsageRequest, spawn: (o: SpawnOptions) => SpawnedProcess): Record<string, unknown> {
  return {
    cwd: req.cwd,
    pathToClaudeCodeExecutable: req.claudePath,
    // No user, project or local settings: no hooks, no plugins, no CLAUDE.md.
    settingSources: [],
    persistSession: false,
    strictMcpConfig: true,
    mcpServers: {},
    plugins: [],
    tools: [],
    env: buildChildEnv(process.env, {}),
    canUseTool: async () => ({ behavior: 'deny', message: 'The plan usage query runs no tools.' }),
    spawnClaudeCodeProcess: spawn,
  };
}

/**
 * Opens an idle query (no prompt is ever sent), asks it for the plan's usage once, and closes it.
 * Never throws: whatever goes wrong is an `ok: false` line.
 */
export async function readPlanUsage(
  req: UsageRequest,
  queryFn: typeof query,
  spawnFn: typeof nodeSpawn = nodeSpawn,
): Promise<PlanUsageLine> {
  const input = new InputQueue();
  let exited: Promise<void> = Promise.resolve();
  const spawn = (o: SpawnOptions): SpawnedProcess => {
    const child = spawnFn(o.command, o.args, {
      cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal,
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    } as any) as any;
    // Read and dropped: a full pipe would block the CLI, and what it says is not kept.
    child.stderr?.resume?.();
    // A program that could not be started never exits: it fails ('error'), and that is the end of it.
    if (typeof child.once === 'function') {
      exited = new Promise((resolve) => { for (const gone of ['exit', 'error', 'close']) child.once(gone, () => resolve()); });
    }
    return child as SpawnedProcess;
  };

  let q: any;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  try {
    q = queryFn({ prompt: input, options: usageOptions(req, spawn) } as any);
    const call = q?.[USAGE_METHOD];
    if (typeof call !== 'function') return unavailable('This Claude Agent SDK has no usage call.');
    // Its messages are read so the stream never backs up; none is used. It ends only with the CLI.
    const ended = (async (): Promise<never> => {
      for await (const _ of q) { /* nothing */ }
      throw new Error('Claude Code stopped before it answered.');
    })();
    // Whichever loses the race still settles, after the query is closed: that is not an error.
    // Said now, before anything below can throw and leave it with nobody listening.
    ended.catch(() => undefined);
    const timeoutMs = req.timeoutMs ?? USAGE_TIMEOUT_MS;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Claude Code did not answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    });
    const answer: Promise<unknown> = Promise.resolve(call.call(q, { skipBehaviors: true }));
    answer.catch(() => undefined);
    const raw = await Promise.race([answer, late, ended]);
    return adaptUsage(raw);
  } catch (err) {
    return unavailable(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    input.close();
    try { q?.close?.(); } catch { /* already closed */ }
    await Promise.race([exited, new Promise((r) => { grace = setTimeout(r, EXIT_GRACE_MS); })]);
    clearTimeout(grace);
  }
}

function firstLine(stdin: Readable): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stdin });
    let done = false;
    const finish = (line: string | null) => {
      if (done) return;
      done = true;
      resolve(line);
      rl.close();
    };
    rl.once('line', (line) => finish(line));
    rl.once('close', () => finish(null));
  });
}

/**
 * `--usage` mode: one request line in (`{"type":"usage","claudePath":…,"cwd":…}`), one
 * `planUsage` line out, and done. Nothing is started before the request line arrives.
 */
export async function usageMain(
  stdin: Readable,
  stdout: Writable,
  queryFn: typeof query,
  spawnFn: typeof nodeSpawn = nodeSpawn,
): Promise<void> {
  const line = await firstLine(stdin);
  let out: PlanUsageLine;
  let req: any = null;
  try { req = JSON.parse(line ?? ''); } catch { /* answered below */ }
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
  if (!isObject(req) || req.type !== 'usage' || !text(req.claudePath) || !text(req.cwd)) {
    out = unavailable('The plan usage request was not understood.');
  } else {
    const timeoutMs = typeof req.timeoutMs === 'number' && req.timeoutMs > 0 ? req.timeoutMs : undefined;
    out = await readPlanUsage({ claudePath: req.claudePath, cwd: req.cwd, timeoutMs }, queryFn, spawnFn);
  }
  // Written through before this returns: the process exits right after.
  await new Promise<void>((resolve) => stdout.write(JSON.stringify(out) + '\n', () => resolve()));
}
