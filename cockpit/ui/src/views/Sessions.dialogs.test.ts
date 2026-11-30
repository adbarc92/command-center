import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { POLL_MS } from '../lib/sessions/store.svelte';
import { deferred, liveSession, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, mountView, rowButton, setupSessionsTests, strip, tabs, typingTerminals } from './testing/sessions-world';

// What opens over the terminals keeps the keyboard, and is gone before the keyboard goes elsewhere.
setupSessionsTests();
afterEach(() => void vi.restoreAllMocks());

const MIN = 60_000;
const START = T0 - 60 * MIN;
const world = () => ({
  sessions: ['d', 'a', 'b', 'dd', 'past'].map((id, n) =>
    summary({ id, title: `Session ${id}`, lastActivityMs: T0 - (id === 'past' ? 300 : 2 + n) * MIN }),
  ),
  ptys: ['d', 'a', 'b'].map((id) => ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: START })),
  live: ['d', 'a', 'b'].map((id) => liveSession({ sessionId: id, ptyId: `p-${id}`, status: 'idle' })),
});
const mount = () => mountView({ ...world(), terminals: typingTerminals() });
const click = (el: Element) => fireEvent.click(el, { detail: 1 });
const open = async (...ids: string[]) => {
  for (const id of ids) await click(rowButton(id));
  await waitFor(() => expect(focusedPane()).toBe(`p-${ids.at(-1)}`));
};
const store = () => workbench.store!;

