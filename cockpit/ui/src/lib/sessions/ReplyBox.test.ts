import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftsOf, READ_AGAIN_MS, READ_MS, SETTLE_MS, TEXT_MAX, WRITE_MS } from './reply';
import ReplyBox from './ReplyBox.svelte';
import { POLL_MS, SessionsStore, type ByPointer } from './store.svelte';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { LiveSession, PtyInfo } from './types';
import { workbench } from '../shell/workbench.svelte';

const stores: SessionsStore[] = [];
beforeEach(() => {
  sessionStorage.clear();
  workbench.reset();
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  for (const s of stores.splice(0)) s.stop();
});

const START = T0 - 3_600_000;
const SINCE = T0 - 60_000;
const rec = (id: string, over: Partial<LiveSession> = {}) => liveSession({ sessionId: id, ptyId: `p-${id}`, statusSinceMs: SINCE, ...over });
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

async function world(live: LiveSession[] = [rec('a'), rec('b')]) {
  const clock = new FakeClock();
  const api = fakeApi({
    sessions: ['a', 'b'].map((id) => summary({ id, lastActivityMs: T0 - 600_000 })),
    ptys: ['a', 'b'].map((id) => ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: START })),
    now: () => clock.now(),
  });
  api.live = live;
  const store = new SessionsStore({ api, clock, config: memoryConfig({ ui: { workbench: { openIn: 'conversation' } } }).store });
  stores.push(store);
  await store.start();
  await settle();
  store.openSession('b');
  store.openSession('a');
  api.calls.length = 0;
  const poll = async () => {
    clock.advance(POLL_MS);
    await settle();
    await tick();
  };
  return {
    store,
    api,
    clock,
    poll,
    written: () => api.callsTo('ptyWrite').map(([, data]) => data),
    wait: async (ms = SETTLE_MS) => {
      clock.advance(ms);
      await settle();
      await tick();
    },
    /** What the poll after this says. */
    says: async (...list: LiveSession[]) => {
      api.live = list;
      await poll();
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

function mount(w: World, id = 'a', pty: PtyInfo | null | undefined = w.store.hostBySession.get(id)) {
  const went: ByPointer[] = [];
  const conversation = document.createElement('div');
  conversation.dataset.conversation = `s:${id}`;
  const scroll = document.createElement('div');
  scroll.dataset.conversationScroll = '';
  scroll.tabIndex = -1;
  const foot = document.createElement('div');
  conversation.append(scroll, foot);
  document.body.append(conversation);
  const onterminal = (by: ByPointer) => {
    went.push(by);
    w.store.setView(`s:${id}`, 'terminal', by);
  };
  const view = render(ReplyBox, { target: foot, props: { store: w.store, key: `s:${id}`, pty: pty ?? null, onterminal } });
  return { ...view, went, scroll, foot };
}

const box = () => document.querySelector<HTMLTextAreaElement>('textarea[data-reply]');
const sendButton = () => screen.queryByRole<HTMLButtonElement>('button', { name: /^Send/ });
const answer = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Answer in terminal' });
const said = () => screen.getByTestId('reply-said').textContent?.trim() ?? '';
const type = (text: string) => fireEvent.input(box()!, { target: { value: text } });
/** A whole key press. True if the box left the key to the page. */
async function press(init: KeyboardEventInit & { keyCode?: number } = {}, on: Element = box()!) {
  const left = await fireEvent.keyDown(on, { key: 'Enter', code: 'Enter', ...init });
  await fireEvent.keyUp(on, { key: 'Enter', code: 'Enter', ...init });
  await settle();
  return left;
}

describe('what is shown', () => {
  it('is a box with a name, to write in and send from, while the agent is idle', async () => {
    const w = await world();
    mount(w);
    expect(screen.getByRole('textbox', { name: 'Reply to the agent' })).toBe(box());
    expect(sendButton()!.disabled).toBe(true); // nothing is written
    await type('hello');
    expect(sendButton()!.disabled).toBe(false);
    expect(answer()).toBeNull();
    expect(document.activeElement).not.toBe(box()); // it never takes the keyboard by itself
  });

  it('is writable but not sent from while the agent is busy', async () => {
    const w = await world([rec('a', { status: 'busy' })]);
    mount(w);
    await type('hello');
    expect(box()!.disabled).toBe(false);
    expect(box()!.readOnly).toBe(false);
    expect(sendButton()!.disabled).toBe(true);
    expect(document.body.textContent).toContain('You can send this when the agent has finished.');
    expect(await press()).toBe(false);
    expect(w.api.calls).toEqual([]);
    expect(box()!.value).toBe('hello');

    await w.says(rec('a', { statusSinceMs: T0 }));
    expect(sendButton()!.disabled).toBe(false);
    expect(box()!.value).toBe('hello');
  });

  it.each(['waiting', 'unknown'] as const)('is a way to the terminal while it is %s, with the draft kept and shown as kept', async (status) => {
    const w = await world();
    const { went } = mount(w);
    await type('my long thought');
    await w.says(rec('a', { status }));
    expect(box()).toBeNull();
    expect(sendButton()).toBeNull();
    expect(screen.getByTestId('reply-kept').textContent).toContain('my long thought');
    await fireEvent.click(answer()!, { detail: 1 });
    await fireEvent.click(answer()!);
    expect(went).toEqual([{ pointer: true }, { pointer: false }]);
    expect(w.api.callsTo('ptyWrite')).toEqual([]);

    await w.says(rec('a', { statusSinceMs: T0 }));
    expect(box()!.value).toBe('my long thought');
  });

  it('is a way to the terminal when nothing is known', async () => {
    const w = await world([]);
    mount(w);
    expect(box()).toBeNull();
    expect(answer()).not.toBeNull();
    expect(screen.queryByTestId('reply-kept')).toBeNull();
  });

  it('cannot be used while keys are held, and says so', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    w.store.holdKeys('p-a');
    await tick();
    expect(box()!.disabled).toBe(true);
    expect(sendButton()!.disabled).toBe(true);
    expect(document.body.textContent).toContain('Keys are held');
    expect(box()!.value).toBe('hello');
    await press();
    expect(w.api.calls).toEqual([]);
    w.store.releaseGuard('p-a');
    await tick();
    expect(box()!.disabled).toBe(false);
  });

  it('is nothing for a session that is not hosted here, or whose process has ended', async () => {
    const w = await world();
    const { foot, rerender } = mount(w, 'a', null);
    expect(foot.textContent).toBe('');
    expect(foot.querySelector('*')).toBeNull();
    await rerender({ pty: w.store.hostBySession.get('a') });
    expect(box()).not.toBeNull();
    w.api.emitExit('p-a', 0);
    await rerender({ pty: w.store.hostBySession.get('a') });
    expect(foot.querySelector('*')).toBeNull();
  });

  it('goes by what the store knows of the process, when it was told of it earlier', async () => {
    const w = await world();
    const { foot } = mount(w);
    w.api.emitExit('p-a', 0);
    await tick();
    expect(foot.querySelector('*')).toBeNull();
  });
});

describe('sending', () => {
  it('pastes, waits, presses Enter, empties the box and says that it was sent', async () => {
    const w = await world();
    const { went } = mount(w);
    box()!.focus();
    await type('hello');
    expect(await press()).toBe(false);
    expect(w.written()).toEqual([paste('hello')]);
    expect(box()!.value).toBe('hello'); // until Enter was written
    expect(box()!.readOnly).toBe(false);
    expect(sendButton()!.disabled).toBe(true);
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r']);
    expect(box()!.value).toBe('');
    expect(box()!.readOnly).toBe(false);
    expect(document.activeElement).toBe(box());
    expect(said()).toContain('Sent');
    expect(went).toEqual([]);
    await type('more');
    expect(said()).not.toContain('Sent');
  });

  it('is done with the button as well', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    await fireEvent.click(sendButton()!, { detail: 1 });
    await settle();
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r']);
  });

  it('once, however often it is asked for while it is under way', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    await press();
    await press();
    await fireEvent.click(sendButton()!);
    await w.wait();
    await press();
    expect(w.written()).toEqual([paste('hello'), '\r']);
  });

  it('says so politely, in a place that is there before the words are', async () => {
    const w = await world();
    mount(w);
    const region = screen.getByTestId('reply-said');
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(said()).toBe('');
    await type('hello');
    w.api.live = [rec('a', { status: 'waiting' })];
    await press();
    expect(screen.getByTestId('reply-said')).toBe(region);
    expect(said()).toContain('Not sent');
    expect(box()!.value).toBe('hello');
    expect(w.written()).toEqual([]);
  });

  it('is not for what begins with / or !, nor for an endless text, and says why', async () => {
    const w = await world();
    mount(w);
    for (const [text, words] of [
      ['/clear', 'terminal'],
      [' !ls', 'terminal'],
      ['x'.repeat(TEXT_MAX + 5), 'too long'],
    ]) {
      await type(text);
      expect(sendButton()!.disabled).toBe(true);
      expect(screen.getByTestId('reply-hint').textContent).toContain(words);
      expect(await press()).toBe(false);
      expect(box()!.value).toBe(text);
    }
    expect(w.api.calls).toEqual([]);
  });

  it('of nothing does nothing', async () => {
    const w = await world();
    mount(w);
    expect(await press()).toBe(false);
    expect(w.api.calls).toEqual([]);
  });

  it('tells a read that does not answer from one that does, and lets it be tried again', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    const impl = w.api.liveImpl;
    w.api.liveImpl = () => new Promise(() => {});
    await press();
    await w.wait(READ_MS);
    expect(said()).toContain('Not sent');
    w.api.liveImpl = impl;
    await press();
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r']);
  });
});

