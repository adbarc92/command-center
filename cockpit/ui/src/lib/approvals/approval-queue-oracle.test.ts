import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { invoke } from '@tauri-apps/api/core';
import ApprovalBatchCard from './ApprovalBatchCard.svelte';
import { approvalQueue } from './feed';
import { createApprovalQueueStore, type ExternalApprovalCard } from './store.svelte';
import { createTauriApprovalSealTransport } from './transport';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

describe('V1-V2 design tokens and offline typography', () => {
  it('loads zero external Google Fonts CDN URLs in index.html, remote.html, and app.css', () => {
    const uiRoot = path.resolve(__dirname, '../../..');
    for (const rel of ['index.html', 'remote.html', 'src/app.css']) {
      const full = path.join(uiRoot, rel);
      if (!fs.existsSync(full)) continue;
      const text = fs.readFileSync(full, 'utf8');
      expect(text, `${rel} must not reference fonts.googleapis.com`).not.toMatch(/fonts\.googleapis\.com/i);
      expect(text, `${rel} must not reference fonts.gstatic.com`).not.toMatch(/fonts\.gstatic\.com/i);
    }
  });
});

describe('A1 desktop external approval queue', () => {
  const sampleCards: ExternalApprovalCard[] = [
    {
      id: 'desk-batch-p1-cash-20261223',
      kind: 'desk_batch_bundle',
      priority: 'P1',
      status: 'pending',
      title: 'P1 Cash Launches (3 cards)',
      summary: 'Deploy 4 PWAs + SS-4 PDF + WhaleTape Pages ($0 spend)',
      estimatedSpendUsd: 0,
      dryRunSummary: 'wrangler pages deploy x4 + pypdf ss4',
      screenshotPath: '/tmp/preview-p1.png',
      childIds: ['c1', 'c2', 'c3'],
      promptInjectionFlags: [],
    },
    {
      id: 'desk-p0-urgent-bounce',
      kind: 'bounce_recovery',
      priority: 'P0',
      status: 'pending',
      title: 'Bounce: zachary@havocai.com',
      summary: 'Alternate address lookup needed',
      estimatedSpendUsd: 0,
      dryRunSummary: null,
      screenshotPath: null,
      childIds: [],
      promptInjectionFlags: [],
    },
  ];

  it('stages single and batch decisions locally without external write-back until A2', () => {
    const store = createApprovalQueueStore(sampleCards, { killSwitchLevel: 0 });
    expect(store.pendingCount()).toBe(2);
    expect(store.killSwitchLevel()).toBe(0);

    const decision = store.stageDecision('desk-batch-p1-cash-20261223', 'approve', 'Looks good');
    expect(decision.localOnly).toBe(true);
    expect(decision.status).toBe('staged_approved');
    expect(store.pendingCount()).toBe(1);
    expect(store.stagedDecisions().length).toBe(1);
  });

  it('refuses staging approve when prompt injection flags are present', () => {
    const flagged: ExternalApprovalCard = {
      ...sampleCards[0],
      id: 'desk-flagged-card',
      promptInjectionFlags: ['ignore_previous_instructions'],
    };
    const store = createApprovalQueueStore([flagged], { killSwitchLevel: 0 });
    expect(() => store.stageDecision('desk-flagged-card', 'approve')).toThrow(/injection/i);
  });

  it('tracks lightbox selection and kill-switch level', () => {
    const store = createApprovalQueueStore(sampleCards, { killSwitchLevel: 2 });
    expect(store.killSwitchLevel()).toBe(2);
    store.openLightbox('/tmp/preview-p1.png', 'P1 Cash Launches');
    expect(store.lightbox()?.src).toBe('/tmp/preview-p1.png');
    store.closeLightbox();
    expect(store.lightbox()).toBeNull();
  });

  it('commits sealed HMAC receipts through the A2 transport and refuses flagged approvals', async () => {
    const calls: unknown[] = [];
    const store = createApprovalQueueStore(sampleCards, {
      killSwitchLevel: 0,
      sourceId: 'desk-queue',
      transport: {
        async decide(input) {
          calls.push(input);
          return {
            schemaVersion: 1,
            receiptId: 'appr_1',
            sourceId: input.sourceId,
            cardId: input.cardId,
            decision: input.decision,
            note: input.note,
            childIds: input.childIds,
            actor: { kind: 'desktopOwner' },
            decidedAtMs: Date.now(),
            nonce: 'n1',
            prevHash: '0'.repeat(64),
            payloadHash: 'a'.repeat(64),
            mac: 'b'.repeat(64),
            externalSendPerformed: false,
          };
        },
        async decideBatch(inputs) {
          return inputs.map((input, idx) => ({
            schemaVersion: 1,
            receiptId: `appr_b_${idx}`,
            sourceId: input.sourceId,
            cardId: input.cardId,
            decision: input.decision,
            note: input.note,
            childIds: input.childIds,
            actor: { kind: 'desktopOwner' as const },
            decidedAtMs: Date.now(),
            nonce: `nb_${idx}`,
            prevHash: '0'.repeat(64),
            payloadHash: 'a'.repeat(64),
            mac: 'b'.repeat(64),
            externalSendPerformed: false,
          }));
        },
      },
    });

    const receipt = await store.commitDecision('desk-p0-urgent-bounce', 'approve', 'Verified');
    expect(receipt.externalSendPerformed).toBe(false);
    expect(store.sealedReceipt('desk-p0-urgent-bounce')?.receiptId).toBe('appr_1');
    expect(calls).toHaveLength(1);

    const batch = await store.commitBatch(['desk-batch-p1-cash-20261223', 'desk-p0-urgent-bounce'], 'reject');
    expect(batch).toHaveLength(2);
  });

  it('wires approvalQueue + ApprovalBatchCard to Tauri approvals_decide and omits Undo once sealed', async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockResolvedValueOnce({
      schemaVersion: 1,
      receiptId: 'appr_desktop_1',
      sourceId: 'desk-queue',
      cardId: 'card-tauri-1',
      decision: 'approve',
      note: '',
      childIds: [],
      actor: { kind: 'desktopOwner' },
      decidedAtMs: Date.now(),
      nonce: 'n-desktop-1',
      prevHash: '0'.repeat(64),
      payloadHash: 'c'.repeat(64),
      mac: 'd'.repeat(64),
      externalSendPerformed: false,
    });

    const queue = approvalQueue(
      [
        {
          id: 'card-tauri-1',
          kind: 'work',
          status: 'waiting',
          title: 'Ship desktop receipt',
          updatedAt: '2026-12-25T00:00:00Z',
          updatedMs: Date.now(),
          approval: {
            kind: 'desk_batch_bundle',
            priority: 'P1',
            estimatedSpendUsd: 0,
            childIds: [],
            promptInjectionFlags: [],
            killSwitchLevel: 0,
            dryRunSummary: null,
            screenshotPath: null,
          },
        },
      ],
      { sourceId: 'desk-queue', transport: createTauriApprovalSealTransport() },
    );

    render(ApprovalBatchCard, { props: { card: queue.cards[0], queue } });
    await fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(invokeMock).toHaveBeenCalledWith(
      'approvals_decide',
      expect.objectContaining({
        input: expect.objectContaining({
          sourceId: 'desk-queue',
          cardId: 'card-tauri-1',
          decision: 'approve',
        }),
      }),
    );
    expect(await screen.findByText(/sealed locally \(appr_desktop_1/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    cleanup();
  });

  it('restores persisted receipts (including phone decisions) when reconstructing a desktop queue', () => {
    const remoteReceipt = {
      schemaVersion: 1,
      receiptId: 'appr_phone_1',
      sourceId: 'desk-queue',
      cardId: 'card-phone-approved',
      decision: 'approve' as const,
      note: '',
      childIds: [],
      actor: { kind: 'remotePasskey' as const, deviceId: 'dev-1', deviceName: 'iPhone' },
      decidedAtMs: Date.now(),
      nonce: 'n-phone-1',
      prevHash: '0'.repeat(64),
      payloadHash: 'e'.repeat(64),
      mac: 'f'.repeat(64),
      externalSendPerformed: false,
    };

    const reconstructed = approvalQueue(
      [
        {
          id: 'card-phone-approved',
          kind: 'work',
          status: 'waiting',
          title: 'Already decided on phone',
          updatedAt: '2026-12-25T00:00:00Z',
          updatedMs: Date.now(),
          approval: {
            kind: 'desk_batch_bundle',
            priority: 'P1',
            estimatedSpendUsd: 0,
            childIds: [],
            promptInjectionFlags: [],
            killSwitchLevel: 0,
            dryRunSummary: null,
            screenshotPath: null,
          },
        },
      ],
      {
        sourceId: 'desk-queue',
        transport: createTauriApprovalSealTransport(),
        initialReceipts: [remoteReceipt],
      },
    );

    expect(reconstructed.pendingCount()).toBe(0);
    render(ApprovalBatchCard, { props: { card: reconstructed.cards[0], queue: reconstructed } });
    expect(screen.getByText(/sealed locally \(appr_phone_1/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    cleanup();
  });

  it('uses prototype-safe receipt lookup for card IDs like constructor and toString', () => {
    const queue = approvalQueue([
      {
        id: 'constructor',
        kind: 'work',
        status: 'waiting',
        title: 'Constructor card',
        updatedAt: '2026-12-25T00:00:00Z',
        updatedMs: Date.now(),
        approval: {
          kind: 'desk_batch_bundle',
          priority: 'P1',
          estimatedSpendUsd: 0,
          childIds: [],
          promptInjectionFlags: [],
          killSwitchLevel: 0,
          dryRunSummary: null,
          screenshotPath: null,
        },
      },
      {
        id: 'toString',
        kind: 'work',
        status: 'waiting',
        title: 'toString card',
        updatedAt: '2026-12-25T00:00:00Z',
        updatedMs: Date.now(),
        approval: {
          kind: 'desk_batch_bundle',
          priority: 'P1',
          estimatedSpendUsd: 0,
          childIds: [],
          promptInjectionFlags: [],
          killSwitchLevel: 0,
          dryRunSummary: null,
          screenshotPath: null,
        },
      },
    ]);

    expect(queue.sealedReceipt('constructor')).toBeNull();
    expect(queue.sealedReceipt('toString')).toBeNull();
    expect(queue.pendingCount()).toBe(2);
    render(ApprovalBatchCard, { props: { card: queue.cards[0], queue } });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    cleanup();
  });
});
