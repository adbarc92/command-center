import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { query, Options, PermissionResult, SDKUserMessage, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { buildChildEnv, type AgentChannel } from './adapter.js';
import { InputQueue } from './input-queue.js';
import { LEAN_OPTIONS, skippedDenyRules } from './lean.js';
import { QUERY_METHODS } from './protocol.js';
import type { Delivery, HostEvent, OpenCommand, PermissionMode, QueryMethod } from './protocol.js';

type Emit = (e: HostEvent) => void;

/** One open chat: one SDK `query()`, its input queue and its pending permission requests. */
export class Channel implements AgentChannel {
  private input = new InputQueue();
  private q: any;
  private pending = new Map<string, (r: PermissionResult) => void>();
  private closedEmitted = false;
  private requestedClose = false;
  /** Counts `setMode` calls: only the latest one's answer is the mode. */
  private modeAsks = 0;
  /** Turns ended and sessions begun whose checkpoints are not saved yet, and the tools that wait for them. */
  private unsaved = 0;
  private held: Array<() => void> = [];
  /** The session the chat is on. None until a new chat's is named, which is no change of session. */
  private session: string | null;

  constructor(
    private cmd: OpenCommand,
    private emit: Emit,
    private queryFn: typeof query,
    private spawnFn: typeof nodeSpawn = nodeSpawn,
  ) {
    this.session = cmd.resume ? cmd.sessionId : null;
  }

  get id(): string { return this.cmd.channelId; }

  start(): void {
    const c = this.cmd;
    const env = buildChildEnv(process.env, c.env, c.removeEnv);
    const options: Record<string, unknown> = {
      cwd: c.cwd,
      permissionMode: c.permissionMode,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      pathToClaudeCodeExecutable: c.claudePath,
      env,
      canUseTool: (toolName: string, input: Record<string, unknown>, o: any) => this.canUseTool(toolName, input, o),
      spawnClaudeCodeProcess: (o: SpawnOptions) => this.spawnForSdk(o),
    };
    if (c.model) options.model = c.model;
    if (c.checkpoints) {
      options.hooks = { PreToolUse: [{ hooks: [() => this.untilCheckpointed()] }] } satisfies Options['hooks'];
    }
    const settings: Exclude<Options['settings'], string | undefined> = {};
    if (c.disableRemoteControl) settings.disableRemoteControl = true;
    if (c.leanContext) {
      Object.assign(options, LEAN_OPTIONS);
      const deny = skippedDenyRules(c.cwd, env, (message) => this.emit({ type: 'error', channelId: this.id, message }));
      if (deny.length > 0) settings.permissions = { deny };
    }
    if (Object.keys(settings).length > 0) options.settings = settings;
    if (c.resume) options.resume = c.sessionId;
    else options.sessionId = c.sessionId;
    this.q = this.queryFn({ prompt: this.input, options } as any);
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.q) {
        if (this.cmd.checkpoints && (message?.type === 'result' || this.changesSession(message))) this.unsaved += 1;
        this.emit({ type: 'sdk', channelId: this.id, message });
      }
      this.emitClosed(this.requestedClose ? 'requested' : 'ended');
    } catch (err) {
      if (this.requestedClose) this.emitClosed('requested');
      else this.emitClosed('error', err instanceof Error ? err.message : String(err));
    }
  }

  /** Whether the chat goes on in another session from here, as after `/clear`. */
  private changesSession(message: any): boolean {
    if (message?.type !== 'system' || message.subtype !== 'init' || typeof message.session_id !== 'string') return false;
    const before = this.session;
    this.session = message.session_id;
    return before !== null && before !== this.session;
  }

  private emitClosed(reason: 'requested' | 'ended' | 'error', error?: string): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit(error === undefined
      ? { type: 'closed', channelId: this.id, reason }
      : { type: 'closed', channelId: this.id, reason, error });
  }

  checkpointed(): void {
    if (this.unsaved > 0) this.unsaved -= 1;
    if (this.unsaved === 0) for (const go of this.held.splice(0)) go();
  }

  /**
   * Runs before every tool. Claude Code keeps the messages waiting for the end of the turn itself, and
   * starts the next turn at once, so the prompt cannot be held back. What changes files can: no tool
   * runs while a checkpoint is being saved. Returns no say in whether the tool is allowed.
   */
  private async untilCheckpointed(): Promise<Record<string, never>> {
    if (this.unsaved > 0) await new Promise<void>((go) => this.held.push(go));
    return {};
  }

  /** Wraps the spawn the SDK would do, so each `claude` child's pid can be reported. */
  spawnForSdk(o: SpawnOptions): SpawnedProcess {
    const child = this.spawnFn(o.command, o.args, {
      cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal,
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    } as any) as any;
    child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
    if (typeof child.pid === 'number') this.emit({ type: 'pid', channelId: this.id, pid: child.pid });
    return child as SpawnedProcess;
  }

  private canUseTool(toolName: string, input: Record<string, unknown>, o: any): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      const requestId = randomUUID();
      this.pending.set(requestId, resolve);
      o.signal?.addEventListener('abort', () => {
        if (this.pending.delete(requestId)) this.emit({ type: 'withdrawn', channelId: this.id, requestId });
      }, { once: true });
      if (toolName === 'AskUserQuestion') {
        this.emit({ type: 'question', channelId: this.id, requestId, toolUseId: o.toolUseID,
          questions: (input as any).questions ?? [] });
        return;
      }
      const ev: HostEvent = { type: 'permission', channelId: this.id, requestId, toolName, input, toolUseId: o.toolUseID };
      if (o.title !== undefined) ev.title = o.title;
      if (o.decisionReason !== undefined) ev.reason = o.decisionReason;
      if (o.blockedPath !== undefined) ev.blockedPath = o.blockedPath;
      if (o.suggestions !== undefined) ev.suggestions = o.suggestions;
      if (o.suppressAlwaysAllowRule !== undefined) ev.suppressAlwaysAllowRule = o.suppressAlwaysAllowRule;
      if (o.defaultToNo !== undefined) ev.defaultToNo = o.defaultToNo;
      this.emit(ev);
    });
  }

  /** Resolves a pending request. Returns false when it is unknown (already answered or withdrawn). */
  answer(requestId: string, result: PermissionResult): boolean {
    const r = this.pending.get(requestId);
    if (!r) return false;
    this.pending.delete(requestId);
    r(result);
    return true;
  }

  /**
   * Typed by the operator, so it carries the human origin (the SDK asks a host wrapping keyboard
   * input to say so). A steer is read after the current step; a queued one after the turn.
   */
  send(uuid: string, text: string, delivery: Delivery = 'steer'): void {
    const msg = {
      type: 'user', uuid: uuid as SDKUserMessage['uuid'], parent_tool_use_id: null,
      message: { role: 'user', content: text },
      priority: delivery === 'queue' ? 'later' : 'next',
      origin: { kind: 'human' },
    } as SDKUserMessage;
    this.input.push(msg);
  }

  async cancel(uuid: string): Promise<void> {
    const fn = (this.q as any)?.cancelAsyncMessage;
    if (typeof fn !== 'function') return;
    try {
      // The SDK answers with a boolean. `false` can also mean cancelled later or with its batch: the
      // `cancelled` lifecycle frame says so then.
      const res = await fn.call(this.q, uuid);
      if (res === true || res?.cancelled === true) {
        this.emit({ type: 'stillQueued', channelId: this.id, uuids: [uuid] });
      }
    } catch (err) {
      this.emit({
        type: 'error',
        channelId: this.id,
        message: `cancel failed: ${err instanceof Error ? err.message : err}`,
      });
    }
  }

  async interrupt(): Promise<void> {
    try {
      const res = await this.q.interrupt({ cancelQueued: true });
      this.emit({ type: 'stillQueued', channelId: this.id, uuids: res?.cancelled ?? [] });
    } catch (err) {
      this.emit({ type: 'error', channelId: this.id, message: `interrupt failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const ask = ++this.modeAsks;
    try {
      const resolved: unknown = (await this.q.setPermissionMode(mode))?.mode;
      // The app already shows the mode it asked for. Another one is told as the CLI tells of a change.
      if (ask === this.modeAsks && typeof resolved === 'string' && resolved !== mode) {
        this.emit({ type: 'sdk', channelId: this.id,
          message: { type: 'system', subtype: 'status', status: null, permissionMode: resolved } });
      }
    } catch (err) {
      this.emit({ type: 'error', channelId: this.id, message: `setMode failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  async setModel(model: string): Promise<void> {
    try { await this.q.setModel(model); } catch (err) {
      this.emit({ type: 'error', channelId: this.id, message: `setModel failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  async runQuery(callId: string, method: string, args: unknown[]): Promise<void> {
    const base = { type: 'queryResult' as const, channelId: this.id, callId };
    if (!QUERY_METHODS.includes(method as QueryMethod)) {
      this.emit({ ...base, ok: false, error: `unknown query method: ${method}` });
      return;
    }
    try {
      const value = await this.q[method](...args);
      this.emit({ ...base, ok: true, value });
    } catch (err) {
      this.emit({ ...base, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  async close(): Promise<void> {
    this.requestedClose = true;
    this.input.close();
    for (const [requestId, resolve] of this.pending) {
      resolve({ behavior: 'deny', message: 'Session closed' } as PermissionResult);
      this.emit({ type: 'withdrawn', channelId: this.id, requestId });
    }
    this.pending.clear();
    try { this.q?.close?.(); } catch { /* already closed */ }
    this.emitClosed('requested');
  }
}
