// Paths to files, as a terminal prints them and as a conversation links to them. Pure: no DOM, so
// the Markdown worker can use it too.
//
// What is found here is only text that looks like a path. Whether it is a file, and which one, is
// the backend's to say (`open_in_editor`): it resolves a relative path against the session's
// folder and the folders above it, opens an existing file only in an editor or its folder, and
// for a folder, or a path that is not there, opens the nearest folder in the file manager.

export interface FileLink {
  /** As written: absolute, or relative to the session's folder. Either slash. */
  path: string;
  line?: number;
  col?: number;
}

export interface FoundFileLink extends FileLink {
  /** Where it is in the text searched, as string indices: `start` up to but not including `end`. */
  start: number;
  end: number;
}

/** One name in a path. Brackets are allowed: some frameworks name folders `[id]`. */
const SEG = String.raw`[\p{L}\p{N}\p{M}_.$@+~\-\[\]]+`;
const NUM = String.raw`\d{1,9}`;
const CANDIDATE = new RegExp(
  // Not in the middle of a name, nor right after a scheme or a host's colon.
  String.raw`(?<![\p{L}\p{N}\p{M}_.$@+~\-\[\]/\\:])` +
    String.raw`((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/](?![\\/]))?(?:${SEG}[\\/])*${SEG})` +
    String.raw`(?::(${NUM})(?::(${NUM}))?|\((${NUM})(?:,\s?(${NUM}))?\))?`,
  'gu',
);
const URL_SPAN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]*/gi;
/** An extension with a letter in it: `.ts`, `.gitignore`, not `.0`. */
const EXTENSION = /\.[\p{L}\p{N}]*\p{L}[\p{L}\p{N}]*$/u;
/** Longer lines than this are searched only this far. */
const MAX_TEXT = 4000;

const count = (text: string, ch: string) => text.split(ch).length - 1;

/** The brackets around a path that are not part of it: `[src/a.ts]`, `[src/a.ts:12]`. */
function unbracket(path: string): { path: string; from: number } {
  let from = 0;
  for (;;) {
    const opens = count(path, '[');
    const closes = count(path, ']');
    if (path.startsWith('[') && path.endsWith(']') && path.length > 1) {
      path = path.slice(1, -1);
      from++;
    } else if (path.startsWith('[') && opens > closes) {
      path = path.slice(1);
      from++;
    } else if (path.endsWith(']') && closes > opens) {
      path = path.slice(0, -1);
    } else {
      return { path, from };
    }
  }
}

/** Whether a path found in running text is taken for one. Links in a conversation need not be. */
function looksLikeFile(path: string, hasLine: boolean): boolean {
  const last = path.split(/[\\/]/).pop() ?? '';
  if (!last || /^\.+$/.test(last)) return false; // a folder
  if (/^[A-Za-z]:[\\/]/.test(path) || /^\.{1,2}[\\/]/.test(path)) return true;
  // Words such as and/or, TCP/IP and 12/05/2026 are not files, nor is a name on its own.
  if (!/[\\/]/.test(path) || !/\p{L}/u.test(path)) return false;
  return hasLine || EXTENSION.test(last);
}

/** The paths to files in one line of text, in order. */
export function findFileLinks(text: string): FoundFileLink[] {
  const line = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
  const urls = [...line.matchAll(URL_SPAN)].map((m) => [m.index, m.index + m[0].length] as const);
  const links: FoundFileLink[] = [];
  for (const m of line.matchAll(CANDIDATE)) {
    const lineText = m[2] ?? m[4];
    const colText = m[3] ?? m[5];
    let { path, from } = unbracket(m[1]);
    const start = m.index + from;
    let end = start + path.length;
    if (lineText !== undefined && from + path.length === m[1].length) {
      end = m.index + m[0].length;
    } else if (lineText === undefined) {
      // The full stop that ends a sentence.
      const trimmed = path.replace(/(?<=[^.\\/])\.+$/, '');
      end -= path.length - trimmed.length;
      path = trimmed;
    }
    const hasLine = lineText !== undefined && end === m.index + m[0].length;
    if (!path || !looksLikeFile(path, hasLine)) continue;
    if (urls.some(([a, b]) => start < b && end > a)) continue;
    const link: FoundFileLink = { path, start, end };
    if (hasLine) {
      link.line = Number(lineText);
      if (colText !== undefined) link.col = Number(colText);
    }
    links.push(link);
  }
  return links;
}

/** `#L12`, `#L12C4` and `#L12-L20`, as GitHub and VS Code write a place in a file. */
const LINE_FRAGMENT = /^L(\d{1,9})(?:C(\d{1,9}))?(?:-.*)?$/;
const LINE_SUFFIX = /^(.*?)(?::(\d{1,9})(?::(\d{1,9}))?)?$/s;
/** `\\server\share`, `//server`, and the same with the slashes mixed: Windows reads `/\server` too. */
const TWO_SLASHES = /^[\\/]{2}/;

/**
 * The file a link in a conversation points to, or null when its address is not a path: a web
 * address, any other scheme, a place in the page, a folder, or a share on another machine.
 */
export function fileLinkOf(href: string): FileLink | null {
  if (/\p{Cc}/u.test(href)) return null;
  const raw = href.trim();
  if (!raw || TWO_SLASHES.test(raw) || raw.includes('?')) return null;
  const hash = raw.indexOf('#');
  const fragment = hash < 0 ? '' : raw.slice(hash + 1);
  let path = hash < 0 ? raw : raw.slice(0, hash);
  try {
    path = decodeURI(path);
  } catch {
    // Left as it is written.
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(path) || /^[A-Za-z]:(?![\\/])/.test(path)) return null; // a scheme
  if (TWO_SLASHES.test(path) || /\p{Cc}/u.test(path)) return null;
  const [, file, lineText, colText] = LINE_SUFFIX.exec(path)!;
  const last = file.split(/[\\/]/).pop() ?? '';
  if (!last || /^\.+$/.test(last)) return null;
  const link: FileLink = { path: file };
  const place = LINE_FRAGMENT.exec(fragment);
  const line = lineText ?? place?.[1];
  const col = lineText !== undefined ? colText : place?.[2];
  if (line !== undefined) link.line = Number(line);
  if (line !== undefined && col !== undefined) link.col = Number(col);
  return link;
}

/** `path`, `path:line` or `path:line:col`. */
export function fileLinkText({ path, line, col }: FileLink): string {
  if (line === undefined) return path;
  return col === undefined ? `${path}:${line}` : `${path}:${line}:${col}`;
}
