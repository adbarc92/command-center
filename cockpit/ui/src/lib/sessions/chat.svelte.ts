// One chat tab's side of a channel: what has arrived on `chat://event` since it attached, and the
// messages sent from here. The rest of the conversation is the transcript's; `merge` joins the two.

import { SvelteMap } from 'svelte/reactivity';
import type { SessionsApi } from './api';
import type {
  AdapterKind,
  ChatEnvelope,
  ChatEvent,
  ChatStatus,
  ChatUsage,
  Delivery,
  KeyedEntry,
  PendingRequest,
  PermissionMode,
  PermissionResult,
  QueryMethod,
  UnreadMessage,
} from './chat-types';
import { taskAgents } from './talk';
import { GAP } from './turns';
import type { TranscriptEntry } from './types';

export const STOPPED_WAITING_TEXT = 'The turn stopped while waiting for your answer. Send a message to continue.';
/** How long a card answered elsewhere stays, saying so. */
export const STALE_SHOWN_MS = 3000;
/** What the converter ends a text with that it cut short (sessions.rs). */
const CUT_MARKER = '\n[… truncated]';
/** The model Claude Code names on a line it wrote itself, such as an API error notice (sessions.rs). */
const SYNTHETIC_MODEL = '<synthetic>';
/** How often the session is asked about a model's window before it is left unsaid. */
export const WINDOW_ASKS = 2;

export interface ChatFailure {
  text: string;
  subtype: string;
}

/** What the main agent does now. `starting`: it was sent something and has not said it read it. */
export type TurnPhase = 'starting' | 'reading' | 'thinking' | 'tool';

export interface LiveTurn {
  phase: TurnPhase;
  /** The tool that runs, by name, in the phase `tool`. */
  tool: string | null;
  /** Null for a turn that was under way when this page attached: when it began is not known. */
  startedMs: number | null;
}

export class ChatChannel {
  /** Entries from the stream, and those sent from here, in the order they came. */
  live = $state.raw<KeyedEntry[]>([]);
  /** Text still arriving, by `${messageId}:${blockIndex}`. */
  readonly partials = new SvelteMap<string, string>();
  pending = $state<PendingRequest[]>([]);
  /** What each subagent said last, by the call that started it. */
  readonly subagents = new SvelteMap<string, string>();
  status = $state<ChatStatus>('idle');
  mode = $state<PermissionMode>('auto');
  /** What the SDK says it is doing, such as `compacting`. */
  sdk = $state<string | null>(null);
  usage = $state<ChatUsage | null>(null);
  failure = $state<ChatFailure | null>(null);
  tasks = $state<unknown[]>([]);
  /** Texts of sent messages that will not run, for the composer to take back. */
  requeued = $state<string[]>([]);
  /**
   * Sent from here while the agent worked, and not read yet, in send order. They are kept out of
   * the conversation, below it, until the agent reads them.
   */
  unread = $state<UnreadMessage[]>([]);
  sessionId = $state('');
  /** Which wire adapter runs this channel (`claude` or `acp`). */
  adapter = $state<AdapterKind>('claude');
  /** Most recently selected or reported model id. */
  selectedModel = $state<string | null>(null);
  /** Its process has gone (idle, ended, crashed) since the last send; the next one resumes it. */
  closed = $state(false);
  /** The turn under way, as far as the events tell. It goes on while a card waits. */
  turn = $state.raw<LiveTurn | null>(null);
  /** How long the first token took, of this turn or of the last one until this one has its own. */
  ttftMs = $state<number | null>(null);

