import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { tabDrag } from '../lib/sessions/group-drag.svelte';
import { liveSession, ptyInfo, settle, summary, T0, type FakeTerminal } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, mountView, openKept, pane, rowButton, setupSessionsTests, strip, tabs, typingTerminals } from './testing/sessions-world';

// The groups in the workbench: the strip and the seam, Details, the tabs' menus and dragging, the
// dividers, held keys, and what is said over a terminal.
setupSessionsTests();
afterEach(() => {
  vi.restoreAllMocks();
  tabDrag.end();
});

const MIN = 60_000;
const START = T0 - 60 * MIN;
const cache = (agoMs: number, ttlSeconds = 3600, cachedTokens = 80_000) => ({ lastTouchMs: T0 - agoMs, ttlSeconds, cachedTokens });

/** Four sessions running here, in different states, one in another window, and a past one. */
const cast = () => ({
  sessions: [
    summary({ id: 'ask', title: 'Needs an answer', lastActivityMs: T0 - 2 * MIN, cache: cache(4 * MIN + 16_000, 300) }),
    summary({ id: 'turn', title: 'Has finished', lastActivityMs: T0 - 5 * MIN, cache: cache(5 * MIN), projectDir: 'C:/work/beta' }),
    summary({ id: 'busy', title: 'Is busy', lastActivityMs: T0 - 1000, cache: cache(5 * MIN) }),
    summary({ id: 'cold', title: 'Went cold', lastActivityMs: T0 - 90 * MIN, cache: cache(90 * MIN) }),
    summary({ id: 'else', title: 'Is elsewhere', lastActivityMs: T0 - 3 * MIN, totalCostUsd: null }),
    summary({ id: 'past', title: 'Long ago', lastActivityMs: T0 - 900 * MIN }),
  ],
  ptys: (['ask', 'turn', 'busy', 'cold'] as const).map((id) => ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: T0 - 120 * MIN })),
  live: [
    liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting', statusSinceMs: START }),
    liveSession({ sessionId: 'turn', ptyId: 'p-turn', status: 'idle', statusSinceMs: START }),
    liveSession({ sessionId: 'busy', ptyId: 'p-busy', status: 'busy', statusSinceMs: START }),
    liveSession({ sessionId: 'cold', ptyId: 'p-cold', status: 'waiting', statusSinceMs: START }),
    liveSession({ sessionId: 'else', ptyId: null, status: 'busy', statusSinceMs: START }),
  ],
});
const mount = (over: Record<string, unknown> = {}) => mountView({ ...cast(), terminals: typingTerminals(), ...over });
/** A click that a mouse made. */
const click = (el: Element) => fireEvent.click(el, { detail: 1 });
const open = async (...ids: string[]) => {
  for (const id of ids) await click(rowButton(id));
};
const store = () => workbench.store!;
const tabKeys = () => store().layout.groups.map((g) => g.tabs.map((k) => k.slice(2)));
const tab = (id: string) => tabs().find((t) => t.dataset.tabKey === `s:${id}`)!;

/** jsdom's pointer events have no place on screen; a mouse event has. */
const point = (el: EventTarget, type: string, init: { clientX?: number; clientY?: number; button?: number; pointerId?: number; pointerType?: string }) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperties(event, { pointerId: { value: init.pointerId ?? 1 }, pointerType: { value: init.pointerType ?? 'mouse' } });
  return fireEvent(el as Element, event);
};
const seam = () => document.querySelector<HTMLElement>('[data-testid="group"][data-focused="true"] [data-testid="seam"]')!;
const termOf = (terminals: { made: FakeTerminal[] }, id: string) =>
  terminals.made.find((t) => t.container?.closest(`[data-pty-id="p-${id}"]`))!;