describe('a dialog', () => {
  const ask = async () => {
    const w = await mount();
    await open('d');
    await click(strip().getByRole('button', { name: 'End session' }));
    return { ...w, dialog: screen.getByRole('dialog') };
  };

  it('keeps Tab inside, also when its own words were clicked', async () => {
    const { dialog } = await ask();
    const buttons = within(dialog).getAllByRole('button');
    dialog.focus(); // what a click on its text does
    expect(await fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(buttons.at(-1));
    dialog.focus();
    expect(await fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(buttons[0]);
  });

  it('makes everything behind it inert while it is open, and gives the keyboard back after', async () => {
    const { dialog, view } = await ask();
    const behind = [...document.body.children].filter((el) => !el.contains(dialog));
    expect(view.container.contains(dialog)).toBe(false);
    expect(behind.some((el) => el.contains(view.container))).toBe(true);
    expect(behind.every((el) => el.hasAttribute('inert'))).toBe(true);
    await fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect([...document.body.children].some((el) => el.hasAttribute('inert'))).toBe(false);
    await waitFor(() => expect(focusedPane()).toBe('p-d'));
  });

  it('closes on Escape wherever the keyboard is', async () => {
    const { api } = await ask();
    (document.activeElement as HTMLElement).blur();
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('one over another makes that inert too, and whichever closes first leaves the other as it should be', async () => {
    await ask();
    workbench.newSession = {};
    await settle();
    const end = screen.getByRole('dialog', { name: 'End this session?' });
    const made = screen.getByRole('dialog', { name: 'New session' });
    expect([end, made].map((d) => d.closest('[inert]') !== null)).toEqual([true, false]);
    await fireEvent.keyDown(made, { key: 'Escape' });
    expect(end.closest('[inert]')).toBeNull();
    expect(screen.getByTestId('sessions-view').closest('[inert]')).not.toBeNull();
    workbench.newSession = {};
    await settle();
    await fireEvent.click(within(end).getByRole('button', { name: 'Keep running' }));
    expect(screen.getByRole('dialog').closest('[inert]')).toBeNull();
    expect(screen.getByTestId('sessions-view').closest('[inert]')).not.toBeNull();
  });

  it('the switcher makes what is behind it inert as well', async () => {
    await mount();
    await chord('k', 'KeyK', { ctrlKey: true });
    await screen.findByTestId('switcher');
    expect(screen.getByTestId('sessions-view').closest('[inert]')).not.toBeNull();
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await settle();
    expect(screen.getByTestId('sessions-view').closest('[inert]')).toBeNull();
  });
});

describe('the question whether to end a session', () => {
  it.each(['moved', 'ended'])('offers nothing to end once its process has %s', async (what) => {
    const { api, clock } = await mount();
    await open('d');
    await click(strip().getByRole('button', { name: 'End session' }));
    const dialog = screen.getByRole('dialog', { name: 'End this session?' });
    within(dialog).getByRole('button', { name: 'End session' }).focus();
    if (what === 'ended') api.emitExit('p-d', 0);
    else {
      api.live = [liveSession({ sessionId: 'dd', ptyId: 'p-d', status: 'idle' }), ...api.live.slice(1)];
      for (let i = 0; i < 2; i++) {
        clock.advance(POLL_MS);
        await settle();
      }
      expect(store().hostBySession.get('dd')?.ptyId).toBe('p-d');
    }
    await settle();
    // Still there, so that the next key does not go to a terminal; but it ends nothing any more.
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).not.toContain('is running in this window');
    const buttons = within(dialog).getAllByRole('button');
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Close']);
    await waitFor(() => expect(document.activeElement).toBe(buttons[0]));
    await click(buttons[0]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.callsTo('ptyKill')).toEqual([]);
  });
});

describe('an open menu', () => {
  it('of a tab is gone when an app key takes the keyboard elsewhere', async () => {
    await mount();
    await open('a', 'd');
    within(tabs()[1]).getByRole('tab').focus();
    await fireEvent.contextMenu(tabs()[1]);
    expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true);
    await chord('J', 'KeyJ');
    expect(screen.queryByRole('menu')).toBeNull();
    const to = store().selectedTab!.slice(2);
    expect(to).not.toBe('d');
    await waitFor(() => expect(focusedPane()).toBe(`p-${to}`));
  });

  it('of all tabs too', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    await mount();
    await open('a', 'd');
    const button = await screen.findByTestId('tab-list-button');
    button.focus();
    await fireEvent.click(button);
    expect(screen.getByTestId('tab-list')).toBeTruthy();
    await chord('J', 'KeyJ');
    expect(screen.queryByTestId('tab-list')).toBeNull();
    await waitFor(() => expect(focusedPane()).toBe(`p-${store().selectedTab!.slice(2)}`));
  });

  it('closes on Escape also when the keyboard has gone elsewhere, and the program is not told', async () => {
    const { terminals } = await mount();
    await open('d');
    await fireEvent.contextMenu(tabs()[0]);
    const field = (terminals.made[0] as unknown as { textarea: HTMLElement }).textarea;
    field.focus();
    expect(await fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('an app key held down', () => {
  it('does what it does once, and does not get through to a program', async () => {
    await mount();
    await open('a', 'b', 'd');
    const repeat = (key: string, code: string) =>
      fireEvent.keyDown(document.activeElement!, { key, code, ctrlKey: true, shiftKey: true, repeat: true });
    await chord('J', 'KeyJ');
    const first = store().selectedTab;
    await settle();
    expect(await repeat('J', 'KeyJ')).toBe(false);
    await settle();
    expect(store().selectedTab).toBe(first);
    await chord('W', 'KeyW');
    await settle();
    expect(await repeat('W', 'KeyW')).toBe(false);
    expect(store().tabs).toHaveLength(2);
  });

  it('walks through the tabs, which closes and forgets nothing', async () => {
    await mount();
    await open('a', 'b', 'd');
    await chord('PageDown', 'PageDown');
    expect(store().selectedTab).toBe('s:a');
    await fireEvent.keyDown(document.activeElement!, { key: 'PageDown', code: 'PageDown', ctrlKey: true, shiftKey: true, repeat: true });
    expect(store().selectedTab).toBe('s:b');
  });
});

describe('the History key', () => {
  it('pressed again goes to the search, with what is in it', async () => {
    await mount();
    await chord('Y', 'KeyY');
    const search = await screen.findByLabelText('Search past sessions');
    await fireEvent.input(search, { target: { value: 'past' } });
    screen.getByRole('listbox', { name: /Past sessions/ }).focus();
    await chord('Y', 'KeyY');
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(store().history).toMatchObject({ query: 'past' });
  });
});

describe('a start that takes a while', () => {
  const slow = (api: Awaited<ReturnType<typeof mount>>['api']) => {
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return gate;
  };

  it.each([true, false])('does not take the keyboard from the rows of the explorer (arrow keys: %s)', async (arrows) => {
    const { api } = await mount();
    await open('d');
    await click(rowButton('past'));
    const gate = slow(api);
    await click(strip().getByRole('button', { name: 'Resume' }));
    await chord('E', 'KeyE');
    if (arrows) await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    await settle();
    const at = document.activeElement!;
    expect(at.closest('[data-testid="explorer"]')).not.toBeNull();
    gate.resolve();
    await waitFor(() => expect(store().hostBySession.get('past')?.alive).toBe(true));
    await settle();
    expect(focusedPane()).toBeNull();
    expect(document.activeElement?.closest('[data-testid="explorer"]')).not.toBeNull();
  });

  it('takes it when all that happened since was choosing it there', async () => {
    const { api } = await mount();
    await open('d');
    const gate = slow(api);
    rowButton('past').focus();
    await fireEvent.keyDown(rowButton('past'), { key: 'F10', shiftKey: true });
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Resume' }));
    await settle();
    gate.resolve();
    await waitFor(() => expect(focusedPane()).toBe('new-1'));
  });
});

describe('a transcript', () => {
  it('can be scrolled with the keyboard, and says what it is', async () => {
    await mount();
    await click(rowButton('past'));
    const region = await screen.findByRole('region', { name: 'Transcript' });
    expect(region.tabIndex).toBe(0);
  });
});
