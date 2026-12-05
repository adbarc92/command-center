// Where a link in a transcript really goes. Both its text and its address are untrusted, and the
// webview has no status bar, so the app has to say it: see sanitize.ts and Conversation.svelte.

export const SAFE_HREF = /^(https?:\/\/|mailto:)/i;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Those that turn around the text after them, so that it is not read in the order it is written. */
const TURNS = /[\u202a-\u202e\u2066-\u2069]/g;
/** What leaves no mark: the same characters as in format.ts, but for those that break a line. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** Of those, the ones that take up room: an address can seem to end at one. */
const BLANK = /[\u115f\u1160\u2800\u3164\uffa0]/;
const MAX_LABEL = 500;
const MAX_PATH = 60;
const MAX_ADDRESS = 300;

function parse(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const PLAIN = /^[\x21-\x7e]+$/;

/** The address to open, in plain visible ASCII: as it is, or else as it is understood. Null for no link. */
export function linkTarget(href: string): string | null {
  const url = SAFE_HREF.test(href) ? parse(href)?.href : undefined;
  if (!url || !SAFE_HREF.test(url)) return null;
  if (PLAIN.test(href) && !href.includes('\\')) return href;
  return PLAIN.test(url) ? url : null;
}

/** An address for the reader: the host whole and apart, and as much of the rest as is of use. */
export function describeTarget(address: string): { host: string | null; address: string } {
  const url = parse(address);
  if (!url) return { host: null, address: cut(address, MAX_ADDRESS) };
  return { host: url.host || null, address: cut(url.href, MAX_ADDRESS) };
}

/** In one pass: the regular expression for it can take long on text made for that. */
function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return text.slice(0, end);
}

const bare = (host: string) => host.replace(/^www\./, '');

/** One address found in a link's text, `rest` being what follows the host. */
function agrees(host: string, rest: string, url: URL): boolean {
  const seen = parse(`${url.protocol}//${host}${rest}`);
  if (!seen || bare(seen.hostname) !== bare(url.hostname) || seen.port !== url.port) return false;
  const path = (u: URL, hash: boolean) => `${u.pathname}${u.search}${hash ? u.hash : ''}`.replace(/\/$/, '');
  const text = trimEnd(rest.replace(/^:\d+/, ''), ')]\'",;:!?');
  if (/^\.*$/.test(text) || text === '/') return true;
  if (text.endsWith('...')) {
    const start = parse(`${url.protocol}//${host}${text.slice(0, -3)}`);
    return !!start && path(url, true).startsWith(path(start, true));
  }
  const exact = parse(`${url.protocol}//${host}${text.replace(/\.$/, '')}`);
  return !!exact && path(exact, true) === path(url, !!exact.hash);
}

/** As it is read: look-alikes of the full stop and the slash become one, and what cannot be seen is taken out. */
function plain(text: string): string {
  return text.replace(UNSEEN, '').normalize('NFKC').replace(UNSEEN, '').replace(/。/g, '.').replace(/[\u2044\u2215\u29f8]/g, '/');
}

// What text touching a link must be made of to be read as part of the address in it. Letters of
// scripts that are written without spaces around a link are not among it.
const JOINED = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{N}\p{M}._~:/?#@&+=%\\-]*$/u;
const JOINED_MAIL = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{N}\p{M}._@+%-]*$/u;
const MAX_JOINED = 300;

/** The text that touches a link, before it or after it. Null when there is too much to say. */
function joined(text: string, forward: boolean, chars: RegExp): string | null {
  const points = Array.from(text);
  if (!forward) points.reverse();
  let out = '';
  for (const point of points) {
    const ch = point < '\u0080' ? point : plain(point);
    if (!chars.test(ch)) return out;
    out = forward ? out + ch : ch + out;
  }
  return text.length < MAX_JOINED ? out : null;
}

