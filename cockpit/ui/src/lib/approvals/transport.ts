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

export function listSealedApprovalReceipts(): Promise<SealedApprovalReceipt[]> {
  return invoke<SealedApprovalReceipt[]>('approvals_list_receipts');
}
