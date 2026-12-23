export interface ExternalApprovalCard {
  id: string;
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
}

type Action = 'approve' | 'reject';
interface Decision {
  id: string;
  status: 'staged_approved' | 'staged_rejected';
  localOnly: true;
  note: string;
  childIds: string[];
}

export function createApprovalQueueStore(cards: ExternalApprovalCard[], options: { killSwitchLevel: number }) {
  const byId = new Map(cards.map(card => [card.id, card]));
  let staged = $state.raw<Decision[]>([]);
  let preview = $state.raw<{ src: string; title: string } | null>(null);

  function blockReason(card: ExternalApprovalCard) {
    if (card.promptInjectionFlags.length || card.childIds.some(id => byId.get(id)?.promptInjectionFlags.length)) {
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
      id, note, childIds: [...card.childIds], localOnly: true,
      status: action === 'approve' ? 'staged_approved' : 'staged_rejected',
    };
    staged = [...staged.filter(d => d.id !== id), decision];
    return decision;
  }

  return {
    cards, blockReason, stageDecision,
    pendingCount: () => cards.length - staged.length,
    stagedDecisions: () => staged,
    undo: (id: string) => { staged = staged.filter(d => d.id !== id); },
    killSwitchLevel: () => options.killSwitchLevel,
    lightbox: () => preview,
    openLightbox: (src: string, title: string) => { preview = { src, title }; },
    closeLightbox: () => { preview = null; },
  };
}
export type ApprovalQueue = ReturnType<typeof createApprovalQueueStore>;
