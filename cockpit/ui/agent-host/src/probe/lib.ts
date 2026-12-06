import { query, type SDKMessage, type SDKUserMessage, type Options, type Query } from '@anthropic-ai/claude-agent-sdk';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClaude } from '../claude-path.js';
export const SCRATCH_ROOT = path.join(os.tmpdir(), 'vantage-chat-probe');
export const SCRATCH_ROOT = 'C:/Users/barclay/AppData/Local/Temp/claude/s/338252137522/scratchpad/chat-probe';
export const SAMPLES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../samples');
export const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/** How Claude Code encodes a cwd into a projects/ folder name. */
export function encodeCwd(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}
export function transcriptPath(cwd: string, sessionId: string): string {
  return path.join(PROJECTS_DIR, encodeCwd(cwd), `${sessionId}.jsonl`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function scratchFolder(name: string): Promise<string> {
  const dir = path.join(SCRATCH_ROOT, `${name}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  await writeFile(path.join(dir, 'README.md'), '# probe scratch\n');
  return dir;
}

export class Recorder {
  readonly t0 = Date.now();
  readonly lines: string[] = [];
  constructor(readonly file: string) {}
  rec(dir: 'out' | 'in', msg: unknown) {
    this.lines.push(JSON.stringify({ t: Date.now() - this.t0, dir, msg }));
  }
  async save() {
    await mkdir(SAMPLES_DIR, { recursive: true });
    await writeFile(path.join(SAMPLES_DIR, `${this.file}.ndjson`), this.lines.join('\n') + '\n');
  }
  now() {
    return Date.now() - this.t0;
  }
}

/** A pushable async iterable for streaming input. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private q: SDKUserMessage[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private done = false;
  push(m: SDKUserMessage) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: m, done: false });
    } else this.q.push(m);
  }
  end() {
    this.done = true;
    this.waiter?.({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.q.length) return Promise.resolve({ value: this.q.shift()!, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((res) => (this.waiter = res));
      },
    };
  }
}

export function userMsg(text: string, sessionId: string, uuid: string = randomUUID(), extra: Partial<SDKUserMessage> = {}): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid,
    ...extra,
  } as SDKUserMessage;
}

export interface Session {
  q: Query;
  inbox: Inbox;
  rec: Recorder;
  sessionId: string;
  cwd: string;
  messages: SDKMessage[];
  pids: number[];
  /** Resolves when `pred` matches a message (already seen or future). */
  waitFor(pred: (m: any) => boolean, timeoutMs?: number): Promise<any>;
  send(text: string, uuid?: string, extra?: Partial<SDKUserMessage>): string;
  pump: Promise<void>;
  stderr: string[];
  close(): void;
}

export interface OpenOpts {
  cwd: string;
  rec: Recorder;
  sessionId?: string;
  resume?: string;
  permissionMode?: Options['permissionMode'];
  canUseTool?: Options['canUseTool'];
  extra?: Partial<Options>;
  /** Do not send an initial message; just open with streaming input. */
}

export async function openSession(o: OpenOpts): Promise<Session> {
  const claude = await resolveClaude();
  const inbox = new Inbox();
  const sessionId = o.sessionId ?? (o.resume ? o.resume : randomUUID());
  const messages: SDKMessage[] = [];
  const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
  const stderr: string[] = [];
  const options: Options = {
    cwd: o.cwd,
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    includePartialMessages: true,
    pathToClaudeCodeExecutable: claude,
    env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
    permissionMode: o.permissionMode ?? 'default',
    stderr: (d) => stderr.push(d),
    ...(o.resume ? { resume: o.resume } : { sessionId }),
    ...(o.canUseTool
      ? {
          canUseTool: async (name, input, opts) => {
            o.rec.rec('out', { __canUseTool: { toolName: name, input, ...stripSignal(opts) } });
            const r = await o.canUseTool!(name, input, opts);
            o.rec.rec('in', { __canUseToolAnswer: r });
            return r;
          },
        }
      : {}),
    ...o.extra,
  } as Options;
  const q = query({ prompt: inbox, options });
  const pump = (async () => {
    try {
      for await (const m of q) {
        messages.push(m);
        o.rec.rec('out', m);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(m)) {
            waiters[i].res(m);
            waiters.splice(i, 1);
          }
        }
      }
    } catch (e) {
      o.rec.rec('out', { __error: String(e) });
    }
  })();
  const s: Session = {
    q,
    inbox,
    rec: o.rec,
    sessionId,
    cwd: o.cwd,
    messages,
    pids: [],
    stderr,
    pump,
    waitFor(pred, timeoutMs = 120_000) {
      const seen = messages.find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('waitFor timeout')), timeoutMs);
        waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
      });
    },
    send(text, uuid = randomUUID(), extra = {}) {
      const m = userMsg(text, sessionId, uuid, extra);
      o.rec.rec('in', m);
      inbox.push(m);
      return uuid;
    },
    close() {
      inbox.end();
      try {
        q.close();
      } catch {}
    },
  };
  return s;
}

function stripSignal(opts: any) {
  const { signal, ...rest } = opts ?? {};
  return rest;
}

/** Runs `fn`, then closes the session and waits for its pump, also when `fn` throws. */
export async function closing<T>(s: Pick<Session, 'close' | 'pump'>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    s.close();
    await s.pump;
  }
}

export const isResult = (m: any) => m.type === 'result';

/** Read a session JSONL as parsed entries. */
export async function readTranscript(cwd: string, sessionId: string): Promise<any[]> {
  const { readFile } = await import('node:fs/promises');
  const txt = await readFile(transcriptPath(cwd, sessionId), 'utf8');
  return txt.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export interface CaseResult {
  answer: string;
  details?: unknown;
}
export type CaseFn = (ctx: { rec: Recorder }) => Promise<CaseResult>;
export { appendFile };