describe('when the agent asks in between', () => {
  it('shows the terminal with its keys held, keeps the draft and says so', async () => {
    const w = await world();
    const { went } = mount(w);
    await type('hello');
    await press();
    w.api.live = [rec('a', { status: 'waiting', statusSinceMs: T0 })];
    await w.wait();
    expect(w.written()).toEqual([paste('hello')]);
    expect(went).toEqual([{ pointer: false }]);
    expect(w.store.shownView('s:a')).toBe('terminal');
    expect(w.store.guardOf('p-a')).not.toBeNull();
    expect(w.store.write('p-a', '\r')).toBe(false); // an impatient second Enter
    expect(draftsOf(w.store).text('s:a')).toBe('hello');
    expect(said()).toContain('Enter was not pressed');
    expect(said()).toContain('prompt');
  });

  it('holds them also for one who clicked Send, and when nothing could be found out', async () => {
    const w = await world();
    const { went } = mount(w);
    await type('hello');
    await fireEvent.click(sendButton()!, { detail: 1 });
    await settle();
    w.api.liveImpl = () => Promise.reject(new Error('no'));
    await w.wait();
    expect(went).toEqual([{ pointer: false }]);
    expect(w.store.guardOf('p-a')).not.toBeNull();
  });

  it('keeps saying that the text is in the prompt, until it is sent or cleared', async () => {
    const w = await world();
    const { unmount } = mount(w);
    await type('hello');
    await press();
    w.api.live = [rec('a', { statusSinceMs: T0 })];
    await w.wait();
    unmount();
    w.store.releaseGuard('p-a');
    w.store.setView('s:a', 'conversation');
    mount(w);
    expect(box()!.value).toBe('hello');
    expect(said()).toContain('prompt');
    await type('hello there');
    expect(said()).toContain('prompt');
    await press();
    expect(said()).toContain('There may be unsent text');
    expect(said()).toContain('twice');
    w.store.write('p-a', '\x03');
    await settle();
    w.api.live = [rec('a', { status: 'busy' })];
    await press();
    expect(said()).toContain('gone to work');
    expect(said()).toContain('twice');
    await fireEvent.click(screen.getByRole('button', { name: 'Clear the draft' }));
    expect(box()!.value).toBe('');
    expect(said()).toBe('');
    expect(document.activeElement).toBe(box());
  });
});

