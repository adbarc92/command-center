export interface ExternalApprovalCard {
  id: string;
  sourceId?: string;
  kind: string;
  priority: string;
  status: 'pending';
  title: string;
  summary: string;
  estimatedSpendUsd: number;
  dryRunSummary: string | null;
  screenshotPath: string | null;
  childIds: string[];
  promptInjectionFlags: string[];
  contentHash?: string;
}

export type ApprovalAction = 'approve' | 'reject' | 'defer';

export interface SealedApprovalReceipt {
  schemaVersion: number;
  receiptId: string;
  sourceId: string;
  cardId: string;
  decision: ApprovalAction;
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
  contentHash?: string;
  externalSendPerformed: boolean;
}

export interface ReviewedChildSnapshot {
  cardId: string;
  title: string;
  summary: string;
  estimatedSpendUsd: number;
  dryRunSummary: string | null;
}

export interface ApprovalDecisionInput {
  sourceId: string;
  cardId: string;
  decision: ApprovalAction;
  note: string;
  childIds: string[];
  promptInjectionFlags: string[];
  childPromptInjectionFlags: string[];
  killSwitchLevel: number;
  expectedContentHash?: string;
  reviewedTitle?: string;
  reviewedSummary?: string;
  reviewedEstimatedSpendUsd?: number;
  reviewedDryRunSummary?: string | null;
  reviewedChildren?: ReviewedChildSnapshot[];
}

export interface ApprovalSealTransport {
  decide(input: ApprovalDecisionInput): Promise<SealedApprovalReceipt>;
  decideBatch(inputs: ApprovalDecisionInput[]): Promise<SealedApprovalReceipt[]>;
}

type Action = 'approve' | 'reject';
interface Decision {
  id: string;
  status: 'staged_approved' | 'staged_rejected';
  localOnly: true;
  note: string;
  childIds: string[];
  receipt?: SealedApprovalReceipt;
}

