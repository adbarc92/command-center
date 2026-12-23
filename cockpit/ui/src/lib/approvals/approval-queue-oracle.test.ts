import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApprovalQueueStore, type ExternalApprovalCard } from './store.svelte';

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
});
