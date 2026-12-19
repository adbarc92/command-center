import { expect, test } from '@playwright/test';

const SAMPLE_SNAPSHOT = {
  generatedAtMs: 1766160000000,
  items: [
    {
      id: 'overnight:chalkline-perf',
      title: 'Optimize Chalkline ledger scan',
      domain: 'code',
      executor: 'ai-ready',
      privacyTier: 'L2',
      status: 'open',
      priority: 'P1',
      order: 10,
      repo: 'adbarc92/chalkline',
      source: 'docsHubOvernight',
      contextBundle: {
        sourcePath: 'overnight/chalkline-perf.json',
        repo: 'adbarc92/chalkline',
        pillar: 'P1',
        block: 'force-multiplier',
        gates: [],
        estMin: 20,
        summary: 'Eliminate quadratic scan in ledger export.',
        redacted: false,
      },
      checkpoint: null,
      updatedAtMs: 1766160000000,
      approvalKind: null,
    },
    {
      id: 'desk:dentist-call',
      title: 'Call dentist Tuesday morning',
      domain: 'life',
      executor: 'human',
      privacyTier: 'L1',
      status: 'open',
      priority: 'P2',
      order: 20,
      source: 'paperIntakeStaging',
      contextBundle: {
        sourcePath: 'staging/dentist-call.json',
        gates: [],
        summary: 'Ask for morning slot next week.',
        redacted: false,
      },
      checkpoint: null,
      updatedAtMs: 1766160000000,
      approvalKind: null,
    },
    {
      id: 'desk:ownground-batch2',
      title: 'Send OwnGround Batch 2 outreach email drafts',
      domain: 'outreach',
      executor: 'blocked-human',
      privacyTier: 'L1',
      status: 'open',
      priority: 'P1',
      order: 5,
      repo: 'adbarc92/ownground',
      source: 'docsHubDesk',
      contextBundle: {
        sourcePath: 'desk/ownground-batch2.json',
        repo: 'adbarc92/ownground',
        pillar: 'P1',
        gates: ['tier2-owner'],
        summary: 'Staged drafts awaiting human approval <img src=x onerror=alert(1)>',
        redacted: false,
      },
      checkpoint: null,
      updatedAtMs: 1766160000000,
      approvalKind: 'emailDraft',
    },
  ],
  approvals: [
    {
      id: 'desk:ownground-batch2',
      title: 'Send OwnGround Batch 2 outreach email drafts',
      domain: 'outreach',
      executor: 'blocked-human',
      privacyTier: 'L1',
      status: 'open',
      priority: 'P1',
      order: 5,
      repo: 'adbarc92/ownground',
      source: 'docsHubDesk',
      contextBundle: {
        sourcePath: 'desk/ownground-batch2.json',
        repo: 'adbarc92/ownground',
        pillar: 'P1',
        gates: ['tier2-owner'],
        summary: 'Staged drafts awaiting human approval <img src=x onerror=alert(1)>',
        redacted: false,
      },
      checkpoint: null,
      updatedAtMs: 1766160000000,
      approvalKind: 'emailDraft',
    },
    {
      id: 'remote:command-center-o14-q',
      title: 'Vantage Project Mode: group B defaults',
      domain: 'ops',
      executor: 'blocked-human',
      privacyTier: 'L2',
      status: 'open',
      priority: 'P3',
      order: 60,
      repo: 'adbarc92/command-center',
      source: 'docsHubRemote',
      contextBundle: {
        sourcePath: 'remote/command-center-o14-q.json',
        repo: 'adbarc92/command-center',
        gates: [],
        options: { A: 'Accept defaults', B: 'Revise' },
        defaultChoice: 'A',
        summary: 'Pick A or B for group B defaults.',
        redacted: false,
      },
      checkpoint: null,
      updatedAtMs: 1766160000000,
      approvalKind: 'ledgerChoice',
    },
  ],
  radar: {
    targetSummary: '$10k-$15k/mo independent net income',
    lastUpdated: '2026-12-19 08:30 MST',
    threads: [
      {
        pillar: 'Pillar 1 — OwnGround AI',
        target: 'Linden Law Partners',
        contact: 'pat@example.test',
        stage: 'sent (1d · awaiting reply)',
        sentDate: '2026-12-18',
        followUpDate: '2026-12-22',
        daysWaiting: 1,
        optedOut: false,
      },
      {
        pillar: 'Pillar 3 — Chalkline',
        target: 'Town of Timnath',
        contact: 'rec@example.test',
        stage: 'sent (2d · awaiting reply)',
        sentDate: '2026-12-17',
        followUpDate: '2026-12-24',
        daysWaiting: 2,
        optedOut: false,
      },
    ],
    counts: {
      activeSent: 29,
      awaitingReply: 29,
      optedOut: 1,
      queuedBatch: 10,
      followUpsDueNow: 0,
      draftsReady: 2,
    },
    killGates: [
      {
        label: 'Linden Law Partners follow-up',
        targetDate: '2026-12-22',
        daysRemaining: 3,
        urgency: 'soon',
        pillar: 'Pillar 1 — OwnGround AI',
      },
    ],
    revenue: {
      configured: true,
      mrrCents: 125000,
      stripeLast30dCents: 148000,
      source: 'stripe-export',
      stale: false,
      apps: [{ name: 'Hexy', mrrCents: 45000, activeSubs: 9, updatedAtMs: 1766160000000 }],
    },
  },
  stats: {
    total: 3,
    aiReady: 1,
    human: 1,
    blockedHuman: 1,
    approvalsPending: 2,
    l0RedactedCount: 1,
  },
  warnings: [],
};

