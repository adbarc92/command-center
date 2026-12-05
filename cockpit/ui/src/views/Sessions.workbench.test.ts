import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { liveSession, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, CYCLING, focusedPane, mountView, pane, rowButton, setupSessionsTests, strip, tabs, typingTerminals } from './testing/sessions-world';

// The parts of the workbench together, in the view: groups, Next and Return, the approval guard,
// the switcher, most-recent switching, History.
setupSessionsTests();

const MIN = 60_000;
const START = T0 - 60 * MIN;

/** Two sessions running here, one of which needs an answer, and a past one. */
const two = () => ({
  sessions: [
    summary({ id: 'ask', title: 'Needs an answer', lastActivityMs: T0 - 2 * MIN }),
    summary({ id: 'turn', title: 'Has finished', lastActivityMs: T0 - 5 * MIN }),
    summary({ id: 'past', title: 'Long ago', lastActivityMs: T0 - 300 * MIN }),
  ],
  ptys: [
    ptyInfo({ ptyId: 'p-ask', sessionId: 'ask', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-turn', sessionId: 'turn', startedAtMs: START }),
  ],
  live: [liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting' }), liveSession({ sessionId: 'turn', ptyId: 'p-turn', status: 'idle' })],
});
const mount = () => mountView({ ...two(), terminals: typingTerminals() });
/** A click that a mouse made. */
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const type = async (key: string) => {
  const el = document.activeElement!;
  const sent = await fireEvent.keyDown(el, { key });
  return sent;
};

describe('two groups', () => {
  it('show two terminals, each opened and fitted, with the keyboard in one', async () => {
    const { terminals } = await mount();
    await click(rowButton('ask'));
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    await chord('|', 'Backslash');
    await waitFor(() => expect(screen.getAllByTestId('group')).toHaveLength(2));
    expect(['p-ask', 'p-turn'].map((id) => pane(id)!.dataset.visible)).toEqual(['true', 'true']);
    expect(terminals.made.map((t) => t.container !== null && t.fits > 0)).toEqual([true, true]);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));

    await chord('G', 'KeyG');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    expect(screen.getAllByTestId('group').map((g) => g.dataset.focused)).toEqual(['false', 'true']);
    expect(strip().getByTestId('strip-state').textContent).toBe('Your turn');
  });

  it('keep every terminal and its place in the page when tabs move between them', async () => {
    const { terminals } = await mount();
    await click(rowButton('turn'));
    await click(rowButton('ask'));
    const before = pane('p-ask');
    const s = workbench.store!;
    s.openToSide('s:turn', { pointer: true });
    s.moveTab('s:ask', 1, 0, { pointer: true });
    s.join();
    await settle();
    expect(pane('p-ask')).toBe(before);
    expect(terminals.made).toHaveLength(2);
    expect(terminals.made.some((t) => t.disposed)).toBe(false);
  });

  it('the one that is clicked gets the keyboard, and a click on a tab is no keyboard jump', async () => {
    await mount();
    await click(rowButton('turn'));
    workbench.store!.openToSide('s:ask', { pointer: true });
    await settle();
    await fireEvent.pointerDown(pane('p-turn')!);
    expect(workbench.store!.selectedTab).toBe('s:turn');
    await fireEvent.pointerDown(pane('p-ask')!);
    expect(workbench.store!.selectedTab).toBe('s:ask');
    expect(screen.queryByTestId('guard')).toBeNull();
  });

  it('the keyboard stays where the switcher or a menu has taken it, and the group follows it otherwise', async () => {
    const { terminals } = await mount();
    await click(rowButton('turn'));
    workbench.store!.openToSide('s:ask', { pointer: true });
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    await chord('k', 'KeyK', { ctrlKey: true });
    await fireEvent.keyDown(document.activeElement!, { key: 'Enter' }); // the other group's session
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await settle();
    expect([workbench.store!.selectedTab, focusedPane()]).toEqual(['s:turn', 'p-turn']);

    const asked = terminals.made.find((t) => t.container?.closest('[data-pty-id="p-ask"]'))! as unknown as { textarea: HTMLElement };
    asked.textarea.focus();
    await waitFor(() => expect(workbench.store!.selectedTab).toBe('s:ask'));
    expect(screen.getByTestId('guard')).toBeTruthy(); // not a mouse click
  });

  it('can be joined, and a tab says when its session waits while another is in front', async () => {
    await mount();
    await click(rowButton('turn'));
    workbench.store!.openToSide('s:ask', { pointer: true });
    await settle();
    await click(screen.getAllByRole('button', { name: 'Join this group into its neighbour' })[0]);
    expect(screen.getAllByTestId('group')).toHaveLength(1);
    const other = tabs().find((t) => t.dataset.tabKey === 's:turn')!;
    expect(within(other).getByTestId('tab-waiting')).toBeTruthy();
    expect(within(other).getByRole('tab').textContent).toContain('waiting on you');
  });

  it('the preview tab says so, and a double click keeps it', async () => {
    await mount();
    await click(rowButton('past'));
    expect(tabs()[0].dataset.preview).toBe('true');
    await fireEvent.dblClick(tabs()[0]);
    expect(tabs()[0].dataset.preview).toBe('false');
  });
});

describe('Next, Return and the approval guard', () => {
  it('Next holds the keys where an answer is awaited until Enter after a pause, and sends none of them', async () => {
    const { api, clock, terminals } = await mount();
    await click(rowButton('past'));
    await chord('J', 'KeyJ');
    expect(workbench.store!.selectedTab).toBe('s:ask');
    const guard = await screen.findByTestId('guard');
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    for (const key of ['1', 'y', 'Enter']) expect(await type(key)).toBe(false); // kept from the terminal
    expect(within(guard).getByTestId('guard-dropped').textContent).toBe('3 keys dropped.');
    terminals.made[0].type('pasted'); // and what does not come in as a key
    await waitFor(() => expect(within(guard).getByTestId('guard-dropped').textContent).toContain('4 keys'));
    clock.advance(600);
    await type('Enter');
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
    expect(focusedPane()).toBe('p-ask');
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([]);
    expect(await type('2')).toBe(true);
    terminals.made[0].type('2');
    expect(api.callsTo('ptyWrite')).toEqual([['p-ask', '2']]);

    expect(workbench.can('return')).toBe(true);
    await chord('H', 'KeyH');
    expect(workbench.store!.selectedTab).toBe('s:past');
    // Nothing to type into there: the keyboard scrolls the conversation.
    await waitFor(() => expect(document.activeElement?.matches('[data-shown="true"] [data-conversation-scroll]')).toBe(true));
  });

  it('a click on the terminal releases it, and does not reach the program', async () => {
    const { terminals } = await mount();
    await click(rowButton('past'));
    await chord('J', 'KeyJ');
    const guard = await screen.findByTestId('guard');
    let reached = 0;
    terminals.made[0].container!.addEventListener('pointerdown', () => reached++);
    await fireEvent.pointerDown(guard);
    expect(screen.getByTestId('guard')).toBeTruthy();
    await click(guard);
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
    expect(reached).toBe(0);
  });

  it('changes nothing about the size of the terminal', async () => {
    const { terminals } = await mount();
    await click(rowButton('ask'));
    await click(rowButton('turn'));
    const { fits } = terminals.made[0];
    await chord('J', 'KeyJ');
    await screen.findByTestId('guard');
    expect(terminals.made[0].fits).toBe(fits + 1); // as for any tab that comes to the front
  });

  it('there is none for a mouse click, and none with the setting off', async () => {
    await mount();
    await click(rowButton('ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await click(rowButton('turn'));
    workbench.store!.prefs.setGuard('never');
    await chord('J', 'KeyJ');
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
  });
});

describe('the keys', () => {
  it('that were given back reach the program in a terminal, and work everywhere else', async () => {
    await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    workbench.store!.prefs.setKey('switcher', { terminal: true });
    expect(await chord('k', 'KeyK', { ctrlKey: true })).toBe(true);
    expect(workbench.switcher).toBeNull();
    (tabs()[0].querySelector('[role="tab"]') as HTMLElement).focus();
    expect(await chord('k', 'KeyK', { ctrlKey: true })).toBe(false);
    expect(workbench.switcher).not.toBeNull();
  });

  it('of the app do nothing to a program also when there is nothing to do', async () => {
    const { api } = await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    expect(workbench.can('return')).toBe(false);
    expect(await chord('H', 'KeyH')).toBe(false);
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('for programs are left alone', async () => {
    await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    for (const [key, mods] of [
      ['Tab', {}],
      ['F8', {}],
      ['c', { ctrlKey: true }],
      ['p', { ctrlKey: true }],
      ['w', { ctrlKey: true }],
      ['b', { ctrlKey: true }],
      ['V', { ctrlKey: true, shiftKey: true }],
      ['C', { ctrlKey: true, shiftKey: true }],
      ['ArrowLeft', { altKey: true }],
    ] as const) {
      expect(await fireEvent.keyDown(document.activeElement!, { key, ...mods }), key).toBe(true);
    }
  });
});

describe('the switcher', () => {
  it('never offers the session in front, starts on the most urgent, and gives the keyboard to what is chosen', async () => {
    await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await chord('k', 'KeyK', { ctrlKey: true });
    const items = await screen.findAllByTestId('switcher-item');
    expect(items.map((i) => i.querySelector('span')!.textContent)).toEqual(['Needs an answer', 'Long ago']);
    expect(items[0].getAttribute('aria-selected')).toBe('true');
    await fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('switcher')).toBeNull();
    expect(screen.getByTestId('guard')).toBeTruthy(); // it was a keyboard jump
  });

  it('sends its key to the terminal it was opened from on a second press', async () => {
    const { api } = await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await chord('k', 'KeyK', { ctrlKey: true });
    await chord('k', 'KeyK', { ctrlKey: true });
    expect(api.callsTo('ptyWrite')).toEqual([['p-turn', '\x0b']]);
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
  });

  it('runs commands, only those there is something to do for', async () => {
    await mount();
    await chord('P', 'KeyP');
    const labels = (await screen.findAllByTestId('switcher-item')).map((i) => i.querySelector('span')!.textContent);
    expect(labels).toContain('New session');
    expect(labels).not.toContain('Return to where you were');
  });
});

describe('most-recent switching and History', () => {
  it('a key with Ctrl moves through, and letting go of Ctrl goes there', async () => {
    await mountView({ ...two(), terminals: typingTerminals(), config: CYCLING });
    await click(rowButton('ask'));
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await chord('Tab', 'Tab', { ctrlKey: true });
    const items = await screen.findAllByTestId('cycle-item');
    expect(items.map((i) => [i.dataset.tabKey, i.getAttribute('aria-selected')])).toEqual([['s:turn', 'false'], ['s:ask', 'true']]);
    expect(workbench.store!.selectedTab).toBe('s:turn');
    await fireEvent.keyUp(document.activeElement!, { key: 'Control' });
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
  });

  it('History covers the terminals, which are not resized, and opening from it closes it', async () => {
    const { terminals } = await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    const { fits } = terminals.made[1];
    await chord('Y', 'KeyY');
    expect((await screen.findByTestId('history-count')).textContent).toBe('3 sessions');
    expect(pane('p-turn')!.dataset.visible).toBe('false');
    expect(terminals.made[1].fits).toBe(fits);
    await click(screen.getAllByTestId('history-row').find((r) => r.dataset.sessionId === 'past')!);
    await waitFor(() => expect(screen.queryByTestId('history')).toBeNull());
    expect(workbench.store!.previewTab).toBe('s:past');
  });
});