/** True when an address in the text, which is the link's up to `to` and what touches it, is not the link's. */
function namesAnother(text: string, to: number, url: URL): boolean {
  const run = /[\p{L}\p{N}\p{M}._-]+/gu;
  const rest = /[:/?#\\]\S*/y;
  for (let m = run.exec(text); m; m = run.exec(text)) {
    const word = trimEnd(m[0], '._-');
    const host = word.replace(/^[._-]+/, '');
    const end = m.index + word.length;
    const afterScheme = text.startsWith('://', m.index - 3);
    const isHost =
      afterScheme ||
      /^localhost$/i.test(host) ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      /[\p{L}\p{N}\p{M}_-]\.(?:xn--[a-z0-9-]+|\p{L}[\p{L}\p{M}]+)$/iu.test(host);
    if (!isHost) continue;
    rest.lastIndex = end;
    const tail = rest.exec(text)?.[0] ?? '';
    run.lastIndex = Math.max(run.lastIndex, end + tail.length);
    if (m.index >= to) {
      // After the link, which then may hold the beginning of the address: https://user@
      const between = text.slice(to, m.index);
      if (!afterScheme && text[m.index - 1] !== '@') continue;
      if (/[?#\\]/.test(between) || between.split('/').length > 3) continue;
    }
    const scheme = afterScheme ? /[a-z]*$/i.exec(text.slice(Math.max(0, m.index - 13), m.index - 3))![0].toLowerCase() : '';
    const sameScheme = !afterScheme || `${scheme}:` === url.protocol || (scheme === 'http' && url.protocol === 'https:');
    if (url.protocol === 'mailto:' || !sameScheme || !agrees(host, tail, url)) return true;
  }
  return false;
}

/** True when the text reads as an address, or names one, and the link goes somewhere else. */
function misleads(label: string, before: string, after: string, url: URL): boolean {
  if (url.username || url.password) return true; // https://known.example@other.example/
  const trimmed = label.trim();
  const mail = url.protocol === 'mailto:';
  const isMail = (text: string) => mail && `mailto:${text}`.toLowerCase() === url.href.toLowerCase();
  const text = plain(label);
  if (BLANK.test(label)) return true;
  // Only where the parser and a reader cannot differ: it drops tabs and line breaks, and keeps
  // look-alikes of the slash.
  const isAddress = PLAIN.test(trimmed) && SAFE_HREF.test(trimmed) && parse(trimmed)?.href === url.href;
  if (!isAddress && !isMail(trimmed)) {
    if (label.length > MAX_LABEL || /:\/\/\[/.test(text)) return true; // an IPv6 address
    if (namesAnother(text, text.length, url)) return true;
  }
  // The same of the whole word it is part of, which a reader sees as one.
  const chars = mail ? JOINED_MAIL : JOINED;
  const start = joined(before, false, chars);
  const rest = joined(after, true, chars);
  if (start === null || rest === null) return true;
  const end = trimEnd(rest, '._~:/?#@&+=%\\-');
  if (!text || (!start && !end)) return false;
  const whole = `${start}${text}${end}`;
  return !isMail(trimEnd(whole, '._-')) && namesAnother(whole, start.length + text.length, url);
}

const INLINE = new Set(['A', 'STRONG', 'EM', 'DEL', 'CODE']);

/** Makes the text of every link say where it goes, when it says or suggests somewhere else. */
export function labelLinks(root: DocumentFragment): void {
  let text = '';
  const links: { a: Element; from: number; to: number }[] = [];
  const read = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3 /* text */) {
        const value = child.nodeValue ?? '';
        const kept = value.replace(TURNS, '');
        if (kept !== value) child.nodeValue = kept;
        text += kept;
      }
      if (child.nodeType !== 1 /* element */) continue;
      const el = child as Element;
      const edge = INLINE.has(el.tagName) ? '' : '\n';
      const from = text.length;
      text += edge;
      read(el);
      text += edge;
      if (el.tagName === 'A') links.push({ a: el, from, to: text.length });
    }
  };
  read(root);
  for (const { a, from, to } of links) {
    const url = parse(a.getAttribute('href') ?? '');
    if (!url) continue;
    const before = text.slice(Math.max(0, from - MAX_JOINED), from);
    if (misleads(text.slice(from, to), before, text.slice(to, to + MAX_JOINED), url)) addTarget(a, url);
  }
}

function addTarget(a: Element, url: URL): void {
  // So that the text cannot turn around or swallow what is added after it.
  const walker = a.ownerDocument.createTreeWalker(a, 4 /* text */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    node.nodeValue = (node.nodeValue ?? '').replace(BIDI, '');
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  const shown = url.host ? `${url.protocol}//${url.host}${cut(path, MAX_PATH)}` : `${url.protocol}${cut(path, MAX_ADDRESS)}`;
  a.append(` (opens ${shown})`);
}