describe('the context strip and the seam', () => {
  it('say what a session that waits wants, and count down in the one solid fill on screen', async () => {
    await mount();
    await open('ask');
    expect(strip().getByTestId('strip-state').textContent).toBe('Needs your answer');
    const count = strip().getByTestId('strip-cache');
    expect(count.textContent?.trim()).toBe('0:44 left');
    expect(count.className).toContain('ui-solid');
    expect(document.querySelectorAll('.ui-solid')).toHaveLength(1);
    const line = document.querySelector('[data-testid="context-strip"]')!;
    // What explains it, and what does not change, is in tooltips and in Details.
    expect(line.textContent).not.toMatch(/of 5 minutes|estimated|claude-test|Claude Code/);
    expect(count.parentElement!.title).toMatch(/^Of 5 minutes\. An estimate/);
    expect(strip().getByTestId('strip-facts').title).toBe('Model: claude-test\nProfile: Claude Code');
    expect(line.textContent).toContain('50k context');
    expect(line.textContent).toContain('$1.25');
    expect([seam().dataset.kind, seam().dataset.phase]).toEqual(['burn', 'last']);
  });

  it('do not count down a session that is working, and say so quietly', async () => {
    await mount();
    await open('busy');
    expect(strip().getByTestId('strip-state').textContent).toBe('Working');
    const count = strip().getByTestId('strip-cache');
    expect(count.textContent?.trim()).toBe('55m left');
    expect(count.className).toContain('quiet');
    expect(seam().dataset.kind).toBe('none');
    expect(seam().querySelector('i')).toBeNull();
    expect(strip().queryByRole('button', { name: 'Set aside' })).toBeNull();
  });

  it('dash the seam of a cold one, and say what the next message re-sends in its tooltip', async () => {
    await mount();
    await open('cold');
    expect(seam().dataset.kind).toBe('cold');
    const text = document.querySelector('[data-testid="context-strip"]')!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('cold 30 min ago');
    expect(text).not.toContain('re-sends');
    expect(strip().getByTestId('strip-cache').parentElement!.title).toContain('The next message re-sends 80k tokens at full price.');
  });

  it('say only what is known', async () => {
    await mount();
    await open('else');
    const text = document.querySelector('[data-testid="context-strip"]')!.textContent!;
    expect(text).toContain('Working, in another window');
    expect(text).not.toMatch(/\$|null|NaN|cache/i);
    expect(strip().queryByTestId('strip-cache')).toBeNull();
    expect(strip().queryByRole('button', { name: /^End/ })).toBeNull(); // not ours to end
    await open('past');
    expect(strip().getByTestId('strip-state').textContent).toBe('Past session');
    expect(seam().dataset.kind).toBe('none');
  });

  it('set a session aside and bring it back, by button and by key', async () => {
    await mount();
    await open('turn');
    await click(strip().getByRole('button', { name: 'Set aside' }));
    expect(strip().getByTestId('strip-state').textContent).toBe('Set aside: your turn');
    await click(strip().getByRole('button', { name: 'Bring back' }));
    expect(strip().getByTestId('strip-state').textContent).toBe('Your turn');
    await chord('S', 'KeyS');
    expect(strip().getByRole('button', { name: 'Bring back' })).toBeTruthy();
  });

  it('keep every action a button with a name and a tooltip, in words that end with what they do', async () => {
    await mount();
    await open('ask');
    const names = strip().getAllByRole('button').map((b) => [b.textContent!.replace(/\s+/g, ' ').trim(), b.title]);
    expect(names.map(([n]) => n)).toEqual(['Show conversation', 'Set aside', 'Details', 'Changes', 'End session']);
    for (const [, title] of names) expect(title).not.toBe('');
    expect(names[2][1]).toBe(`Details (${store().prefs.chord('details')})`);
    expect(names[3][1]).toBe(`See what changed since the last commit (${store().prefs.chord('changes')})`);
  });

  it('show a hostile branch, model and profile with nothing hidden in them', async () => {
    const x = 'a\u202eb';
    await mountView({ sessions: [summary({ id: 'h', title: 't', gitBranch: x, model: x, projectDir: `C:/${x}` })] });
    await click(rowButton('h'));
    const line = document.querySelector('[data-testid="context-strip"]')!;
    const seen = [line, ...line.querySelectorAll('*')].flatMap((el) => [el.textContent, el.getAttribute('title')]).join('|');
    expect(seen).not.toContain('\u202e');
    expect(line.textContent!.split('a\\u{202e}b')).toHaveLength(3); // the folder and the branch
    expect(strip().getByTestId('strip-facts').title).toContain('Model: a\\u{202e}b');
  });
});