  readonly channelId: string;
  readonly #api: SessionsApi;
  /** O(1) index of `this.live` by non-empty `entry.key`. */
  readonly #liveIndex = new Map<string, number>();
  /** When this ACP channel became live, so disk polling suppresses duplicate live turns. */
  #liveSinceMs: number | null = null;
  /** The texts sent from here, by uuid, until they are read. */
  readonly #sent = new Map<string, string>();
  /** How many turns had ended when each unread message was sent. */
  readonly #sentAtTurn = new Map<string, number>();
  /** Turns ended since attaching. */
  #turnsEnded = 0;
  /** No turn is under way: what comes next begins one. False for one joined midway. */
  #atRest = true;
  /** The turn began here and has said nothing yet. */
  #awaitsToken = false;
  #lastText: string | null = null;
  /** The context window the session reports for a model. */
  #window: { model: string; max: number } | null = null;
  /** The model whose window is being asked, and how many asks have been made, the model's changes included. */
  #asking: string | null = null;
  #asks = 0;
  /** Asks about a model's window that got no window back, since the model or the process last changed. */
  readonly #unanswered = new Map<string, number>();
  #unlisten: (() => void) | null = null;
  /** Events at or below this number are in the snapshot already. */
  #floor = 0;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    api: SessionsApi,
    sessionId: string,
    channelId: string,
    opts?: { adapter?: AdapterKind; model?: string | null },
  ) {
    this.#api = api;
    this.sessionId = sessionId;
    this.channelId = channelId;
    if (opts?.adapter) this.adapter = opts.adapter;
    if (opts?.model) this.selectedModel = opts.model;
    if (this.adapter === 'acp') this.#liveSinceMs = Date.now();
  }

  /** Timestamp when an ACP channel became live; null for Claude (which deduplicates by shared UUID). */
  get liveSinceMs(): number | null {
    return this.#liveSinceMs;
  }

  /** Active model for display in the picker (optimistic choice or last reported usage). */
  get activeModel(): string | null {
    return this.selectedModel ?? this.usage?.model ?? null;
  }

  /** Number of currently in-flight subagent tasks from `tasks` or unmatched Agent/Task tool calls. */
  get activeSubagents(): number {
    if (this.closed) return 0;
    const fromTasks = taskAgents(this.tasks, this.subagents);
    let active = 0;
    const knownToolUseIds = new Set<string>();
    for (const agent of fromTasks) {
      if (agent.toolUseId) knownToolUseIds.add(agent.toolUseId);
      if (agent.finished === false) active++;
    }
    const answered = new Set<string>();
    for (const entry of this.live) {
      for (const block of entry.blocks) {
        if (block.kind === 'tool_result' && block.toolUseId) answered.add(block.toolUseId);
      }
    }
    const seenLiveCalls = new Set<string>();
    for (let i = this.live.length - 1; i >= 0; i--) {
      const entry = this.live[i];
      if (entry.role === 'user' && entry.userKind === 'interruption') break;
      if (entry.role !== 'assistant') continue;
      for (const block of entry.blocks) {
        if (block.kind !== 'tool_use') continue;
        if (block.tool !== 'agent' && block.name !== 'Agent' && block.name !== 'Task') continue;
        if (block.id) {
          if (answered.has(block.id) || knownToolUseIds.has(block.id) || seenLiveCalls.has(block.id)) continue;
          seenLiveCalls.add(block.id);
        }
        active++;
      }
    }
    return active;
  }

  /** Listen, then take the channel's snapshot, then whatever came after it. */
  async attach(): Promise<void> {
    this.#stopListening();
    let early: ChatEnvelope[] | null = [];
    this.#unlisten = this.#api.onChatEvent((envelope) => {
      if (envelope.channelId !== this.channelId) return;
      if (early) early.push(envelope);
      else this.#take(envelope);
    });
    try {
      await this.#api.ready();
      const snapshot = await this.#api.chatAttach(this.channelId);
      this.#floor = snapshot.seq;
      this.sessionId = snapshot.sessionId;
      this.status = snapshot.status;
      if (snapshot.status === 'idle') this.#endTurn();
      else this.#atRest = false;
      this.mode = snapshot.mode;
      this.pending = snapshot.pending;
      if (snapshot.adapter) {
        this.adapter = snapshot.adapter;
        if (snapshot.adapter === 'acp' && this.#liveSinceMs === null) this.#liveSinceMs = Date.now();
      }
      if (snapshot.model) this.selectedModel = snapshot.model;
      for (const message of snapshot.unread ?? []) {
        this.#sent.set(message.uuid, message.text);
        if (!this.unread.some(({ uuid }) => uuid === message.uuid)) this.unread.push(message);
      }
      if (snapshot.requeued?.length) this.requeued.push(...snapshot.requeued);
    } catch (error) {
      this.#stopListening();
      throw error;
    }
    const buffered: ChatEnvelope[] = early;
    early = null;
    for (const envelope of buffered) this.#take(envelope);
  }

  /**
   * Send a message, showing it at once: in the conversation while the agent is idle, else among
   * the unread until the agent reads it. `delivery` says when it does: after its current step
   * (`steer`) or after the turn (`queue`). Rejects, and takes it back, if it could not be sent.
   */
  async send(text: string, delivery: Delivery = 'steer'): Promise<void> {
    const uuid = crypto.randomUUID();
    this.#sent.set(uuid, text);
    this.#lastText = text;
    this.failure = null;
    if (this.status === 'idle') {
      this.#appendLive(sentEntry(uuid, text, 'operator'));
      this.#beginTurn();
    } else {
      this.unread.push({ uuid, text, delivery });
      this.#sentAtTurn.set(uuid, this.#turnsEnded);
    }
    try {
      await this.#api.chatSend(this.channelId, uuid, text, delivery);
      this.closed = false;
    } catch (error) {
      this.#sent.delete(uuid);
      this.#unshow([uuid]);
      if (this.status === 'idle') this.#endTurn();
      throw error;
    }
  }

  /** Send the last text again. Nothing was sent from here: nothing happens. */
  async retry(): Promise<void> {
    if (this.#lastText !== null) await this.send(this.#lastText);
  }

  interrupt(): Promise<void> {
    return this.#api.chatInterrupt(this.channelId);
  }

  /** Cancels a steer/queued message before the agent reads it. */
  async cancel(uuid: string): Promise<void> {
    await this.#api.chatCancel?.(this.channelId, uuid);
  }

  async answer(requestId: string, result: PermissionResult): Promise<void> {
    if ((await this.#api.chatAnswer(this.channelId, requestId, result)) === 'ok') {
      this.#dropRequest(requestId);
      return;
    }
    const card = this.pending.find((request) => request.requestId === requestId);
    if (!card) return;
    card.answeredElsewhere = true;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#dropRequest(requestId);
    }, STALE_SHOWN_MS);
    this.#timers.add(timer);
  }

  setMode(mode: PermissionMode): Promise<void> {
    return this.#api.chatSetMode(this.channelId, mode);
  }

  async setModel(model: string): Promise<void> {
    // What the session says of its window from now on may be the next model's.
    this.#window = null;
    this.#askAnew();
    const previous = this.selectedModel;
    this.selectedModel = model;
    try {
      await this.#api.chatSetModel(this.channelId, model);
    } catch (error) {
      if (this.selectedModel === model) this.selectedModel = previous;
      throw error;
    }
  }

  query(method: QueryMethod, ...args: unknown[]): Promise<unknown> {
    return this.#api.chatQuery(this.channelId, method, args);
  }

  /** Stops listening and clears pending timers without closing the backend channel. */
  detach(): void {
    this.#stopListening();
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  async close(): Promise<void> {
    this.detach();
    await this.#api.chatClose(this.channelId);
  }

  /**
   * Prunes entries from `this.live` that are already covered by `transcript` (including merged
   * interrupted-queue batches). Skips trimming while `#liveSinceMs !== null` so ACP live turns
   * are never dropped while disk polling is suppressed.
   */
  trimSettled(transcript: readonly TranscriptEntry[]): void {
    if (this.#liveSinceMs !== null || this.live.length === 0 || transcript.length === 0) return;
    const { filed, from } = indexDisk(transcript);
    const batched = batchedKeys(
      transcript,
      this.live.filter((entry) => entry.pending),
    );
    const isBehind = ({ timestampMs }: TranscriptEntry) => from != null && timestampMs !== null && timestampMs < from;
    const keepTool = this.status !== 'idle' ? unansweredToolEntries(this.live, transcript) : null;
    const kept = this.live.filter((entry) => {
      if (keepTool?.has(entry)) return true;
      return !filed.has(entry.key) && !batched.has(entry.key) && !isBehind(entry);
    });
    if (kept.length !== this.live.length) this.#replaceLive(kept);
  }

  /** The transcript, then what it does not hold yet. The transcript's version of an entry wins. */
  merge(transcript: TranscriptEntry[]): TranscriptEntry[] {
    return mergeLive(transcript, this.live, { liveSinceMs: this.#liveSinceMs });
  }

  #stopListening(): void {
    this.#unlisten?.();
    this.#unlisten = null;
  }

  #take({ seq, event }: ChatEnvelope): void {
    if (seq > this.#floor) this.#apply(event);
  }

  #apply(event: ChatEvent): void {
    switch (event.type) {
      case 'message':
        if (event.messageId !== null) {
          for (const at of [...this.partials.keys()]) {
            if (at.startsWith(`${event.messageId}:`)) this.partials.delete(at);
          }
        }
        // A subagent's lines are not in the session's transcript, so they would never be replaced.
        if (event.parentToolUseId === null) {
          this.#showMany(event.entries);
          this.#followStep(event.entries);
        } else {
          for (const entry of event.entries) {
            const said = entry.role === 'assistant' ? textOf(entry) : '';
            if (said) this.subagents.set(event.parentToolUseId, said);
          }
        }
        break;
      case 'partial': {
        const at = `${event.messageId}:${event.blockIndex}`;
        this.partials.set(at, (this.partials.get(at) ?? '') + event.text);
        this.#firstToken(null);
        this.#setPhase('thinking');
        break;
      }
      case 'responding':
        this.#firstToken(event.ttftMs);
        this.#setPhase('thinking');
        break;
      case 'permission':
      case 'question':
        // An ACP agent can ask before it says anything, and the wait for the answer is not its own.
        // Claude says when it answers: a request before that is a background agent's.
        if (this.adapter === 'acp') this.#firstToken(null);
        this.#dropRequest(event.request.requestId);
        this.pending.push(event.request);
        break;
      case 'withdrawn':
        this.#dropRequest(event.requestId);
        if (event.why === 'helperRestarted') this.failure = { text: STOPPED_WAITING_TEXT, subtype: event.why };
        break;
      case 'status':
        this.status = event.status;
        this.mode = event.mode;
        this.sdk = event.sdk ?? null;
        // The turn is over: text with no final block will get none.
        if (event.status === 'idle') {
          this.partials.clear();
          this.#endTurn();
          break;
        }
        if (this.#atRest) this.#beginTurn();
        if (event.sdk === 'requesting' && this.turn?.phase === 'starting') this.#setPhase('reading');
        break;
      case 'usage': {
        this.#turnsEnded++;
        this.#endTurn();
        // A turn that asked no model, such as /clear or /compact, reports nothing used: how full the
        // context is goes unsaid until the next reply, rather than shown as empty.
        const used = event.contextUsed ? event.contextUsed : null;
        const model = event.model ?? this.usage?.model ?? null;
        if (model !== null) this.selectedModel = model;
        // An ask about another model is overtaken, even with none made in its place: its answer may be of either.
        if (this.#asking !== null && this.#asking !== model) {
          this.#asking = null;
          this.#asks++;
        }
        const window = this.#window?.model === model ? this.#window.max : null;
        // Only the window the session says it works in. The model's own (`event.contextMax`) can be
        // larger, and the session never fills it: until the session says, the window goes unsaid.
        this.usage = { model, contextUsed: used, contextMax: window };
        if (window === null && model !== null) void this.#askWindow(model);
        break;
      }
      case 'turnFailed':
        this.#turnsEnded++;
        this.#endTurn();
        this.failure = { text: event.text, subtype: event.subtype };
        break;
      case 'requeue':
        event.uuids.forEach((uuid, at) => {
          const text = this.#sent.get(uuid) ?? event.texts?.[at];
          if (text === undefined) return;
          this.#sent.delete(uuid);
          this.requeued.push(text);
        });
        this.#unshow(event.uuids);
        break;
      case 'delivery': {
        // Read: it takes its place in the conversation, inside the turn that read it, or as a
        // turn of its own when it waited for the end of one.
        if (event.state !== 'started' && event.state !== 'completed') break;
        if (event.state === 'started') {
          // A queued message begins the next turn, and the chat never went idle in between.
          if (this.#atRest && this.status !== 'idle') this.#beginTurn();
          // An ACP agent says no more than this before it answers.
          if (this.adapter === 'acp' && this.turn?.phase === 'starting') this.#setPhase('reading');
        }
        this.#sent.delete(event.uuid);
        const message = this.unread.find(({ uuid }) => uuid === event.uuid);
        if (!message) break;
        this.unread = this.unread.filter(({ uuid }) => uuid !== event.uuid);
        // A steer that the turn it was sent in ended before reading starts a turn, as a queued one does.
        const turnEnded = (this.#sentAtTurn.get(message.uuid) ?? this.#turnsEnded) < this.#turnsEnded;
        this.#sentAtTurn.delete(message.uuid);
        this.#appendLive(sentEntry(message.uuid, message.text, message.delivery === 'queue' || turnEnded ? 'operator' : 'queued'));
        break;
      }
      case 'task':
        this.tasks.push(event.task);
        break;
      case 'sessionChanged':
        this.sessionId = event.sessionId;
        break;
      case 'error':
        this.failure = { text: event.message, subtype: event.type };
        break;
      case 'closed':
        // The cards, the status and any unread messages have events of their own.
        this.closed = true;
        this.#endTurn();
        // The next send starts another process: what this one did not say, that one is asked.
        this.#askAnew();
        break;
    }
  }

  #beginTurn(): void {
    this.#atRest = false;
    this.#awaitsToken = true;
    this.turn = { phase: 'starting', tool: null, startedMs: Date.now() };
  }

  #endTurn(): void {
    this.#atRest = true;
    this.#awaitsToken = false;
    this.turn = null;
  }

  /** Text arrives many times a second: nothing is written unless it changes. */
  #setPhase(phase: TurnPhase, tool: string | null = null): void {
    if (this.#atRest || (this.turn?.phase === phase && this.turn.tool === tool)) return;
    this.turn = { startedMs: this.turn?.startedMs ?? null, phase, tool };
  }

  /** The turn's first output: how long it took, as the CLI says, else since the turn began. */
  #firstToken(reported: number | null): void {
    if (!this.#awaitsToken || this.turn?.startedMs == null) return;
    this.#awaitsToken = false;
    this.ttftMs = reported ?? Math.max(0, Date.now() - this.turn.startedMs);
  }

  /** Where the main agent's newest lines leave the turn. */
  #followStep(entries: readonly KeyedEntry[]): void {
    const answers = entries.some(isModelOutput);
    if (!answers && !entries.some((entry) => entry.blocks.some((block) => block.kind === 'tool_result'))) return;
    if (answers) this.#firstToken(null);
    const tool = runningTool(this.live);
    if (tool !== null) this.#setPhase('tool', tool);
    // With every result in, the next request goes out, and the prompt is read again.
    else this.#setPhase(answers ? 'thinking' : 'reading');
  }

  /**
   * The window the session works in, as `/context` says it (`maxTokens`): less than the model's own
   * where the auto-compact window is lower, as it is by default for some models. Asked without the
   * per-category token counts, once per model, and once more after a turn if that got no window.
   * It is asked by the app, not the operator: a failure says nothing.
   */
  async #askWindow(model: string): Promise<void> {
    if (this.#asking === model || (this.#unanswered.get(model) ?? 0) >= WINDOW_ASKS) return;
    this.#asking = model;
    const asked = ++this.#asks;
    let answer: unknown = null;
    try {
      answer = await this.query('getContextUsage', { detail: 'summary' });
    } catch {
      // Counted below as an ask with no window.
    }
    // Another model was asked for, or chosen, since, or the process went: this answer may be of either.
    if (asked !== this.#asks) return;
    this.#asking = null;
    // The session has said since that it runs another model: the answer, or its lack, may be of that one.
    if (this.usage?.model !== model) return;
    const max = (answer as { maxTokens?: unknown } | null)?.maxTokens;
    if (typeof max !== 'number' || !Number.isSafeInteger(max) || max <= 0) {
      this.#unanswered.set(model, (this.#unanswered.get(model) ?? 0) + 1);
      return;
    }
    this.#window = { model, max };
    this.usage = { ...this.usage, contextMax: max };
  }

  /** Asks under way are dropped, and every model may be asked about again, `WINDOW_ASKS` times. */
  #askAnew(): void {
    this.#asking = null;
    this.#asks++;
    this.#unanswered.clear();
  }

  #appendLive(entry: KeyedEntry): void {
    const index = this.live.length;
    if (entry.key && !this.#liveIndex.has(entry.key)) this.#liveIndex.set(entry.key, index);
    this.live = [...this.live, entry];
  }

  #showMany(entries: readonly KeyedEntry[]): void {
    if (entries.length === 0) return;
    const next = this.live.slice();
    for (const entry of entries) {
      const at = entry.key ? (this.#liveIndex.get(entry.key) ?? -1) : -1;
      if (at < 0) {
        if (entry.key) this.#liveIndex.set(entry.key, next.length);
        next.push(entry);
      } else {
        next[at] = entry;
      }
    }
    this.live = next;
  }

  #replaceLive(next: KeyedEntry[]): void {
    this.#liveIndex.clear();
    for (let i = 0; i < next.length; i++) {
      const key = next[i].key;
      if (key && !this.#liveIndex.has(key)) this.#liveIndex.set(key, i);
    }
    this.live = next;
  }

  /** Remove messages sent from here. */
  #unshow(uuids: string[]): void {
    const drop = new Set(uuids);
    const kept = this.live.filter((entry) => !(entry.pending && drop.has(entry.key)));
    if (kept.length !== this.live.length) this.#replaceLive(kept);
    this.unread = this.unread.filter(({ uuid }) => !drop.has(uuid));
  }

  #dropRequest(requestId: string): void {
    this.pending = this.pending.filter((request) => request.requestId !== requestId);
  }
}