describe('unsent text in the terminal', () => {
  const UNSENT = "There may be unsent text in the terminal's prompt. Send or clear it there first.";

  it('keeps Send from sending, says so with a way there, and keeps the draft', async () => {
    const w = await world();
    const { went } = mount(w);
    w.store.write('p-a', '!rm ');
    await settle();
    w.api.calls.length = 0;
    await type('hello');
    await press();
    await w.wait();
    expect(w.written()).toEqual([]);
    expect(said()).toContain(UNSENT);
    expect(box()!.value).toBe('hello');
    const way = screen.getByRole('button', { name: 'Show terminal' });
    await fireEvent.click(way, { detail: 1 });
    await fireEvent.click(way);
    expect(went).toEqual([{ pointer: true }, { pointer: false }]);
  });

  it('is not spoken of any more once it has been sent or cleared, and Send sends', async () => {
    const w = await world();
    mount(w);
    w.store.write('p-a', 'x');
    await type('hello');
    await press();
    expect(said()).toContain(UNSENT);
    w.store.write('p-a', '\r');
    await settle();
    await tick();
    expect(said()).toBe('');
    expect(screen.queryByRole('button', { name: 'Show terminal' })).toBeNull();
    await press();
    await w.wait();
    expect(w.written().slice(-2)).toEqual([paste('hello'), '\r']);
  });

  it('is not spoken of before Send is pressed', async () => {
    const w = await world();
    mount(w);
    w.store.write('p-a', 'x');
    await type('hello');
    expect(said()).toBe('');
    expect(screen.queryByRole('button', { name: 'Show terminal' })).toBeNull();
  });
});

