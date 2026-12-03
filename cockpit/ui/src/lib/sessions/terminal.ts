// The terminal widget behind a small interface, so the view does not depend on xterm.js
// directly: xterm is loaded on demand (it is the largest dependency of the view), and tests
// inject a fake because jsdom cannot lay a terminal out.

import type { IBufferCell, ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { platformShell } from './args';
import { findFileLinks, type FileLink } from './file-links';
import { platformOf, type Platform } from './keys';
import { dimRules } from './terminal-dim';

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalAdapter {
  /** Puts the terminal on screen. Called once, the first time its pane is visible. */
  open(container: HTMLElement): void;
  /**
   * Raw pty output. A chunk may end inside a UTF-8 sequence. Works before `open`. `parsed` is
   * called once these bytes, and nothing written after them, have been processed.
   */
  write(bytes: Uint8Array, parsed?: () => void): void;
  /**
   * What the operator types or pastes, and the terminal's own answers to queries in the output.
   * Returns the unsubscribe function.
   */
  onInput(handler: (data: string) => void): () => void;
  /**
   * Sizes the terminal to its container. Returns the new size, or null when the container
   * cannot be measured (it is hidden or not opened), in which case nothing changed.
   */
  fit(): TerminalSize | null;
  focus(): void;
  /** Where its cursor is on screen: 0 in the first row, 1 in the last. */
  cursorPlace?(): number;
  /** Scrolls through its output as a wheel does. The process is not told. */
  scroll?(event: Pick<WheelEvent, 'deltaY' | 'deltaMode'>): void;
  /** Forgets text that its own field has been given and it has not sent on. */
  clearInput?(): void;
  /** The look has changed while it runs, its font size too. Fit it afterwards. */
  setTheme?(theme: TerminalTheme): void;
  /**
   * Looks for text in its output, from the match it is on to the next or previous one, and marks
   * every match. `incremental`: the query is being typed, so the match it is on may grow.
   */
  find?(query: string, direction: 'next' | 'previous', incremental?: boolean): void;
  /** How many matches there are, and which of them it is on (-1 for none), after each `find`. */
  onFound?(handler: (found: FindResult) => void): () => void;
  /** Stops looking: no match is marked any more. */
  endFind?(): void;
  dispose(): void;
}

export interface FindResult {
  /** Of the match it is on, from 0; -1 when it is on none. */
  index: number;
  count: number;
}

export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  fontFamily: string;
  fontSize: number;
  /** The sixteen colours, by xterm's names. */
  ansi?: Readonly<Record<string, string>>;
  /** Text is lifted to at least this contrast; 1 leaves it as it is. */
  minContrast?: number;
  /** Dim text keeps at least this contrast. */
  dimContrast?: number;
  /** What finding text marks: every match, and the one it is on. As `#rrggbb`. */
  match?: string;
  activeMatch?: string;
}

export interface TerminalHooks {
  /** A link in the output was activated. */
  openLink(url: string): void;
  /** The pointer is over a link in the output (its real target), or has left it (null). */
  hoverLink?(url: string | null): void;
  /** Whether a key is the app's, and so not for the process. Without it, those of `viewShortcut` are. */
  ownsKey?(event: KeyboardEvent): boolean;
  /** A path in the output was Ctrl+clicked (Cmd+clicked on macOS). */
  openFile?(link: FileLink): void;
  /** The pointer is over a path in the output, or has left it (null). */
  hoverFile?(link: FileLink | null): void;
  /** The font is to be bigger (1), smaller (-1) or as it was (0). */
  zoom?(step: ZoomStep): void;
}

export type ZoomStep = 1 | -1 | 0;

/** `size` is the pty's size, when known: output that arrives before `open` is laid out at it. */
export type TerminalFactory = (
  theme: TerminalTheme,
  hooks: TerminalHooks,
  size?: TerminalSize,
) => Promise<TerminalAdapter>;

/** What Shift+Enter sends: a line end that Claude Code takes for a new line of the prompt. */
const NEWLINE = '\\\r\n';