/** A line of the operator's, sent from here and drawn before the transcript has it. */
function sentEntry(uuid: string, text: string, userKind: 'operator' | 'queued'): KeyedEntry {
  return {
    uuid,
    key: uuid,
    pending: true,
    timestampMs: Date.now(),
    role: 'user',
    userKind,
    model: null,
    blocks: [{ kind: 'text', text }],
  };
}

/**
 * Whether a model said it. An error notice in place of an answer is the agent's line too, but its
 * program wrote it. The live stream does not always flag one (`apiError`): the model it names tells.
 */
function isModelOutput({ role, model, apiError }: TranscriptEntry): boolean {
  return role === 'assistant' && model !== SYNTHETIC_MODEL && apiError !== true;
}

/** The tool call the main agent is running, by name: the newest call of the current turn in `live` with no result yet. */
export function runningTool(live: readonly TranscriptEntry[]): string | null {
  const answered = new Set<string>();
  for (let at = live.length - 1; at >= 0; at--) {
    // What the operator said began this turn: calls before it are of turns that are over.
    if (live[at].role === 'user' && live[at].userKind === 'operator') break;
    const blocks = live[at].blocks;
    for (let b = blocks.length - 1; b >= 0; b--) {
      const block = blocks[b];
      if (block.kind === 'tool_result' && block.toolUseId) answered.add(block.toolUseId);
      if (block.kind === 'tool_use' && live[at].role === 'assistant') {
        if (!block.id || !answered.has(block.id)) return block.name;
      }
    }
  }
  return null;
}

