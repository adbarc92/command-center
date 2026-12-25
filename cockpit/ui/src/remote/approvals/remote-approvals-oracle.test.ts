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
    contentHash: 'h'.repeat(64),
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
    const onBatchDecide = vi.fn(
      async (
        _sourceId: string,
        ids: string[],
        _hashes: string[],
        decision: 'approve' | 'reject' | 'defer',
      ) => ids.map(id => makeReceipt(id, decision)),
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
    expect(onBatchDecide).toHaveBeenCalledWith(
      'desk-queue',
      ['card-1', 'card-2'],
      ['h'.repeat(64), 'h'.repeat(64)],
      'approve',
      undefined,
    );
  });

  it('disables Approve on prompt-injection-flagged cards and when kill switch or chain check fails', async () => {
    const snapshot: ExternalApprovalsSnapshot = {
      cards: [
        makeCard({ id: 'flagged', promptInjectionFlags: ['ignore_previous_instructions'] }),
        makeCard({ id: 'normal' }),
      ],
      killSwitchLevel: 1,
      chainValid: true,
      receiptCount: 0,
    };
    const { getAllByTestId, unmount } = render(RemoteApprovalTriage, {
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
    unmount();

    // When chainValid is false (even with killSwitchLevel=0 and unflagged cards), BOTH single
    // Approve AND Batch approve must be disabled, and truncated notice renders when set.
    const brokenChain: ExternalApprovalsSnapshot = {
      cards: [makeCard({ id: 'clean-1' }), makeCard({ id: 'clean-2' })],
      killSwitchLevel: 0,
      chainValid: false,
      receiptCount: 2,
      totalCards: 10,
      truncated: true,
    };
    const r2 = render(RemoteApprovalTriage, {
      props: { snapshot: brokenChain, onDecide: vi.fn(), onBatchDecide: vi.fn() },
    });
    expect(r2.getByTestId('ext-truncated-notice')).toBeTruthy();
    for (const cardEl of r2.getAllByTestId('ext-triage-card')) {
      expect((cardEl.querySelector('button.primary') as HTMLButtonElement).disabled).toBe(true);
    }
    const cbs = r2
      .getAllByTestId('ext-triage-card')
      .map(el => el.querySelector('input[type="checkbox"]') as HTMLInputElement);
    await fireEvent.click(cbs[0]);
    await fireEvent.click(cbs[1]);
    expect((r2.getByText('Batch approve (2)') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keys selections by (sourceId, cardId) and disables both batch approve and reject across mixed sources', async () => {
    const onBatchDecide = vi.fn();
    const snapshot: ExternalApprovalsSnapshot = {
      cards: [
        makeCard({ id: 'card-1', sourceId: 'source-a', sourceName: 'Source A', title: 'Card 1 from A' }),
        makeCard({ id: 'card-1', sourceId: 'source-b', sourceName: 'Source B', title: 'Card 1 from B' }),
      ],
      killSwitchLevel: 0,
      chainValid: true,
      receiptCount: 0,
    };

    const { getAllByTestId, getByTestId, getByText } = render(RemoteApprovalTriage, {
      props: { snapshot, onDecide: vi.fn(), onBatchDecide },
    });

    const checkboxes = getAllByTestId('ext-triage-card').map(
      el => el.querySelector('input[type="checkbox"]') as HTMLInputElement,
    );
    // Checking source-a's card-1 must NOT check source-b's card-1.
    await fireEvent.click(checkboxes[0]);
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(false);

    // Selecting both sources reveals the batch bar with BOTH batch approve and batch reject disabled.
    await fireEvent.click(checkboxes[1]);
    expect(getByTestId('ext-batch-bar')).toBeTruthy();
    const batchApprove = getByText('Batch approve (2)') as HTMLButtonElement;
    const batchReject = getByText('Batch reject') as HTMLButtonElement;
    expect(batchApprove.disabled).toBe(true);
    expect(batchReject.disabled).toBe(true);
    expect(onBatchDecide).not.toHaveBeenCalled();
  });

  it('keeps deferred cards visible after refresh with a Deferred badge so they can still be approved', async () => {
    const onDecide = vi.fn(async (card: PendingExternalApprovalCard, decision: 'approve' | 'reject' | 'defer') =>
      makeReceipt(card.id, decision),
    );
    const snapshot: ExternalApprovalsSnapshot = {
      cards: [
        makeCard({ id: 'card-deferred', sealedReceipt: makeReceipt('card-deferred', 'defer') }),
        makeCard({ id: 'card-approved', sealedReceipt: makeReceipt('card-approved', 'approve') }),
      ],
      killSwitchLevel: 0,
      chainValid: true,
      receiptCount: 2,
    };

    const { getAllByTestId, getByTestId } = render(RemoteApprovalTriage, {
      props: { snapshot, onDecide, onBatchDecide: vi.fn() },
    });

    // Terminal approved card is hidden; deferred card stays visible with Deferred badge.
    const visible = getAllByTestId('ext-triage-card');
    expect(visible).toHaveLength(1);
    expect(visible[0].getAttribute('data-card-id')).toBe('card-deferred');
    expect(getByTestId('ext-deferred-badge')).toBeTruthy();

    const approveBtn = visible[0].querySelector('button.primary') as HTMLButtonElement;
    await fireEvent.click(approveBtn);
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: 'card-deferred' }), 'approve', undefined);
  });

  it('invalidates batch selections when refreshed card contentHash changes, shows source label, and enforces 64-card batch limit', async () => {
    const onBatchDecide = vi.fn();
    const initial: ExternalApprovalsSnapshot = {
      cards: [
        makeCard({ id: 'c1', sourceId: 'src-a', sourceName: 'Alpha Feed', contentHash: '1'.repeat(64) }),
        makeCard({ id: 'c2', sourceId: 'src-a', sourceName: 'Alpha Feed', contentHash: '2'.repeat(64) }),
      ],
      killSwitchLevel: 0,
      chainValid: true,
      receiptCount: 0,
    };

    const { getAllByTestId, queryByTestId, rerender, unmount } = render(RemoteApprovalTriage, {
      props: { snapshot: initial, onDecide: vi.fn(), onBatchDecide },
    });

    // Each card displays its source name in plain text.
    expect(getAllByTestId('ext-card-source')[0].textContent).toContain('Alpha Feed');

    const cbs = getAllByTestId('ext-triage-card').map(
      el => el.querySelector('input[type="checkbox"]') as HTMLInputElement,
    );
    await fireEvent.click(cbs[0]);
    await fireEvent.click(cbs[1]);
    expect(queryByTestId('ext-batch-bar')).toBeTruthy();

    // Refresh changes c2's contentHash -> c2 selection MUST be invalidated automatically.
    await rerender({
      snapshot: {
        ...initial,
        cards: [
          initial.cards[0],
          makeCard({ id: 'c2', sourceId: 'src-a', sourceName: 'Alpha Feed', estimatedSpendUsd: 999, contentHash: '9'.repeat(64) }),
        ],
      },
      onDecide: vi.fn(),
      onBatchDecide,
    });
    const cbsAfter = getAllByTestId('ext-triage-card').map(
      el => el.querySelector('input[type="checkbox"]') as HTMLInputElement,
    );
    expect(cbsAfter[0].checked).toBe(true);
    expect(cbsAfter[1].checked).toBe(false);
    expect(queryByTestId('ext-batch-bar')).toBeNull();

    // Reverting c2 back to its original revision (A -> B -> A) must NOT resurrect its selection.
    await rerender({
      snapshot: initial,
      onDecide: vi.fn(),
      onBatchDecide,
    });
    const cbsReverted = getAllByTestId('ext-triage-card').map(
      el => el.querySelector('input[type="checkbox"]') as HTMLInputElement,
    );
    expect(cbsReverted[0].checked).toBe(true);
    expect(cbsReverted[1].checked).toBe(false);
    expect(queryByTestId('ext-batch-bar')).toBeNull();
    unmount();

    // 64 vs 65 batch size boundary: 64 enabled, 65 disables both batch approve and batch reject.
    const manyCards = Array.from({ length: 65 }, (_, i) =>
      makeCard({ id: `m-${i}`, sourceId: 'bulk', sourceName: 'Bulk Feed', contentHash: `${i}`.padStart(64, '0') }),
    );
    const rMany = render(RemoteApprovalTriage, {
      props: {
        snapshot: { cards: manyCards, killSwitchLevel: 0, chainValid: true, receiptCount: 0 },
        onDecide: vi.fn(),
        onBatchDecide,
      },
    });
    const manyCbs = rMany
      .getAllByTestId('ext-triage-card')
      .map(el => el.querySelector('input[type="checkbox"]') as HTMLInputElement);
    for (let i = 0; i < 64; i++) await fireEvent.click(manyCbs[i]);
    expect((rMany.getByText('Batch approve (64)') as HTMLButtonElement).disabled).toBe(false);
    expect((rMany.getByText('Batch reject') as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(manyCbs[64]);
    expect(rMany.getByTestId('ext-batch-limit-notice')).toBeTruthy();
    expect((rMany.getByText('Batch approve (65)') as HTMLButtonElement).disabled).toBe(true);
    expect((rMany.getByText('Batch reject') as HTMLButtonElement).disabled).toBe(true);
  });
});
