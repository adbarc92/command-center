import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { buildChildEnv, type AgentChannel } from './adapter.js';
import { QUERY_METHODS } from './protocol.js';
import type { Delivery, HostEvent, OpenCommand, PermissionMode, QueryMethod } from './protocol.js';

type Emit = (e: HostEvent) => void;

interface AcpModelInfo {
  modelId: string;
  name: string;
  description?: string;
}

interface AcpCommandInfo {
  name: string;
  description?: string;
}

interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

interface PendingPermission {
  rpcId: string | number;
  options: AcpPermissionOption[];
}

interface QueuedPrompt {
  uuid: string;
  text: string;
  delivery: Delivery;
}

/** Map Vantage permission modes to ACP mode IDs. */
export function toAcpMode(mode: PermissionMode): string {
  switch (mode) {
    case 'acceptEdits': return 'accept-edits';
    case 'auto': return 'auto';
    case 'plan': return 'plan';
    case 'default': return 'default';
  }
}

/** Map ACP mode IDs back to Vantage permission modes. */
export function fromAcpMode(modeId: string | undefined): PermissionMode {
  switch (modeId) {
    case 'accept-edits':
    case 'acceptEdits': return 'acceptEdits';
    case 'auto': return 'auto';
    case 'plan': return 'plan';
    default: return 'default';
  }
}

/**
 * One open ACP (Agent Client Protocol) chat channel: drives any ACP-compliant CLI
 * (such as Antigravity `agy acp --stdio`) over JSON-RPC 2.0 stdio and translates its
 * notifications/requests into Vantage's normalized HostEvent stream.
 */
export class AcpChannel implements AgentChannel {
  private child: ChildProcess | null = null;
  private rpcSeq = 0;
  private pendingRpc = new Map<number, PendingRpc>();
  private pendingPerm = new Map<string, PendingPermission>();
  private closedEmitted = false;
  private requestedClose = false;

  private acpSessionId: string | null = null;
  private availableModels: AcpModelInfo[] = [];
  private availableCommands: AcpCommandInfo[] = [];
  private currentModelId: string | null = null;
  private currentMode: PermissionMode;
  private contextUsed: number | null = null;
  private contextMax: number | null = null;

  private readyResolve!: () => void;
  private readyReject!: (err: Error) => void;
  private readyPromise: Promise<void>;
  private isReady = false;

  private queue: QueuedPrompt[] = [];
  private activePrompt: QueuedPrompt | null = null;
  /** The checkpoint of the turn that ended last, or of a new session, is not saved yet: the next prompt waits for it. */
  private unsaved = false;

  // Per-turn streaming accumulation so partials and finalized assistant blocks stay clean.
  private msgSeq = 0;
  private currentMsgId = '';
  private textBuf = '';
  private thinkingBuf = '';
  private seenTools = new Set<string>();
  private doneTools = new Set<string>();

  constructor(
    private cmd: OpenCommand,
    private emit: Emit,
    private spawnFn: typeof nodeSpawn = nodeSpawn,
  ) {
    this.currentMode = cmd.permissionMode;
    this.currentModelId = cmd.model ?? null;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Prevent unhandled rejection warnings if channel closes before anyone awaits readyPromise.
    this.readyPromise.catch(() => {});
  }

  get id(): string { return this.cmd.channelId; }

  start(): void {
    const c = this.cmd;
    const args = c.args && c.args.length > 0 ? c.args : ['acp', '--stdio'];
    const env = buildChildEnv(process.env, c.env, c.removeEnv);

    let child: ChildProcess;
    try {
      child = this.spawnFn(c.claudePath, args, {
        cwd: c.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.readyReject(new Error(msg));
      this.emitClosed('error', msg);
      return;
    }

    this.child = child;
    if (typeof child.pid === 'number') {
      this.emit({ type: 'pid', channelId: this.id, pid: child.pid });
    }
    child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
    child.on('error', (err) => {
      this.failAllPending(err);
      this.emitClosed(this.requestedClose ? 'requested' : 'error', err.message);
    });
    child.on('exit', (code, signal) => {
      const msg = code === 0 || this.requestedClose
        ? undefined
        : `ACP process exited (${code ?? signal ?? 'unknown'})`;
      this.failAllPending(new Error(msg ?? 'ACP process closed'));
      this.emitClosed(this.requestedClose ? 'requested' : (code === 0 ? 'ended' : 'error'), msg);
    });

    if (child.stdout) {
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (line) => this.handleLine(line));
    }

    void this.boot();
  }

  private async boot(): Promise<void> {
    try {
      await this.rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'vantage', version: '0.1.0' },
      });