describe('an agent started by hand in a shell', () => {
  it('is answered in its terminal, which is said, with the draft kept', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    w.store.ptys = w.store.ptys.map((p) => (p.ptyId === 'p-a' ? { ...p, profileId: 'shell' } : p));
    await tick();
    expect(box()).toBeNull();
    expect(answer()).not.toBeNull();
    expect(screen.getByTestId('reply-kept').textContent).toContain('hello');
    expect(screen.getByTestId('reply-box').textContent).toContain('started by hand');
  });
});

describe('with something floating over the view', () => {
  const floats: [string, () => unknown][] = [
    ['the switcher', () => (workbench.switcher = { query: '' })],
    ['a question', () => (workbench.asking = true)],
    ...['dialog', 'menu'].map((role): [string, () => unknown] => [
      `a ${role}`,
      () => {
        const el = document.createElement('div');
        el.setAttribute('role', role);
        document.body.append(el);
      },
    ]),
  ];

  it.each(floats)('a reply that got no Enter holds the keys and says so, and leaves the keyboard to %s', async (_, float) => {
    const w = await world();
    const { went } = mount(w);
    await type('hello');
    await press();
    float();
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    const ticks = w.store.focusTick;
    w.api.live = [rec('a', { status: 'waiting', statusSinceMs: T0 }), rec('b')];
    await w.wait();
    expect(w.written()).toEqual([paste('hello')]);
    expect(went).toEqual([]);
    expect(w.store.shownView('s:a')).toBe('conversation');
    expect(w.store.focusTick).toBe(ticks);
    expect(document.activeElement).toBe(field);
    expect(w.store.guardOf('p-a')).not.toBeNull();
    expect(draftsOf(w.store).noteOf('s:a')?.text).toContain('Enter was not pressed');
    expect(screen.queryAllByRole('button', { name: 'Show terminal' })).toHaveLength(1);
  });
});

