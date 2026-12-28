// Narrow types for the Remote Control phone PWA.
// Security invariant: never imports @tauri-apps/*, answers.ts, or markdown renderers.

export type PermissionMode = 'plan' | 'default' | 'acceptEdits' | 'auto';
export type ChatStatus = 'running' | 'idle' | 'waiting';
export type Delivery = 'steer' | 'queue';
export type AdapterKind = 'claude' | 'acp' | 'local-native';
export type RemoteSection = 'waiting' | 'running' | 'idle';
export type CardClass = 'permission' | 'question' | 'plan';

export interface PairedDevice {
  id: string;
  name: string;
  pairedAt?: number;
  lastUsed?: number;
  synced: boolean;
}

export interface RemoteSessionItem {
  id: string;
  title: string;
  project: string;
  section: RemoteSection;
  why?: string;
  hostKind: 'chat' | 'pty' | 'external';
  channelId?: string;
  ptyId?: string;
  source?: string;
  storeKey?: string;
  mode?: PermissionMode;
  model?: string;
  adapter?: AdapterKind;
  pendingCount: number;
  keyed: boolean;
  sinceMs?: number;
}

export interface SessionsPayload {
  listSource: 'webview' | 'host';
  items: RemoteSessionItem[];
}

export interface PhoneQuestionOption {
  label: string;
  description?: string;
}

export interface PhoneQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  allowOther?: boolean;
  options?: PhoneQuestionOption[];
}

export interface PendingCard {
  requestId: string;
  kind: 'permission' | 'question';
  toolUseId: string;
  toolName?: string;
  input?: unknown;
  title?: string;
  reason?: string;
  blockedPath?: string;
  defaultToNo?: boolean;
  questions?: PhoneQuestion[];
  answeredElsewhere?: boolean;
}

export interface UnreadMessage {
  uuid: string;
  text: string;
  delivery: Delivery;
}

export interface RemoteChannelSnapshot {
  channelId: string;
  sessionId: string;
  cwd: string;
  profileId: string;
  adapter: AdapterKind;
  source: string;
  status: ChatStatus;
  statusSinceMs: number;
  mode: PermissionMode;
  keyed: boolean;
  model?: string | null;
  pending: PendingCard[];
  unread: UnreadMessage[];
}

export type TranscriptBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool_use';
      id?: string;
      name: string;
      inputPreview: string;
      target?: string | null;
    }
  | {
      kind: 'tool_result';
      toolUseId?: string;
      preview: string;
      isError: boolean;
    };

export interface TranscriptEntry {
  uuid?: string | null;
  role: 'user' | 'assistant';
  timestampMs?: number | null;
  blocks: TranscriptBlock[];
  userKind?: string | null;
}

export type RemoteChatEvent =
  | { type: 'message'; entries: TranscriptEntry[]; parentToolUseId: string | null; messageId: string | null }
  | { type: 'partial'; messageId: string; blockIndex: number; text: string }
  | { type: 'permission' | 'question'; request: PendingCard }
  | { type: 'withdrawn'; requestId: string; why: string }
  | { type: 'status'; status: ChatStatus; mode: PermissionMode; sdk?: string }
  | { type: 'turnFailed'; text: string; subtype: string }
  | { type: 'requeue'; uuids: string[]; texts?: string[] }
  | { type: 'delivery'; uuid: string; state: 'queued' | 'started' | 'completed' | 'cancelled' }
  | { type: 'closed'; reason: string }
  | { type: 'error'; message: string };

export interface RemoteChatEnvelope {
  channelId: string;
  seq: number;
  event: RemoteChatEvent;
}

export type PhoneCardChoice =
  | { choice: 'allowOnce' }
  | { choice: 'deny'; note?: string }
  | { choice: 'answerQuestion'; answers: Record<string, string | string[]> }
  | { choice: 'approvePlan' }
  | { choice: 'keepPlanning'; note?: string };

export type RecheckAction =
  | { kind: 'allowPermission'; channelId: string; requestId: string }
  | { kind: 'approvePlan'; channelId: string; requestId: string }
  | { kind: 'sendText'; channelId: string; text: string }
  | { kind: 'cardText'; channelId: string; requestId: string; action: string; text: string }
  | { kind: 'revokeDevice'; targetDeviceId: string }
  | { kind: 'approveTaskAction'; taskId: string; decision: string }
  | { kind: 'portTask'; taskId: string; resume: boolean }
  | { kind: 'approveExternalCard'; sourceId: string; cardId: string; contentHash: string; decision: 'approve' | 'reject' | 'defer' }
  | { kind: 'approveExternalBatch'; sourceId: string; cardIds: string[]; contentHashes: string[]; decision: 'approve' | 'reject' | 'defer' };

export type ExternalApprovalDecisionKind = 'approve' | 'reject' | 'defer';

export interface SealedApprovalReceipt {
  schemaVersion: number;
  receiptId: string;
  sourceId: string;
  cardId: string;
  decision: ExternalApprovalDecisionKind;
  note: string;
  childIds: string[];
  actor:
    | { kind: 'desktopOwner' }
    | { kind: 'remotePasskey'; deviceId: string; deviceName: string };
  decidedAtMs: number;
  nonce: string;
  prevHash: string;
  payloadHash: string;
  mac: string;
  externalSendPerformed: boolean;
}

export interface PendingExternalApprovalCard {
  id: string;
  sourceId: string;
  sourceName: string;
  kind: string;
  priority: string;
  title: string;
  summary: string;
  estimatedSpendUsd: number;
  dryRunSummary?: string | null;
  screenshotPath?: string | null;
  childIds: string[];
  promptInjectionFlags: string[];
  killSwitchLevel: number;
  contentHash?: string;
  sealedReceipt?: SealedApprovalReceipt | null;
}

export interface ExternalApprovalsSnapshot {
  cards: PendingExternalApprovalCard[];
  killSwitchLevel: number;
  chainValid: boolean;
  receiptCount: number;
  totalCards?: number;
  previewsOmitted?: number;
  truncated?: boolean;
}

export interface ExternalApprovalBatchResult {
  receipts: SealedApprovalReceipt[];
  totalReceipts?: number;
  truncated?: boolean;
}

export interface SignedInInfo {
  device: PairedDevice;
  certExpiresSoon: boolean;
  certExpires: number | null;
  vapidPublicKey: string | null;
}
