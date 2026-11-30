// Small pure helpers shared by the Sessions view: paths, titles, numbers, times, bytes.

import type { PtyInfo, SessionSummary } from './types';

/** Forward slashes, no trailing slash (a bare drive root keeps its slash). */
export function normalizePath(path: string): string {
  const p = path.trim().replace(/\\/g, '/');
  if (p.length <= 1) return p;
  if (/^[a-zA-Z]:\/?$/.test(p)) return p.endsWith('/') ? p : `${p}/`;
  return p.replace(/\/+$/, '');
}

/** The identity of a project folder. Drive-letter paths compare without regard to case. */
export function projectKey(path: string): string {
  const p = normalizePath(path);
  return /^[a-zA-Z]:\//.test(p) ? p.toLowerCase() : p;
}

/** The last path segment: what a project is called when it has no name of its own. */
export function folderName(path: string): string {
  const p = normalizePath(path);
  if (!p) return 'No folder';
  const segments = p.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? p;
}

function oneLine(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** A session's display title: its own title, else its last prompt, else a fixed fallback. */
export function sessionTitle(s: Pick<SessionSummary, 'title' | 'lastPrompt'>): string {
  return oneLine(s.title) || oneLine(s.lastPrompt) || 'Untitled session';
}

/** A plain terminal's display title. */
export function terminalTitle(pty: Pick<PtyInfo, 'title'>): string {
  return oneLine(pty.title) || 'Terminal';
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** 950 -> "950", 18 400 -> "18.4k", 182 000 -> "182k", 1 250 000 -> "1.3M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** "just now", "40 s ago", "12 min ago", "3 h ago", "5 d ago", then a date. */
export function relativeTime(ms: number, nowMs: number): string {
  const diff = nowMs - ms;
  if (diff < 10_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} d ago`;
  return new Date(ms).toLocaleDateString();
}

export function absoluteTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

/** Base64 to raw bytes. The bytes may end inside a UTF-8 sequence; the terminal copes. */
export function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** A failure in words, whatever shape the backend rejected with. */
export function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
