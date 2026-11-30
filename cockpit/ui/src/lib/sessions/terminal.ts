// The terminal widget behind a small interface, so the view does not depend on xterm.js
// directly: xterm is loaded on demand (it is the largest dependency of the view), and tests
// inject a fake because jsdom cannot lay a terminal out.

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
  dispose(): void;
}

export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  fontFamily: string;
  fontSize: number;
}

export interface TerminalHooks {
  /** A link in the output was activated. */
  openLink(url: string): void;
}

export type TerminalFactory = (theme: TerminalTheme, hooks: TerminalHooks) => Promise<TerminalAdapter>;

/** Reads the terminal's look from the design tokens in effect at `scope`. */
export function readTerminalTheme(scope: Element = document.documentElement): TerminalTheme {
  const css = getComputedStyle(scope);
  const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: token('--surface-0', 'black'),
    foreground: token('--fg', 'white'),
    cursor: token('--fg', 'white'),
    selection: token('--accent-wash', 'gray'),
    fontFamily: token('--font-terminal', 'monospace'),
    fontSize: parseFloat(token('--fs-md', '13')) || 13,
  };
}

/** The real terminal. Imports xterm.js and its stylesheet the first time it is called. */
export const xtermFactory: TerminalFactory = async (theme, hooks) => {
  const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-web-links'),
    import('@xterm/xterm/css/xterm.css'),
  ]);

  const term = new Terminal({
    fontFamily: theme.fontFamily,
    fontSize: theme.fontSize,
    lineHeight: 1.2,
    scrollback: 10_000,
    cursorBlink: false,
    allowProposedApi: false,
    // OSC 8 hyperlinks. Without this xterm asks with confirm() and opens a window itself.
    linkHandler: { activate: (_event, uri) => hooks.openLink(uri) },
    theme: {
      background: theme.background,
      foreground: theme.foreground,
      cursor: theme.cursor,
      cursorAccent: theme.background,
      selectionBackground: theme.selection,
    },
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new WebLinksAddon((_event, uri) => hooks.openLink(uri)));

  // Ctrl+C copies when text is selected, as terminals on Windows do; otherwise it interrupts.
  term.attachCustomKeyEventHandler((event) => {
    const copy =
      event.type === 'keydown' && event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'c';
    if (copy && term.hasSelection()) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
      term.clearSelection();
      return false;
    }
    return true;
  });

  let opened = false;
  return {
    open(container) {
      term.open(container);
      opened = true;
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
    dispose() {
      term.dispose();
    },
  };
};
