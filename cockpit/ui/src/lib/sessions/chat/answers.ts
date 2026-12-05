// What a card's buttons answer with: the SDK's own `PermissionResult`.

import type { PendingRequest, PermissionResult } from '../chat-types';

const input = (req: PendingRequest) => (req.input ?? {}) as Record<string, unknown>;

export function allowOnce(req: PendingRequest): PermissionResult {
  return { behavior: 'allow', updatedInput: input(req) };
}

/** The rules Claude Code suggests, kept for this session only. */
export function allowSession(req: PendingRequest): PermissionResult {
  const updatedPermissions = (req.suggestions ?? []).map((s) => ({ ...(s as object), destination: 'session' }));
  return { behavior: 'allow', updatedInput: input(req), updatedPermissions };
}

/** The rules Claude Code suggests, each saved where it says. */
export function allowAlways(req: PendingRequest): PermissionResult {
  return { behavior: 'allow', updatedInput: input(req), updatedPermissions: [...(req.suggestions ?? [])] };
}

export function deny(_req: PendingRequest, note?: string): PermissionResult {
  return { behavior: 'deny', message: note || 'The operator denied this.' };
}

export function answerQuestions(req: PendingRequest, answers: Record<string, string | string[]>): PermissionResult {
  return { behavior: 'allow', updatedInput: { questions: req.questions, answers } };
}

/** Approving ends plan mode in `default`; the mode goes with the answer so that nothing runs between. */
export function approvePlan(req: PendingRequest, mode: 'auto' | 'default'): PermissionResult {
  return { behavior: 'allow', updatedInput: input(req), updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] };
}

export function keepPlanning(req: PendingRequest, note?: string): PermissionResult {
  return deny(req, note);
}
