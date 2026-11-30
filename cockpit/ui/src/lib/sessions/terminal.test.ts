import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ITerminalInitOnlyOptions, ITerminalOptions } from '@xterm/xterm';
import { SessionsStore } from './store.svelte';
import { xtermFactory, type TerminalAdapter, type TerminalTheme } from './terminal';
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

const theme: TerminalTheme = { background: '#000', foreground: '#fff', cursor: '#fff', selection: '#888', fontFamily: 'monospace', fontSize: 13 };
const made: TerminalAdapter[] = [];
const stores: SessionsStore[] = [];
afterEach(() => {
  for (const t of made.splice(0)) t.dispose();
  for (const s of stores.splice(0)) s.stop();
  options.length = 0;
  vi.restoreAllMocks();
});

async function makeTerminal(openLink: (url: string) => void = () => {}) {
  const term = await xtermFactory(theme, { openLink });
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