interface DiskIndex {
  filed: ReadonlySet<string>;
  from: number | undefined;
}
const diskIndexCache = new WeakMap<readonly TranscriptEntry[], DiskIndex>();
const acpDiskCache = new WeakMap<readonly TranscriptEntry[], { cutoff: number; disk: readonly TranscriptEntry[] }>();
const EMPTY_LIVE: TranscriptEntry[] = [];

function indexDisk(disk: readonly TranscriptEntry[]): DiskIndex {
  let index = diskIndexCache.get(disk);
  if (!index) {
    const filed = new Set<string>();
    for (const entry of disk) {
      if (entry.key) filed.add(entry.key);
    }
    let from: number | undefined;
    for (let i = disk.lastIndexOf(GAP) + 1; i < disk.length; i++) {
      if (typeof disk[i].timestampMs === 'number') {
        from = disk[i].timestampMs as number;
        break;
      }
    }
    index = { filed, from };
    diskIndexCache.set(disk, index);
  }
  return index;
}

/** Entries in the current turn of `live` holding a tool call that has no result yet (so `runningTool` stays accurate). */
function unansweredToolEntries(live: readonly KeyedEntry[], transcript: readonly TranscriptEntry[]): Set<KeyedEntry> {
  const keep = new Set<KeyedEntry>();
  const answered = new Set<string>();
  const collectResults = (entry: TranscriptEntry) => {
    for (const block of entry.blocks) {
      if (block.kind === 'tool_result' && block.toolUseId) answered.add(block.toolUseId);
    }
  };
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i];
    if (entry === GAP) break;
    collectResults(entry);
    if (entry.role === 'user' && entry.userKind === 'operator') break;
  }
  for (let i = live.length - 1; i >= 0; i--) {
    const entry = live[i];
    if (entry.role === 'user' && entry.userKind === 'operator') break;
    collectResults(entry);
    if (entry.role !== 'assistant') continue;
    for (const block of entry.blocks) {
      if (block.kind === 'tool_use' && (!block.id || !answered.has(block.id))) {
        keep.add(entry);
        break;
      }
    }
  }
  return keep;
}