describe('the head of a group', () => {
  const tabRow = () => document.querySelector<HTMLElement>('[data-testid="group"][data-focused="true"] [data-testid="tab-strip"]')!;

  it('has the title of its one session where the tabs would be, and says it once', async () => {
    await mount();
    await openKept('turn');
    expect(tabRow().dataset.single).toBe('true');
    expect(within(tabRow()).getByRole('tab', { name: 'Has finished' })).toBeTruthy();
    expect(strip().queryByTestId('strip-title')).toBeNull();
    // It is still a tab: it can be closed, and the keyboard goes to it.
    expect(within(tabRow()).getByRole('button', { name: 'Close Has finished' })).toBeTruthy();
  });

  it('has tabs when there are more, and the title of the one in front under them', async () => {
    await mount();
    await openKept('turn');
    await openKept('busy');
    expect(tabRow().dataset.single).toBe('false');
    expect(strip().getByTestId('strip-title').textContent).toBe('Is busy');
    expect(strip().getByTestId('strip-title').getAttribute('dir')).toBe('auto');
    await click(within(tab('turn')).getByRole('tab'));
    expect(strip().getByTestId('strip-title').textContent).toBe('Has finished');
    store().closeTab('s:busy', { pointer: true });
    await waitFor(() => expect(tabRow().dataset.single).toBe('true'));
    expect(strip().queryByTestId('strip-title')).toBeNull();
  });

  it('is the same for each group by itself', async () => {
    await mount();
    await openKept('turn');
    await openKept('busy');
    store().openToSide('s:busy', { pointer: true });
    await settle();
    expect(screen.getAllByTestId('tab-strip').map((el) => el.dataset.single)).toEqual(['true', 'true']);
    expect(screen.queryByTestId('strip-title')).toBeNull();
  });
});

describe('Details', () => {
  it('take the keyboard, and give it back to the terminal on Escape', async () => {
    const { api } = await mount();
    await open('turn');
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    await chord('D', 'KeyD');
    const details = screen.getByRole('dialog', { name: 'Details' });
    expect(document.activeElement).toBe(details);
    await fireEvent.keyDown(details, { key: 'Escape' });
    expect(screen.queryByTestId('details')).toBeNull();
    expect(focusedPane()).toBe('p-turn');
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });

  it('close on a click elsewhere, not on one inside, and not twice for their own button', async () => {
    await mount();
    await open('turn');
    const button = strip().getByRole('button', { name: 'Details' });
    await fireEvent.pointerDown(button);
    await click(button);
    await fireEvent.pointerDown(screen.getByTestId('inspector'));
    expect(screen.getByTestId('details')).toBeTruthy();
    await fireEvent.pointerDown(button);
    expect(screen.getByTestId('details')).toBeTruthy();
    await fireEvent.pointerDown(pane('p-turn')!);
    expect(screen.queryByTestId('details')).toBeNull();
  });

  it('are closed by going to another session, and stay so on coming back', async () => {
    await mount();
    await open('past', 'turn');
    await chord('D', 'KeyD');
    await chord('J', 'KeyJ');
    await waitFor(() => expect(store().selectedTab).toBe('s:ask'));
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('details')).toBeNull();
    store().selectTab('s:turn', { pointer: true });
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    expect(screen.queryByTestId('details')).toBeNull();
  });

  it('let go of the keyboard when something is started from them', async () => {
    const { api } = await mount();
    await open('past');
    await chord('D', 'KeyD');
    await click(within(screen.getByTestId('details')).getByRole('button', { name: 'Resume' }));
    expect(screen.queryByTestId('details')).toBeNull();
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
    await waitFor(() => expect(focusedPane()).toBe('new-1'));
  });
});

