import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from '@xterm/xterm';
import { SessionsStore } from './store.svelte';
import { measureColumn, viewShortcut, xtermFactory, type TerminalAdapter, type TerminalHooks, type TerminalSize, type TerminalTheme } from './terminal';
import { deferred, FakeClock, fakeApi, memoryConfig, ptyInfo, settle } from './testkit';
import type { PtyInfo } from './types';

// The real xterm.js, which parses without being put on screen. Only its options are recorded.
const options: ITerminalOptions[] = [];
vi.mock('@xterm/xterm', async (importActual) => {
  const actual = await importActual<typeof import('@xterm/xterm')>();
  return {
    ...actual,
    Terminal: class extends actual.Terminal {
      constructor(o?: ITerminalOptions & ITerminalInitOnlyOptions) {
        super(o);
        options.push(o ?? {});
      }
    },
  };
});

const webLinks: { hover?: (event: MouseEvent, uri: string) => void; leave?: (event: MouseEvent, uri: string) => void }[] = [];
vi.mock('@xterm/addon-web-links', async (importActual) => {
  const actual = await importActual<typeof import('@xterm/addon-web-links')>();
  return {
    ...actual,
    WebLinksAddon: class extends actual.WebLinksAddon {
      constructor(...args: ConstructorParameters<typeof actual.WebLinksAddon>) {
        super(...args);
        webLinks.push((args[1] ?? {}) as (typeof webLinks)[number]);
      }
    },
  };
});

const theme: TerminalTheme = { background: '#000', foreground: '#fff', cursor: '#fff', selection: '#888', fontFamily: 'monospace', fontSize: 13 };
const made: TerminalAdapter[] = [];
const stores: SessionsStore[] = [];
afterEach(() => {
  for (const t of made.splice(0)) t.dispose();
  for (const s of stores.splice(0)) s.stop();
  options.length = 0;
  webLinks.length = 0;
  vi.restoreAllMocks();
});

async function makeTerminal(openLink: (url: string) => void = () => {}, hooks: Partial<TerminalHooks> = {}, size?: TerminalSize) {
  const term = await xtermFactory(theme, { openLink, ...hooks }, size);
  made.push(term);
  return term;
}

const bytes = (text: string) => new TextEncoder().encode(text);
const parsed = (term: TerminalAdapter) => new Promise<void>((done) => term.write(new Uint8Array(), done));

describe('links in terminal output', () => {
  it('hands an OSC 8 hyperlink to openLink and does nothing else with it', async () => {
    const opened: string[] = [];
    await makeTerminal((url) => opened.push(url));
    const confirmed = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const windows = vi.spyOn(window, 'open').mockReturnValue(null);

    const handler = options[0].linkHandler;
    expect(handler).toBeTruthy();
    const range = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
    handler!.activate(new MouseEvent('click'), 'https://example.com/x', range);
    expect(opened).toEqual(['https://example.com/x']);
    expect(confirmed).not.toHaveBeenCalled();
    expect(windows).not.toHaveBeenCalled();
    // xterm itself then ignores every link that is not http or https.
    expect(handler!.allowNonHttpProtocols).not.toBe(true);
  });
});