export function createApprovalQueueStore(
  cards: ExternalApprovalCard[],
  options: {
    killSwitchLevel: number;
    sourceId?: string;
    transport?: ApprovalSealTransport;
    initialReceipts?: SealedApprovalReceipt[];
  },
) {
  const byId = new Map(cards.map(card => [card.id, card]));
  const defaultSourceId = options.sourceId ?? 'external-feed';
  let staged = $state.raw<Decision[]>([]);
  // Prototype-safe Map so card IDs like "constructor" or "toString" never collide with Object.prototype.
  let sealed = $state.raw<Map<string, SealedApprovalReceipt>>(new Map());
  let contentHashes = $state.raw<Map<string, string>>(
    new Map(cards.filter(c => c.contentHash).map(c => [c.id, c.contentHash!])),
  );
  let preview = $state.raw<{ src: string; title: string } | null>(null);

  function hydrateCardMeta(
    entries: Array<{
      id: string;
      sourceId: string;
      title?: string;
      summary?: string;
      estimatedSpendUsd?: number;
      dryRunSummary?: string | null;
      childIds?: string[];
      contentHash?: string;
      sealedReceipt?: SealedApprovalReceipt | null;
    }>,
  ) {
    if (!entries.length) return;
    const byEntryId = new Map(entries.map(e => [`${e.sourceId}\0${e.id}`, e]));
    const nextSealed = new Map(sealed);
    let sealedChanged = false;
    for (const entry of entries) {
      const card = byId.get(entry.id);
      if (!card) continue;
      const expectedSource = card.sourceId ?? defaultSourceId;
      if (entry.sourceId !== expectedSource) continue;
      // Only hydrate sealed status when the backend snapshot matches the exact displayed card
      // and its children, never blindly overwriting reviewed hashes from a newer async poll.
      const cardMatches =
        (entry.title === undefined || entry.title === card.title) &&
        (entry.summary === undefined || entry.summary === card.summary) &&
        (entry.estimatedSpendUsd === undefined ||
          Math.abs(entry.estimatedSpendUsd - card.estimatedSpendUsd) <= 1e-9) &&
        (entry.dryRunSummary === undefined ||
          (entry.dryRunSummary ?? null) === (card.dryRunSummary ?? null)) &&
        (entry.childIds === undefined ||
          (entry.childIds.length === card.childIds.length &&
            entry.childIds.every((cid, idx) => cid === card.childIds[idx]))) &&
        card.childIds.every(cid => {
          const dispChild = byId.get(cid);
          const snapChild = byEntryId.get(`${expectedSource}\0${cid}`);
          if (!dispChild || !snapChild) return false;
          return (
            (snapChild.title === undefined || snapChild.title === dispChild.title) &&
            (snapChild.summary === undefined || snapChild.summary === dispChild.summary) &&
            (snapChild.estimatedSpendUsd === undefined ||
              Math.abs(snapChild.estimatedSpendUsd - dispChild.estimatedSpendUsd) <= 1e-9) &&
            (snapChild.dryRunSummary === undefined ||
              (snapChild.dryRunSummary ?? null) === (dispChild.dryRunSummary ?? null))
          );
        });
      if (!cardMatches) continue;
      const r = entry.sealedReceipt;
      if (r && r.decision !== 'defer') {
        if (nextSealed.get(card.id)?.receiptId !== r.receiptId) {
          nextSealed.set(card.id, r);
          sealedChanged = true;
        }
      }
    }
    if (sealedChanged) sealed = nextSealed;
  }

  function hydrateReceipts(receipts: SealedApprovalReceipt[]) {
    if (!receipts.length) return;
    const next = new Map(sealed);
    let changed = false;
    for (const r of receipts) {
      if (r.decision === 'defer') continue;
      const card = byId.get(r.cardId);
      if (!card) continue;
      const expectedSource = card.sourceId ?? defaultSourceId;
      if (r.sourceId !== expectedSource) continue;
      const knownHash = contentHashes.get(card.id) ?? card.contentHash;
      if (r.contentHash && knownHash && r.contentHash !== knownHash) continue;
      if (next.get(card.id)?.receiptId !== r.receiptId) {
        next.set(card.id, r);
        changed = true;
      }
    }
    if (changed) sealed = next;
  }

  if (options.initialReceipts?.length) {
    hydrateReceipts(options.initialReceipts);
  }

  function childInjectionFlags(card: ExternalApprovalCard): string[] {
    const out: string[] = [];
    for (const cid of card.childIds) {
      const child = byId.get(cid);
      if (child?.promptInjectionFlags.length) out.push(...child.promptInjectionFlags);
    }
    return out;
  }

  function blockReason(card: ExternalApprovalCard) {
    if (card.promptInjectionFlags.length || childInjectionFlags(card).length) {
      return 'Approval blocked by prompt injection flags.';
    }
    return options.killSwitchLevel !== 0 ? 'Approval paused by kill switch.' : null;
  }

  function stageDecision(id: string, action: Action, note = ''): Decision {
    const card = byId.get(id);
    if (!card) throw new Error('Unknown approval.');
    const reason = blockReason(card);
    if (action === 'approve' && reason) throw new Error(reason);
    const decision: Decision = {
      id,
      note,
      childIds: [...card.childIds],
      localOnly: true,
      status: action === 'approve' ? 'staged_approved' : 'staged_rejected',
    };
    staged = [...staged.filter(d => d.id !== id), decision];
    return decision;
  }

  function toInput(card: ExternalApprovalCard, action: ApprovalAction, note: string): ApprovalDecisionInput {
    const reviewedChildren: ReviewedChildSnapshot[] = [];
    for (const cid of card.childIds) {
      const child = byId.get(cid);
      if (child) {
        reviewedChildren.push({
          cardId: child.id,
          title: child.title,
          summary: child.summary,
          estimatedSpendUsd: child.estimatedSpendUsd,
          dryRunSummary: child.dryRunSummary,
        });
      }
    }
    return {
      sourceId: card.sourceId ?? defaultSourceId,
      cardId: card.id,
      decision: action,
      note,
      childIds: [...card.childIds],
      promptInjectionFlags: [...card.promptInjectionFlags],
      childPromptInjectionFlags: childInjectionFlags(card),
      killSwitchLevel: options.killSwitchLevel,
      expectedContentHash: contentHashes.get(card.id) ?? card.contentHash,
      reviewedTitle: card.title,
      reviewedSummary: card.summary,
      reviewedEstimatedSpendUsd: card.estimatedSpendUsd,
      reviewedDryRunSummary: card.dryRunSummary,
      reviewedChildren,
    };
  }

  async function commitDecision(id: string, action: ApprovalAction, note = ''): Promise<SealedApprovalReceipt> {
    const card = byId.get(id);
    if (!card) throw new Error('Unknown approval.');
    const reason = blockReason(card);
    if (action === 'approve' && reason) throw new Error(reason);
    if (!options.transport) throw new Error('Approval seal bridge unavailable.');
    const receipt = await options.transport.decide(toInput(card, action, note));
    const nextSealed = new Map(sealed);
    nextSealed.set(id, receipt);
    sealed = nextSealed;
    if (action === 'approve' || action === 'reject') {
      const decision: Decision = {
        id,
        note,
        childIds: [...card.childIds],
        localOnly: true,
        status: action === 'approve' ? 'staged_approved' : 'staged_rejected',
        receipt,
      };
      staged = [...staged.filter(d => d.id !== id), decision];
    }
    return receipt;
  }

  async function commitBatch(ids: string[], action: ApprovalAction, note = ''): Promise<SealedApprovalReceipt[]> {
    if (!ids.length) throw new Error('Select at least one approval card.');
    if (!options.transport) throw new Error('Approval seal bridge unavailable.');
    const inputs: ApprovalDecisionInput[] = [];
    for (const id of ids) {
      const card = byId.get(id);
      if (!card) throw new Error(`Unknown approval: ${id}`);
      const reason = blockReason(card);
      if (action === 'approve' && reason) throw new Error(reason);
      inputs.push(toInput(card, action, note));
    }
    const receipts = await options.transport.decideBatch(inputs);
    const nextSealed = new Map(sealed);
    const nextStaged = [...staged];
    for (const receipt of receipts) {
      nextSealed.set(receipt.cardId, receipt);
      if (action === 'approve' || action === 'reject') {
        const idx = nextStaged.findIndex(d => d.id === receipt.cardId);
        const entry: Decision = {
          id: receipt.cardId,
          note,
          childIds: [...receipt.childIds],
          localOnly: true,
          status: action === 'approve' ? 'staged_approved' : 'staged_rejected',
          receipt,
        };
        if (idx >= 0) nextStaged[idx] = entry;
        else nextStaged.push(entry);
      }
    }
    sealed = nextSealed;
    staged = nextStaged;
    return receipts;
  }

  return {
    cards,
    blockReason,
    stageDecision,
    commitDecision,
    commitBatch,
    hydrateReceipts,
    hydrateCardMeta,
    hasSealBridge: () => Boolean(options.transport),
    sealedReceipt: (id: string) => sealed.get(id) ?? null,
    pendingCount: () =>
      cards.filter(c => !sealed.has(c.id) && !staged.some(d => d.id === c.id)).length,
    stagedDecisions: () => staged,
    undo: (id: string) => {
      if (sealed.has(id)) return;
      staged = staged.filter(d => d.id !== id);
    },
    killSwitchLevel: () => options.killSwitchLevel,
    lightbox: () => preview,
    openLightbox: (src: string, title: string) => { preview = { src, title }; },
    closeLightbox: () => { preview = null; },
  };
}

export type ApprovalQueue = ReturnType<typeof createApprovalQueueStore>;