describe('what is typed while one is being sent', () => {
  it('is not lost: it is the next draft', async () => {
    const w = await world();
    mount(w);
    box()!.focus();
    await type('hello');
    await press();
    await type('hello and more');
    expect(await press()).toBe(false);
    await w.wait();
    expect(w.written()).toEqual([paste('hello'), '\r']);
    expect(box()!.value).toBe(' and more');
    expect(document.activeElement).toBe(box());
  });

  it('stays with the rest when it was not sent', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    await press();
    await type('hello and more');
    w.api.live = [rec('a', { status: 'waiting' })];
    await w.wait();
    expect(draftsOf(w.store).text('s:a')).toBe('hello and more');
  });

  it('goes to the box also when it was sent with the button, by mouse or key', async () => {
    const w = await world();
    mount(w);
    for (const detail of [1, 0]) {
      await type('hello');
      sendButton()!.focus();
      await fireEvent.click(sendButton()!, { detail });
      await tick();
      expect(document.activeElement).toBe(box());
      await settle();
      await w.wait();
      expect(document.activeElement).toBe(box());
      expect(box()!.value).toBe('');
    }
  });
});

describe('leaving in between', () => {
  const ways: [string, (w: World, m: ReturnType<typeof mount>) => unknown][] = [
    ['the box goes', (_, m) => m.unmount()],
    ['another tab comes to the front', (w) => w.store.openSession('b')],
    ['the tab is closed', (w) => w.store.closeTab('s:a')],
    ['History covers it', (w) => w.store.openHistory()],
    ['the terminal is shown', (w) => w.store.setView('s:a', 'terminal', { pointer: true })],
    ['the box is given another session', (w, m) => m.rerender({ key: 's:b', pty: w.store.hostBySession.get('b') })],
    ['the box is given another tab alone', (_, m) => m.rerender({ key: 's:b' })],
    ['the box is given another terminal', (w, m) => m.rerender({ pty: w.store.hostBySession.get('b') })],
    ['the Sessions view is left for another', (w) => w.store.setActive(false)],
    ['the process ends', (w) => w.api.emitExit('p-a', 0)],
    ['the session moves on in its terminal', (w) => (w.store.ptys = w.store.ptys.map((p) => (p.ptyId === 'p-a' ? { ...p, sessionId: 'c' } : p)))],
  ];

  it.each(ways)('when %s before the first look is back, nothing is written', async (_, leave) => {
    const w = await world();
    const m = mount(w);
    const look = deferred<LiveSession[]>();
    w.api.liveImpl = () => look.promise;
    await type('hello');
    await press();
    await leave(w, m);
    look.resolve([rec('a'), rec('b')]);
    await settle();
    await w.wait();
    expect(w.written()).toEqual([]);
    expect(m.went).toEqual([]);
    expect(draftsOf(w.store).text('s:a')).toBe('hello');
  });

  it.each(ways)('when %s during the wait, Enter is not pressed, the draft stays and nothing else is shown', async (_, leave) => {
    const w = await world();
    const m = mount(w);
    await type('hello');
    await press();
    await leave(w, m);
    await w.wait();
    await w.wait(READ_AGAIN_MS);
    expect(w.written()).toEqual([paste('hello')]);
    expect(m.went).toEqual([]);
    expect(draftsOf(w.store).text('s:a')).toBe('hello');
    expect(draftsOf(w.store).noteOf('s:a')?.text).toContain('Not sent');
  });

  it.each(ways)('when %s before the second look is back, Enter is not pressed', async (_, leave) => {
    const w = await world();
    const m = mount(w);
    await type('hello');
    await press();
    const look = deferred<LiveSession[]>();
    w.api.liveImpl = () => look.promise;
    await w.wait();
    await leave(w, m);
    look.resolve([rec('a'), rec('b')]);
    await settle();
    expect(w.written()).toEqual([paste('hello')]);
    expect(draftsOf(w.store).text('s:a')).toBe('hello');
  });

  it.each(ways)('when %s in the same instant as the second look is back, Enter is not pressed', async (_, leave) => {
    const w = await world();
    const m = mount(w);
    await type('hello');
    await press();
    w.api.liveImpl = async () => {
      void leave(w, m);
      return [rec('a'), rec('b')];
    };
    await w.wait();
    expect(w.written()).toEqual([paste('hello')]);
  });

  it.each<[string, (w: World) => unknown]>([
    ['another tab', (w) => w.store.openSession('b')],
    ['History', (w) => w.store.openHistory()],
    ['Settings', (w) => w.store.setActive(false)],
    ['the terminal', (w) => w.store.setView('s:a', 'terminal', { pointer: true })],
  ])('to %s and coming back during the wait is leaving all the same', async (_, leave) => {
    const w = await world();
    const { went } = mount(w);
    await type('hello');
    await press();
    leave(w);
    await settle();
    w.store.closeHistory();
    w.store.setActive(true);
    w.store.openSession('a');
    w.store.setView('s:a', 'conversation');
    await settle();
    await w.wait();
    expect(w.written()).toEqual([paste('hello')]);
    expect(went).toEqual([]);
  });

  it('while the paste is not taken shows no terminal, and holds no keys', async () => {
    const w = await world();
    const { went } = mount(w);
    w.api.writeImpl = () => new Promise(() => {});
    await type('hello');
    await press();
    w.store.openSession('b');
    await w.wait(WRITE_MS);
    expect(went).toEqual([]);
    expect(w.store.guardOf('p-a')).toBeNull();
    expect(draftsOf(w.store).noteOf('s:a')?.text).toContain('may be in its prompt');
  });

  it('for Settings is not undone by a paste that is not taken, and the note says where the text is', async () => {
    const w = await world();
    const { went } = mount(w);
    await type('hello');
    await press();
    w.store.setActive(false);
    await w.wait();
    expect(went).toEqual([]);
    expect(w.store.shownView('s:a')).toBe('conversation');
    expect(draftsOf(w.store).noteOf('s:a')?.text).toContain('in the terminal’s prompt');
  });

  it('a box that comes back during it does not send a second time', async () => {
    const w = await world();
    const { unmount } = mount(w);
    await type('hello');
    await press();
    unmount();
    mount(w);
    expect(sendButton()!.textContent).toContain('Sending');
    await press();
    expect(w.written()).toEqual([paste('hello')]);
    await w.wait();
    expect(w.written()).toEqual([paste('hello')]);
    expect(sendButton()!.textContent?.trim()).toBe('Send');
  });
});