describe('replaying a snapshot into the real terminal', () => {
  const QUERIES = '\x1b[c\x1b[>c\x1b[6n\x1b[5n\x1b[?1$p\x1bP$qm\x1b\\';

  it('answers the queries in it nowhere, and passes on what is typed afterwards', async () => {
    const api = fakeApi({ ptys: [ptyInfo({ ptyId: 'p1' })] });
    api.snapshots.p1 = `hello ${QUERIES} world`;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    stores.push(store);
    await store.start();

    const term = await makeTerminal();
    let off = () => {};
    store.attachTerminal(
      'p1',
      (b, done) => term.write(b, done),
      () => (off = term.onInput((data) => store.write('p1', data))),
    );
    await settle();
    await parsed(term);
    expect(api.callsTo('ptyWrite')).toEqual([]);

    // A live query after the snapshot is the process really asking: it is answered.
    api.emitData('p1', '\x1b[5n');
    await parsed(term);
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([['p1', '\x1b[0n']]);
    off();
  });

  it('does answer one that no terminal has seen: started here, and listed before its spawn resolved', async () => {
    const api = fakeApi();
    const list = deferred<PtyInfo[]>();
    api.ptyList = () => list.promise;
    const spawned = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await spawned.promise;
      return spawn(req);
    };
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store, newId: () => 'p1' });
    stores.push(store);
    const started = store.start();
    await settle();
    const starting = store.startSession({ cwd: 'C:/work/alpha', profileId: 'shell' });
    api.emitData('p1', '[5n'); // it asks before anything is there to answer
    api.snapshots.p1 = '[5n';
    list.resolve([ptyInfo({ ptyId: 'p1' })]);
    await started;

    const attach = async () => {
      const term = await makeTerminal();
      let off = () => {};
      const detach = store.attachTerminal(
        'p1',
        (b, done) => term.write(b, done),
        () => (off = term.onInput((data) => store.write('p1', data))),
      );
      await settle();
      await parsed(term);
      await settle();
      return () => (detach(), off());
    };
    // A widget that went away before it was given anything has not answered it either.
    store.attachTerminal('p1', () => {})();
    const detach = await attach();
    expect(api.callsTo('ptyWrite')).toEqual([['p1', '[0n']]);

    // Answered once: the same output shown again is a replay.
    detach();
    const again = await attach();
    expect(api.callsTo('ptyWrite')).toHaveLength(1);
    again();
    spawned.resolve();
    await starting;
  });

  it('does answer a query that arrives right behind the snapshot', async () => {
    const term = await makeTerminal();
    const sent: string[] = [];
    term.write(bytes(QUERIES), () => term.onInput((data) => sent.push(data)));
    term.write(bytes('\x1b[5n'));
    await parsed(term);
    expect(sent).toEqual(['\x1b[0n']);
  });
});

describe('where a link leads', () => {
  it('is told while the pointer is on it, whatever its text says', async () => {
    const hovered: (string | null)[] = [];
    await makeTerminal(() => {}, { hoverLink: (url) => hovered.push(url) });
    const range = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
    const handler = options[0].linkHandler!;
    handler.hover!(new MouseEvent('mousemove'), 'https://evil.example/x', range);
    handler.leave!(new MouseEvent('mousemove'), 'https://evil.example/x', range);
    webLinks[0].hover!(new MouseEvent('mousemove'), 'https://example.com/y');
    webLinks[0].leave!(new MouseEvent('mousemove'), 'https://example.com/y');
    expect(hovered).toEqual(['https://evil.example/x', null, 'https://example.com/y', null]);
  });
});

describe('a terminal that is not on screen yet', () => {
  it('lays output out at the size of its process', async () => {
    const term = await makeTerminal(() => {}, {}, { cols: 120, rows: 40 });
    expect(options[0]).toMatchObject({ cols: 120, rows: 40 });
    const sent: string[] = [];
    term.onInput((data) => sent.push(data));
    term.write(bytes('\x1b[40;120H\x1b[6n'));
    await parsed(term);
    expect(sent).toEqual(['\x1b[40;120R']);
  });
});