/** Splits `mergeLive` into the settled transcript portion and the unsaved live tail. */
export function mergeLiveParts(
  transcript: readonly TranscriptEntry[],
  live: readonly TranscriptEntry[],
  opts?: { liveSinceMs?: number | null },
): { settled: readonly TranscriptEntry[]; live: TranscriptEntry[] } {
  // ACP transcripts use sequential step indices rather than shared stream UUIDs; while live
  // entries are streaming on the channel, suppress disk entries written at or after attach time.
  const cutoff = opts?.liveSinceMs != null && live.length > 0 ? opts.liveSinceMs - 1000 : null;
  let disk: readonly TranscriptEntry[];
  if (cutoff === null) {
    disk = transcript;
  } else {
    const cached = acpDiskCache.get(transcript);
    if (cached && cached.cutoff === cutoff) {
      disk = cached.disk;
    } else {
      const filtered = transcript.filter((entry) => entry === GAP || entry.timestampMs === null || entry.timestampMs < cutoff);
      disk = filtered.length === transcript.length ? transcript : filtered;
      acpDiskCache.set(transcript, { cutoff, disk });
    }
  }
  if (live.length === 0) return { settled: disk, live: EMPTY_LIVE };
  const { filed, from } = indexDisk(disk);
  const batched = batchedKeys(
    disk,
    live.filter((entry) => (entry as KeyedEntry).pending),
  );
  // A read may hold only the end of the session. What is older than where it is unbroken from is
  // before what was read, or in a gap of it: it would come back at the end.
  const isBehind = ({ timestampMs }: TranscriptEntry) => from != null && timestampMs !== null && timestampMs < from;
  return {
    settled: disk,
    live: live.filter((entry) => !filed.has(entry.key ?? '') && !batched.has(entry.key!) && !isBehind(entry)),
  };
}

