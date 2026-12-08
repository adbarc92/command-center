// Plain-text rendering and validation helpers for the Remote Control phone PWA.
// Agent text and plans are NEVER rendered through a Markdown or HTML parser; links are shown
// verbatim with their full URL and never opened automatically.

import type { CardClass, PendingCard, PermissionMode } from './types';

export interface PlainSegment {
  kind: 'text' | 'url';
  value: string;
}

const URL_RE = /https?:\/\/[^\s<>()]+/g;

/** Split untrusted text into plain text and verbatim http(s) URL spans (no HTML, no Markdown). */
export function splitPlainText(input: string): PlainSegment[] {
  const out: PlainSegment[] = [];
  let cursor = 0;
  for (const match of input.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      out.push({ kind: 'text', value: input.slice(cursor, start) });
    }
    const url = match[0];
    out.push({ kind: 'url', value: url });
    cursor = start + url.length;
  }
  if (cursor < input.length) {
    out.push({ kind: 'text', value: input.slice(cursor) });
  }
  return out;
}

/** Client-side mirror of Rust's `actions::check_plain_text` so the phone warns before sending. */
export function validatePlainReply(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return 'Write a message first.';
  if (trimmed.startsWith('/') || trimmed.startsWith('!') || trimmed.startsWith('#')) {
    return 'Slash commands and ! / # prefixes must be sent at your desk.';
  }
  if (/@\S/.test(text)) {
    return '@ file mentions must be sent at your desk.';
  }
  return null;
}

const MODE_ORDER: readonly PermissionMode[] = ['plan', 'default', 'acceptEdits', 'auto'];

/** Strictly lower modes than `current` (the only modes a phone may switch to). */
export function lowerModes(current: PermissionMode): PermissionMode[] {
  const idx = MODE_ORDER.indexOf(current);
  if (idx <= 0) return [];
  return MODE_ORDER.slice(0, idx).reverse();
}

export function needsRecheckForText(mode: PermissionMode): boolean {
  return mode === 'acceptEdits' || mode === 'auto';
}

export function classifyCard(card: PendingCard): CardClass {
  if (card.kind === 'question' || card.toolName === 'AskUserQuestion') return 'question';
  if (card.toolName === 'ExitPlanMode') return 'plan';
  return 'permission';
}

export function formatInputVerbatim(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input;
  if (typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    if (typeof rec.command === 'string') return rec.command;
    if (typeof rec.plan === 'string') return rec.plan;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function formatRelative(ms: number | undefined | null, now = Date.now()): string {
  if (!ms) return '';
  const diff = Math.max(0, Math.floor((now - ms) / 1000));
  if (diff < 60) return `${diff}s ago`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