test('mobile cockpit renders radar, swipe deck, quick capture, and task brain at 390x844', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  // Inject fake WebAuthn + mock HTTP/WebSocket before the page script runs.
  await page.addInitScript((initialSnap) => {
    const sentMessages: any[] = [];
    (window as any).__rcSent = sentMessages;

    const fakeCred = {
      id: 'cred-1',
      rawId: 'Y3JlZC0x',
      type: 'public-key',
      response: {
        authenticatorData: 'AAAA',
        clientDataJSON: 'AAAA',
        signature: 'AAAA',
      },
    };
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async () => ({
          id: fakeCred.id,
          rawId: new Uint8Array([1, 2, 3]).buffer,
          type: 'public-key',
          response: {
            authenticatorData: new Uint8Array([1]).buffer,
            clientDataJSON: new Uint8Array([2]).buffer,
            signature: new Uint8Array([3]).buffer,
            userHandle: new Uint8Array([4]).buffer,
          },
          getClientExtensionResults: () => ({}),
        }),
      },
    });

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/signin/begin')) {
        return new Response(
          JSON.stringify({
            challenge: 'ch-1',
            options: { publicKey: { challenge: 'AAAA', rpId: location.hostname, allowCredentials: [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/signin/finish')) {
        return new Response(JSON.stringify({ token: 'tok-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    };

    class MockWS {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 10);
      }
      send(raw: string) {
        const msg = JSON.parse(raw);
        sentMessages.push(msg);
        const reply = (payload: any) =>
          setTimeout(() => this.onmessage?.({ data: JSON.stringify({ ...payload, id: msg.id }) }), 5);

        switch (msg.type) {
          case 'signIn':
            setTimeout(
              () =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: 'signedIn',
                    device: { id: 'dev-1', name: 'Test iPhone', synced: false },
                    certExpiresSoon: false,
                    certExpires: null,
                    vapidPublicKey: null,
                  }),
                }),
              5,
            );
            break;
          case 'sessionsList':
            reply({ type: 'sessionsList', listSource: 'webview', items: [] });
            break;
          case 'taskBrainSnapshot':
            reply({ type: 'taskBrainSnapshot', snapshot: structuredClone(initialSnap) });
            break;
          case 'recheckBegin':
            reply({
              type: 'recheckOptions',
              challenge: 'rch-1',
              options: { publicKey: { challenge: 'AAAA', rpId: location.hostname, allowCredentials: [] } },
            });
            break;
          case 'taskBrainApprove':
            reply({
              type: 'taskBrainApproved',
              receipt: {
                taskId: msg.taskId,
                decision: msg.decision?.decision ?? 'approve',
                phase: 'approved-pending-execution',
                humanApproved: true,
                externalSendPerformed: false,
                updatedAtMs: 1766160000100,
              },
            });
            break;
          case 'taskBrainIntake':
            reply({
              type: 'taskBrainIntakeReceipt',
              receipt: {
                id: 'intake-42',
                tier: 'L2',
                blocked: false,
                queue: 'ai',
                reasons: [],
              },
            });
            break;
          case 'taskBrainPort':
            reply({
              type: 'taskBrainLaunched',
              result: {
                backend: 'conversation-service',
                conversationId: 'conv-42',
                workerJobId: null,
                summary: 'Launched task',
              },
            });
            break;
          case 'taskBrainSplit':
            reply({ type: 'taskBrainSplitResult', childIds: ['child-1', 'child-2'] });
            break;
          case 'taskBrainResume':
            reply({
              type: 'taskBrainLaunched',
              result: {
                backend: 'conversation-service',
                conversationId: 'conv-42',
                workerJobId: null,
                summary: 'Resumed task',
              },
            });
            break;
          default:
            reply({ type: 'ok' });
        }
      }
      close() {
        this.readyState = 3;
      }
    }
    (window as any).WebSocket = MockWS;
  }, SAMPLE_SNAPSHOT);

  await page.goto('/remote.html');
  await page.getByTestId('phone-signin-btn').click();

  // Bottom navigation bar fits within 390px with zero horizontal overflow.
  const nav = page.getByTestId('mobile-bottom-nav');
  await expect(nav).toBeVisible();
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasOverflow).toBe(false);

  // 1. Radar tab: cash & conversion metrics + kill-gate countdown.
  await page.getByTestId('nav-tab-radar').click();
  await expect(page.getByTestId('cash-radar-card')).toBeVisible();
  await expect(page.getByTestId('cash-radar-card')).toContainText('$1,250');
  await expect(page.getByTestId('cash-radar-card')).toContainText('Linden Law Partners');
  await expect(page.getByTestId('cash-radar-card')).toContainText('3d');

  // 2. Swipe Deck: XSS rendered strictly as plain text, zero auto-send notice, human Approve triggers recheck.
  await page.getByTestId('nav-tab-swipe').click();
  const deck = page.getByTestId('approval-swipe-deck');
  await expect(deck).toBeVisible();
  await expect(deck).toContainText('Human approval required');
  expect(await deck.locator('img').count()).toBe(0);
  await page.getByTestId('swipe-approve-btn').click();
  await expect(deck).toContainText('Vantage Project Mode: group B defaults');

  // 3. Brain tab: filter by domain + Port to AI + Split + Quick Capture.
  await page.getByTestId('nav-tab-brain').click();
  const brain = page.getByTestId('task-brain-view');
  await expect(brain).toBeVisible();
  await page.getByTestId('filter-domain-code').click();
  await expect(brain).toContainText('Optimize Chalkline ledger scan');
  await expect(brain).not.toContainText('Call dentist Tuesday morning');

  await page.getByTestId('task-port-btn').first().click();
  await expect(brain).toContainText('conv-42');

  await page.getByTestId('quick-capture-open').click();
  await page.getByTestId('capture-text').fill('Ship Tailscale mobile cockpit polish');
  await page.getByTestId('capture-submit').click();
  await expect(page.getByTestId('capture-status')).toContainText('intake-42');

  const sent = await page.evaluate(() => (window as any).__rcSent);
  expect(sent.some((m: any) => m.type === 'recheckBegin' && m.action?.kind === 'approveTaskAction')).toBe(true);
  expect(sent.some((m: any) => m.type === 'recheckBegin' && m.action?.kind === 'portTask')).toBe(true);
  expect(sent.some((m: any) => m.type === 'taskBrainApprove' && m.recheck?.challenge === 'rch-1')).toBe(true);
  expect(sent.some((m: any) => m.type === 'taskBrainPort' && m.recheck?.challenge === 'rch-1')).toBe(true);
  expect(sent.some((m: any) => m.type === 'taskBrainIntake')).toBe(true);
});
