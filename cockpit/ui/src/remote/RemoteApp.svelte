<script lang="ts">
  // Vantage Remote Control — Phone PWA shell.
  // Security invariants:
  //   - Imports nothing from @tauri-apps, answers.ts, or markdown renderers.
  //   - Holds the sign-in token in memory only (RemoteClient), never in localStorage/cookies.
  //   - Renders all agent text and plans as plain text (PlainText.svelte).
  //   - Never builds SDK PermissionResult objects; sends narrow choices only.
  import { onDestroy, onMount } from 'svelte';
  import PlainText from './PlainText.svelte';
  import PhonePermissionCard from './cards/PhonePermissionCard.svelte';
  import PhonePlanCard from './cards/PhonePlanCard.svelte';
  import PhoneQuestionCard from './cards/PhoneQuestionCard.svelte';
  import { RemoteClient } from './client';
  import {
    classifyCard,
    formatRelative,
    lowerModes,
    needsRecheckForText,
    validatePlainReply,
  } from './plain-text';
  import type {
    Delivery,
    ExternalApprovalDecisionKind,
    ExternalApprovalsSnapshot,
    PairedDevice,
    PendingCard,
    PendingExternalApprovalCard,
    PermissionMode,
    RemoteChannelSnapshot,
    RemoteChatEnvelope,
    RemoteSessionItem,
    SignedInInfo,
    TranscriptEntry,
  } from './types';
  import { subscribeBrowserPush, unsubscribeBrowserPush } from './webauthn';
  import CashRadarCard from './radar/CashRadarCard.svelte';
  import ApprovalSwipeDeck from './tasks/ApprovalSwipeDeck.svelte';
  import RemoteApprovalTriage from './approvals/RemoteApprovalTriage.svelte';
  import ConstellationRemoteView from './constellation/ConstellationRemoteView.svelte';
  import ChecklistRemoteView from './constellation/ChecklistRemoteView.svelte';
  import MirrorRemoteView from './constellation/MirrorRemoteView.svelte';
  import { createCaptureOutbox, createIndexedDbBackingStore } from './captureOutbox';
  import QuickCaptureSheet from './tasks/QuickCaptureSheet.svelte';
  import TaskBrainView from './tasks/TaskBrainView.svelte';
  import { approvalNeedsPasskey } from './tasks/format';
  import type {
    AiLaunchResult,
    ApprovalDecision,
    ApprovalReceipt,
    CheckpointState,
    IntakeReceipt,
    ConstellationSnapshot,
    TaskBrainSnapshot,
    TaskItem,
    TaskLaunchNotice,
  } from './tasks/types';

  interface Props {
    client?: RemoteClient;
  }
  let { client: injectedClient }: Props = $props();

  type Screen = 'auth' | 'sessions' | 'chat' | 'devices' | 'radar' | 'swipe' | 'brain';
  type NavTab = 'radar' | 'swipe' | 'brain' | 'sessions' | 'devices';
  const NAV_TABS: readonly { id: NavTab; label: string }[] = [
    { id: 'radar', label: 'Radar' },
    { id: 'swipe', label: 'Swipe' },
    { id: 'brain', label: 'Brain' },
    { id: 'sessions', label: 'Sessions' },
    { id: 'devices', label: 'Devices' },
  ];
  const NAV_SCREENS: readonly Screen[] = ['sessions', 'radar', 'swipe', 'brain', 'devices'];
  const TASK_BRAIN_TIMEOUT_MS = 8000;
  let screen = $state<Screen>('auth');
  let signedIn = $state<SignedInInfo | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let disconnectedReason = $state<string | null>(null);
  let lastSeenAt = $state<number | null>(null);

  // Pairing flow (from /#pair=<code>)
  let pairCode = $state<string | null>(null);
  let pairName = $state('');
  let pairComparison = $state<string | null>(null);
  let pairStep = $state<'name' | 'confirm' | 'done'>('name');

  // Sessions list
  let listSource = $state<'webview' | 'host'>('webview');
  let sessions = $state<RemoteSessionItem[]>([]);

  // Active chat view
  let activeSession = $state<RemoteSessionItem | null>(null);
  let activeChat = $state<RemoteChannelSnapshot | null>(null);
  let activeKeyed = $state(false);
  let entries = $state<TranscriptEntry[]>([]);
  let partials = $state<Record<string, string>>({});
  let hasMore = $state(false);
  let historyLimit = $state(40);
  let replyText = $state('');
  let delivery = $state<Delivery>('steer');
  let confirmEnd = $state(false);
  let confirmEndPty = $state<string | null>(null);

  // Devices & Push screen
  let thisDeviceId = $state('');
  let devices = $state<PairedDevice[]>([]);
  let pushSubscribed = $state(false);
  let vapidPublicKey = $state<string | null>(null);
  let confirmTurnOff = $state(false);

  // Task Brain cockpit (Radar / Swipe / Brain). Memory only; cleared on sign-out or disconnect.
  let taskSnapshot = $state<TaskBrainSnapshot | null>(null);
  let externalApprovals = $state<ExternalApprovalsSnapshot | null>(null);
  let taskLoading = $state(false);
  let taskError = $state<string | null>(null);
  let taskLoadSeq = 0;
  let lastApprovalReceipt = $state<ApprovalReceipt | null>(null);
  let lastApprovalTitle = $state<string | null>(null);
  let lastLaunch = $state<TaskLaunchNotice | null>(null);
  let captureOpen = $state(false);
  let canDraftOffline = $state(false);
  const outbox = createCaptureOutbox(createIndexedDbBackingStore());
  const exploreViews = {
    radar: 'Radar', constellation: 'Map', checklist: 'Checklist', mirror: 'Mirror',
  } as const;
  type ExploreView = keyof typeof exploreViews;
  let explore = $state<ExploreView>('radar');
  let constellation = $state<ConstellationSnapshot | null>(null);
  let mapLoading = $state(false);
  let mapSeq = 0;

  // Read once on mount: the phone app owns a single RemoteClient for its lifetime.
  // svelte-ignore state_referenced_locally
  const client =
    injectedClient ??
    new RemoteClient({
      onSessions(payload) {
        lastSeenAt = Date.now();
        listSource = payload.listSource;
        sessions = payload.items;
      },
      onChatEvent(envelope) {
        lastSeenAt = Date.now();
        applyChatEnvelope(envelope);
      },
      onDisconnected(reason, networkLoss) {
        canDraftOffline = !!signedIn && networkLoss;
        const keepDraft = canDraftOffline && captureOpen;
        disconnectedReason = reason;
        signedIn = null;
        activeChat = null;
        entries = [];
        partials = {};
        clearTaskState();
        captureOpen = keepDraft;
        screen = 'auth';
      },
    });

  onMount(() => {
    const hash = typeof location !== 'undefined' ? location.hash : '';
    const match = /^#pair=([A-Za-z0-9_-]+)$/.exec(hash);
    if (match) {
      pairCode = match[1];
      // Clear the one-time pairing code from the URL bar / history immediately.
      try {
        history.replaceState(null, '', location.pathname);
      } catch {
        // ignore in test environments
      }
    }
  });

  onDestroy(() => {
    if (client.connected) {
      void client.chatUnsubscribe().catch(() => undefined);
    }
  });

  // ── Pairing & Sign-in ────────────────────────────────────────────────────────

  async function startPairing(event: SubmitEvent) {
    event.preventDefault();
    if (!pairCode) return;
    const name = pairName.trim();
    if (!name) {
      error = 'Enter a name for this phone.';
      return;
    }
    busy = true;
    error = null;
    try {
      const begun = await client.pairBegin(pairCode, name);
      pairComparison = begun.comparison;
      pairStep = 'confirm';
      await client.pairComplete(begun.pairing);
      pairCode = null;
      pairComparison = null;
      pairStep = 'done';
      notice = 'Phone paired! Sign in with your passkey below.';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      pairStep = 'name';
      pairComparison = null;
    } finally {
      busy = false;
    }
  }

  async function handleSignIn() {
    busy = true;
    error = null;
    disconnectedReason = null;
    try {
      const info = await client.signIn();
      signedIn = info;
      canDraftOffline = false;
      vapidPublicKey = info.vapidPublicKey;
      lastSeenAt = Date.now();
      const list = await client.sessionsList();
      listSource = list.listSource;
      sessions = list.items;
      screen = 'sessions';
      void deliverCaptures().catch(() => undefined);
      // Best effort: an older desk without Task Brain must never break Sessions.
      void loadTaskBrain();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function refreshSessions() {
    busy = true;
    error = null;
    try {
      const list = await client.sessionsList();
      listSource = list.listSource;
      sessions = list.items;
      lastSeenAt = Date.now();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  // ── Chat view ────────────────────────────────────────────────────────────────

  async function openSession(item: RemoteSessionItem) {
    if (item.hostKind !== 'chat' || !item.channelId) return;
    busy = true;
    error = null;
    confirmEnd = false;
    historyLimit = 40;
    try {
      const res = await client.chatSubscribe(item.channelId, {
        storeKey: item.storeKey,
        source: item.source,
        maxEntries: historyLimit,
      });
      activeSession = item;
      activeChat = res.chat;
      activeKeyed = res.keyed;
      entries = res.entries;
      partials = {};
      hasMore = res.hasMore;
      replyText = '';
      screen = 'chat';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function backToSessions() {
    await client.chatUnsubscribe().catch(() => undefined);
    activeSession = null;
    activeChat = null;
    entries = [];
    partials = {};
    confirmEnd = false;
    screen = 'sessions';
    void refreshSessions();
  }

  async function loadEarlier() {
    if (!activeChat || !activeSession) return;
    busy = true;
    try {
      historyLimit = Math.min(200, historyLimit + 40);
      const res = await client.chatHistory(activeChat.channelId, historyLimit, {
        storeKey: activeSession.storeKey,
        source: activeSession.source,
      });
      entries = res.entries;
      hasMore = res.hasMore;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  function applyChatEnvelope(envelope: RemoteChatEnvelope) {
    if (!activeChat || envelope.channelId !== activeChat.channelId) return;
    const ev = envelope.event;
    switch (ev.type) {
      case 'message':
        if (ev.messageId) {
          const nextPartials: Record<string, string> = {};
          for (const [k, v] of Object.entries(partials)) {
            if (!k.startsWith(`${ev.messageId}:`)) nextPartials[k] = v;
          }
          partials = nextPartials;
        }
        if (ev.parentToolUseId === null) {
          entries = [...entries, ...ev.entries];
        }
        break;
      case 'partial': {
        const key = `${ev.messageId}:${ev.blockIndex}`;
        partials = { ...partials, [key]: (partials[key] ?? '') + ev.text };
        break;
      }
      case 'permission':
      case 'question': {
        const pending = activeChat.pending.filter((p) => p.requestId !== ev.request.requestId);
        activeChat = { ...activeChat, pending: [...pending, ev.request], status: 'waiting' };
        break;
      }
      case 'withdrawn':
        activeChat = {
          ...activeChat,
          pending: activeChat.pending.filter((p) => p.requestId !== ev.requestId),
        };
        break;
      case 'status':
        activeChat = { ...activeChat, status: ev.status, mode: ev.mode };
        if (ev.status === 'idle') partials = {};
        break;
      case 'delivery':
        if (ev.state === 'started' || ev.state === 'completed' || ev.state === 'cancelled') {
          activeChat = {
            ...activeChat,
            unread: activeChat.unread.filter((u) => u.uuid !== ev.uuid),
          };
        }
        break;
      case 'requeue':
        activeChat = {
          ...activeChat,
          unread: activeChat.unread.filter((u) => !ev.uuids.includes(u.uuid)),
        };
        break;
      case 'error':
        error = ev.message;
        break;
      case 'turnFailed':
        error = ev.text;
        break;
    }
  }

  async function handleSend(event: SubmitEvent) {
    event.preventDefault();
    if (!activeChat) return;
    error = null;
    const text = replyText;
    const problem = validatePlainReply(text);
    if (problem) {
      error = problem;
      return;
    }
    busy = true;
    try {
      const recheck = needsRecheckForText(activeChat.mode)
        ? await client.recheck({ kind: 'sendText', channelId: activeChat.channelId, text })
        : undefined;
      const { uuid } = await client.chatSend(activeChat.channelId, text, delivery, recheck);
      if (activeChat.status === 'idle') {
        entries = [...entries, { uuid, role: 'user', blocks: [{ kind: 'text', text }] }];
      } else {
        activeChat = {
          ...activeChat,
          unread: [...activeChat.unread, { uuid, text, delivery }],
        };
      }
      replyText = '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleAllowOnce(card: PendingCard) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      const recheck = await client.recheck({
        kind: 'allowPermission',
        channelId: activeChat.channelId,
        requestId: card.requestId,
      });
      const outcome = await client.chatAnswer(
        activeChat.channelId,
        card.requestId,
        'permission',
        { choice: 'allowOnce' },
        recheck,
      );
      settleCard(card.requestId, outcome);
    } finally {
      busy = false;
    }
  }

  async function handleDeny(card: PendingCard, note?: string) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      const recheck =
        note && needsRecheckForText(activeChat.mode)
          ? await client.recheck({
              kind: 'cardText',
              channelId: activeChat.channelId,
              requestId: card.requestId,
              action: 'denyNote',
              text: note,
            })
          : undefined;
      const outcome = await client.chatAnswer(
        activeChat.channelId,
        card.requestId,
        'permission',
        { choice: 'deny', note },
        recheck,
      );
      settleCard(card.requestId, outcome);
    } finally {
      busy = false;
    }
  }

  async function handleAnswerQuestion(
    card: PendingCard,
    answers: Record<string, string | string[]>,
    hasFreeText: boolean,
    freeTextJoined: string,
  ) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      const recheck =
        hasFreeText && needsRecheckForText(activeChat.mode)
          ? await client.recheck({
              kind: 'cardText',
              channelId: activeChat.channelId,
              requestId: card.requestId,
              action: 'questionFreeText',
              text: freeTextJoined,
            })
          : undefined;
      const outcome = await client.chatAnswer(
        activeChat.channelId,
        card.requestId,
        'question',
        { choice: 'answerQuestion', answers },
        recheck,
      );
      settleCard(card.requestId, outcome);
    } finally {
      busy = false;
    }
  }

  async function handleApprovePlan(card: PendingCard) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      const recheck = await client.recheck({
        kind: 'approvePlan',
        channelId: activeChat.channelId,
        requestId: card.requestId,
      });
      const outcome = await client.chatAnswer(
        activeChat.channelId,
        card.requestId,
        'plan',
        { choice: 'approvePlan' },
        recheck,
      );
      settleCard(card.requestId, outcome);
    } finally {
      busy = false;
    }
  }

  async function handleKeepPlanning(card: PendingCard, note?: string) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      const recheck =
        note && needsRecheckForText(activeChat.mode)
          ? await client.recheck({
              kind: 'cardText',
              channelId: activeChat.channelId,
              requestId: card.requestId,
              action: 'keepPlanningNote',
              text: note,
            })
          : undefined;
      const outcome = await client.chatAnswer(
        activeChat.channelId,
        card.requestId,
        'plan',
        { choice: 'keepPlanning', note },
        recheck,
      );
      settleCard(card.requestId, outcome);
    } finally {
      busy = false;
    }
  }

  function settleCard(requestId: string, outcome: 'ok' | 'stale') {
    if (!activeChat) return;
    if (outcome === 'ok') {
      activeChat = {
        ...activeChat,
        pending: activeChat.pending.filter((p) => p.requestId !== requestId),
      };
    } else {
      activeChat = {
        ...activeChat,
        pending: activeChat.pending.map((p) =>
          p.requestId === requestId ? { ...p, answeredElsewhere: true } : p,
        ),
      };
    }
  }

  async function handleLowerMode(mode: PermissionMode) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      await client.chatSetMode(activeChat.channelId, mode);
      activeChat = { ...activeChat, mode };
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleInterrupt() {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      await client.chatInterrupt(activeChat.channelId);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleCancelUnread(uuid: string) {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      await client.chatCancel(activeChat.channelId, uuid);
      activeChat = {
        ...activeChat,
        unread: activeChat.unread.filter((u) => u.uuid !== uuid),
      };
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleEndChat() {
    if (!activeChat) return;
    busy = true;
    error = null;
    try {
      await client.sessionEnd({ hostKind: 'chat', channelId: activeChat.channelId });
      await backToSessions();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleEndPty(ptyId: string) {
    busy = true;
    error = null;
    try {
      await client.sessionEnd({ hostKind: 'pty', ptyId });
      confirmEndPty = null;
      await refreshSessions();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  // ── Paired Devices & Push ────────────────────────────────────────────────────

  async function openDevices() {
    busy = true;
    error = null;
    confirmTurnOff = false;
    try {
      const res = await client.devicesList();
      thisDeviceId = res.thisDeviceId;
      devices = res.devices;
      pushSubscribed = res.pushSubscribed;
      vapidPublicKey = res.vapidPublicKey;
      screen = 'devices';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleRevokeDevice(dev: PairedDevice) {
    busy = true;
    error = null;
    try {
      const recheck = await client.recheck({ kind: 'revokeDevice', targetDeviceId: dev.id });
      await client.deviceRevoke(dev.id, recheck);
      devices = devices.filter((d) => d.id !== dev.id);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function togglePush() {
    busy = true;
    error = null;
    try {
      if (pushSubscribed) {
        await client.pushUnsubscribe();
        await unsubscribeBrowserPush().catch(() => undefined);
        pushSubscribed = false;
      } else {
        if (!vapidPublicKey) throw new Error('Push notifications are not configured on the desk.');
        const sub = await subscribeBrowserPush(vapidPublicKey);
        await client.pushSubscribe(sub);
        pushSubscribed = true;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleTurnOff() {
    busy = true;
    error = null;
    try {
      await client.turnOff();
      clearTaskState();
      notice = 'Remote Control was turned off. Turn it back on at your desk.';
      screen = 'auth';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function handleSignOut() {
    busy = true;
    await client.signOut();
    busy = false;
    clearTaskState();
    screen = 'auth';
  }

  // ── Mobile cockpit navigation ────────────────────────────────────────────────

  function goTab(tab: NavTab) {
    error = null;
    captureOpen = false;
    if (tab === 'devices') {
      void openDevices();
      return;
    }
    if (tab === 'radar') explore = 'radar';
    screen = tab;
    if (tab === 'sessions') {
      void refreshSessions();
      return;
    }
    if (tab === 'swipe') void loadExternalApprovals();
    if (!taskSnapshot && !taskLoading) void loadTaskBrain();
  }

  // ── Task Brain (Radar / Swipe / Brain) ───────────────────────────────────────

  function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  function clearTaskState() {
    mapSeq++;
    constellation = null;
    mapLoading = false;
    explore = 'radar';
    taskLoadSeq++;
    taskSnapshot = null;
    externalApprovals = null;
    taskLoading = false;
    taskError = null;
    lastApprovalReceipt = null;
    lastApprovalTitle = null;
    lastLaunch = null;
    captureOpen = false;
  }

  async function loadExternalApprovals() {
    try {
      externalApprovals = await withTimeout(
        client.externalApprovalsList(),
        TASK_BRAIN_TIMEOUT_MS,
        'External approvals unavailable',
      );
    } catch {
      // Optional on older hosts; keep existing Task Brain deck usable.
    }
  }

  async function decideExternalCard(
    card: PendingExternalApprovalCard,
    decision: ExternalApprovalDecisionKind,
    note?: string,
  ) {
    busy = true;
    try {
      const contentHash = card.contentHash ?? '';
      const recheck = await client.recheck({
        kind: 'approveExternalCard',
        sourceId: card.sourceId,
        cardId: card.id,
        contentHash,
        decision,
      });
      const receipt = await client.externalApprovalDecide(
        card.sourceId,
        card.id,
        contentHash,
        decision,
        recheck,
        note ?? '',
      );
      if (externalApprovals) {
        externalApprovals = {
          ...externalApprovals,
          receiptCount: externalApprovals.receiptCount + 1,
          cards: externalApprovals.cards.map((c) =>
            c.sourceId === card.sourceId && c.id === card.id ? { ...c, sealedReceipt: receipt } : c,
          ),
        };
      }
      return receipt;
    } finally {
      busy = false;
    }
  }

  async function decideExternalBatch(
    sourceId: string,
    cardIds: string[],
    contentHashes: string[],
    decision: ExternalApprovalDecisionKind,
    note?: string,
  ) {
    busy = true;
    try {
      const recheck = await client.recheck({
        kind: 'approveExternalBatch',
        sourceId,
        cardIds,
        contentHashes,
        decision,
      });
      const batchResult = await client.externalApprovalBatchDecide(
        sourceId,
        cardIds,
        contentHashes,
        decision,
        recheck,
        note ?? '',
      );
      const receipts = batchResult.receipts;
      if (batchResult.truncated) {
        await loadExternalApprovals();
      } else if (externalApprovals) {
        const byCard = new Map(receipts.map((r) => [r.cardId, r]));
        externalApprovals = {
          ...externalApprovals,
          receiptCount: externalApprovals.receiptCount + (batchResult.totalReceipts ?? receipts.length),
          cards: externalApprovals.cards.map((c) =>
            c.sourceId === sourceId && byCard.has(c.id)
              ? { ...c, sealedReceipt: byCard.get(c.id)! }
              : c,
          ),
        };
      }
      return receipts;
    } finally {
      busy = false;
    }
  }

  async function loadTaskBrain() {
    const seq = ++taskLoadSeq;
    taskLoading = true;
    taskError = null;
    try {
      const snap = await withTimeout(
        client.taskBrainSnapshot(),
        TASK_BRAIN_TIMEOUT_MS,
        'Task Brain did not respond. This desk may be running an older Vantage.',
      );
      if (seq !== taskLoadSeq) return;
      taskSnapshot = snap;
    } catch (e) {
      if (seq !== taskLoadSeq) return;
      taskError = e instanceof Error ? e.message : String(e);
    } finally {
      if (seq === taskLoadSeq) taskLoading = false;
    }
  }

  function patchTask(taskId: string, patch: (item: TaskItem) => TaskItem) {
    const snap = taskSnapshot;
    if (!snap) return;
    taskSnapshot = {
      ...snap,
      items: snap.items.map((i) => (i.id === taskId ? patch(i) : i)),
      approvals: snap.approvals.map((i) => (i.id === taskId ? patch(i) : i)),
    };
  }

  async function decideTask(card: TaskItem, decision: ApprovalDecision) {
    busy = true;
    try {
      // External sends / deploys need a fresh passkey re-check bound to this exact task + decision.
      const recheck =
        decision.decision === 'approve' && approvalNeedsPasskey(card.approvalKind)
          ? await client.recheck({ kind: 'approveTaskAction', taskId: card.id, decision: 'approve' })
          : undefined;
      const receipt = await client.taskBrainApprove(card.id, decision, recheck);
      lastApprovalReceipt = receipt;
      lastApprovalTitle = card.title;
      const checkpoint: CheckpointState = {
        ...(card.checkpoint ?? {}),
        phase: receipt.phase,
        humanApproved: receipt.humanApproved,
        decision: receipt.decision,
        updatedAtMs: receipt.updatedAtMs,
      };
      const snap = taskSnapshot;
      if (snap) {
        const approvals = snap.approvals.filter((a) => a.id !== card.id);
        taskSnapshot = {
          ...snap,
          approvals,
          items: snap.items.map((i) => (i.id === card.id ? { ...i, checkpoint } : i)),
          stats: { ...snap.stats, approvalsPending: approvals.length },
        };
      }
    } finally {
      busy = false;
    }
  }

  function applyLaunch(item: TaskItem, action: 'port' | 'resume', result: AiLaunchResult) {
    lastLaunch = { taskId: item.id, title: item.title, action, result };
    patchTask(item.id, (i) => ({
      ...i,
      executor: 'ai-running',
      checkpoint: {
        ...(i.checkpoint ?? { humanApproved: false }),
        phase: 'ai-running',
        conversationId: result.conversationId ?? i.checkpoint?.conversationId ?? null,
        workerJobId: result.workerJobId ?? i.checkpoint?.workerJobId ?? null,
        updatedAtMs: Date.now(),
      },
    }));
  }

  async function portTask(item: TaskItem) {
    busy = true;
    try {
      const recheck = await client.recheck({ kind: 'portTask', taskId: item.id, resume: false });
      applyLaunch(item, 'port', await client.taskBrainPort(item.id, recheck));
    } finally {
      busy = false;
    }
  }

  async function resumeTask(item: TaskItem) {
    busy = true;
    try {
      const recheck = await client.recheck({ kind: 'portTask', taskId: item.id, resume: true });
      applyLaunch(item, 'resume', await client.taskBrainResume(item.id, recheck));
    } finally {
      busy = false;
    }
  }

  async function splitTask(item: TaskItem, subtasks: string[]) {
    busy = true;
    try {
      const childIds = await client.taskBrainSplit(item.id, subtasks);
      patchTask(item.id, (i) => ({
        ...i,
        checkpoint: {
          ...(i.checkpoint ?? { humanApproved: false }),
          phase: 'split',
          childIds,
          updatedAtMs: Date.now(),
        },
      }));
    } finally {
      busy = false;
    }
    // Pick up the linked child tasks from the desk.
    void loadTaskBrain();
  }

  function openExplore(view: ExploreView) {
    screen = 'radar';
    explore = view;
    if (view === 'constellation' || view === 'mirror') void loadConstellation();
  }

  async function loadConstellation() {
    const seq = ++mapSeq;
    mapLoading = true;
    try {
      const snapshot = await withTimeout(
        client.constellationSnapshot(), TASK_BRAIN_TIMEOUT_MS, 'Constellation unavailable',
      );
      if (seq === mapSeq) constellation = snapshot;
    } catch {
      if (seq === mapSeq) constellation = null;
    } finally {
      if (seq === mapSeq) mapLoading = false;
    }
  }

  async function checkoff(taskId: string) {
    await withTimeout(client.taskBrainCheckoff(taskId), TASK_BRAIN_TIMEOUT_MS, 'Check-off timed out');
    if (!signedIn) return;
    patchTask(taskId, (item) => ({ ...item, status: 'done' }));
    await loadTaskBrain();
  }

  async function deliverCaptures(currentId?: number): Promise<IntakeReceipt | null> {
    let current: IntakeReceipt | null = null;
    const { flushed } = await outbox.flush(async ({ id, text }) => {
      if (!signedIn) throw new Error('Sign in to submit');
      const receipt = await withTimeout(
        client.taskBrainIntake({ text, kind: 'note', targetQueue: 'auto' }),
        TASK_BRAIN_TIMEOUT_MS, 'Capture timed out',
      );
      if (!receipt) throw new Error('Missing capture receipt');
      // A refusal is final too. Never leave refused text queued for retry.
      if (id === currentId) current = receipt;
    });
    if (flushed && signedIn) void loadTaskBrain();
    return current;
  }

  async function submitIntake(text: string) {
    const id = await outbox.enqueue({ text, createdAtMs: Date.now() });
    return deliverCaptures(id);
  }

  const waiting = $derived(sessions.filter((s) => s.section === 'waiting'));
  const running = $derived(sessions.filter((s) => s.section === 'running'));
  const idle = $derived(sessions.filter((s) => s.section === 'idle'));
  const partialList = $derived(Object.values(partials).filter(Boolean));
  const availableLowerModes = $derived(activeChat ? lowerModes(activeChat.mode) : []);
  const showNav = $derived(signedIn !== null && NAV_SCREENS.includes(screen));
  const pendingApprovals = $derived(taskSnapshot?.approvals.length ?? 0);

  function withNote(decision: 'approve' | 'defer' | 'reject', note?: string): ApprovalDecision {
    return note ? { decision, note } : { decision };
  }
</script>

<div class="rc-shell" class:has-nav={showNav} data-testid="remote-app">
  {#if signedIn?.certExpiresSoon}
    <div class="rc-banner warn" role="status" data-testid="phone-cert-banner">
      The desk's HTTPS certificate expires within 14 days. Renew it at your desk.
    </div>
  {/if}

  {#if screen === 'auth'}
    <main class="rc-auth">
      <header class="rc-brand">
        <h1>Vantage</h1>
        <p class="rc-muted">Remote Control</p>
      </header>

      {#if disconnectedReason}
        <div class="rc-banner warn" role="status" data-testid="unreachable-banner">
          <strong>{disconnectedReason === 'Vantage is not reachable' ? 'Vantage is not reachable' : disconnectedReason}</strong>
          {#if lastSeenAt}
            <span> · last seen {formatRelative(lastSeenAt)}</span>
          {/if}
        </div>
        {#if canDraftOffline}
          <button class="rc-btn rc-tap" onclick={() => captureOpen = true}>Capture offline</button>
        {/if}
      {/if}

      {#if notice}
        <div class="rc-banner info" role="status">{notice}</div>
      {/if}

      {#if pairCode}
        <section class="rc-panel" data-testid="pair-panel">
          <h2>Pair this phone</h2>
          {#if pairStep === 'name'}
            <form onsubmit={startPairing}>
              <label class="rc-field">
                <span class="rc-label">Name this device (max 40 chars)</span>
                <input
                  class="rc-input"
                  type="text"
                  maxlength="40"
                  placeholder="My iPhone"
                  bind:value={pairName}
                  disabled={busy}
                  required
                />
              </label>
              <button type="submit" class="rc-btn primary full" disabled={busy}>
                {busy ? 'Sending…' : 'Continue'}
              </button>
            </form>
          {:else if pairStep === 'confirm'}
            <p>Confirm this 6-digit code on your desk:</p>
            <div class="rc-comparison" data-testid="pair-comparison">{pairComparison}</div>
            <p class="rc-muted">Waiting for confirmation at the desk, then unlock your phone to create its passkey…</p>
          {/if}
        </section>
      {:else}
        <section class="rc-panel" data-testid="signin-panel">
          <p class="rc-muted">
            Sign in with your phone's passkey over your private network. No conversation is stored on this phone.
          </p>
          <button
            type="button"
            class="rc-btn primary full"
            data-testid="phone-signin-btn"
            disabled={busy}
            onclick={handleSignIn}
          >
            {busy ? 'Unlocking…' : 'Sign in with passkey'}
          </button>
        </section>
      {/if}

      {#if error}
        <p class="rc-error" role="alert" data-testid="phone-error">{error}</p>
      {/if}
    </main>
  {:else if screen === 'sessions'}
    <header class="rc-topbar">
      <h1>Sessions</h1>
      <div class="rc-top-actions">
        <button type="button" class="rc-btn ghost small" disabled={busy} onclick={refreshSessions}>
          Refresh
        </button>
        <button type="button" class="rc-btn ghost small" data-testid="nav-devices" onclick={openDevices}>
          Devices
        </button>
      </div>
    </header>

    {#if listSource === 'host'}
      <div class="rc-banner info" data-testid="host-fallback-banner">
        Shown as Vantage's host sees it (desk sidebar is paused). Terminal status is omitted.
      </div>
    {/if}

    {#if error}
      <p class="rc-error pad" role="alert">{error}</p>
    {/if}

    <main class="rc-list">
      {#each [
        { label: 'Waiting on you', items: waiting, kind: 'waiting' },
        { label: 'Running', items: running, kind: 'running' },
        { label: 'Idle', items: idle, kind: 'idle' },
      ] as group (group.kind)}
        <section class="rc-section" data-testid="section-{group.kind}">
          <h2>{group.label} <span class="rc-count">{group.items.length}</span></h2>
          {#each group.items as item (item.id + (item.channelId ?? item.ptyId ?? ''))}
            {#if item.hostKind === 'chat' && item.channelId}
              <button
                type="button"
                class="rc-row"
                data-testid="session-row"
                onclick={() => openSession(item)}
              >
                <div class="rc-row-head">
                  <span class="rc-dot {group.kind}"></span>
                  <span class="rc-row-title">{item.title}</span>
                  {#if item.pendingCount > 0}
                    <span class="rc-pill ask">{item.pendingCount} ask</span>
                  {/if}
                </div>
                <div class="rc-row-meta">
                  <span>{item.project}</span>
                  <span>{item.adapter === 'acp' ? 'Antigravity' : item.adapter === 'local-native' ? 'Local model' : 'Claude'}</span>
                  {#if item.mode}<span>{item.mode}</span>{/if}
                  {#if item.keyed}<span class="rc-pill key">keyed</span>{/if}
                </div>
                {#if item.why}
                  <div class="rc-row-why">{item.why}</div>
                {/if}
              </button>
            {:else}
              <div class="rc-row static" data-testid="session-row-readonly">
                <div class="rc-row-head">
                  <span class="rc-dot {group.kind}"></span>
                  <span class="rc-row-title">{item.title}</span>
                  <span class="rc-pill">{item.hostKind === 'pty' ? 'Terminal' : 'Elsewhere'}</span>
                </div>
                <div class="rc-row-meta">
                  <span>{item.project}</span>
                  <span>
                    {item.hostKind === 'pty'
                      ? 'Status only · type at your desk'
                      : 'Running elsewhere · open at your desk'}
                  </span>
                </div>
                {#if item.hostKind === 'pty' && item.ptyId}
                  <div class="rc-row-end">
                    {#if confirmEndPty === item.ptyId}
                      <button
                        type="button"
                        class="rc-btn danger small"
                        disabled={busy}
                        onclick={() => handleEndPty(item.ptyId!)}
                      >
                        Confirm end terminal
                      </button>
                      <button type="button" class="rc-btn ghost small" onclick={() => (confirmEndPty = null)}>
                        Cancel
                      </button>
                    {:else}
                      <button
                        type="button"
                        class="rc-btn ghost small"
                        onclick={() => (confirmEndPty = item.ptyId!)}
                      >
                        End terminal
                      </button>
                    {/if}
                  </div>
                {/if}
              </div>
            {/if}
          {:else}
            <p class="rc-empty">None.</p>
          {/each}
        </section>
      {/each}
    </main>
  {:else if screen === 'chat' && activeChat}
    <header class="rc-topbar">
      <button type="button" class="rc-btn ghost small" data-testid="chat-back" onclick={backToSessions}>
        ← Back
      </button>
      <div class="rc-chat-head">
        <div class="rc-chat-title">{activeSession?.title ?? activeChat.channelId}</div>
        <div class="rc-chat-sub">
          {activeSession?.project ?? ''} · {activeChat.status} · mode: {activeChat.mode}
        </div>
      </div>
    </header>

    <div class="rc-toolbar">
      {#if activeChat.status === 'running'}
        <button type="button" class="rc-btn danger small" data-testid="phone-stop" disabled={busy} onclick={handleInterrupt}>
          Stop turn
        </button>
      {/if}
      {#if availableLowerModes.length > 0}
        <label class="rc-mode-pick">
          <span>Lower mode:</span>
          <select
            class="rc-select"
            data-testid="phone-lower-mode"
            disabled={busy}
            onchange={(e) => {
              const v = (e.currentTarget as HTMLSelectElement).value as PermissionMode;
              if (v) void handleLowerMode(v);
              (e.currentTarget as HTMLSelectElement).value = '';
            }}
          >
            <option value="">{activeChat.mode} ↓</option>
            {#each availableLowerModes as m (m)}
              <option value={m}>{m}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if confirmEnd}
        <button type="button" class="rc-btn danger small" data-testid="phone-end-confirm" disabled={busy} onclick={handleEndChat}>
          Confirm end
        </button>
        <button type="button" class="rc-btn ghost small" onclick={() => (confirmEnd = false)}>
          Cancel
        </button>
      {:else}
        <button type="button" class="rc-btn ghost small" data-testid="phone-end" onclick={() => (confirmEnd = true)}>
          End session
        </button>
      {/if}
    </div>

    {#if activeKeyed}
      <div class="rc-banner warn" data-testid="keyed-banner">
        Keyed session — view, stop, end, lower mode, or deny only. Replies and approvals are at your desk.
      </div>
    {/if}

    {#if error}
      <p class="rc-error pad" role="alert" data-testid="chat-error">{error}</p>
    {/if}

    <main class="rc-transcript" data-testid="phone-transcript">
      {#if hasMore}
        <button type="button" class="rc-btn ghost full" disabled={busy} onclick={loadEarlier}>
          Load earlier turns
        </button>
      {/if}

      {#each entries as entry, idx (entry.uuid ?? idx)}
        <article class="rc-entry {entry.role}" data-testid="phone-entry">
          <div class="rc-role">{entry.role === 'user' ? 'You' : 'Agent'}</div>
          {#each entry.blocks as block, bidx (bidx)}
            {#if block.kind === 'text' && block.text}
              <div class="rc-msg"><PlainText text={block.text} /></div>
            {:else if block.kind === 'tool_use'}
              <div class="rc-tool">
                <span class="rc-tool-name">{block.name}</span>
                {#if block.target}<span class="rc-tool-target">{block.target}</span>{/if}
              </div>
            {:else if block.kind === 'tool_result' && block.isError}
              <div class="rc-tool err"><PlainText text={block.preview} /></div>
            {/if}
          {/each}
        </article>
      {:else}
        <p class="rc-empty">No messages yet.</p>
      {/each}

      {#if partialList.length > 0}
        <article class="rc-entry assistant streaming">
          <div class="rc-role">Agent (streaming…)</div>
          {#each partialList as chunk, i (i)}
            <div class="rc-msg"><PlainText text={chunk} /></div>
          {/each}
        </article>
      {/if}

      {#if activeChat.pending.length > 0}
        <div class="rc-cards">
          {#each activeChat.pending as card (card.requestId)}
            {@const kind = classifyCard(card)}
            {#if kind === 'question'}
              <PhoneQuestionCard
                {card}
                mode={activeChat.mode}
                keyed={activeKeyed}
                {busy}
                onAnswer={(answers, free, joined) => handleAnswerQuestion(card, answers, free, joined)}
              />
            {:else if kind === 'plan'}
              <PhonePlanCard
                {card}
                mode={activeChat.mode}
                keyed={activeKeyed}
                {busy}
                onApprovePlan={() => handleApprovePlan(card)}
                onKeepPlanning={(note) => handleKeepPlanning(card, note)}
              />
            {:else}
              <PhonePermissionCard
                {card}
                mode={activeChat.mode}
                keyed={activeKeyed}
                {busy}
                onAllowOnce={() => handleAllowOnce(card)}
                onDeny={(note) => handleDeny(card, note)}
              />
            {/if}
          {/each}
        </div>
      {/if}

      {#if activeChat.unread.length > 0}
        <div class="rc-unread">
          <div class="rc-label">Sent, waiting for agent</div>
          {#each activeChat.unread as u (u.uuid)}
            <div class="rc-unread-row">
              <span class="rc-unread-text">{u.text}</span>
              <span class="rc-pill">{u.delivery}</span>
              <button
                type="button"
                class="rc-btn ghost small"
                disabled={busy}
                onclick={() => handleCancelUnread(u.uuid)}
              >
                Cancel
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </main>

    <footer class="rc-composer">
      {#if activeKeyed}
        <p class="rc-note">Replies to keyed sessions are at your desk.</p>
      {:else}
        <div class="rc-composer-meta">
          <span>
            Mode: <strong>{activeChat.mode}</strong>
            {#if needsRecheckForText(activeChat.mode)} · passkey required to send{/if}
          </span>
          {#if activeChat.status !== 'idle'}
            <div class="rc-delivery">
              <button
                type="button"
                class="rc-chip"
                class:active={delivery === 'steer'}
                onclick={() => (delivery = 'steer')}
              >
                Steer
              </button>
              <button
                type="button"
                class="rc-chip"
                class:active={delivery === 'queue'}
                onclick={() => (delivery = 'queue')}
              >
                Queue
              </button>
            </div>
          {/if}
        </div>
        <form class="rc-composer-form" onsubmit={handleSend}>
          <textarea
            class="rc-input"
            rows="2"
            data-testid="phone-composer"
            placeholder="Plain text reply (no / commands or @ mentions)…"
            bind:value={replyText}
            disabled={busy}
          ></textarea>
          <button
            type="submit"
            class="rc-btn primary"
            data-testid="phone-send"
            disabled={busy || !replyText.trim()}
          >
            {needsRecheckForText(activeChat.mode) ? 'Send (passkey)' : 'Send'}
          </button>
        </form>
      {/if}
    </footer>
  {:else if screen === 'devices'}
    <header class="rc-topbar">
      <button type="button" class="rc-btn ghost small" onclick={() => (screen = 'sessions')}>
        ← Sessions
      </button>
      <h1>Paired devices</h1>
    </header>

    {#if error}
      <p class="rc-error pad" role="alert">{error}</p>
    {/if}

    <main class="rc-list">
      <section class="rc-panel">
        <h2>Notifications on this phone</h2>
        <p class="rc-muted">
          Push alerts fire after a session waits 2 minutes while your desk is idle or locked, using Vantage's own words
          only. On iPhone, add this page to your Home Screen first.
        </p>
        <button
          type="button"
          class="rc-btn {pushSubscribed ? '' : 'primary'}"
          data-testid="phone-push-toggle"
          disabled={busy || (!pushSubscribed && !vapidPublicKey)}
          onclick={togglePush}
        >
          {pushSubscribed ? 'Disable push notifications' : 'Enable push notifications'}
        </button>
      </section>

      <section class="rc-panel">
        <h2>Devices</h2>
        {#each devices as dev (dev.id)}
          <div class="rc-device-row">
            <div>
              <strong>{dev.name}</strong>
              {#if dev.id === thisDeviceId}<span class="rc-pill">this phone</span>{/if}
              {#if dev.synced}
                <div class="rc-muted">synced: works on every device of that account</div>
              {/if}
            </div>
            {#if dev.id !== thisDeviceId}
              <button
                type="button"
                class="rc-btn danger small"
                data-testid="phone-revoke-device"
                disabled={busy}
                onclick={() => handleRevokeDevice(dev)}
              >
                Revoke (passkey)
              </button>
            {/if}
          </div>
        {/each}
      </section>

      <section class="rc-panel">
        <div class="rc-actions">
          <button type="button" class="rc-btn" data-testid="phone-signout" disabled={busy} onclick={handleSignOut}>
            Sign out
          </button>
          {#if confirmTurnOff}
            <button
              type="button"
              class="rc-btn danger"
              data-testid="phone-turnoff-confirm"
              disabled={busy}
              onclick={handleTurnOff}
            >
              Confirm: turn Remote Control off
            </button>
            <button type="button" class="rc-btn ghost" onclick={() => (confirmTurnOff = false)}>
              Cancel
            </button>
          {:else}
            <button
              type="button"
              class="rc-btn danger"
              data-testid="phone-turnoff"
              disabled={busy}
              onclick={() => (confirmTurnOff = true)}
            >
              Turn Remote Control off
            </button>
          {/if}
        </div>
        <p class="rc-muted">
          Turning Remote Control off signs out every phone immediately. Only your desk can turn it back on.
        </p>
      </section>
    </main>
  {:else if screen === 'radar'}
    <header class="rc-topbar">
      <h1>{explore === 'constellation' ? 'Constellation' : exploreViews[explore]}</h1>
      <div class="rc-top-actions">
        <button
          type="button"
          class="rc-btn ghost rc-tap"
          data-testid="radar-refresh"
          disabled={taskLoading || mapLoading}
          onclick={() => {
            void loadTaskBrain();
            if (explore === 'constellation' || explore === 'mirror') void loadConstellation();
          }}
        >
          {taskLoading ? 'Loading…' : 'Refresh'}
        </button>
        <button
          type="button"
          class="rc-btn primary rc-tap"
          data-testid="quick-capture-open"
          onclick={() => (captureOpen = true)}
        >
          + Capture
        </button>
      </div>
    </header>

    {#if error}
      <p class="rc-error pad" role="alert">{error}</p>
    {/if}

    <nav class="explore-nav" aria-label="Explore">
      {#each Object.keys(exploreViews) as view (view)}
        <button
          class="rc-btn rc-tap"
          class:ghost={explore !== view}
          class:primary={explore === view}
          aria-pressed={explore === view}
          data-testid={view === 'radar' ? 'explore-radar' : 'nav-tab-' + view}
          onclick={() => openExplore(view as ExploreView)}
        >{exploreViews[view as ExploreView]}</button>
      {/each}
    </nav>
    <main class="rc-list">
      {#if explore === 'constellation'}
        <ConstellationRemoteView snapshot={constellation} loading={mapLoading} />
      {:else if taskSnapshot}
        {#if taskError}
          <p class="rc-error" role="alert">{taskError}</p>
        {/if}
        {#if explore === 'checklist'}
          <ChecklistRemoteView items={taskSnapshot.items} onCheckoff={checkoff} />
        {:else if explore === 'mirror'}
          <MirrorRemoteView items={taskSnapshot.items} snapshot={constellation} loading={mapLoading} />
        {:else}
          <CashRadarCard radar={taskSnapshot.radar} generatedAtMs={taskSnapshot.generatedAtMs} />
        {/if}
      {:else}
        {@render taskBrainPlaceholder()}
      {/if}
    </main>
  {:else if screen === 'swipe'}
    <header class="rc-topbar">
      <h1>Approvals</h1>
      <div class="rc-top-actions">
        {#if pendingApprovals > 0}
          <span class="rc-pill ask">{pendingApprovals} waiting</span>
        {/if}
        <button
          type="button"
          class="rc-btn ghost rc-tap"
          data-testid="swipe-refresh"
          disabled={taskLoading}
          onclick={() => void loadTaskBrain()}
        >
          {taskLoading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
    </header>

    {#if error}
      <p class="rc-error pad" role="alert">{error}</p>
    {/if}

    <main class="rc-list">
      {#if taskSnapshot}
        {#if taskError}
          <p class="rc-error" role="alert">{taskError}</p>
        {/if}
        <ApprovalSwipeDeck
          cards={taskSnapshot.approvals}
          {busy}
          lastReceipt={lastApprovalReceipt}
          lastReceiptTitle={lastApprovalTitle}
          onApprove={(card, note) => decideTask(card, withNote('approve', note))}
          onDefer={(card, note) => decideTask(card, withNote('defer', note))}
          onReject={(card, note) => decideTask(card, withNote('reject', note))}
          onRequestEdit={(card, note) => decideTask(card, { decision: 'edit', note })}
        />
      {:else}
        {@render taskBrainPlaceholder()}
      {/if}
      {#if externalApprovals && (externalApprovals.cards.length > 0 || externalApprovals.truncated)}
        <RemoteApprovalTriage
          snapshot={externalApprovals}
          {busy}
          onDecide={decideExternalCard}
          onBatchDecide={decideExternalBatch}
          onRefresh={loadExternalApprovals}
        />
      {/if}
    </main>
  {:else if screen === 'brain'}
    {#if error}
      <p class="rc-error pad" role="alert">{error}</p>
    {/if}

    {#if taskSnapshot}
      <TaskBrainView
        items={taskSnapshot.items}
        stats={taskSnapshot.stats}
        warnings={taskSnapshot.warnings}
        generatedAtMs={taskSnapshot.generatedAtMs}
        {busy}
        loading={taskLoading}
        loadError={taskError}
        {lastLaunch}
        onPort={portTask}
        onSplit={splitTask}
        onResume={resumeTask}
        onExplore={openExplore}
        onOpenCapture={() => (captureOpen = true)}
        onRefresh={() => void loadTaskBrain()}
      />
    {:else}
      <header class="rc-topbar">
        <h1>Task Brain</h1>
      </header>
      <main class="rc-list">
        {@render taskBrainPlaceholder()}
      </main>
    {/if}
  {/if}

  {#if showNav}
    <nav class="rc-bottom-nav" data-testid="mobile-bottom-nav" aria-label="Primary">
      {#each NAV_TABS as tab (tab.id)}
        <button
          type="button"
          class="rc-tab"
          class:active={screen === tab.id}
          aria-current={screen === tab.id ? 'page' : undefined}
          data-testid="nav-tab-{tab.id}"
          onclick={() => goTab(tab.id)}
        >
          <span class="rc-tab-icon" aria-hidden="true">{@render navIcon(tab.id)}</span>
          <span class="rc-tab-label">{tab.label}</span>
          {#if tab.id === 'swipe' && pendingApprovals > 0}
            <span class="rc-tab-badge" data-testid="nav-swipe-badge">{pendingApprovals}</span>
          {/if}
        </button>
      {/each}
    </nav>
  {/if}

  {#if captureOpen && (signedIn || canDraftOffline)}
    <QuickCaptureSheet onSubmit={submitIntake} onClose={() => (captureOpen = false)} />
  {/if}
</div>

{#snippet taskBrainPlaceholder()}
  <section class="rc-panel" data-testid="task-brain-unavailable">
    {#if taskLoading}
      <p class="rc-muted" role="status">Loading Task Brain from your desk…</p>
    {:else}
      <h2>Task Brain unavailable</h2>
      <p class="rc-muted">
        {taskError ?? 'Not loaded yet.'} Sessions and devices still work normally.
      </p>
      <button type="button" class="rc-btn primary rc-tap" onclick={() => void loadTaskBrain()}>
        Retry
      </button>
    {/if}
  </section>
{/snippet}

{#snippet navIcon(id: NavTab)}
  <svg viewBox="0 0 24 24">
    {#if id === 'radar'}
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 12l6-6" />
    {:else if id === 'swipe'}
      <rect x="5" y="4" width="11" height="16" rx="2" />
      <path d="M8.5 12l2 2 3.5-4" />
      <path d="M19 7v10" />
    {:else if id === 'brain'}
      <path d="M4 6h16" />
      <path d="M4 12h16" />
      <path d="M4 18h10" />
    {:else if id === 'sessions'}
      <path d="M4 5h16v11H9l-5 4z" />
    {:else}
      <rect x="7" y="3" width="10" height="18" rx="2" />
      <path d="M11 18h2" />
    {/if}
  </svg>
{/snippet}
