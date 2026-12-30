// Wrap & Roll's door to the backend (`wrap_and_roll`, src-tauri/src/wrap.rs), and the counts of what
// went wrong in a session that are kept with a wrap.

import { invoke } from '@tauri-apps/api/core';
import type { ChatUsage } from '../chat-types';
import type { HandoffPriority, TranscriptEntry } from '../types';

/** Counts and names only: never what anyone wrote, nor a path. Field names as wrap.rs reads them. */
export interface SessionFriction {
  model: string | null;
  provider: string | null;
  turns: number;
  tool_calls: number;
  tool_errors: number;
  retries: number;
  context_pct: number | null;
}

/** Field names as wrap.rs reads them. */
export interface WrapRequest {
  cwd: string;
  focus: string | null;
  /** Work-graph nodes to mark done. */
  done: string[];
  pr: number | null;
  /** With one, a handoff brief is written too. */
  pause_title: string | null;
  priority: HandoffPriority | null;
  next: string | null;
  /** Plan only: nothing is written. */
  dry_run: boolean;
  friction: SessionFriction | null;
}

/**
 * What scripts/wrap-and-roll/wrap.mjs says with `--json`, as far as it is shown. A repository may
 * carry a version of its own, so any of it may be missing.
 */
export interface WrapResult {
  dryRun?: boolean;
  graph?: { marked?: string[]; newlyUnblocked?: string[] } | null;
  /** The new state summary, in Markdown. */
  summary?: string;
  archive?: { file: string; entries: number; notes: boolean } | null;
  handoff?: string | null;
  writes?: { file: string; action: string; bytes: number }[];
  warnings?: string[];
}

export function wrapAndRoll(request: WrapRequest): Promise<WrapResult> {
  return invoke<WrapResult>('wrap_and_roll', { request });
}

/**
 * Counts over the entries given. A retry is a call to a tool whose last call in the same turn failed,
 * or a message the operator sent twice in a row.
 */
export function sessionFriction(
  entries: readonly TranscriptEntry[],
  about: { model: string | null; provider: string | null; usage: ChatUsage | null },
): SessionFriction {
  const { usage } = about;
  const counts = { turns: 0, tool_calls: 0, tool_errors: 0, retries: 0 };
  const toolOf = new Map<string, string>();
  const failed = new Set<string>();
  let lastSaid: string | null = null;
  for (const entry of entries) {
    if (entry.role === 'user' && entry.userKind === 'operator') {
      counts.turns++;
      failed.clear();
      const said = entry.blocks.map((block) => (block.kind === 'text' ? block.text : '')).join('\n').trim();
      if (said && said === lastSaid) counts.retries++;
      lastSaid = said;
    }
    for (const block of entry.blocks) {
      if (block.kind === 'tool_use') {
        counts.tool_calls++;
        if (failed.delete(block.name)) counts.retries++;
        if (block.id) toolOf.set(block.id, block.name);
      } else if (block.kind === 'tool_result') {
        const tool = toolOf.get(block.toolUseId ?? '');
        if (block.isError) {
          counts.tool_errors++;
          if (tool !== undefined) failed.add(tool);
        } else if (tool !== undefined) {
          failed.delete(tool);
        }
      }
    }
  }
  const full = usage?.contextUsed != null && usage.contextMax ? (usage.contextUsed / usage.contextMax) * 100 : null;
  return {
    model: about.model,
    provider: about.provider,
    ...counts,
    context_pct: full === null ? null : Math.round(full * 10) / 10,
  };
}