/** The key for this letter: by what it types, or by its place where it types no Latin letter. */
function isLetter(event: KeyboardEvent, letter: string): boolean {
  const key = event.key.toLowerCase();
  return /^[a-z]$/.test(key) ? key === letter : event.code === `Key${letter.toUpperCase()}`;
}

/** What the view does with a key wherever the focus is, also inside a terminal. */
export type ViewShortcut = 'leave' | 'next' | 'previous';

/**
 * The few keys the view keeps for itself. A terminal has no code to send a process for any of
 * them, so nothing that runs in one can miss them; every other key goes to the process.
 */
export function viewShortcut(event: KeyboardEvent): ViewShortcut | null {
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null;
  if (event.key === 'PageDown') return 'next';
  if (event.key === 'PageUp') return 'previous';
  return isLetter(event, 'l') ? 'leave' : null;
}

/**
 * Clipboard text fit to be typed into a terminal: without control characters, or it could end
 * a bracketed paste early and have the rest taken for keystrokes. Tabs and line ends stay.
 */
export function pasteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** A picture on the clipboard: what a screenshot tool puts there. */
export function clipboardHasImage(data: Pick<DataTransfer, 'items' | 'files'> | Partial<Pick<DataTransfer, 'items' | 'files'>>): boolean {
  const image = (type: string) => type.startsWith('image/');
  return (
    Array.from(data.items ?? []).some((item) => item.kind === 'file' && image(item.type)) ||
    Array.from(data.files ?? []).some((file) => image(file.type))
  );
}

/**
 * What tells Claude Code to read a picture off the clipboard itself: Alt+V on Windows, Ctrl+V
 * elsewhere. A terminal cannot pass the picture on; only text can be typed.
 */
export function imagePasteKey(userAgent?: string): string {
  return platformShell(userAgent) === 'powershell' ? '\x1bv' : '\x16';
}

/** Ctrl+= (or +), Ctrl+- and Ctrl+0; Cmd on macOS. Not Ctrl+Shift+-, which is Ctrl+_ (undo). */
export function zoomStep(event: KeyboardEvent, platform: Platform = platformOf()): ZoomStep | null {
  const held = platform === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!held || event.altKey) return null;
  if (event.key === '=' || event.key === '+' || event.code === 'NumpadAdd') return 1;
  if (event.shiftKey) return null;
  if (event.key === '-' || event.code === 'NumpadSubtract') return -1;
  if (event.key === '0' || event.code === 'Numpad0') return 0;
  return null;
}

/** The terminal's font sizes, in pixels. */
export const FONT_SIZES = { min: 9, max: 24 } as const;

export function clampFontSize(px: number): number {
  return Math.min(FONT_SIZES.max, Math.max(FONT_SIZES.min, Math.round(px)));
}

/** How many rows a wrapped line is read across at most, to find a path that wraps. */
const MAX_WRAPPED_ROWS = 20;

/**
 * Paths to files in the output, found in the whole of a wrapped line. Ctrl+click (Cmd+click on
 * macOS) opens one, as in VS Code; a plain click is left to selecting text.
 */
export function fileLinkProvider(term: Pick<Terminal, 'buffer'>, hooks: Pick<TerminalHooks, 'openFile' | 'hoverFile'>): ILinkProvider {
  return {
    provideLinks(row, callback) {
      const buffer = term.buffer.active;
      let first = row - 1;
      while (first > 0 && row - 1 - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first--;
      let last = row - 1;
      while (last - first < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;
      // Each character of the text, by the cell it is in: wide ones take two, combined ones none.
      let text = '';
      const cells: { x: number; y: number; width: number }[] = [];
      let cell: IBufferCell | undefined;
      for (let y = first; y <= last; y++) {
        const line = buffer.getLine(y);
        if (!line) break;
        for (let x = 0; x < line.length; x++) {
          cell = line.getCell(x, cell);
          const width = cell?.getWidth() ?? 1;
          if (!cell || width === 0) continue;
          const chars = cell.getChars() || ' ';
          for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: y + 1, width });
          text += chars;
        }
      }
      const links: ILink[] = [];
      for (const found of findFileLinks(text)) {
        const start = cells[found.start];
        const end = cells[found.end - 1];
        if (!start || !end || end.y < row || start.y > row) continue;
        const { path, line, col } = found;
        const link: FileLink = line === undefined ? { path } : col === undefined ? { path, line } : { path, line, col };
        links.push({
          range: { start: { x: start.x, y: start.y }, end: { x: end.x + end.width - 1, y: end.y } },
          text: text.slice(found.start, found.end),
          decorations: { underline: true, pointerCursor: true },
          activate: (event) => {
            if (event.ctrlKey || event.metaKey) hooks.openFile?.(link);
          },
          hover: () => hooks.hoverFile?.(link),
          leave: () => hooks.hoverFile?.(null),
        });
      }
      callback(links.length ? links : undefined);
    },
  };
}