describe('tabs', () => {
  it('and rows cut a title in either direction at its end', async () => {
    await mount();
    await open('turn');
    for (const el of [rowButton('turn').querySelector('.title')!, tab('turn').querySelector('.ui-truncate')!]) {
      expect(el.getAttribute('dir')).toBe('auto');
    }
  });

  it('stay under the keyboard while arrow keys go through them, and Enter goes into the terminal', async () => {
    await mount();
    await open('ask', 'turn', 'busy');
    await waitFor(() => expect(focusedPane()).toBe('p-busy'));
    await chord('L', 'KeyL');
    const on = (id: string) => document.activeElement === within(tab(id)).getByRole('tab');
    expect(on('busy')).toBe(true);
    for (const [key, id] of [['ArrowLeft', 'turn'], ['Home', 'ask'], ['End', 'busy'], ['ArrowRight', 'ask']] as const) {
      await fireEvent.keyDown(document.activeElement!, { key });
      await waitFor(() => expect(store().selectedTab).toBe(`s:${id}`));
      await settle();
      expect(on(id), key).toBe(true);
    }
    await fireEvent.click(document.activeElement!); // as Enter does
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('are closed with Delete, and the keyboard goes to the next one; the session runs on', async () => {
    const { api } = await mount();
    await open('turn', 'busy');
    await chord('L', 'KeyL');
    await fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await waitFor(() => expect(tabKeys()).toEqual([['turn']]));
    await settle();
    expect([document.activeElement?.getAttribute('role'), focusedPane()]).toSatisfy(
      ([role, at]: (string | null)[]) => role === 'tab' || at === 'p-turn',
    );
    expect(api.callsTo('ptyKill')).toEqual([]);
  });

  it('are in a list of their own roles, with nothing else in it', async () => {
    await mount();
    await open('ask', 'turn');
    const list = screen.getByRole('tablist');
    for (const child of Array.from(list.children)) expect(child.getAttribute('role')).toBe('presentation');
    expect(within(list).getAllByRole('tab').map((t) => t.tabIndex)).toEqual([-1, 0]);
    expect(screen.getByRole('tabpanel', { name: 'Has finished' })).toBeTruthy();
  });

  it('wear a dot only while waiting out of sight, and no status otherwise', async () => {
    await mount();
    await open('ask', 'busy', 'turn');
    expect(within(tab('ask')).getByTestId('tab-waiting')).toBeTruthy();
    expect(within(tab('busy')).queryByTestId('tab-waiting')).toBeNull();
    expect(within(tab('turn')).queryByTestId('tab-waiting')).toBeNull();
    expect(screen.getByRole('tablist').querySelector('.ui-state:not([data-state="terminal"])')).toBeNull();
  });

  it('move from their menu: along, into another group, and to the side', async () => {
    await mount();
    await open('ask', 'turn', 'busy');
    const choose = async (id: string, name: string) => {
      await fireEvent.contextMenu(tab(id), { clientX: 5, clientY: 5 });
      await click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
    };
    await choose('busy', 'Move left');
    expect(tabKeys()).toEqual([['ask', 'busy', 'turn']]);
    await choose('ask', 'Move right');
    expect(tabKeys()).toEqual([['busy', 'ask', 'turn']]);
    await fireEvent.contextMenu(tab('busy'));
    const menu = within(screen.getByRole('menu'));
    expect((menu.getByRole('menuitem', { name: 'Move left' }) as HTMLButtonElement).disabled).toBe(true);
    expect(menu.queryByRole('menuitem', { name: /^Move to group/ })).toBeNull();
    await fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await choose('turn', 'Open to the side');
    expect(tabKeys()).toEqual([['busy', 'ask'], ['turn']]);
    await choose('ask', 'Move to group 2');
    expect(tabKeys()).toEqual([['busy'], ['turn', 'ask']]);
    // By mouse all of it, so nothing is held although one needs an answer.
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
  });

  it('a choice made in the menu with the keyboard is a keyboard jump', async () => {
    await mount();
    await open('ask', 'turn');
    await fireEvent.contextMenu(tab('ask'));
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open to the side' }));
    await waitFor(() => expect(store().selectedTab).toBe('s:ask'));
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('that do not fit are all in a menu, which is walked with the arrow keys', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    await mount();
    await open('ask', 'turn', 'cold');
    const button = await screen.findByTestId('tab-list-button');
    expect(button.getAttribute('aria-label')).toBe('All 3 tabs of this group');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.focus();
    await click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByRole('menuitemradio');
    expect(items.map((i) => i.querySelector('.title')!.textContent)).toEqual(['Needs an answer', 'Has finished', 'Went cold']);
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(document.activeElement).toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    await fireEvent.keyDown(items[0], { key: 'Escape' });
    expect(screen.queryByTestId('tab-list')).toBeNull();
    expect(document.activeElement).toBe(button);

    await click(button);
    await fireEvent.click(screen.getAllByRole('menuitemradio')[0]);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('tab-list')).toBeNull();
    expect(screen.getByTestId('guard')).toBeTruthy(); // chosen with the keyboard
  });

  it('have no such menu while they fit', async () => {
    await mount();
    await open('ask', 'turn');
    expect(screen.queryByTestId('tab-list-button')).toBeNull();
  });
});

describe('dragging a tab', () => {
  /** Groups 400 wide and 500 high, next to each other; tabs 100 wide. */
  function lay() {
    const at = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement;
      const group = el.closest<HTMLElement>('[data-testid="group"]');
      if (!group) return at(0, 0, 0, 0);
      const left = Number(group.dataset.group) * 400;
      if (el === group) return at(left, 0, 400, 500);
      if (el.dataset.testid === 'tab') return at(left + Array.from(el.parentElement!.children).indexOf(el) * 100, 0, 100, 32);
      return at(left, 0, 400, 32);
    });
  }
  const drag = async (id: string, to: [number, number], from: [number, number] = [50, 10]) => {
    const el = within(tab(id)).getByRole('tab');
    const ev = ([clientX, clientY]: [number, number]) => ({ clientX, clientY, button: 0, pointerId: 7, pointerType: 'mouse' });
    await point(el, 'pointerdown', ev(from));
    await point(el, 'pointermove', ev([from[0] + 3, from[1]]));
    await point(el, 'pointermove', ev(to));
    return { el, drop: () => point(el, 'pointerup', ev(to)) };
  };

  it('along its group puts it there, shows where meanwhile, and the click that ends it chooses nothing', async () => {
    await mount();
    await open('ask', 'turn', 'busy');
    lay();
    const { el, drop } = await drag('ask', [399, 10]);
    expect(screen.getByTestId('drop-mark')).toBeTruthy();
    expect(tabKeys()).toEqual([['ask', 'turn', 'busy']]);
    await drop();
    expect(tabKeys()).toEqual([['turn', 'busy', 'ask']]);
    expect(store().selectedTab).toBe('s:ask');
    expect(screen.queryByTestId('drop-mark')).toBeNull();
    store().selectTab('s:turn', { pointer: true });
    await click(el);
    expect(store().selectedTab).toBe('s:turn');
    await settle();
    await click(el);
    expect(store().selectedTab).toBe('s:ask');
  });

  it('to the far side of the terminal opens it there, and no terminal leaves the page', async () => {
    const { terminals } = await mount();
    await open('turn', 'ask');
    const before = pane('p-ask');
    lay();
    const { drop } = await drag('ask', [350, 300]);
    expect(screen.getByTestId('drop-zone').dataset).toMatchObject({ kind: 'side', direction: 'column' });
    expect(screen.getByTestId('drop-zone').textContent).toContain('Open to the side');
    await drop();
    expect(tabKeys()).toEqual([['turn'], ['ask']]);
    expect(pane('p-ask')).toBe(before);
    expect(terminals.made.some((t) => t.disposed)).toBe(false);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull(); // by mouse
  });

  it('is called off by Escape, and by losing the pointer', async () => {
    await mount();
    await open('turn', 'ask');
    lay();
    for (const cancel of [
      () => fireEvent.keyDown(document.body, { key: 'Escape' }),
      () => point(window, 'pointercancel', { pointerId: 7 }),
    ]) {
      const { drop } = await drag('ask', [350, 400]);
      expect(screen.queryByTestId('drop-zone')).toBeTruthy();
      await cancel();
      expect(screen.queryByTestId('drop-zone')).toBeNull();
      await drop();
    }
    expect(tabKeys()).toEqual([['turn', 'ask']]);
  });

  it('a press that hardly moves is a click, and one on the close button closes', async () => {
    await mount();
    await open('turn', 'ask');
    lay();
    const { drop } = await drag('turn', [53, 12]);
    expect(tabDrag.key).toBeNull();
    await drop();
    const x = screen.getByRole('button', { name: 'Close Has finished' });
    await point(x, 'pointerdown', { clientX: 90, clientY: 10, button: 0, pointerId: 7, pointerType: 'mouse' });
    await point(x, 'pointermove', { clientX: 300, clientY: 300, pointerId: 7 });
    expect(tabDrag.key).toBeNull();
  });
});

