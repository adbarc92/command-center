// Small pure helpers shared by the Sessions view: paths, titles, numbers, times, bytes.

import type { PtyInfo, SessionSummary } from './types';

/** Starts like a Windows path: a drive ("C:", "C:\x", "C:/x") or a UNC share ("\\host", "//host"). */
const WINDOWS_PATH = /^(?:[a-zA-Z]:(?:[\\/]|$)|\\\\|\/\/)/;

/**
 * No trailing slash (a bare drive root keeps its slash), and forward slashes in a Windows
 * path. In a Unix path a backslash is part of a name, and so are spaces at either end.
 */
export function normalizePath(path: string): string {
  const p = WINDOWS_PATH.test(path) ? path.replace(/\\/g, '/') : path;
  if (p.length <= 1) return p;
  if (/^[a-zA-Z]:\/?$/.test(p)) return p.endsWith('/') ? p : `${p}/`;
  return p.replace(/\/+$/, '');
}

/** The identity of a project folder. Windows paths compare without regard to case. */
export function projectKey(path: string): string {
  const p = normalizePath(path);
  return WINDOWS_PATH.test(p) ? p.toLowerCase() : p;
}

/**
 * The machine that Windows contacts to open this folder, or null for a local one. A path that
 * does not name a host outright stands for itself alone: a device path can still lead to one,
 * and Windows resolves "." and ".." first, even across the host's name. Only ASCII letters are
 * folded to lower case: consent is given per name, and more folding would let one name stand
 * for another (the Kelvin sign lower-cases to "k"). Show it with `displayHost`.
 */
export function networkHost(path: string): string | null {
  if (!/^(?:[\\/]{2}|\\\?\?\\)/.test(path)) return null;
  const rest = path.replace(/^[\\/]{2}\.(?=[\\/])/, ''); // that dot marks a device path
  if (/(?:^|[\\/])[. ]+(?:[\\/]|$)/.test(rest)) return asciiLower(path);
  const segments = asciiLower(path).split(/[\\/]+/).filter(Boolean);
  const [first, second, third] = segments;
  if (first !== '?' && first !== '.' && first !== '??') return first ?? path;
  return second === 'unc' && third ? third : segments.join('/');
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** Control, bidirectional, zero-width and other characters that leave no mark of their own. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const written = (ch: string): string => `\\u{${ch.codePointAt(0)!.toString(16)}}`;

/** The joiners and variation selectors inside an emoji, which are part of what is seen. */
function insideEmoji(ch: string, at: number, text: string): boolean {
  const before = text.slice(Math.max(0, at - 4), at);
  const after = text.slice(at + 1, at + 3);
  if (ch === '\ufe0f') return /\p{Extended_Pictographic}$/u.test(before) || (/[0-9#*]$/.test(before) && after.startsWith('\u20e3'));
  if (ch !== '\u200d') return false;
  return /\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?$/u.test(before) && /^\p{Extended_Pictographic}/u.test(after);
}

/**
 * Untrusted text as one line for the screen: whatever could hide in it or reorder it (control,
 * bidirectional and invisible characters, line breaks) is written out as `\u{202e}`. Every
 * title, folder and tooltip goes through here; applying it twice changes nothing more.
 */
export function displayText(text: string): string {
  return text.replace(UNSEEN, (ch, at: number, whole: string) => (insideEmoji(ch, at, whole) ? ch : written(ch)));
}

/** RFC 3492, of exactly these characters: mapping them first would hide which ones they are. */
function punycode(label: string): string {
  const digit = (d: number) => String.fromCharCode(d < 26 ? 97 + d : 22 + d);
  const points = Array.from(label, (ch) => ch.codePointAt(0)!);
  let out = points.filter((c) => c < 128).map((c) => String.fromCharCode(c)).join('');
  const basic = out.length;
  let handled = basic;
  if (basic > 0) out += '-';
  let n = 128;
  let delta = 0;
  let bias = 72;
  while (handled < points.length) {
    const next = Math.min(...points.filter((c) => c >= n));
    delta += (next - n) * (handled + 1);
    n = next;
    for (const c of points) {
      if (c < n) delta++;
      if (c !== n) continue;
      let q = delta;
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
        if (q < t) break;
        out += digit(t + ((q - t) % (36 - t)));
        q = Math.floor((q - t) / (36 - t));
      }
      out += digit(q);
      let d = Math.floor(delta / (handled === basic ? 700 : 2));
      d += Math.floor(d / (handled + 1));
      let k = 0;
      for (; d > 455; k += 36) d = Math.floor(d / 35);
      bias = k + Math.floor((36 * d) / (d + 38));
      delta = 0;
      handled++;
    }
    delta++;
    n++;
  }
  return `xn--${out}`;
}

/**
 * A host from `networkHost` for a decision, always in printable ASCII, so that it cannot look
 * like another one: a name with other characters is in punycode, a path or an endless name has
 * them written out.
 */
export function displayHost(host: string): string {
  const ascii = /[\\/]/.test(host)
    ? host
    : host.split('.').map((label) => (/[^\x00-\x7f]/.test(label) && label.length <= 63 ? punycode(label) : label)).join('.');
  return ascii.replace(/[^\x20-\x7e]/gu, written);
}

/** The address a link opens, in ASCII, and the host in it ('' when it has none). */
export function displayLink(url: string): { host: string; href: string } {
  try {
    const { host, href } = new URL(url);
    return { host, href: href.replace(/[^\x20-\x7e]/gu, written) };
  } catch {
    return { host: '', href: url.replace(/[^\x20-\x7e]/gu, written) };
  }
}
/** The last path segment, for display: what a project is called when it has no name of its own. */
export function folderName(path: string): string {
  const p = normalizePath(path);
  if (!p) return 'No folder';
  const segments = p.split('/').filter(Boolean);
  return displayText(segments[segments.length - 1] ?? p);
}

function oneLine(text: string | null | undefined): string {
  return displayText((text ?? '').replace(/\s+/g, ' ').trim());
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

/** How many midnights there are between two times, in the operator's own. */
function midnights(ms: number, nowMs: number): number {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  return Math.round((day(nowMs) - day(ms)) / 86_400_000);
}

/** "just now", "40 s ago", "12 min ago", "3 h ago", "5 d ago" by the calendar, then a date. */
export function relativeTime(ms: number, nowMs: number): string {
  const diff = nowMs - ms;
  if (diff < 10_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  if (diff < 30 * 86_400_000) return `${Math.max(1, midnights(ms, nowMs))} d ago`;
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