      const sessionRes = await this.openSession();
      this.acpSessionId = typeof sessionRes?.sessionId === 'string'
        ? sessionRes.sessionId
        : this.cmd.sessionId;

      if (Array.isArray(sessionRes?.models?.availableModels)) {
        this.availableModels = sessionRes.models.availableModels.filter(
          (m: any): m is AcpModelInfo => typeof m?.modelId === 'string',
        );
      }
      if (typeof sessionRes?.models?.currentModelId === 'string') {
        this.currentModelId = sessionRes.models.currentModelId;
      }
      if (typeof sessionRes?.modes?.currentModeId === 'string') {
        this.currentMode = fromAcpMode(sessionRes.modes.currentModeId);
      }

      // Apply requested permission mode if different from ACP default.
      const wantedMode = toAcpMode(this.cmd.permissionMode);
      if (sessionRes?.modes?.currentModeId !== wantedMode) {
        try {
          await this.rpc('session/set_mode', { sessionId: this.acpSessionId, modeId: wantedMode });
          this.currentMode = this.cmd.permissionMode;
        } catch {
          // Best-effort: agent may not support every mode.
        }
      }

      // Apply requested model if explicitly specified.
      if (this.cmd.model && this.cmd.model !== this.currentModelId) {
        try {
          await this.rpc('session/set_model', { sessionId: this.acpSessionId, modelId: this.cmd.model });
          this.currentModelId = this.cmd.model;
        } catch (err) {
          this.emit({
            type: 'error',
            channelId: this.id,
            message: `Could not select model ${this.cmd.model}: ${err instanceof Error ? err.message : err}`,
          });
        }
      }