describe('the keyboard', () => {
  it('starts a line with Shift+Enter, and leaves other chords alone', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    expect(await press({ shiftKey: true })).toBe(true);
    for (const mod of ['ctrlKey', 'altKey', 'metaKey']) await press({ [mod]: true });
    expect(w.api.calls).toEqual([]);
  });

  it('never sends while something is composed, nor takes the key away from that', async () => {
    const w = await world();
    mount(w);
    await type('にほん');
    expect(await press({ isComposing: true })).toBe(true);
    expect(await press({ keyCode: 229 })).toBe(true);
    expect(w.api.calls).toEqual([]);
    const { scroll } = { scroll: document.querySelector('[data-conversation-scroll]') };
    box()!.focus();
    await fireEvent.keyDown(box()!, { key: 'Escape', isComposing: true });
    expect(document.activeElement).toBe(box());
    expect(scroll).not.toBeNull();
  });

  it('never sends by an Enter that repeats', async () => {
    const w = await world();
    mount(w);
    await type('hello');
    expect(await press({ repeat: true })).toBe(false);
    expect(w.api.calls).toEqual([]);
  });

  it.each(['the box', 'Send'])('never sends by an Enter that went down elsewhere, with the keyboard now on %s', async (where) => {
    const w = await world();
    const { scroll } = mount(w);
    await type('hello');
    const on = () => (where === 'Send' ? sendButton()! : box()!);
    await fireEvent.keyDown(scroll, { key: 'Enter' });
    expect(await fireEvent.keyDown(on(), { key: 'Enter' })).toBe(false);
    expect(await fireEvent.keyDown(on(), { key: 'Enter', repeat: true })).toBe(false);
    await settle();
    expect(w.api.calls).toEqual([]);
    await fireEvent.keyUp(on(), { key: 'Enter' });
    await press();
    expect(w.written()).toEqual([paste('hello')]);
  });

  it('is not shut out for good by an Enter whose end was not heard of', async () => {
    const w = await world();
    const { scroll } = mount(w);
    await type('hello');
    await fireEvent.keyDown(scroll, { key: 'Enter' });
    await fireEvent.blur(window);
    await press();
    expect(w.written()).toEqual([paste('hello')]);
  });

  it('leaves the box with Escape, to the conversation, and the draft stays', async () => {
    const w = await world();
    const { scroll } = mount(w);
    await type('hello');
    box()!.focus();
    expect(await fireEvent.keyDown(box()!, { key: 'Escape' })).toBe(false);
    expect(document.activeElement).toBe(scroll);
    expect(box()!.value).toBe('hello');
  });

  it.each<[string, (w: World) => unknown]>([
    ['the box gives way to another', (w) => w.says(rec('a', { status: 'waiting' }))],
    ['keys are held', (w) => w.store.holdKeys('p-a')],
  ])('goes to the conversation, and to nothing that Enter would press, when %s', async (_, change) => {
    const w = await world();
    const { scroll } = mount(w);
    box()!.focus();
    await change(w);
    await tick();
    await settle();
    expect(document.activeElement).toBe(scroll);
  });

  it('is left where it is when the box was not in use', async () => {
    const w = await world();
    mount(w);
    const other = document.createElement('input');
    document.body.append(other);
    other.focus();
    await w.says(rec('a', { status: 'waiting' }));
    await settle();
    expect(document.activeElement).toBe(other);
  });
});

