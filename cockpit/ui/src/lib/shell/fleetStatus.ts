// How fleet units read in the interface: each phase's label and tone, and the counts the
// Fleet view's header, the status bar and the activity bar's badge share.

import { isTerminal, phaseClass, type Unit } from '../fleet';
import type { Phase } from '../types';
import type { StatusTone } from './statusbar.svelte';

/** A phase in plain words. */
export const PHASE_LABEL: Record<Phase, string> = {
  queued: 'Queued',
  provisioning: 'Provisioning',
  spec: 'Writing tests',
  awaiting_oracle_approval: 'Awaiting approval',
  building: 'Building',
  checking: 'Checking',
  reviewing: 'Reviewing',
  merge_check: 'Merge check',
  pr_open: 'Pull request open',
  done: 'Done',
  no_change: 'No change',
  failed: 'Failed',
  needs_human: 'Needs you',
  halted: 'Halted',
};

const TONE: Record<ReturnType<typeof phaseClass>, StatusTone> = {
  active: 'working',
  attention: 'waiting',
  good: 'ok',
  bad: 'error',
  idle: 'idle',
};

/** The tone of a phase, for a `ui-dot` or `ui-badge`. */
export function phaseTone(phase: Phase): StatusTone {
  return TONE[phaseClass(phase)];
}

export interface FleetCounts {
  /** Units still moving on their own: not finished and not parked on the operator. */
  running: number;
  /** Units parked until the operator acts: awaiting approval, needs you, or halted. */
  needYou: number;
  total: number;
}

export function fleetCounts(units: readonly Unit[]): FleetCounts {
  let running = 0;
  let needYou = 0;
  for (const u of units) {
    if (phaseClass(u.phase) === 'attention') needYou++;
    else if (!isTerminal(u.phase)) running++;
  }
  return { running, needYou, total: units.length };
}