      // Resumed as another session, which starts from a checkpoint of its own.
      this.unsaved = this.cmd.checkpoints === true && this.cmd.resume && this.acpSessionId !== this.cmd.sessionId;
      this.isReady = true;
      this.emit({
        type: 'sdk',
        channelId: this.id,
        message: {
          type: 'system',
          subtype: 'init',
          session_id: this.acpSessionId,
          permissionMode: this.currentMode,
          model: this.currentModelId,
        },
      });
      this.readyResolve();
      this.drainQueue();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.readyReject(error);
      if (!this.requestedClose) {
        this.emitClosed('error', error.message);
      }
    }
  }

  private async openSession(): Promise<any> {
    const params = { cwd: this.cmd.cwd, mcpServers: [] as unknown[] };
    if (!this.cmd.resume) {
      return this.rpc('session/new', params);
    }
    try {
      return await this.rpc('session/resume', { sessionId: this.cmd.sessionId, ...params });
    } catch {
      return this.rpc('session/load', { sessionId: this.cmd.sessionId, ...params });
    }
  }

  private sendJson(payload: unknown): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('ACP process stdin is closed');
    }
    stdin.write(JSON.stringify(payload) + '\n');
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.rpcSeq;
      this.pendingRpc.set(id, { resolve, reject });
      try {
        this.sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.sendJson({ jsonrpc: '2.0', method, params });
    } catch {
      // Process already exited.
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // Response to our RPC request.
    if (msg.method === undefined && msg.id !== undefined) {
      const id = Number(msg.id);
      const pending = this.pendingRpc.get(id);
      if (!pending) return;
      this.pendingRpc.delete(id);
      if (msg.error) {
        const text = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        pending.reject(new Error(text));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Agent -> client notification.
    if (msg.method === 'session/update') {
      this.handleUpdate(msg.params?.update);
      return;
    }

    // Agent -> client interactive permission request.
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      this.handlePermissionRequest(msg.id, msg.params);
      return;
    }

    // Unknown agent->client request: reply cleanly with method-not-found so agent doesn't hang.
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      try {
        this.sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      } catch {
        // Ignore if closed.
      }
    }
  }

  private nextMsgId(): string {
    this.msgSeq += 1;
    return `acp-msg-${this.msgSeq}`;
  }

  private flushText(stopReason: string | null): void {
    const content: unknown[] = [];
    if (this.thinkingBuf) {
      content.push({ type: 'thinking', thinking: this.thinkingBuf });
    }
    if (this.textBuf) {
      content.push({ type: 'text', text: this.textBuf });
    }
    if (content.length === 0) return;

    const msgId = this.currentMsgId || this.nextMsgId();
    this.textBuf = '';
    this.thinkingBuf = '';
    this.currentMsgId = this.nextMsgId();

    this.emit({
      type: 'sdk',
      channelId: this.id,
      message: {
        type: 'assistant',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        parent_tool_use_id: null,
        message: {
          id: msgId,
          model: this.currentModelId,
          role: 'assistant',
          stop_reason: stopReason,
          content,
        },
      },
    });
  }

  private handleUpdate(update: any): void {
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;
    switch (kind) {
      case 'agent_message_chunk': {
        const text = extractChunkText(update);
        if (!text) return;
        if (!this.currentMsgId) this.currentMsgId = this.nextMsgId();
        this.textBuf += text;
        this.emit({
          type: 'sdk',
          channelId: this.id,
          message: {
            type: 'stream_event',
            api_message_id: this.currentMsgId,
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text },
            },
          },
        });
        break;
      }
      case 'agent_thought_chunk': {
        const text = extractChunkText(update);
        if (text) this.thinkingBuf += text;
        break;
      }
      case 'tool_call': {
        this.flushText('tool_use');
        this.emitToolUseOnce(update);
        break;
      }
      case 'tool_call_update': {
        this.emitToolUseOnce(update);
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const status = typeof update.status === 'string' ? update.status : '';
        if (callId && (status === 'completed' || status === 'failed' || status === 'error') && !this.doneTools.has(callId)) {
          this.doneTools.add(callId);
          const output = extractToolOutput(update);
          this.emit({
            type: 'sdk',
            channelId: this.id,
            message: {
              type: 'user',
              uuid: randomUUID(),
              timestamp: new Date().toISOString(),
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [{
                  type: 'tool_result',
                  tool_use_id: callId,
                  content: output,
                  is_error: status !== 'completed',
                }],
              },
            },
          });
        }
        break;
      }
      case 'usage_update': {
        if (typeof update.used === 'number') this.contextUsed = update.used;
        if (typeof update.size === 'number') this.contextMax = update.size;
        break;
      }
      case 'available_commands_update': {
        if (Array.isArray(update.availableCommands)) {
          this.availableCommands = update.availableCommands
            .filter((c: any) => typeof c?.name === 'string')
            .map((c: any) => ({ name: c.name, description: typeof c.description === 'string' ? c.description : '' }));
        }
        break;
      }
      case 'current_mode_update': {
        if (typeof update.currentModeId === 'string') {
          this.currentMode = fromAcpMode(update.currentModeId);
          this.emit({
            type: 'sdk',
            channelId: this.id,
            message: { type: 'system', subtype: 'status', status: null, permissionMode: this.currentMode },
          });
        }
        break;
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          const modeOpt = update.configOptions.find((o: any) => o?.id === 'mode' || o?.category === 'mode');
          if (typeof modeOpt?.currentValue === 'string') {
            this.currentMode = fromAcpMode(modeOpt.currentValue);
          }
          const modelOpt = update.configOptions.find((o: any) => o?.id === 'model' || o?.category === 'model');
          const thoughtOpt = update.configOptions.find((o: any) => o?.id === 'thought_level' || o?.category === 'thought_level');
          if (typeof modelOpt?.currentValue === 'string') {
            const combined = typeof thoughtOpt?.currentValue === 'string'
              ? `${modelOpt.currentValue}-${thoughtOpt.currentValue}`
              : modelOpt.currentValue;
            const exact = this.availableModels.find((m) => m.modelId === combined || m.modelId === modelOpt.currentValue);
            this.currentModelId = exact?.modelId ?? combined;
          }
        }
        break;
      }
    }
  }

  private emitToolUseOnce(update: any): void {
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!callId || this.seenTools.has(callId)) return;
    this.seenTools.add(callId);
    const name = typeof update.name === 'string' && update.name
      ? update.name
      : (typeof update.kind === 'string' && update.kind ? update.kind : 'tool');
    const rawInput = update.args ?? update.rawInput ?? {};
    const input = rawInput && typeof rawInput === 'object' ? rawInput : { value: rawInput };
    this.emit({
      type: 'sdk',
      channelId: this.id,
      message: {
        type: 'assistant',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        parent_tool_use_id: null,
        message: {
          id: this.nextMsgId(),
          model: this.currentModelId,
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: callId, name, input }],
        },
      },
    });
  }

  private handlePermissionRequest(rpcId: string | number, params: any): void {
    const requestId = randomUUID();
    const options: AcpPermissionOption[] = Array.isArray(params?.options) ? params.options : [];
    this.pendingPerm.set(requestId, { rpcId, options });

    const tc = params?.toolCall ?? {};
    const toolName = typeof tc.name === 'string' && tc.name
      ? tc.name
      : (typeof tc.kind === 'string' && tc.kind ? tc.kind : 'tool');
    const toolUseId = typeof tc.toolCallId === 'string' ? tc.toolCallId : requestId;
    const input = tc.args ?? tc.rawInput ?? {};
    const title = typeof tc.title === 'string' && tc.title ? tc.title : undefined;
    const hasAlways = options.some((o) => o.kind === 'allow_always');

    const ev: HostEvent = {
      type: 'permission',
      channelId: this.id,
      requestId,
      toolName,
      input,
      toolUseId,
      suppressAlwaysAllowRule: !hasAlways,
    };
    if (title !== undefined) ev.title = title;
    this.emit(ev);
  }

  answer(requestId: string, result: PermissionResult): boolean {
    const pending = this.pendingPerm.get(requestId);
    if (!pending) return false;
    this.pendingPerm.delete(requestId);

    const opts = pending.options;
    let outcome: Record<string, unknown>;
    if (result.behavior === 'allow') {
      const wantsAlways = Array.isArray((result as any).updatedPermissions) && (result as any).updatedPermissions.length > 0;
      const picked = (wantsAlways ? opts.find((o) => o.kind === 'allow_always') : undefined)
        ?? opts.find((o) => o.kind === 'allow_once')
        ?? opts.find((o) => o.kind?.startsWith('allow') || o.optionId.toLowerCase().includes('allow'))
        ?? opts[0];
      outcome = picked
        ? { outcome: 'selected', optionId: picked.optionId }
        : { outcome: 'cancelled' };
    } else {
      const picked = opts.find((o) => o.kind === 'reject_once')
        ?? opts.find((o) => o.kind?.startsWith('reject') || o.optionId.toLowerCase().includes('deny'));
      outcome = picked
        ? { outcome: 'selected', optionId: picked.optionId }
        : { outcome: 'cancelled' };
    }

    try {
      this.sendJson({ jsonrpc: '2.0', id: pending.rpcId, result: { outcome } });
    } catch {
      // Already exited.
    }
    return true;
  }

  send(uuid: string, text: string, delivery: Delivery = 'steer'): void {
    const item: QueuedPrompt = { uuid, text, delivery };
    this.queue.push(item);
    if (this.activePrompt || this.unsaved || !this.isReady) {
      this.emit({
        type: 'sdk',
        channelId: this.id,
        message: { type: 'command_lifecycle', command_uuid: uuid, state: 'queued' },
      });
    }
    this.drainQueue();
  }

  checkpointed(): void {
    this.unsaved = false;
    this.drainQueue();
  }

  private drainQueue(): void {
    if (!this.isReady || this.activePrompt || this.unsaved || this.queue.length === 0 || this.closedEmitted) return;
    const item = this.queue.shift()!;
    this.activePrompt = item;
    void this.runPrompt(item);
  }

  /** Every turn ends here, however it went: the app saves its checkpoint when it is told the result. */
  private endTurn(result: Record<string, unknown>): void {
    this.unsaved = this.cmd.checkpoints === true;
    this.emit({ type: 'sdk', channelId: this.id, message: { type: 'result', ...result } });
  }

  private async runPrompt(item: QueuedPrompt): Promise<void> {
    this.currentMsgId = this.nextMsgId();
    this.textBuf = '';
    this.thinkingBuf = '';
    this.seenTools.clear();
    this.doneTools.clear();

    this.emit({
      type: 'sdk',
      channelId: this.id,
      message: { type: 'command_lifecycle', command_uuid: item.uuid, state: 'started' },
    });

    try {
      const res = await this.rpc('session/prompt', {
        sessionId: this.acpSessionId!,
        prompt: [{ type: 'text', text: item.text }],
      });
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn';
      if (stopReason === 'cancelled') {
        this.flushText(null);
        this.emit({
          type: 'sdk',
          channelId: this.id,
          message: { type: 'command_lifecycle', command_uuid: item.uuid, state: 'completed' },
        });
        this.endTurn({
          subtype: 'error_during_execution',
          terminal_reason: 'aborted_tools',
          is_error: true,
          user_message_uuids: [item.uuid],
        });
      } else {
        this.flushText(stopReason);
        this.emit({
          type: 'sdk',
          channelId: this.id,
          message: { type: 'command_lifecycle', command_uuid: item.uuid, state: 'completed' },
        });
        const usage = res?.usage ?? {};
        const inputTokens = typeof usage.inputTokens === 'number' ? usage.inputTokens : (this.contextUsed ?? 0);
        const outputTokens = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
        const cacheRead = typeof usage.cachedReadTokens === 'number' ? usage.cachedReadTokens : 0;
        const cacheWrite = typeof usage.cachedWriteTokens === 'number' ? usage.cachedWriteTokens : 0;
        if (typeof usage.totalTokens === 'number' && this.contextUsed === null) {
          this.contextUsed = usage.totalTokens;
        }
        const modelUsage: Record<string, unknown> = {};
        if (this.currentModelId) {
          modelUsage[this.currentModelId] = { contextWindow: this.contextMax ?? 1048576 };
        }
        this.endTurn({
          subtype: 'success',
          is_error: false,
          user_message_uuids: [item.uuid],
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheWrite,
          },
          modelUsage,
        });
      }
    } catch (err) {
      this.flushText(null);
      if (!this.requestedClose) {
        this.endTurn({
          subtype: 'error_during_execution',
          is_error: true,
          result: err instanceof Error ? err.message : String(err),
          user_message_uuids: [item.uuid],
        });
      }
    } finally {
      this.activePrompt = null;
      this.drainQueue();
    }
  }

  async cancel(uuid: string): Promise<void> {
    const idx = this.queue.findIndex((q) => q.uuid === uuid);
    if (idx < 0) return;
    this.queue.splice(idx, 1);
    this.emit({
      type: 'sdk',
      channelId: this.id,
      message: { type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled' },
    });
    this.emit({ type: 'stillQueued', channelId: this.id, uuids: [uuid] });
  }

  async interrupt(): Promise<void> {
    const cancelled = this.queue.splice(0).map((q) => q.uuid);
    for (const uuid of cancelled) {
      this.emit({
        type: 'sdk',
        channelId: this.id,
        message: { type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled' },
      });
    }
    this.emit({ type: 'stillQueued', channelId: this.id, uuids: cancelled });

    // Cancel any waiting permission requests cleanly before sending session/cancel.
    for (const [requestId, pending] of this.pendingPerm) {
      try {
        this.sendJson({ jsonrpc: '2.0', id: pending.rpcId, result: { outcome: { outcome: 'cancelled' } } });
      } catch {
        // Ignore.
      }
      this.emit({ type: 'withdrawn', channelId: this.id, requestId });
    }
    this.pendingPerm.clear();

    if (this.acpSessionId) {
      this.notify('session/cancel', { sessionId: this.acpSessionId });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.currentMode = mode;
    try {
      await this.readyPromise;
      await this.rpc('session/set_mode', { sessionId: this.acpSessionId!, modeId: toAcpMode(mode) });
    } catch (err) {
      this.emit({ type: 'error', channelId: this.id, message: `setMode failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  async setModel(model: string): Promise<void> {
    this.currentModelId = model;
    try {
      await this.readyPromise;
      await this.rpc('session/set_model', { sessionId: this.acpSessionId!, modelId: model });
    } catch (err) {
      this.emit({ type: 'error', channelId: this.id, message: `setModel failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  async runQuery(callId: string, method: string, _args: unknown[]): Promise<void> {
    const base = { type: 'queryResult' as const, channelId: this.id, callId };
    if (!QUERY_METHODS.includes(method as QueryMethod)) {
      this.emit({ ...base, ok: false, error: `unknown query method: ${method}` });
      return;
    }
    try {
      await this.readyPromise;
      let value: unknown;
      switch (method as QueryMethod) {
        case 'supportedModels':
          value = this.availableModels.map((m) => ({
            value: m.modelId,
            resolvedModel: m.modelId,
            displayName: m.name,
            description: m.description ?? '',
          }));
          break;
        case 'supportedCommands': {
          const seen = new Set<string>();
          const builtins = [
            { name: 'model', description: 'Change the model for this session', builtin: true },
            { name: 'context', description: 'Show context window usage', builtin: true },
          ];
          const all: unknown[] = [];
          for (const c of [...builtins, ...this.availableCommands]) {
            if (seen.has(c.name)) continue;
            seen.add(c.name);
            all.push(c);
          }
          value = all;
          break;
        }
        case 'getContextUsage':
          value = {
            totalTokens: this.contextUsed ?? 0,
            maxTokens: this.contextMax ?? 1048576,
            model: this.currentModelId,
            categories: [],
          };
          break;
        case 'mcpServerStatus':
        case 'supportedAgents':
          value = [];
          break;
        case 'reconnectMcpServer':
        case 'toggleMcpServer':
          this.emit({ ...base, ok: false, error: `${method} is not supported by this ACP agent.` });
          return;
      }
      this.emit({ ...base, ok: true, value });
    } catch (err) {
      this.emit({ ...base, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  async close(): Promise<void> {
    this.requestedClose = true;
    for (const [requestId, pending] of this.pendingPerm) {
      try {
        this.sendJson({ jsonrpc: '2.0', id: pending.rpcId, result: { outcome: { outcome: 'cancelled' } } });
      } catch {
        // Ignore.
      }
      this.emit({ type: 'withdrawn', channelId: this.id, requestId });
    }
    this.pendingPerm.clear();

    if (this.acpSessionId && this.isReady) {
      try {
        await Promise.race([
          this.rpc('session/close', { sessionId: this.acpSessionId }),
          new Promise((r) => setTimeout(r, 500)),
        ]);
      } catch {
        // Best-effort.
      }
    }
    this.failAllPending(new Error('Session closed'));
    try { this.child?.stdin?.end(); } catch {}
    try { this.child?.kill(); } catch {}
    this.emitClosed('requested');
  }

  private failAllPending(err: Error): void {
    for (const [requestId] of this.pendingPerm) {
      this.emit({ type: 'withdrawn', channelId: this.id, requestId });
    }
    this.pendingPerm.clear();
    for (const pending of this.pendingRpc.values()) {
      pending.reject(err);
    }
    this.pendingRpc.clear();
  }

  private emitClosed(reason: 'requested' | 'ended' | 'error', error?: string): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit(error === undefined
      ? { type: 'closed', channelId: this.id, reason }
      : { type: 'closed', channelId: this.id, reason, error });
  }
}

function extractChunkText(update: any): string {
  if (typeof update?.content?.text === 'string') return update.content.text;
  if (typeof update?.text === 'string') return update.text;
  return '';
}

function extractToolOutput(update: any): string {
  if (Array.isArray(update?.content)) {
    const parts: string[] = [];
    for (const item of update.content) {
      if (typeof item?.content?.text === 'string') parts.push(item.content.text);
      else if (typeof item?.text === 'string') parts.push(item.text);
      else if (item?.type === 'diff' && typeof item?.path === 'string') parts.push(`Edited ${item.path}`);
    }
    if (parts.length > 0) return parts.join('\n');
  }
  if (typeof update?.rawOutput?.output === 'string') return update.rawOutput.output;
  if (typeof update?.rawOutput === 'string') return update.rawOutput;
  if (update?.rawOutput !== undefined) {
    try { return JSON.stringify(update.rawOutput); } catch {}
  }
  return '';
}