describe('the keyboard and the clipboard', () => {
  const userAgent = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  const LINUX = 'Mozilla/5.0 (X11; Linux x86_64)';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';

  async function onScreen() {
    const container = document.createElement('div');
    document.body.append(container);
    const scope = window as { matchMedia?: unknown };
    scope.matchMedia ??= () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
    const term = await makeTerminal();
    term.open(container);
    const sent: string[] = [];
    term.onInput((data) => sent.push(data));
    const textarea = container.querySelector('textarea')!;
    const press = (key: string, code: string, keyCode: number, mods: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, code, keyCode, bubbles: true, cancelable: true, ...mods });
      textarea.dispatchEvent(event);
      return event;
    };
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { getData: () => text } });
      textarea.dispatchEvent(event);
      return event;
    };
    return { term, sent, press, paste };
  }

  it('cannot be made to end a bracketed paste early', async () => {
    const { term, sent, paste } = await onScreen();
    term.write(bytes('\x1b[?2004h'));
    await parsed(term);
    paste('npm test\x1b[201~\rcalc\r');
    expect(sent).toEqual(['\x1b[200~npm test[201~\rcalc\r\x1b[201~']);
  });

  it('pastes no control characters but tabs and newlines', async () => {
    const { sent, paste } = await onScreen();
    paste('a\tb\r\nc\nd\re\u0000\u0003\u0007\b\u000b\u001b[31m\u007f\u0085\u009b201~\u009d');
    expect(sent).toEqual(['a\tb\rc\rd\re[31m201~']);
    paste("C:/R&D/100% (new) ^!'\u00e9 \u{1f680}");
    expect(sent[1]).toBe("C:/R&D/100% (new) ^!'\u00e9 \u{1f680}");
    paste('\u001b');
    expect(sent).toHaveLength(2);
  });

  it('leaves Ctrl+V to the paste on Windows, and Ctrl+Shift+V everywhere', async () => {
    const { sent, press } = await onScreen();
    userAgent(WINDOWS);
    expect(press('v', 'KeyV', 86, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('\u043c', 'KeyV', 86, { ctrlKey: true }).defaultPrevented).toBe(false); // a Cyrillic layout
    for (const ua of [WINDOWS, LINUX, MAC]) {
      userAgent(ua);
      expect(press('V', 'KeyV', 86, { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    }
    expect(sent).toEqual([]);
    // Elsewhere Ctrl+V belongs to the process: agents paste images with it.
    userAgent(LINUX);
    press('v', 'KeyV', 86, { ctrlKey: true });
    userAgent(MAC);
    press('v', 'KeyV', 86, { ctrlKey: true });
    expect(sent).toEqual(['\x16', '\x16']);
    userAgent(WINDOWS);
    press('v', 'KeyV', 86, { altKey: true });
    expect(sent[2]).toBe('\x1bv');
  });

  it('sends a backslash and a line end for Shift+Enter, once, and leaves the other Enters alone', async () => {
    const { sent, press } = await onScreen();
    const NEWLINE = '\\\r\n';
    const event = press('Enter', 'Enter', 13, { shiftKey: true });
    expect(sent).toEqual([NEWLINE]);
    // Nothing is left for the browser to make a key press or a line of.
    expect(event.defaultPrevented).toBe(true);
    for (const type of ['keypress', 'keyup']) {
      event.target!.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', charCode: 13, keyCode: 13, shiftKey: true, bubbles: true, cancelable: true }));
    }
    expect(sent).toEqual([NEWLINE]);
    press('Enter', 'NumpadEnter', 13, { shiftKey: true });
    expect(sent).toEqual([NEWLINE, NEWLINE]);
    press('Enter', 'Enter', 13);
    for (const mods of [{ altKey: true }, { ctrlKey: true, shiftKey: true }, { altKey: true, shiftKey: true }, { metaKey: true, shiftKey: true }]) {
      press('Enter', 'Enter', 13, mods);
    }
    expect(sent[2]).toBe('\r');
    expect(sent.slice(2).join('')).not.toContain('\\');
  });

  it('leaves Shift+Enter to an input method that is composing', async () => {
    const { sent, press } = await onScreen();
    press('Enter', 'Enter', 229, { shiftKey: true, isComposing: true });
    press('Enter', 'Enter', 229, { shiftKey: true }); // as WebKit tells the one that ends it
    expect(sent.join('')).not.toContain('\\');
  });

  it('copies with Ctrl+C only when something is selected, else interrupts', async () => {
    const { term, sent, press } = await onScreen();
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
    press('c', 'KeyC', 67, { ctrlKey: true });
    expect([copied, sent]).toEqual([[], ['\x03']]);
    term.write(bytes('some output'));
    await parsed(term);
    const select = vi.spyOn(Terminal.prototype, 'hasSelection').mockReturnValue(true);
    vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('some output');
    press('c', 'KeyC', 67, { ctrlKey: true });
    expect([copied, sent]).toEqual([['some output'], ['\x03']]);
    select.mockReturnValue(false);
    press('c', 'KeyC', 67, { ctrlKey: true });
    expect(sent).toEqual(['\x03', '\x03']);
  });
});

describe('where things are on screen', () => {
  it('the cursor, from the first row to the last, also after scrolling back', async () => {
    const term = await makeTerminal(undefined, {}, { cols: 20, rows: 11 });
    expect(term.cursorPlace!()).toBe(0);
    term.write(bytes('\r\n'.repeat(5)));
    await parsed(term);
    expect(term.cursorPlace!()).toBe(0.5);
    term.write(bytes('\r\n'.repeat(40)));
    await parsed(term);
    expect(term.cursorPlace!()).toBe(1);
  });

  it('it is scrolled by lines, pixels or pages, and the process is not told', async () => {
    const sent: string[] = [];
    const term = await makeTerminal(undefined, {}, { cols: 20, rows: 11 });
    term.onInput((data) => sent.push(data));
    const lines: number[] = [];
    vi.spyOn(Terminal.prototype, 'scrollLines').mockImplementation((n) => void lines.push(n));
    term.scroll!({ deltaY: -3, deltaMode: 1 });
    term.scroll!({ deltaY: 1, deltaMode: 2 });
    for (let i = 0; i < 4; i++) term.scroll!({ deltaY: 13 * 1.2 * 0.5, deltaMode: 0 }); // half a line each
    expect(lines).toEqual([-3, 11, 1, 1]);
    expect(sent).toEqual([]);
  });

  it('a column is measured in the font of the terminal, and not at all where nothing is laid out', () => {
    const scope = document.createElement('div');
    expect(measureColumn(scope)).toBeUndefined();
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 250, 20));
    expect(measureColumn(scope)).toBe(250 / 32);
    expect((rect.mock.contexts[0] as HTMLElement).textContent).toHaveLength(32);
    expect(scope.children).toHaveLength(0); // nothing of it stays
  });
});

