import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { deferred, liveSession, ptyInfo, settle, summary, T0, type FakeTerminal } from '../lib/sessions/testkit';
import type { AppConfig } from '../lib/sessions/types';
import type { TerminalAdapter, TerminalTheme } from '../lib/sessions/terminal';
import { palette } from '../lib/shell/palette.svelte';
import { theme } from '../lib/shell/theme.svelte';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, mountView, openKept, pane, rowButton, setupSessionsTests, strip, typingTerminals } from './testing/sessions-world';

// A session that runs here shows its conversation or its terminal, in the same place.
setupSessionsTests();

const MIN = 60_000;
const START = T0 - 60 * MIN;
const store = () => workbench.store!;
const click = (el: Element) => fireEvent.click(el, { detail: 1 });
const toggle = () => chord('T', 'KeyT');

/** jsdom has no ResizeObserver; these fire when the test says so. */
let resized: (() => void)[] = [];
beforeEach(() => {
  resized = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: () => void) {
        resized.push(fn);
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  theme.apply('system');
  palette.apply('ink');
});

type Sized = FakeTerminal & Pick<TerminalAdapter, 'setTheme'> & { changes: number; themes: TerminalTheme[] };
/** Terminals that take the keyboard, and have the size of the place they are in; none while it is not laid out. */
function sizedTerminals() {
  const typing = typingTerminals();
  /** What the window makes of every place. */
  const window = { rows: 30 };
  const factory: typeof typing.factory = async (...args) => {
    const term = (await typing.factory(...args)) as Sized;
    term.changes = 0;
    term.themes = [];
    term.setTheme = (next) => void term.themes.push(next);
    let last = '';
    term.fit = () => {
      term.fits++;
      const slot = term.container?.closest<HTMLElement>('.slot');
      if (!slot || term.container!.closest('.pane.hidden')) return null;
      // Any change to where it is, is one to its size.
      const { left, top, width, height } = slot.style;
      const rect = [left, top, width, height].join(' ');
      const size = { cols: 20 + [...rect].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 197, 7), rows: window.rows };
      const now = `${size.cols}x${size.rows}`;
      if (now !== last) term.changes++;
      last = now;
      return size;
    };
    return term;
  };
  return { made: typing.made as Sized[], factory, window };
}