/** The transcript, then those of `live` that it does not hold and has not left behind. */
export function mergeLive(
  transcript: readonly TranscriptEntry[],
  live: readonly TranscriptEntry[],
  opts?: { liveSinceMs?: number | null },
): TranscriptEntry[] {
  const { settled, live: tail } = mergeLiveParts(transcript, live, opts);
  return [...settled, ...tail];
}

/** The text still arriving, as one entry of the agent's for each message of it. */
export function partialEntries(partials: ReadonlyMap<string, string>): TranscriptEntry[] {
  const messages = new Map<string, [number, string][]>();
  for (const [at, text] of partials) {
    const cut = at.lastIndexOf(':');
    const id = at.slice(0, cut);
    if (!messages.has(id)) messages.set(id, []);
    messages.get(id)!.push([Number(at.slice(cut + 1)), text]);
  }
  return [...messages].map(([id, parts]) => ({
    uuid: `partial:${id}`,
    timestampMs: null,
    role: 'assistant',
    model: null,
    blocks: parts.sort(([a], [b]) => a - b).map(([, text]) => ({ kind: 'text', text })),
  }));
}

function textOf(entry: TranscriptEntry): string {
  return entry.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : [])).join('\n');
}

/**
 * Messages queued behind an interrupted turn run as one: the transcript has a single line, keyed
 * by the last one's uuid, with their texts joined. The keys of the others in such a line, among
 * `own` (the messages sent from here, in order).
 */
function batchedKeys(transcript: readonly TranscriptEntry[], live: readonly TranscriptEntry[]): Set<string> {
  const own = live as readonly KeyedEntry[];
  const covered = new Set<string>();
  if (own.length < 2) return covered;
  const filed = new Map(transcript.map((entry) => [entry.key, entry]));
  own.forEach((last, end) => {
    const line = filed.get(last.key);
    if (!line) return;
    const whole = textOf(line);
    if (whole.endsWith(CUT_MARKER)) {
      // Only its beginning is there: that of the earliest message in it.
      const head = whole.slice(0, -CUT_MARKER.length);
      for (let start = end - 1; start >= 0; start--) {
        const joined = own.slice(start, end + 1).map(textOf).join('\n');
        if (!joined.startsWith(head)) continue;
        for (const entry of own.slice(start, end)) covered.add(entry.key);
        break;
      }
      return;
    }
    let joined = textOf(last);
    let start = end;
    while (start > 0) {
      const longer = `${textOf(own[start - 1])}\n${joined}`;
      if (whole !== longer && !whole.endsWith(`\n${longer}`)) break;
      joined = longer;
      start--;
    }
    if (joined === whole) for (const entry of own.slice(start, end)) covered.add(entry.key);
  });
  return covered;
}