describe('the dividers', () => {
  const twoGroups = async () => {
    const world = await mount();
    await open('turn');
    store().openToSide('s:ask', { pointer: true });
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    await settle();
    return world;
  };
  const divider = () => screen.getByRole('separator', { name: 'Resize groups 1 and 2' });

  it('between two groups resize them, with the keyboard that stays on it', async () => {
    await twoGroups();
    expect(divider().getAttribute('aria-valuenow')).toBe('50');
    expect(divider().getAttribute('aria-valuetext')).toBe('Group 1 has 50 percent');
    divider().focus();
    const back = store().direction === 'row' ? 'ArrowLeft' : 'ArrowUp';
    await fireEvent.keyDown(divider(), { key: back });
    expect(divider().getAttribute('aria-valuenow')).toBe('47');
    expect(document.activeElement).toBe(divider());
    await fireEvent.keyDown(divider(), { key: 'End' });
    expect(divider().getAttribute('aria-valuenow')).toBe('80');
    await fireEvent.dblClick(divider());
    expect(divider().getAttribute('aria-valuenow')).toBe('50');
  });

  it('fit no terminal while being dragged', async () => {
    const { terminals } = await twoGroups();
    const fits = () => terminals.made.map((t) => t.fits);
    const before = fits();
    await point(divider(), 'pointerdown', { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    await point(divider(), 'pointermove', { pointerId: 1, clientX: 100, clientY: 100 });
    expect(screen.getByTestId('divider-ghost')).toBeTruthy();
    expect(store().layout.groups.map((g) => g.size)).toEqual([1, 1]);
    expect(fits()).toEqual(before);
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('divider-ghost')).toBeNull();
  });

  it('the explorer has one too', async () => {
    await mount();
    const bar = screen.getByRole('separator', { name: 'Resize the session list' });
    expect(bar.getAttribute('aria-valuenow')).toBe('300');
    await fireEvent.keyDown(bar, { key: 'ArrowRight', shiftKey: true });
    expect(store().sidebarWidth).toBe(340);
    await fireEvent.dblClick(bar);
    expect(store().sidebarWidth).toBe(300);
  });

  it('two groups can be put the other way, and either can be split from its own button', async () => {
    await twoGroups();
    store().setSplitChoice('row');
    await settle();
    await click(screen.getByRole('button', { name: 'Put the groups one above the other' }));
    expect(store().direction).toBe('column');
    await click(screen.getByRole('button', { name: 'Put the groups side by side' }));
    expect(store().direction).toBe('row');
    expect(screen.queryByRole('button', { name: 'Split, show another terminal' })).toBeNull(); // no room
    store().setStage(3000, 900);
    await settle();
    await click(screen.getAllByRole('button', { name: 'Split, show another terminal' })[0]);
    expect(store().layout.groups).toHaveLength(3);
    expect(store().layout.focus).toBe(0);
    expect(screen.queryByRole('button', { name: /^Put the groups/ })).toBeNull(); // three are side by side
  });
});

describe('held keys', () => {
  const jump = async () => {
    const world = await mount();
    await open('ask', 'past');
    await chord('J', 'KeyJ');
    await screen.findByTestId('guard');
    return world;
  };
  const said = () => screen.getByTestId('guard-said');

  it('are told to screen readers in a place that is always there: held, dropped once, and let go of', async () => {
    const { clock } = await mount();
    const place = said();
    expect(place.getAttribute('aria-live')).toBe('polite');
    expect(place.textContent?.trim()).toBe('');
    await open('ask', 'past');
    await chord('J', 'KeyJ');
    await waitFor(() => expect(place.textContent).toContain('Keys are held in “Needs an answer”'));
    expect(place.textContent).toContain('press Enter');
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    await fireEvent.keyDown(document.activeElement!, { key: '1' });
    await waitFor(() => expect(place.textContent).toContain('What you typed was dropped.'));
    const once = place.textContent;
    await fireEvent.keyDown(document.activeElement!, { key: '1' });
    await settle();
    expect(place.textContent).toBe(once); // not for every key
    clock.advance(600);
    await fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() => expect(place.textContent?.trim()).toBe('Keys go to “Needs an answer” again.'));
    expect(said()).toBe(place);
  });

  it('are not said to be let go of when the session was only left', async () => {
    await jump();
    await open('past');
    await waitFor(() => expect(said().textContent?.trim()).toBe(''));
  });

  it('the words are at the end of the terminal that is further from what is asked', async () => {
    const { terminals } = await mount();
    await open('ask');
    await waitFor(() => expect(termOf(terminals, 'ask')).toBeTruthy());
    const term = termOf(terminals, 'ask');
    for (const [at, place] of [[0.2, 'bottom'], [0.9, 'top']] as const) {
      (term as unknown as { cursorPlace: () => number }).cursorPlace = () => at;
      await open('past');
      store().openSession('ask');
      await settle();
      expect((await screen.findByTestId('guard')).dataset.place).toBe(place);
      store().releaseGuard('p-ask');
    }
  });

  it('what is under them can be scrolled through, without the program being told', async () => {
    const { terminals, api } = await jump();
    const scrolled: number[] = [];
    (termOf(terminals, 'ask') as unknown as { scroll: (e: WheelEvent) => void }).scroll = (e) => void scrolled.push(e.deltaY);
    await fireEvent.wheel(screen.getByTestId('guard'), { deltaY: -120 });
    expect(scrolled).toEqual([-120]);
    store().releaseGuard('p-ask');
    await settle();
    await fireEvent.wheel(pane('p-ask')!.querySelector('.host')!, { deltaY: -120 }); // the terminal's own business
    expect(scrolled).toEqual([-120]);
    expect(api.callsTo('ptyWrite')).toEqual([]);
  });
});

