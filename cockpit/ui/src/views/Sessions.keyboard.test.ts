import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { deferred, fakeApi, fakeTerminals, settle, summary } from '../lib/sessions/testkit';
import { chord, focusedPane, mountView, openKept, pane, row, rowButton, setupSessionsTests, strip, tabs, typingTerminals, world } from './testing/sessions-world';

// Where the keyboard goes, and the keys the view takes.
setupSessionsTests();

describe('Sessions view: where the keyboard goes', () => {
  const slow = (api: ReturnType<typeof fakeApi>) => {
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return gate;
  };

  it('stays in a dialog when a resume finishes, and goes to the terminal once the dialog is closed', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    gate.resolve();
    await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
    await settle();
    expect(dialog.contains(document.activeElement)).toBe(true);

    await fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(focusedPane()).toBe('new-1'));
  });

  it('stays with the session being typed into', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    gate.resolve();
    await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
    await waitFor(() => expect(terminals.made).toHaveLength(2));
    await settle();
    expect(focusedPane()).toBe('p-live');
  });

  /** Types into the terminal that has the keyboard, as the browser would. */
  const typeKey = async (terminals: ReturnType<typeof fakeTerminals>, key: string) => {
    const el = document.activeElement!;
    await fireEvent.keyDown(el, { key });
    terminals.made.find((t) => (t as unknown as { textarea: Element }).textarea === el)?.type(key);
  };
  const resumeFromMenu = async (id: string) => {
    await fireEvent.contextMenu(tabs().find((t) => t.dataset.tabKey === `s:${id}`)!);
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Resume' }));
  };

  it('stays with the session in front when that is typed into, or just gone into, before a resume finishes', async () => {
    for (const type of [true, false]) {
      const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
      await fireEvent.click(rowButton('past'));
      await fireEvent.click(rowButton('live'));
      await waitFor(() => expect(focusedPane()).toBe('p-live'));
      const gate = slow(api);
      within(tabs()[0]).getByRole('tab').focus(); // as the right click does
      await resumeFromMenu('past');
      await settle();
      (terminals.made[0] as unknown as { textarea: HTMLElement }).textarea.focus();
      if (type) await typeKey(terminals, 'a');
      gate.resolve();
      await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
      await waitFor(() => expect(terminals.made).toHaveLength(2));
      await settle();
      expect(focusedPane()).toBe('p-live');
      await typeKey(terminals, 'Enter');
      expect(api.callsTo('ptyWrite')).toEqual([...(type ? [['p-live', 'a']] : []), ['p-live', 'Enter']]);
      cleanup();
    }
  });

  it('and when typing goes on there after leaving the New session dialog early', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const gate = slow(api);
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.submit(screen.getByTestId('new-session-form'));
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await typeKey(terminals, 'a');
    gate.resolve();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle();
    await typeKey(terminals, 'Enter');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'a'], ['p-live', 'Enter']]);
  });

  it('and when the keyboard never left it, once a key is pressed there', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const gate = slow(api);
    await resumeFromMenu('past');
    await settle();
    await typeKey(terminals, 'a');
    gate.resolve();
    await waitFor(() => expect(terminals.made).toHaveLength(2));
    await settle();
    await typeKey(terminals, 'Enter');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'a'], ['p-live', 'Enter']]);
  });

  it('goes to what was started when only a menu or a question gave the keyboard back to a terminal', async () => {
    const sessions = [...world().sessions, summary({ id: 'remote', title: 'Remote one', projectDir: '//files/team' })];
    const { api } = await mountView({ ...world(), sessions, terminals: typingTerminals() });
    await openKept('remote');
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    let gate = slow(api);
    await resumeFromMenu('past');
    await settle();
    expect(focusedPane()).toBe('p-live');
    gate.resolve();
    await waitFor(() => expect(focusedPane()).toBe('new-1'));

    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    gate = slow(api);
    await resumeFromMenu('remote');
    await fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Connect' }));
    await settle();
    gate.resolve();
    await waitFor(() => expect(focusedPane()).toBe('new-2'));
  });

  it('stays in the filter, and goes to the terminal when a session is chosen', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    const filter = screen.getByLabelText('Filter sessions and folders');
    filter.focus();
    gate.resolve();
    await waitFor(() => expect(pane('new-1')?.dataset.visible).toBe('true'));
    await settle();
    expect(document.activeElement).toBe(filter);
    rowButton('live').focus();
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
  });


  it('leaves a terminal with Ctrl+Shift+L, to the tabs, and Enter goes back in', async () => {
    const { terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const seen: string[] = [];
    (terminals.made[0] as unknown as { textarea: HTMLElement }).textarea.addEventListener('keydown', (e) => seen.push(e.key));
    await chord('L', 'KeyL');
    const tab = within(tabs()[0]).getByRole('tab');
    expect(document.activeElement).toBe(tab);
    expect(seen).toEqual([]); // it never reached the terminal
    await fireEvent.click(tab);
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    // Other keys are the terminal's.
    await fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await fireEvent.keyDown(document.activeElement!, { key: 'l', code: 'KeyL', ctrlKey: true });
    expect(seen).toEqual(['Tab', 'l']);
  });

  it('switches sessions with Ctrl+Tab and Ctrl+Shift+Tab, round and round', async () => {
    await mountView({ ...world(), terminals: typingTerminals() });
    for (const id of ['past', 'other']) await openKept(id);
    await fireEvent.click(rowButton('live'));
    const selected = () => tabs().findIndex((t) => within(t).getByRole('tab').getAttribute('aria-selected') === 'true');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('Tab', 'Tab', { ctrlKey: true });
    await waitFor(() => expect(selected()).toBe(0));
    // Nothing to type into there: the keyboard scrolls the conversation, and is not lost with the hidden terminal.
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-shown="true"] [data-conversation-scroll]')));
    await chord('Tab', 'Tab');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('Tab', 'Tab');
    await waitFor(() => expect(selected()).toBe(1));
  });

  it('leaves those keys alone while another view is in front or a dialog is open, and names them', async () => {
    const { view } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    const tab = within(tabs()[1]).getByRole('tab');
    for (const name of ['Ctrl+Shift+L', 'Ctrl+Tab', 'Ctrl+Shift+Tab']) expect(tab.title).toContain(name);
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await chord('Tab', 'Tab', { ctrlKey: true });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await view.rerender({ active: false });
    await chord('Tab', 'Tab', { ctrlKey: true });
    expect(tab.getAttribute('aria-selected')).toBe('true');
  });
});
