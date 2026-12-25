// Remote Control phone API client: pairing, passkey sign-in, memory-only token, WebSocket RPC,
// live session/chat event streaming, and passkey re-checks.
// Security invariant: the sign-in token lives ONLY in JS memory inside this instance — never in
// localStorage, sessionStorage, cookies, or a URL.

import type {
  CardClass,
  Delivery,
  ExternalApprovalBatchResult,
  ExternalApprovalDecisionKind,
  ExternalApprovalsSnapshot,
  PairedDevice,
  PermissionMode,
  PhoneCardChoice,
  RecheckAction,
  RemoteChannelSnapshot,
  RemoteChatEnvelope,
  SealedApprovalReceipt,
  SessionsPayload,
  SignedInInfo,
  TranscriptEntry,
} from './types';
import type {
  AiLaunchResult,
  ApprovalDecision,
  ApprovalReceipt,
  IntakeReceipt,
  IntakeSubmission,
  TaskBrainSnapshot,
  ConstellationSnapshot,
} from './tasks/types';
import { createPasskey, getPasskey } from './webauthn';

export interface RecheckProof {
  challenge: string;
  credential: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export interface RemoteClientCallbacks {
  onSessions?: (payload: SessionsPayload) => void;
  onChatEvent?: (envelope: RemoteChatEnvelope) => void;
  onDisconnected?: (reason: string, networkLoss: boolean) => void;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'omit',
    cache: 'no-store',
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export class RemoteClient {
  #token: string | null = null;
  #ws: WebSocket | null = null;
  #nextId = 1;
  #pending = new Map<number, PendingRpc>();
  #callbacks: RemoteClientCallbacks;
  lastSeenAt: number | null = null;

  constructor(callbacks: RemoteClientCallbacks = {}) {
    this.#callbacks = callbacks;
  }

  get connected(): boolean {
    return this.#ws !== null && this.#ws.readyState === WebSocket.OPEN;
  }

  // ── Pairing (at the desk) ────────────────────────────────────────────────────

  async pairBegin(code: string, name: string): Promise<{ pairing: string; comparison: string }> {
    return postJson('/api/pair/begin', { code, name });
  }

  async pairComplete(pairing: string): Promise<PairedDevice> {
    const { options } = await postJson<{ options: { publicKey: Record<string, unknown> } }>(
      '/api/pair/options',
      { pairing },
    );
    const credential = await createPasskey(options);
    const { device } = await postJson<{ device: PairedDevice }>('/api/pair/finish', {
      pairing,
      credential,
    });
    return device;
  }

  // ── Passkey sign-in & WebSocket ──────────────────────────────────────────────

  async signIn(): Promise<SignedInInfo> {
    const { challenge, options } = await postJson<{
      challenge: string;
      options: { publicKey: Record<string, unknown> };
    }>('/api/signin/begin', {});
    const credential = await getPasskey(options);
    const { token } = await postJson<{ token: string }>('/api/signin/finish', {
      challenge,
      credential,
    });
    this.#token = token;
    return this.#connect();
  }

  #connect(): Promise<SignedInInfo> {
    this.#closeSocket();
    const token = this.#token;
    if (!token) return Promise.reject(new Error('Not signed in'));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/ws`);
    this.#ws = ws;

    return new Promise<SignedInInfo>((resolve, reject) => {
      let settled = false;
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'signIn', token }));
      };
      ws.onmessage = (event) => {
        this.lastSeenAt = Date.now();
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (!settled && msg.type === 'signedIn') {
          settled = true;
          resolve({
            device: msg.device,
            certExpiresSoon: Boolean(msg.certExpiresSoon),
            certExpires: typeof msg.certExpires === 'number' ? msg.certExpires : null,
            vapidPublicKey: typeof msg.vapidPublicKey === 'string' ? msg.vapidPublicKey : null,
          });
          return;
        }
        if (msg.type === 'sessionsUpdated') {
          this.#callbacks.onSessions?.({ listSource: msg.listSource, items: msg.items });
          return;
        }
        if (msg.type === 'chatEvent') {
          this.#callbacks.onChatEvent?.(msg.envelope);
          return;
        }
        if (typeof msg.id === 'number') {
          const wait = this.#pending.get(msg.id);
          if (wait) {
            this.#pending.delete(msg.id);
            if (msg.type === 'error') wait.reject(new Error(msg.error ?? 'Refused'));
            else wait.resolve(msg);
          }
        }
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error('Vantage is not reachable'));
        }
      };
      ws.onclose = (ev) => {
        const reason = ev.reason || (ev.code === 4001 ? 'Signed out' : 'Disconnected');
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
        this.#failAll(reason);
        if (this.#ws === ws) this.#ws = null;
        if (ev.code === 4001 || ev.code === 4002 || ev.code === 1000) {
          this.#token = null;
        }
        this.#callbacks.onDisconnected?.(reason, ev.code === 1006);
      };
    });
  }

  #rpc<T = any>(payload: Record<string, unknown>): Promise<T> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Vantage is not reachable'));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ ...payload, id }));
    });
  }

  #failAll(reason: string): void {
    for (const wait of this.#pending.values()) wait.reject(new Error(reason));
    this.#pending.clear();
  }

  #closeSocket(): void {
    if (this.#ws) {
      try {
        this.#ws.close(1000);
      } catch {
        // ignore
      }
      this.#ws = null;
    }
    this.#failAll('Disconnected');
  }

  // ── Authenticated actions ────────────────────────────────────────────────────

  async sessionsList(): Promise<SessionsPayload> {
    const res = await this.#rpc<{ listSource: 'webview' | 'host'; items: SessionsPayload['items'] }>({
      type: 'sessionsList',
    });
    return { listSource: res.listSource, items: res.items };
  }

  async chatSubscribe(
    channelId: string,
    opts?: { storeKey?: string; source?: string; maxEntries?: number },
  ): Promise<{
    chat: RemoteChannelSnapshot;
    keyed: boolean;
    entries: TranscriptEntry[];
    hasMore: boolean;
  }> {
    return this.#rpc({
      type: 'chatSubscribe',
      channelId,
      storeKey: opts?.storeKey,
      source: opts?.source,
      maxEntries: opts?.maxEntries,
    });
  }

  async chatUnsubscribe(): Promise<void> {
    await this.#rpc({ type: 'chatUnsubscribe' });
  }

  async chatHistory(
    channelId: string,
    maxEntries: number,
    opts?: { storeKey?: string; source?: string },
  ): Promise<{ entries: TranscriptEntry[]; hasMore: boolean }> {
    return this.#rpc({
      type: 'chatHistory',
      channelId,
      maxEntries,
      storeKey: opts?.storeKey,
      source: opts?.source,
    });
  }

  async recheck(action: RecheckAction): Promise<RecheckProof> {
    const res = await this.#rpc<{
      challenge: string;
      options: { publicKey: Record<string, unknown> };
    }>({ type: 'recheckBegin', action });
    const credential = await getPasskey(res.options);
    return { challenge: res.challenge, credential };
  }

  async chatSend(
    channelId: string,
    text: string,
    delivery: Delivery,
    recheck?: RecheckProof,
  ): Promise<{ uuid: string }> {
    return this.#rpc({ type: 'chatSend', channelId, text, delivery, recheck });
  }

  async chatCancel(channelId: string, uuid: string): Promise<void> {
    await this.#rpc({ type: 'chatCancel', channelId, uuid });
  }

  async chatInterrupt(channelId: string): Promise<void> {
    await this.#rpc({ type: 'chatInterrupt', channelId });
  }

  async chatSetMode(channelId: string, mode: PermissionMode): Promise<void> {
    await this.#rpc({ type: 'chatSetMode', channelId, mode });
  }

  async chatAnswer(
    channelId: string,
    requestId: string,
    cardClass: CardClass,
    answer: PhoneCardChoice,
    recheck?: RecheckProof,
  ): Promise<'ok' | 'stale'> {
    const res = await this.#rpc<{ outcome: 'ok' | 'stale' }>({
      type: 'chatAnswer',
      channelId,
      requestId,
      cardClass,
      answer,
      recheck,
    });
    return res.outcome;
  }

  async spawnDecline(channelId: string, requestId: string): Promise<void> {
    await this.#rpc({ type: 'spawnAnswer', channelId, requestId, ok: false });
  }

  async sessionEnd(target: { hostKind: 'chat'; channelId: string } | { hostKind: 'pty'; ptyId: string }): Promise<void> {
    await this.#rpc({ type: 'sessionEnd', ...target });
  }

  async devicesList(): Promise<{
    thisDeviceId: string;
    devices: PairedDevice[];
    pushSubscribed: boolean;
    vapidPublicKey: string | null;
  }> {
    return this.#rpc({ type: 'devicesList' });
  }

  async deviceRevoke(deviceId: string, recheck: RecheckProof): Promise<void> {
    await this.#rpc({ type: 'deviceRevoke', deviceId, recheck });
  }

  async pushSubscribe(sub: { endpoint: string; p256dh: string; auth: string }): Promise<void> {
    await this.#rpc({ type: 'pushSubscribe', ...sub });
  }

  async pushUnsubscribe(): Promise<void> {
    await this.#rpc({ type: 'pushUnsubscribe' });
  }

  // ── Task Brain (mobile executive cockpit) ────────────────────────────────────
  // The desk sends only its L0-stripped remote projection. Approvals stage execution only;
  // external sends and deploys never happen from these calls.

  async constellationSnapshot(): Promise<ConstellationSnapshot> {
    const res = await this.#rpc<{ snapshot: ConstellationSnapshot }>({ type: 'constellationSnapshot' });
    return res.snapshot;
  }

  async taskBrainCheckoff(taskId: string): Promise<void> {
    const res = await this.#rpc<{ type: string }>({ type: 'taskBrainCheckoff', taskId });
    if (res.type !== 'taskBrainChecked') throw new Error('Check-off was not confirmed');
  }

  async taskBrainSnapshot(): Promise<TaskBrainSnapshot> {
    const res = await this.#rpc<{ snapshot: TaskBrainSnapshot }>({ type: 'taskBrainSnapshot' });
    return res.snapshot;
  }

  async taskBrainApprove(
    taskId: string,
    decision: ApprovalDecision,
    recheck?: RecheckProof,
  ): Promise<ApprovalReceipt> {
    const res = await this.#rpc<{ receipt: ApprovalReceipt }>({
      type: 'taskBrainApprove',
      taskId,
      decision,
      recheck,
    });
    return res.receipt;
  }

  async taskBrainIntake(submission: IntakeSubmission): Promise<IntakeReceipt> {
    const res = await this.#rpc<{ receipt: IntakeReceipt }>({ type: 'taskBrainIntake', submission });
    return res.receipt;
  }

  async taskBrainPort(taskId: string, recheck?: RecheckProof): Promise<AiLaunchResult> {
    const res = await this.#rpc<{ result: AiLaunchResult }>({
      type: 'taskBrainPort',
      taskId,
      recheck,
    });
    return res.result;
  }

  async taskBrainSplit(taskId: string, subtasks: string[]): Promise<string[]> {
    const res = await this.#rpc<{ childIds: string[] }>({ type: 'taskBrainSplit', taskId, subtasks });
    return res.childIds;
  }

  async taskBrainResume(taskId: string, recheck?: RecheckProof): Promise<AiLaunchResult> {
    const res = await this.#rpc<{ result: AiLaunchResult }>({
      type: 'taskBrainResume',
      taskId,
      recheck,
    });
    return res.result;
  }

  // ── External approval queue triage (A3; action-bound WebAuthn re-check) ──────

  async externalApprovalsList(): Promise<ExternalApprovalsSnapshot> {
    const res = await this.#rpc<{
      snapshot: ExternalApprovalsSnapshot;
      totalCards?: number;
      previewsOmitted?: number;
      truncated?: boolean;
    }>({
      type: 'externalApprovalsList',
    });
    return {
      ...res.snapshot,
      totalCards: res.totalCards,
      previewsOmitted: res.previewsOmitted,
      truncated: res.truncated,
    };
  }

  async externalApprovalDecide(
    sourceId: string,
    cardId: string,
    contentHash: string,
    decision: ExternalApprovalDecisionKind,
    recheck: RecheckProof,
    note = '',
  ): Promise<SealedApprovalReceipt> {
    const res = await this.#rpc<{ receipt: SealedApprovalReceipt }>({
      type: 'externalApprovalDecide',
      sourceId,
      cardId,
      contentHash,
      decision,
      note,
      recheck,
    });
    return res.receipt;
  }

  async externalApprovalBatchDecide(
    sourceId: string,
    cardIds: string[],
    contentHashes: string[],
    decision: ExternalApprovalDecisionKind,
    recheck: RecheckProof,
    note = '',
  ): Promise<ExternalApprovalBatchResult> {
    const res = await this.#rpc<ExternalApprovalBatchResult>({
      type: 'externalApprovalBatchDecide',
      sourceId,
      cardIds,
      contentHashes,
      decision,
      note,
      recheck,
    });
    return {
      receipts: res.receipts,
      totalReceipts: res.totalReceipts,
      truncated: res.truncated,
    };
  }

  async turnOff(): Promise<void> {
    await this.#rpc({ type: 'turnOff' });
    this.#token = null;
    this.#closeSocket();
  }

  async signOut(): Promise<void> {
    try {
      await this.#rpc({ type: 'signOut' });
    } catch {
      // ignore close race
    }
    this.#token = null;
    this.#closeSocket();
  }
}
