import type { FeedItem } from '../external/types';
import {
  createApprovalQueueStore,
  type ApprovalSealTransport,
  type ExternalApprovalCard,
  type SealedApprovalReceipt,
} from './store.svelte';

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string' && x.length > 0);
const optionalText = (v: unknown): v is string | undefined | null => v == null || typeof v === 'string';
function sanitizeFlags(v: unknown): string[] {
  if (Array.isArray(v) && v.length === 0) return [];
  if (strings(v)) return v;
  // Fail closed: any non-empty malformed flag list blocks approval instead of dropping the card.
  const valid = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  return valid.length ? valid : ['malformed_prompt_injection_flags'];
}

export function approvalQueue(
  items: FeedItem[],
  options?: {
    sourceId?: string;
    transport?: ApprovalSealTransport;
    initialReceipts?: SealedApprovalReceipt[];
  },
) {
  const cards: ExternalApprovalCard[] = [];
  let level = 0;
  for (const item of items) {
    if (item.kind !== 'work' || item.status !== 'waiting' || !item.approval) continue;
    const { kind, priority, estimatedSpendUsd, childIds, promptInjectionFlags, killSwitchLevel, dryRunSummary, screenshotPath } = item.approval;
    const flags = sanitizeFlags(promptInjectionFlags);
    if (typeof kind !== 'string' || typeof priority !== 'string' || !/^P\d$/.test(priority)
      || typeof estimatedSpendUsd !== 'number' || !Number.isFinite(estimatedSpendUsd) || estimatedSpendUsd < 0
      || !strings(childIds) || !optionalText(dryRunSummary) || !optionalText(screenshotPath)
      || typeof killSwitchLevel !== 'number' || !Number.isSafeInteger(killSwitchLevel) || killSwitchLevel < 0) continue;
    level = Math.max(level, killSwitchLevel);
    cards.push({
      id: item.id, sourceId: options?.sourceId, title: item.title, status: 'pending', summary: item.detail ?? '', kind, priority, estimatedSpendUsd,
      childIds, promptInjectionFlags: flags, dryRunSummary: dryRunSummary ?? null, screenshotPath: screenshotPath ?? null,
    });
  }
  return createApprovalQueueStore(cards.sort((a, b) => a.priority.localeCompare(b.priority)), {
    killSwitchLevel: level,
    sourceId: options?.sourceId,
    transport: options?.transport,
    initialReceipts: options?.initialReceipts,
  });
}