describe('the draft', () => {
  it('is kept per tab, over the box and a change of what it is for', async () => {
    const w = await world();
    const m = mount(w);
    await type('for a');
    await m.rerender({ key: 's:b', pty: w.store.hostBySession.get('b') });
    expect(box()!.value).toBe('');
    await type('for b');
    m.unmount();
    const again = mount(w);
    expect(box()!.value).toBe('for a');
    again.unmount();
    mount(w, 'b');
    expect(box()!.value).toBe('for b');
  });

  it('follows its terminal to another session', async () => {
    const w = await world();
    const m = mount(w);
    await type('hello');
    m.unmount();
    w.api.sessions = [...w.api.sessions, summary({ id: 'c', lastActivityMs: T0 })];
    await w.says(rec('c', { ptyId: 'p-a' }), rec('b'));
    await w.poll();
    expect(w.store.ptys.find((p) => p.ptyId === 'p-a')?.sessionId).toBe('c');
    mount(w, 'c');
    expect(box()!.value).toBe('hello');
    expect(draftsOf(w.store).text('s:a')).toBe('');
  });

  it('is shown as kept only up to a point, as text and nothing else', async () => {
    const w = await world();
    mount(w);
    await type(`<b>x</b>${'y'.repeat(5000)}`);
    await w.says(rec('a', { status: 'waiting' }));
    const kept = screen.getByTestId('reply-kept');
    expect(kept.textContent).toContain('<b>x</b>');
    expect(kept.querySelector('b')).toBeNull();
    expect(kept.textContent!.length).toBeLessThan(400);
  });
});

describe('its size', () => {
  it('goes with the text: the box is as high as that, and no higher than it may be', async () => {
    const w = await world();
    let height = 24;
    const spy = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
    mount(w);
    await tick();
    expect(box()!.style.height).toBe('24px');
    height = 96;
    await type('1\n2\n3\n4');
    await tick();
    expect(box()!.style.height).toBe('96px');
    height = 24;
    await type('');
    await tick();
    expect(box()!.style.height).toBe('24px');
    expect(w.api.callsTo('ptyResize')).toEqual([]);
    spy.mockRestore();
  });
});