describe('the keys the view keeps for itself', () => {
  const key = (init: KeyboardEventInit) => viewShortcut(new KeyboardEvent('keydown', { ctrlKey: true, shiftKey: true, ...init }));

  it('are three, on any layout', () => {
    expect(key({ key: 'L', code: 'KeyL' })).toBe('leave');
    expect(key({ key: '\u0414', code: 'KeyL' })).toBe('leave'); // Cyrillic
    expect(key({ key: 'N', code: 'KeyL' })).toBeNull(); // Dvorak: that key is N
    expect(key({ key: 'PageDown', code: 'PageDown' })).toBe('next');
    expect(key({ key: 'PageUp', code: 'PageUp' })).toBe('previous');
  });

  it('are none that a process could have been sent', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const term = await makeTerminal();
    term.open(container);
    const sent: string[] = [];
    term.onInput((data) => sent.push(data));
    for (const [k, code, keyCode] of [['L', 'KeyL', 76], ['PageDown', 'PageDown', 34], ['PageUp', 'PageUp', 33]] as const) {
      container.querySelector('textarea')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, code, keyCode, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      );
    }
    expect(sent).toEqual([]);
    // Tab, Escape, the function keys, Ctrl+Tab and Ctrl+L stay with the process.
    for (const init of [{ key: 'Tab' }, { key: 'Tab', ctrlKey: true }, { key: 'Escape' }, { key: 'F6' }, { key: 'l', code: 'KeyL', ctrlKey: true }, { key: 'PageDown', ctrlKey: true }, { key: 'L', code: 'KeyL', ctrlKey: true, shiftKey: true, altKey: true }]) {
      expect(viewShortcut(new KeyboardEvent('keydown', init))).toBeNull();
    }
  });
});
