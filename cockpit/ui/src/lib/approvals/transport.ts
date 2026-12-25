import { invoke } from '@tauri-apps/api/core';
import type {
  ApprovalDecisionInput,
  ApprovalSealTransport,
  SealedApprovalReceipt,
} from './store.svelte';

export interface ChainVerification {
  valid: boolean;
  count: number;
  headHash: string;
  error?: string | null;
}

export function createTauriApprovalSealTransport(): ApprovalSealTransport {
  return {
    decide(input: ApprovalDecisionInput): Promise<SealedApprovalReceipt> {
      return invoke<SealedApprovalReceipt>('approvals_decide', { input });
    },
    decideBatch(inputs: ApprovalDecisionInput[]): Promise<SealedApprovalReceipt[]> {
      return invoke<SealedApprovalReceipt[]>('approvals_decide_batch', { inputs });
    },
  };
}

export function verifyApprovalChain(): Promise<ChainVerification> {
  return invoke<ChainVerification>('approvals_verify_chain');
}

export interface PendingApprovalSnapshotCard {
  id: string;
  sourceId: string;
  title?: string;
  summary?: string;
  estimatedSpendUsd?: number;
  dryRunSummary?: string | null;
  childIds?: string[];
  contentHash?: string;
  sealedReceipt?: SealedApprovalReceipt | null;
}

export interface PendingApprovalsSnapshot {
  cards: PendingApprovalSnapshotCard[];
  killSwitchLevel: number;
  chainValid: boolean;
  receiptCount: number;
}

export function listSealedApprovalReceipts(): Promise<SealedApprovalReceipt[]> {
  return invoke<SealedApprovalReceipt[]>('approvals_list_receipts');
}

export function listPendingApprovals(): Promise<PendingApprovalsSnapshot> {
  return invoke<PendingApprovalsSnapshot>('approvals_list_pending');
}
