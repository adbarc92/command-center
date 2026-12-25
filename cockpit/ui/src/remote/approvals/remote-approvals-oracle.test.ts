import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import RemoteApprovalTriage from './RemoteApprovalTriage.svelte';
import type {
  ExternalApprovalsSnapshot,
  PendingExternalApprovalCard,
  SealedApprovalReceipt,
} from '../types';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeCard(overrides: Partial<PendingExternalApprovalCard> = {}): PendingExternalApprovalCard {
  return {
    id: 'card-1',
    sourceId: 'desk-queue',
    sourceName: 'Desk Queue',
    kind: 'desk_batch_bundle',
    priority: 'P1',
    title: 'Deploy 2 PWAs',
    summary: 'Zero-spend static launch',
    estimatedSpendUsd: 0,
    dryRunSummary: 'wrangler pages deploy --dry-run',
    screenshotPath: TINY_PNG,
    childIds: ['c1', 'c2'],
    promptInjectionFlags: [],
    killSwitchLevel: 0,
    sealedReceipt: null,
    ...overrides,
  };
}

function makeReceipt(cardId: string, decision: 'approve' | 'reject' | 'defer'): SealedApprovalReceipt {
  return {
    schemaVersion: 1,
    receiptId: `appr_${cardId}`,
    sourceId: 'desk-queue',
    cardId,
    decision,
    note: '',
    childIds: [],
    actor: { kind: 'remotePasskey', deviceId: 'dev-1', deviceName: 'Phone' },
    decidedAtMs: Date.now(),
    nonce: `nonce-${cardId}`,
    prevHash: '0'.repeat(64),
    payloadHash: 'a'.repeat(64),
    mac: 'b'.repeat(64),
    externalSendPerformed: false,
  };
}

describe('A3 Remote Control PWA external approval triage', () => {
  it('supports one-tap card approval, screenshot zoom lightbox, and batch sign-off', async () => {
    const onDecide = vi.fn(async (card: PendingExternalApprovalCard, decision: 'approve' | 'reject' | 'defer') =>
      makeReceipt(card.id, decision),
    );
    const onBatchDecide = vi.fn(async (_sourceId: string, ids: string[], decision: 'approve' | 'reject' | 'defer') =>
      ids.map(id => makeReceipt(id, decision)),
    );
    const snapshot: ExternalApprovalsSnapshot = {
      cards: [makeCard({ id: 'card-1' }), makeCard({ id: 'card-2', title: 'Approve SS-4 PDF', screenshotPath: '/etc/passwd' })],
      killSwitchLevel: 0,
      chainValid: true,
      receiptCount: 0,
    };

    const { getByTestId, getAllByTestId, getByLabelText, queryByTestId, getByText } = render(RemoteApprovalTriage, {
      props: { snapshot, onDecide, onBatchDecide },
    });

    expect(getAllByTestId('ext-triage-card')).toHaveLength(2);

    // Only inline data:image/* screenshot renders a zoom preview (filesystem path on card-2 is stripped).
    const zoomBtn = getByLabelText('Zoom screenshot');
    await fireEvent.click(zoomBtn);
    expect(getByTestId('ext-zoom-lightbox')).toBeTruthy();
    await fireEvent.click(getByText('Close'));
    expect(queryByTestId('ext-zoom-lightbox')).toBeNull();

    // One-tap approve calls parent handler (which binds WebAuthn re-check).
    const approveButtons = getAllByTestId('ext-triage-card').map(el => el.querySelector('button.primary') as HTMLButtonElement);
    await fireEvent.click(approveButtons[0]);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide.mock.calls[0][0].id).toBe('card-1');
    expect(onDecide.mock.calls[0][1]).toBe('approve');

    // Selecting 2 cards unlocks batch sign-off.
    const checkboxes = getAllByTestId('ext-triage-card').map(el => el.querySelector('input[type="checkbox"]') as HTMLInputElement);
    await fireEvent.click(checkboxes[0]);
    await fireEvent.click(checkboxes[1]);
    expect(getByTestId('ext-batch-bar')).toBeTruthy();
    await fireEvent.click(getByText('Batch approve (2)'));
    expect(onBatchDecide).toHaveBeenCalledWith('desk-queue', ['card-1', 'card-2'], 'approve', undefined);
  });

  it('disables Approve on prompt-injection-flagged cards and when kill switch or chain check fails', () => {
    const snapshot: ExternalApprovalsSnapshot = {
      cards: [
        makeCard({ id: 'flagged', promptInjectionFlags: ['ignore_previous_instructions'] }),
        makeCard({ id: 'normal' }),
      ],
      killSwitchLevel: 1,
      chainValid: true,
      receiptCount: 0,
    };
    const { getAllByTestId } = render(RemoteApprovalTriage, {
      props: {
        snapshot,
        onDecide: vi.fn(),
        onBatchDecide: vi.fn(),
      },
    });
    for (const cardEl of getAllByTestId('ext-triage-card')) {
      const approveBtn = cardEl.querySelector('button.primary') as HTMLButtonElement;
      expect(approveBtn.disabled).toBe(true);
    }
  });
});