const world = () => ({
  sessions: [
    summary({ id: 'ask', title: 'Needs an answer', lastActivityMs: T0 - 2 * MIN }),
    summary({ id: 'turn', title: 'Has finished', lastActivityMs: T0 - 5 * MIN }),
    summary({ id: 'past', title: 'Long ago', lastActivityMs: T0 - 300 * MIN }),
  ],
  ptys: [
    ptyInfo({ ptyId: 'p-ask', sessionId: 'ask', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-turn', sessionId: 'turn', startedAtMs: START }),
    ptyInfo({ ptyId: 'shell', startedAtMs: START }),
  ],
  live: [liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting' }), liveSession({ sessionId: 'turn', ptyId: 'p-turn', status: 'idle' })],
});
/** Most of these are as it is for an operator who prefers conversations (Settings); terminals are the default. */
const CONVERSATIONS = { ui: { workbench: { openIn: 'conversation' } } };
async function mount(views: Record<string, 'conversation' | 'terminal'> = {}, config: Partial<AppConfig> = CONVERSATIONS) {
  const terminals = sizedTerminals();
  const w = await mountView({ ...world(), terminals, views, config });
  const term = (ptyId: string) => terminals.made.find((t) => t.container?.closest(`[data-pty-id="${ptyId}"]`))!;
  return { ...w, terminals, term };
}

const slotOf = (ptyId: string) => pane(ptyId)!.closest<HTMLElement>('.slot')!;
const talk = (id: string) => document.querySelector<HTMLElement>(`[data-conversation="s:${id}"]`);
const shows = (id: string, ptyId = `p-${id}`) => ({
  conversation: talk(id)?.dataset.shown === 'true',
  terminal: pane(ptyId)!.dataset.visible === 'true',
  inert: slotOf(ptyId).inert,
});
const COVERED = { conversation: true, terminal: false, inert: true };
const BARE = { conversation: false, terminal: true, inert: false };
/** What the conversation will have: a place that scrolls, and a box to reply in. */
function furnish(id: string) {
  const scroller = talk(id)!.querySelector<HTMLElement>('[data-conversation-scroll]')!;
  const reply = document.createElement('textarea');
  reply.dataset.reply = '';
  talk(id)!.append(reply);
  return { scroller, reply };
}

describe('the card that says an agent waits', () => {
  it.each([[0, true], [1, false]])('leads to its terminal; by a click of detail %i, held: %s', async (detail, held) => {
    const { api } = await mount();
    api.transcripts.ask = [{ uuid: 'a', timestampMs: T0, role: 'user', model: null, userKind: 'operator', blocks: [{ kind: 'text', text: 'Go' }] }];
    await click(rowButton('ask'));
    const button = await screen.findByRole('button', { name: 'Answer in terminal' });
    expect(talk('ask')!.textContent).not.toContain('Read only');
    await fireEvent.click(button, { detail });
    await waitFor(() => expect(shows('ask')).toEqual(BARE));
    expect(screen.queryByTestId('guard') !== null).toBe(held);
  });
});

describe('a session that waits in another window', () => {
  it('has no way to a terminal that is not here', async () => {
    const { api, clock } = await mount();
    api.transcripts.past = [{ uuid: 'a', timestampMs: T0, role: 'user', model: null, userKind: 'operator', blocks: [{ kind: 'text', text: 'Go' }] }];
    api.live = [...api.live, liveSession({ sessionId: 'past', ptyId: null, status: 'waiting' })];
    clock.advance(3000);
    await settle();
    await click(rowButton('past'));
    expect((await screen.findByTestId('waiting-card')).textContent).toContain('in another window');
    expect(screen.queryByRole('button', { name: 'Answer in terminal' })).toBeNull();
  });
});

describe('the place of a session that runs here', () => {
  it('has the conversation over the terminal, which is laid out at its size and cannot be reached', async () => {
    const { term, api } = await mount();
    await click(rowButton('turn'));
    await settle();
    expect(shows('turn')).toEqual(COVERED);
    expect(slotOf('p-turn').classList.contains('covered')).toBe(true);
    expect(pane('p-turn')!.classList.contains('hidden')).toBe(false);
    expect(slotOf('p-turn').getAttribute('role')).toBeNull();
    expect(talk('turn')!.style.cssText).toBe(slotOf('p-turn').style.cssText);
    expect(term('p-turn').changes).toBe(1);
    expect(api.callsTo('ptyResize').map((c) => c[0])).toEqual(['p-turn']);
    // As ever: those of tabs that are not in front have no layout.
    expect(pane('p-ask')!.classList.contains('hidden')).toBe(true);
    await toggle();
    expect(shows('turn')).toEqual(BARE);
    expect(slotOf('p-turn').getAttribute('role')).toBe('tabpanel');
  });

  it('is never resized by a switch', async () => {
    const { term, api, clock } = await mount();
    await click(rowButton('turn'));
    await settle();
    const calls = api.callsTo('ptyResize').length;
    for (let i = 0; i < 12; i++) {
      await toggle();
      clock.advance(50);
      for (const fn of resized) fn();
    }
    await new Promise((r) => setTimeout(r, 120));
    expect(shows('turn')).toEqual(COVERED);
    expect(term('p-turn').changes).toBe(1);
    expect(api.callsTo('ptyResize')).toHaveLength(calls);
  });

  it('gives a new session its true size from the start, and its terminal to begin with', async () => {
    const { terminals, api } = await mount();
    await click(rowButton('turn'));
    await settle();
    const size = api.callsTo('ptyResize')[0].slice(1);
    await store().startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    await settle();
    const [req] = api.callsTo('ptySpawn')[0] as [{ ptyId: string; cols: number; rows: number }];
    expect([req.cols, req.rows]).toEqual(size);
    expect(pane(req.ptyId)!.dataset.visible).toBe('true');
    const made = terminals.made.find((t) => t.container?.closest(`[data-pty-id="${req.ptyId}"]`))!;
    expect(made.changes).toBe(1);
    expect(focusedPane()).toBe(req.ptyId);
  });

  it('follows the window while it is covered, once per change', async () => {
    const { api, terminals } = await mount();
    await click(rowButton('turn'));
    await settle();
    const before = api.callsTo('ptyResize').length;
    terminals.window.rows = 41;
    for (let i = 0; i < 4; i++) for (const fn of resized) fn();
    await waitFor(() => expect(api.callsTo('ptyResize')).toHaveLength(before + 1));
    expect(api.callsTo('ptyResize').at(-1)![2]).toBe(41);
    await toggle();
    await new Promise((r) => setTimeout(r, 120));
    expect(api.callsTo('ptyResize')).toHaveLength(before + 1);
  });

  it('follows the theme while it is covered, once', async () => {
    const { term } = await mount();
    await click(rowButton('turn'));
    await settle();
    theme.apply(theme.resolved === 'dark' ? 'light' : 'dark');
    await settle();
    expect(term('p-turn').themes).toHaveLength(1);
    await toggle();
    expect(term('p-turn').themes).toHaveLength(1);
  });

  it('follows the palette as well, covered or not, once', async () => {
    const { term } = await mount();
    await click(rowButton('turn'));
    await settle();
    palette.apply('plum');
    await settle();
    expect(term('p-turn').themes).toHaveLength(1);
    await toggle();
    expect(term('p-turn').themes).toHaveLength(1);
  });

  it('is the terminal of a plain terminal, which has nothing to switch to', async () => {
    await mount();
    store().openTerminal('shell', { pointer: true });
    await settle();
    expect(pane('shell')!.dataset.visible).toBe('true');
    expect(strip().queryByRole('button', { name: /^Show (the )?(terminal|conversation)/ })).toBeNull();
    expect(workbench.can('toggleView')).toBe(false);
  });

  it('of a past session has nothing to switch to either', async () => {
    await mount();
    await click(rowButton('past'));
    expect(talk('past')!.dataset.shown).toBe('true');
    expect(strip().queryByRole('button', { name: /^Show (the )?(terminal|conversation)/ })).toBeNull();
    expect(workbench.can('toggleView')).toBe(false);
  });

  it('keeps the conversation as it is under the terminal', async () => {
    await mount();
    await click(rowButton('turn'));
    const before = talk('turn')!.firstElementChild;
    await toggle();
    expect(talk('turn')!.dataset.shown).toBe('false');
    await toggle();
    expect(talk('turn')!.firstElementChild).toBe(before);
  });
});

describe('a covered terminal', () => {
  it('takes no keys, text, paste or composition, and no mouse reports; its output and answers go on', async () => {
    const { api, term } = await mount();
    await click(rowButton('turn'));
    await settle();
    const t = term('p-turn');
    const field = t.container!.querySelector('textarea')!;
    const reached: string[] = [];
    for (const type of ['keydown', 'compositionstart', 'beforeinput', 'input']) field.addEventListener(type, () => reached.push(type));
    await fireEvent.keyDown(field, { key: 'a', code: 'KeyA' });
    await fireEvent(field, new CompositionEvent('compositionstart', { bubbles: true, cancelable: true }));
    await fireEvent(field, new CompositionEvent('compositionend', { data: 'x', bubbles: true, cancelable: true }));
    await settle();
    await fireEvent(field, new InputEvent('beforeinput', { data: 'x', inputType: 'insertText', bubbles: true, cancelable: true }));
    field.value = 'x';
    await fireEvent(field, new InputEvent('input', { data: 'x', inputType: 'insertText', bubbles: true }));
    expect([reached, field.value]).toEqual([[], '']);
    for (const data of ['x', '\r', '\x1b[200~pasted\x1b[201~', '\x1b[<0;1;1M']) t.type(data);
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([]);
    api.emitData('p-turn', 'working \x1b[c');
    await settle();
    expect(t.text).toContain('working');
    expect(api.callsTo('ptyWrite')).toEqual([['p-turn', '\x1b[?1;2c']]);
    expect(t.focuses).toBe(0);
  });

  it('is not typed into by a key that was down when it was shown', async () => {
    const { term } = await mount();
    await click(rowButton('turn'));
    await toggle();
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    const field = term('p-turn').container!.querySelector('textarea')!;
    const got: string[] = [];
    field.addEventListener('keydown', (e) => got.push((e as KeyboardEvent).key));
    await fireEvent.keyDown(field, { key: 't', code: 'KeyT', repeat: true });
    expect(got).toEqual([]);
    await fireEvent.keyUp(field, { key: 't', code: 'KeyT' });
    await fireEvent.keyDown(field, { key: 't', code: 'KeyT' });
    expect(got).toEqual(['t']);
  });

  it('is not sent what was being composed when it was covered, then or when it is shown again', async () => {
    const { api, term } = await mount({ turn: 'terminal' });
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    const t = term('p-turn');
    const field = t.container!.querySelector('textarea')!;
    await fireEvent(field, new CompositionEvent('compositionstart', { bubbles: true, cancelable: true }));
    field.value = 'half';
    store().setView('s:turn', 'conversation');
    await settle();
    expect(document.activeElement).not.toBe(field);
    expect(field.value).toBe('');
    store().setView('s:turn', 'terminal', { pointer: true });
    await settle();
    let ended = 0;
    field.addEventListener('compositionend', () => ended++);
    field.value = 'half';
    await fireEvent(field, new CompositionEvent('compositionend', { data: 'half', bubbles: true, cancelable: true }));
    await settle();
    expect([ended, field.value]).toEqual([0, '']);
    // The next one is the operator's own.
    t.type('own');
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([['p-turn', 'own']]);
  });

  it('keeps its size and its output when its process ends, with Resume and Close over the conversation', async () => {
    const { api, term } = await mount();
    await click(rowButton('turn'));
    await settle();
    api.emitData('p-turn', 'last words');
    const resizes = api.callsTo('ptyResize').length;
    api.emitExit('p-turn', 1);
    await settle();
    expect(shows('turn')).toEqual(COVERED);
    expect(strip().getByRole('button', { name: 'Resume' })).toBeTruthy();
    expect(strip().getByRole('button', { name: 'Close' })).toBeTruthy();
    await click(strip().getByRole('button', { name: 'Show terminal' }));
    expect(shows('turn')).toEqual(BARE);
    expect(term('p-turn').text).toContain('last words');
    expect(screen.getByTestId('terminal-ended')).toBeTruthy();
    // There it has its own.
    expect(strip().queryByRole('button', { name: 'Close' })).toBeNull();
    expect(api.callsTo('ptyResize')).toHaveLength(resizes);
    await toggle();
    await click(strip().getByRole('button', { name: 'Close' }));
    await settle();
    expect(store().tabs).toEqual([]);
    expect(api.callsTo('ptyForget')).toEqual([['p-turn']]);
  });

  it('is replaced under the conversation when the session is resumed from there', async () => {
    const { api } = await mount();
    await click(rowButton('turn'));
    api.emitExit('p-turn', 0);
    await settle();
    await click(strip().getByRole('button', { name: 'Resume' }));
    await settle();
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
    expect(shows('turn', 'new-1')).toEqual(COVERED);
    expect(pane('p-turn')).toBeNull();
  });
});

describe('switching', () => {
  it('is said where it goes, by a button and by a key, and both can be found', async () => {
    await mount();
    await click(rowButton('turn'));
    const button = strip().getByRole('button', { name: 'Show terminal' });
    expect(button.title).toContain('Ctrl+Shift+T');
    await click(button);
    expect(shows('turn')).toEqual(BARE);
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await click(strip().getByRole('button', { name: 'Show conversation' }));
    expect(shows('turn')).toEqual(COVERED);
    expect(workbench.can('toggleView')).toBe(true);
  });

  it('offers the conversation of a new session, and never goes there by itself', async () => {
    const { api, clock } = await mount();
    await store().startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    await settle();
    const { sessionId, ptyId } = api.callsTo('ptySpawn')[0][0] as { sessionId: string; ptyId: string };
    expect(strip().queryByRole('button', { name: 'Show conversation' })).toBeNull();
    expect(workbench.can('toggleView')).toBe(false);
    api.sessions = [...api.sessions, summary({ id: sessionId, startedAtMs: T0, lastActivityMs: clock.now() })];
    clock.advance(3000);
    await settle();
    expect(focusedPane()).toBe(ptyId);
    expect(shows(sessionId, ptyId)).toEqual(BARE);
    const button = strip().getByRole('button', { name: 'Show conversation' });
    expect(button.classList.contains('primary')).toBe(true);
    await click(button);
    expect(shows(sessionId, ptyId)).toEqual(COVERED);
    await click(strip().getByRole('button', { name: 'Show terminal' }));
    expect(strip().getByRole('button', { name: 'Show conversation' }).classList.contains('primary')).toBe(false);
  });

  it('by key puts the keyboard on the conversation, and back on the terminal', async () => {
    await mount();
    await click(rowButton('turn'));
    const { scroller, reply } = furnish('turn');
    await toggle();
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await toggle();
    await waitFor(() => expect(document.activeElement).toBe(scroller));
    reply.focus();
    await toggle();
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
  });

  it('holds the keys of a terminal that is shown by keyboard where an answer is awaited, also when it was in front', async () => {
    const { api, term } = await mount();
    await click(rowButton('ask'));
    await toggle();
    expect(screen.getByTestId('guard')).toBeTruthy();
    term('p-ask').type('1');
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([]);
    // Away and back, with the keys still held.
    await toggle();
    expect(shows('ask')).toEqual(COVERED);
    expect(screen.getByTestId('guard-said').textContent).not.toContain('Keys');
    await toggle();
    expect(shows('ask')).toEqual(BARE);
    expect(screen.getByTestId('guard-said').textContent).toContain('Keys are held');
  });

  it('holds none when a pointer shows it; a button pressed by key is the keyboard', async () => {
    await mount();
    await click(rowButton('ask'));
    await click(strip().getByRole('button', { name: 'Show terminal' }));
    expect(store().guardOf('p-ask')).toBeNull();
    await click(strip().getByRole('button', { name: 'Show conversation' }));
    await fireEvent.click(strip().getByRole('button', { name: 'Show terminal' }), { detail: 0 });
    expect(store().guardOf('p-ask')).not.toBeNull();
  });

  it('takes the keyboard with it whatever it was on, and out of a terminal also under a question', async () => {
    await mount();
    await click(rowButton('turn'));
    furnish('turn').reply.focus();
    store().setView('s:turn', 'terminal');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    workbench.asking = true;
    await settle();
    store().setView('s:turn', 'conversation');
    await settle();
    expect(focusedPane()).toBeNull();
  });

  it('does nothing while a question is on screen', async () => {
    await mount();
    await click(rowButton('turn'));
    workbench.asking = true;
    await settle();
    await toggle();
    expect(shows('turn')).toEqual(COVERED);
  });

  it('shows the terminal when there is no conversation any more, and then takes the keyboard to it', async () => {
    const { api, clock } = await mount();
    await click(rowButton('turn'));
    const { reply } = furnish('turn');
    reply.focus();
    api.live = [liveSession({ sessionId: 'cleared', ptyId: 'p-turn' })];
    clock.advance(3000);
    await settle();
    clock.advance(3000);
    await settle();
    expect(store().selectedTab).toBe('s:cleared');
    expect(pane('p-turn')!.dataset.visible).toBe('true');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    expect(screen.getByTestId('guard')).toBeTruthy();
  });
});

describe('arriving at a conversation', () => {
  it('puts the keyboard on it, not in its reply box, and holds no keys', async () => {
    await mount();
    await openKept('ask');
    const { scroller } = furnish('ask');
    await openKept('past');
    await chord('J', 'KeyJ');
    await waitFor(() => expect(document.activeElement).toBe(scroller));
    expect(store().guardOf('p-ask')).toBeNull();
    expect(screen.queryByTestId('guard')).toBeNull();
    await chord('H', 'KeyH');
    await waitFor(() => expect(store().selectedTab).toBe('s:past'));
    await chord('[', 'BracketLeft');
    await waitFor(() => expect(document.activeElement).toBe(scroller));
    expect(store().guardOf('p-ask')).toBeNull();
    // The terminal is shown then: that is the arrival.
    await toggle();
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('puts it on the tab where the conversation has no place for it', async () => {
    await mount();
    await click(rowButton('ask'));
    talk('ask')!.querySelector('[data-conversation-scroll]')!.removeAttribute('data-conversation-scroll');
    await click(rowButton('past'));
    await chord('J', 'KeyJ');
    await waitFor(() => expect(store().selectedTab).toBe('s:ask'));
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('tab'));
  });

  it('leaves it where it is when that is in the conversation already', async () => {
    await mount();
    await click(rowButton('turn'));
    const { reply } = furnish('turn');
    reply.focus();
    store().selectTab('s:turn', { pointer: true });
    await settle();
    expect(document.activeElement).toBe(reply);
  });

  it('does not take it from something being typed into elsewhere', async () => {
    await mount();
    await click(rowButton('turn'));
    furnish('turn');
    await chord('F', 'KeyF');
    const filter = document.activeElement!;
    expect(filter.tagName).toBe('INPUT');
    store().selectTab('s:turn');
    await settle();
    expect(document.activeElement).toBe(filter);
  });

  it('puts it on that of a past session as well, when it is gone to', async () => {
    await mount();
    await openKept('past');
    const { scroller } = furnish('past');
    await openKept('turn');
    await chord('Tab', 'Tab', { ctrlKey: true });
    await waitFor(() => expect(store().selectedTab).toBe('s:past'));
    await waitFor(() => expect(document.activeElement).toBe(scroller));
  });

  it('counts as being at work there: what was started before does not come to the front over it', async () => {
    const { api } = await mount();
    await click(rowButton('turn'));
    const { reply } = furnish('turn');
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => (await gate.promise, spawn(req));
    const started = store().startSession({ cwd: 'C:/work/alpha', profileId: 'claude' });
    await settle();
    reply.focus();
    await fireEvent.keyDown(reply, { key: 'a', code: 'KeyA' });
    gate.resolve();
    await started;
    await settle();
    expect([store().selectedTab, document.activeElement === reply]).toEqual(['s:turn', true]);
    expect(store().tabs).toHaveLength(2);
  });

  it('reply goes to its box, where there is one', async () => {
    await mount();
    await click(rowButton('turn'));
    const reply = talk('turn')!.querySelector('[data-reply]');
    expect(reply).not.toBeNull();
    expect(workbench.can('reply')).toBe(true);
    await chord('M', 'KeyM');
    expect(document.activeElement).toBe(reply);
    await toggle();
    expect(workbench.can('reply')).toBe(false);
  });
});

describe('several sessions', () => {
  it('each show their own, and a switch between them resizes none', async () => {
    const { api, term } = await mount({ ask: 'terminal' });
    await openKept('turn');
    await openKept('ask');
    await settle();
    const before = api.callsTo('ptyResize').length;
    for (let i = 0; i < 3; i++) {
      store().selectTab('s:turn', { pointer: true });
      await settle();
      expect([shows('turn'), pane('p-ask')!.dataset.visible]).toEqual([COVERED, 'false']);
      store().selectTab('s:ask', { pointer: true });
      await settle();
      expect([shows('ask'), talk('turn')!.dataset.shown, focusedPane()]).toEqual([BARE, 'false', 'p-ask']);
    }
    expect(api.callsTo('ptyResize')).toHaveLength(before);
    expect([term('p-ask').changes, term('p-turn').changes]).toEqual([1, 1]);
  });

  it('side by side show one of each, and the keyboard goes between them', async () => {
    const { api } = await mount({ ask: 'terminal' });
    store().setStage(2000, 900, 8);
    await openKept('turn');
    const { scroller, reply } = furnish('turn');
    store().openToSide('s:ask', { pointer: true });
    await settle();
    expect([shows('turn'), shows('ask')]).toEqual([COVERED, BARE]);
    const before = api.callsTo('ptyResize').length;
    expect(workbench.can('reply')).toBe(false);
    await chord('G', 'KeyG');
    await waitFor(() => expect(document.activeElement).toBe(scroller));
    expect(workbench.can('reply')).toBe(true);
    await chord('G', 'KeyG');
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.getByTestId('guard')).toBeTruthy();
    // A press in the conversation goes to its group; the box that was pressed keeps the keyboard.
    reply.focus();
    await fireEvent.pointerDown(reply);
    await settle();
    expect([store().selectedTab, document.activeElement === reply]).toEqual(['s:turn', true]);
    expect(api.callsTo('ptyResize')).toHaveLength(before);
  });

  it('are covered by History as ever, and come back as they were', async () => {
    const { api } = await mount();
    await click(rowButton('turn'));
    const { scroller } = furnish('turn');
    await settle();
    const before = api.callsTo('ptyResize').length;
    await chord('Y', 'KeyY');
    await screen.findByTestId('history');
    expect(talk('turn')!.inert).toBe(true);
    expect(workbench.can('toggleView')).toBe(false);
    store().closeHistory();
    await waitFor(() => expect(document.activeElement).toBe(scroller));
    expect(shows('turn')).toEqual(COVERED);
    expect(api.callsTo('ptyResize')).toHaveLength(before);
  });
});

describe('before anything has been read', () => {
  it('a session this window comes back to is not shown as a terminal that gives way', async () => {
    const terminals = sizedTerminals();
    const { api, clock } = await mountView({
      ...world(),
      sessions: [],
      terminals,
      views: {},
      config: { ui: { sessions: { openTabs: ['s:turn'], selectedTab: 's:turn' } } },
    });
    // Nothing was read: its terminal it is, and that stays.
    expect(store().shownView('s:turn')).toBe('terminal');
    api.sessions = world().sessions.map((s) => ({ ...s, fileMtimeMs: T0 }));
    clock.advance(3000);
    await settle();
    expect(shows('turn')).toEqual(BARE);
    expect(strip().getByRole('button', { name: 'Show conversation' })).toBeTruthy();
  });
});

describe('for an operator who prefers terminals', () => {
  it('a session this window came back to shows its terminal, which can still be switched', async () => {
    await mount({}, { ui: { workbench: { showAs: 'terminal' } } });
    await openKept('turn');
    expect(store().prefs.showAs).toBe('terminal');
    expect(shows('turn')).toEqual(BARE);
    await click(strip().getByRole('button', { name: 'Show conversation' }));
    await settle();
    expect(shows('turn')).toEqual(COVERED);
  });
});