describe('what is said over a terminal', () => {
  it('that has ended, or could not be resumed, is over it and changes nothing about its size', async () => {
    const { api, terminals } = await mount();
    await open('turn');
    await waitFor(() => expect(termOf(terminals, 'turn')).toBeTruthy());
    const term = termOf(terminals, 'turn');
    const { fits } = term;
    api.emitExit('p-turn', 2);
    const ended = await screen.findByTestId('terminal-ended');
    // In the same box as the terminal, not beside it.
    const notes = ended.closest('.notes')!;
    expect(notes.parentElement).toBe(term.container!.parentElement);
    api.spawnImpl = async () => {
      throw 'The folder does not exist';
    };
    await click(within(ended).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(notes.textContent).toContain('Could not resume: The folder does not exist'));
    expect(term.fits).toBe(fits);
  });

  it('what could not be done is over the groups, not a row that takes space from them', async () => {
    const { api } = await mount();
    await open('turn');
    api.ptyKill = async () => {
      throw 'no such process';
    };
    await click(strip().getByRole('button', { name: 'End session' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'End session' }));
    const problem = await screen.findByText(/Could not end “Has finished”: no such process/);
    expect(problem.closest('.stage')).not.toBeNull();
    await click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Could not end/)).toBeNull();
  });
});