/** Reads the terminal's look from the design tokens in effect at `scope`. */
export function readTerminalTheme(scope: Element = document.documentElement): TerminalTheme {
  const css = getComputedStyle(scope);
  const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: token('--surface-0', 'black'),
    foreground: token('--fg', 'white'),
    cursor: token('--fg', 'white'),
    selection: token('--terminal-selection', 'gray'),
    fontFamily: token('--font-terminal', 'monospace'),
    fontSize: parseFloat(token('--fs-terminal', '13')) || 13,
    ansi: Object.fromEntries(
      ANSI.flatMap((name) => {
        const value = token(`--ansi-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, '');
        return value ? [[name, value]] : [];
      }),
    ),
    minContrast: parseFloat(token('--terminal-min-contrast', '1')) || 1,
    dimContrast: parseFloat(token('--terminal-dim-contrast', '')) || undefined,
    match: opaque(token('--terminal-selection', ''), token('--surface-0', '')),
    activeMatch: opaque(token('--accent', ''), token('--surface-0', '')),
  };
}

/** `#rrggbb`, or `#rrggbbaa` laid over `under`, as the `#rrggbb` it looks; undefined for anything else. */
export function opaque(colour: string, under: string): string | undefined {
  const top = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(colour.trim());
  if (!top) return undefined;
  const bottom = /^#([0-9a-f]{6})$/i.exec(under.trim());
  if (!top[2] || !bottom) return `#${top[1].toLowerCase()}`;
  const alpha = parseInt(top[2], 16) / 255;
  const channel = (hex: string, at: number) => parseInt(hex.slice(at, at + 2), 16);
  return `#${[0, 2, 4]
    .map((at) => Math.round(channel(top[1], at) * alpha + channel(bottom[1], at) * (1 - alpha)))
    .map((n) => n.toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * The width of one column in the terminal's font, or undefined where there is nothing to measure.
 * `size`: the operator's own font size, where they have chosen one.
 */
export function measureColumn(scope: Element, size?: number | null): number | undefined {
  const probe = document.createElement('span');
  const { fontFamily, fontSize: themed } = readTerminalTheme(scope);
  const fontSize = size ?? themed;
  probe.textContent = 'W'.repeat(32);
  probe.style.cssText = `position: absolute; visibility: hidden; white-space: pre; font: ${fontSize}px ${fontFamily}`;
  scope.append(probe);
  const { width } = probe.getBoundingClientRect();
  probe.remove();
  return width > 0 ? width / 32 : undefined;
}

const COLOURS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const ANSI = [...COLOURS, ...COLOURS.map((c) => `bright${c[0].toUpperCase()}${c.slice(1)}`)];

function xtermTheme(theme: TerminalTheme): Record<string, string> {
  return {
    ...theme.ansi,
    background: theme.background,
    foreground: theme.foreground,
    cursor: theme.cursor,
    cursorAccent: theme.background,
    selectionBackground: theme.selection,
  };
}

/** The stylesheet of all terminals: they share one look. */
let dimSheet: HTMLStyleElement | null = null;

/** Has dim text readable: xterm shows it at half strength, however little contrast that leaves. */
function dimStyles(theme: TerminalTheme): void {
  if (!dimSheet) {
    dimSheet = document.createElement('style');
    document.head.append(dimSheet);
  }
  const css = dimRules(theme);
  if (dimSheet.textContent !== css) dimSheet.textContent = css;
}

/**
 * Whether the graphics card may draw this terminal. Not where there is no WebGL 2 (jsdom, some
 * remote desktops), and not while dim text has colours of its own: those are rules for the page's
 * own drawing (see terminal-dim.ts), and WebGL would draw dim text at half strength again.
 */
export function mayDrawFast(theme: TerminalTheme): boolean {
  return typeof WebGL2RenderingContext !== 'undefined' && dimRules(theme) === '';
}

/** How matches found are marked: all alike, the one it is on outlined in the accent. */
function findMarks(theme: TerminalTheme) {
  const match = theme.match ?? '#555555';
  const active = theme.activeMatch ?? '#aaaaaa';
  return {
    matchBackground: match,
    activeMatchBackground: match,
    activeMatchBorder: active,
    matchOverviewRuler: match,
    activeMatchColorOverviewRuler: active,
  };
}

/** The real terminal. Imports xterm.js and its stylesheet the first time it is called. */
export const xtermFactory: TerminalFactory = async (theme, hooks, size) => {
  const [{ Terminal }, { FitAddon }, { WebLinksAddon }, { SearchAddon }, { Unicode11Addon }, webgl] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-web-links'),
    import('@xterm/addon-search'),
    import('@xterm/addon-unicode11'),
    // Only a faster way to draw: without it, the terminal draws as before.
    mayDrawFast(theme) ? import('@xterm/addon-webgl').catch(() => null) : null,
    import('@xterm/xterm/css/xterm.css'),
  ]);

  dimStyles(theme);
  let look = theme;
  const term = new Terminal({
    ...size,
    fontFamily: theme.fontFamily,
    fontSize: theme.fontSize,
    lineHeight: 1.2,
    scrollback: 10_000,
    cursorBlink: false,
    // The Unicode 11 widths and the marks of matches found are xterm's "proposed" API.
    allowProposedApi: true,
    // OSC 8 hyperlinks. Without this xterm asks with confirm() and opens a window itself.
    // Their text can say anything, so where they lead is shown while the pointer is on one.
    linkHandler: {
      activate: (_event, uri) => hooks.openLink(uri),
      hover: (_event, uri) => hooks.hoverLink?.(uri),
      leave: () => hooks.hoverLink?.(null),
    },
    minimumContrastRatio: theme.minContrast ?? 1,
    theme: xtermTheme(theme),
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(
    new WebLinksAddon((_event, uri) => hooks.openLink(uri), {
      hover: (_event, uri) => hooks.hoverLink?.(uri),
      leave: () => hooks.hoverLink?.(null),
    }),
  );
  // After the web addresses: a path inside one is part of it, not a file.
  term.registerLinkProvider(fileLinkProvider(term, hooks));
  // Emoji and other wide characters take the room that programs such as Claude Code count for them.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  const search = new SearchAddon();
  term.loadAddon(search);

  // Ctrl+C copies when text is selected, as terminals on Windows do; otherwise it interrupts.
  // Ctrl+V pastes on Windows, where no program expects it; elsewhere agents take images with it.
  // Ctrl+Shift+V pastes everywhere. The browser does the pasting: it arrives at `onpaste` below.
  term.attachCustomKeyEventHandler((event) => {
    if (hooks.ownsKey ? hooks.ownsKey(event) : viewShortcut(event)) return false;
    if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && event.keyCode !== 229) {
      // Its key press as well, and the line end the browser would put into the field.
      if (event.type !== 'keyup') event.preventDefault();
      if (event.type === 'keydown') term.input(NEWLINE);
      return false;
    }
    const zoom = zoomStep(event);
    if (zoom !== null && hooks.zoom) {
      // Not the browser's own zoom of the whole window.
      event.preventDefault();
      if (event.type === 'keydown') hooks.zoom(zoom);
      return false;
    }
    const control = event.type === 'keydown' && event.ctrlKey && !event.altKey && !event.metaKey;
    if (control && event.key === 'Backspace' && !event.shiftKey) {
      // The word before the cursor goes, as Ctrl+W takes it; xterm would send a plain backspace.
      event.preventDefault();
      term.input('\x17');
      return false;
    }
    if (control && isLetter(event, 'v') && (event.shiftKey || platformShell() === 'powershell')) return false;
    if (control && isLetter(event, 'c') && term.hasSelection()) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
      term.clearSelection();
      return false;
    }
    return true;
  });

  // Before xterm's own listeners, which pass control characters on.
  const onpaste = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.stopPropagation();
    const raw = event.clipboardData.getData('text/plain');
    // A picture and no text: Claude Code reads the clipboard itself when it is told to.
    if (!raw && clipboardHasImage(event.clipboardData)) {
      term.input(imagePasteKey());
      return;
    }
    const text = pasteText(raw);
    if (text) term.paste(text);
  };
  let container: HTMLElement | null = null;

  /** Drawn by the graphics card where it can be; by the page (xterm's DOM renderer) otherwise. */
  function drawFast(): void {
    if (!webgl) return;
    try {
      const addon = new webgl.WebglAddon();
      // The graphics card can take the context back (a driver update, too many of them open).
      addon.onContextLoss(() => addon.dispose());
      term.loadAddon(addon);
    } catch {
      // The DOM renderer goes on drawing.
    }
  }

  const findHandlers = new Set<(found: FindResult) => void>();
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    for (const h of findHandlers) h({ index: resultIndex, count: resultCount });
  });

  let opened = false;
  let scrolled = 0;
  return {
    open(element) {
      container = element;
      element.addEventListener('paste', onpaste, true);
      term.open(element);
      opened = true;
      drawFast();
    },
    write(bytes, parsed) {
      term.write(bytes, parsed);
    },
    onInput(handler) {
      const sub = term.onData(handler);
      return () => sub.dispose();
    },
    fit() {
      if (!opened) return null;
      const proposed = fitAddon.proposeDimensions();
      if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return null;
      if (proposed.cols < 2 || proposed.rows < 1) return null;
      fitAddon.fit();
      return { cols: term.cols, rows: term.rows };
    },
    focus() {
      term.focus();
    },
    cursorPlace() {
      const { cursorY, baseY, viewportY } = term.buffer.active;
      return term.rows > 1 ? Math.min(1, Math.max(0, (cursorY + baseY - viewportY) / (term.rows - 1))) : 0;
    },
    scroll({ deltaY, deltaMode }) {
      // In pixels, lines or pages; what is left of a line counts towards the next one.
      const lines = deltaMode === 0 ? deltaY / (look.fontSize * 1.2) : deltaMode === 1 ? deltaY : deltaY * term.rows;
      scrolled += lines;
      const whole = Math.trunc(scrolled);
      scrolled -= whole;
      if (whole !== 0) term.scrollLines(whole);
    },
    clearInput() {
      if (term.textarea) term.textarea.value = '';
    },
    setTheme(next) {
      dimStyles(next);
      term.options.theme = xtermTheme(next);
      term.options.minimumContrastRatio = next.minContrast ?? 1;
      if (next.fontSize !== look.fontSize) term.options.fontSize = next.fontSize;
      if (next.fontFamily !== look.fontFamily) term.options.fontFamily = next.fontFamily;
      look = next;
    },
    find(query, direction, incremental = false) {
      if (!query) {
        search.clearDecorations();
        for (const h of findHandlers) h({ index: -1, count: 0 });
        return;
      }
      const options = { incremental, decorations: findMarks(look) };
      if (direction === 'next') search.findNext(query, options);
      else search.findPrevious(query, options);
    },
    onFound(handler) {
      findHandlers.add(handler);
      return () => findHandlers.delete(handler);
    },
    endFind() {
      search.clearDecorations();
      term.clearSelection();
    },
    dispose() {
      container?.removeEventListener('paste', onpaste, true);
      findHandlers.clear();
      term.dispose();
    },
  };
};