describe('where the keyboard goes', () => {
  it('is the tab, when what ends takes the End button that had it', async () => {
    const { api } = await mount();
    await open('turn');
    const end = strip().getByRole('button', { name: 'End session' });
    end.focus();
    api.emitExit('p-turn', 0);
    await waitFor(() => expect(document.activeElement).toBe(tab('turn').querySelector('[role="tab"]')));
  });

  it('is the tab, when the explorer that had it is hidden', async () => {
    await mount();
    await open('turn');
    rowButton('turn').focus();
    await chord('B', 'KeyB');
    await waitFor(() => expect(document.activeElement).toBe(tab('turn').querySelector('[role="tab"]')));
  });

  it('is not anything that History covers', async () => {
    await mount();
    await open('turn');
    const under = () => [screen.getByTestId('group'), pane('p-turn')!.closest('.slot')!].map((el) => (el as HTMLElement).inert);
    expect(under()).toEqual([false, false]);
    store().openHistory();
    await settle();
    expect(under()).toEqual([true, true]);
    store().closeHistory();
    await settle();
    expect(under()).toEqual([false, false]);
  });

  it('is held when a key brings the view back to where an answer is awaited', async () => {
    const { view } = await mount();
    await open('ask');
    await view.rerender({ active: false });
    workbench.show('sessions');
    await view.rerender({ active: true });
    expect(await screen.findByTestId('guard')).toBeTruthy();
    await view.rerender({ active: false });
    workbench.show('sessions', { pointer: true });
    await view.rerender({ active: true });
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
  });
});

describe('a session in another window', () => {
  it('is read only, is followed at its end, and Resume is not the first thing offered', async () => {
    const { api, clock } = await mount();
    const entry = (n: number) => ({ uuid: `u${n}`, timestampMs: T0, role: 'assistant' as const, model: null, blocks: [{ kind: 'text' as const, text: `m${n}` }] });
    api.transcripts.else = [entry(1)];
    await open('else');
    const transcript = await screen.findByTestId('conversation');
    expect(within(transcript).getByText('Read only')).toBeTruthy();
    const follow = within(transcript).getByRole('button', { name: 'Follow' });
    expect(follow.getAttribute('aria-pressed')).toBe('true');
    // The strip over it is the one place that offers to resume.
    expect(within(transcript).queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(strip().getByRole('button', { name: 'Resume' }).className).not.toContain('primary');

    const list = within(transcript).getByRole('region', { name: 'Conversation' });
    await waitFor(() => expect(within(transcript).getAllByTestId('prose')).toHaveLength(1));
    const height = () => 500 + 500 * list.querySelectorAll('[data-testid="prose"]').length;
    const talk = transcript.querySelector<HTMLElement>('.talk')!;
    talk.getBoundingClientRect = () => ({ top: -list.scrollTop, bottom: height() - list.scrollTop }) as DOMRect;
    Object.defineProperty(list, 'scrollHeight', { get: height });
    Object.defineProperty(list, 'clientHeight', { get: () => 300 });
    // Reads are at least two seconds apart.
    const real = performance.now.bind(performance);
    let skipped = 0;
    const time = vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
    const grow = async (n: number) => {
      skipped += 2000;
      api.transcripts.else = [...api.transcripts.else, entry(n)];
      api.sessions = api.sessions.map((s) => (s.id === 'else' ? { ...s, fileMtimeMs: clock.now(), lastActivityMs: clock.now() } : s));
      clock.advance(3000);
      await waitFor(() => expect(within(transcript).getAllByTestId('prose')).toHaveLength(n));
      await settle();
    };
    list.scrollTop = 700;
    await grow(2);
    expect(list.scrollTop).toBe(height() - 300);

    // Scrolling away stops it; Follow goes to the end and stays.
    list.scrollTop = 100;
    await fireEvent.scroll(list);
    expect(follow.getAttribute('aria-pressed')).toBe('false');
    await grow(3);
    expect(list.scrollTop).toBe(100);
    await click(follow);
    expect(follow.getAttribute('aria-pressed')).toBe('true');
    expect(list.scrollTop).toBe(height() - 300);
    await click(follow); // off, at the end: what comes stays below
    const left = list.scrollTop;
    await grow(4);
    expect(list.scrollTop).toBe(left);
    time.mockRestore();
  });

  it('a past one has no Follow', async () => {
    await mount();
    await openKept('past');
    expect(within(await screen.findByTestId('conversation')).queryByRole('button', { name: 'Follow' })).toBeNull();
  });
});

describe('with no tab open', () => {
  it('what waits and what was used last is offered, most urgent first, and none of it twice', async () => {
    await mount();
    const empty = within(screen.getByTestId('sessions-empty'));
    const titles = Array.from(screen.getByTestId('sessions-empty').querySelectorAll('.name'), (n) => n.textContent);
    // An approval ranks before a finished turn, cold or not.
    expect(titles).toEqual(['Needs an answer', 'Went cold', 'Has finished', 'Long ago']);
    expect(screen.getByTestId('sessions-empty').querySelector('.ui-solid')).toBeNull(); // that is the row's
    await fireEvent.click(empty.getByRole('button', { name: /Needs an answer/ }));
    expect(store().selectedTab).toBe('s:ask');
    expect(screen.getByTestId('guard')).toBeTruthy();
  });

  it('how many wait is said, also when not all of them are listed, and then all can be', async () => {
    const ids = Array.from({ length: 8 }, (_, n) => `w${n}`);
    await mountView({
      sessions: ids.map((id) => summary({ id, title: id, lastActivityMs: T0 - 5 * MIN })),
      ptys: ids.map((id) => ptyInfo({ ptyId: `p-${id}`, sessionId: id, startedAtMs: START })),
      live: ids.map((id) => liveSession({ sessionId: id, ptyId: `p-${id}`, status: 'idle', statusSinceMs: START })),
    });
    const empty = within(screen.getByTestId('sessions-empty'));
    expect(empty.getByRole('heading', { name: 'Waiting on you 8' })).toBeTruthy();
    expect(screen.getByTestId('sessions-empty').querySelectorAll('.name')).toHaveLength(6);
    await click(empty.getByRole('button', { name: 'Show all 8' }));
    expect(screen.getAllByTestId('switcher-item').length).toBeGreaterThanOrEqual(8);
  });

  it('the switcher can be opened from there', async () => {
    await mount();
    await click(within(screen.getByTestId('sessions-empty')).getByRole('button', { name: 'Go to a session' }));
    expect(workbench.switcher).toEqual({ query: '' });
  });
});
