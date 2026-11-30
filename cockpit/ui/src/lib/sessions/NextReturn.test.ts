import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import StatusBarView from '../shell/StatusBarView.svelte';
import { statusBar } from '../shell/statusbar.svelte';
import { workbench } from '../shell/workbench.svelte';
import { chord, focusedPane, mountView, rowButton, setupSessionsTests, typingTerminals } from '../../views/testing/sessions-world';
import { liveSession, ptyInfo, settle, summary, T0 } from './testkit';

// Next, Return and the counts, in the status bar under the Sessions view.
setupSessionsTests();

const MIN = 60_000;
const START = T0 - 90 * MIN;
const cache = (leftMs: number) => ({ lastTouchMs: T0 - 3_600_000 + leftMs, ttlSeconds: 3600, cachedTokens: 1000 });

const world = (firstLeftMs = 30 * MIN) => ({
  sessions: [
    summary({ id: 'ask', title: 'Needs an answer', lastActivityMs: T0 - 2 * MIN, cache: cache(firstLeftMs) }),
    summary({ id: 'turn', title: 'Has finished', lastActivityMs: T0 - 5 * MIN, cache: cache(20 * MIN) }),
    summary({ id: 'past', title: 'Long ago', lastActivityMs: T0 - 300 * MIN, projectDir: 'C:/work/\u202egamma' }),
  ],
  ptys: [
    ptyInfo({ ptyId: 'p-ask', sessionId: 'ask', startedAtMs: START }),
    ptyInfo({ ptyId: 'p-turn', sessionId: 'turn', startedAtMs: START }),
  ],
  live: [liveSession({ sessionId: 'ask', ptyId: 'p-ask', status: 'waiting' }), liveSession({ sessionId: 'turn', ptyId: 'p-turn', status: 'idle' })],
});
async function mount(init = world()) {
  const mounted = await mountView({ ...init, terminals: typingTerminals() });
  render(StatusBarView, { props: { onactivate: () => workbench.show('sessions') } });
  return mounted;
}
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const next = () => screen.getByTestId('next');
const went = () => screen.getByTestId('went').textContent;

describe('Next', () => {
  it('names the session it opens, what it wants, its time left and its place, and goes there', async () => {
    await mount();
    await click(rowButton('past'));
    expect(next().textContent).toContain('Next: Needs an answer');
    expect(next().textContent).toContain('Needs your answer');
    expect(next().textContent).toContain('30m left');
    expect(screen.getByTestId('next-place').textContent).toBe('1 of 2');
    expect(next().title).toContain('Ctrl+Shift+J');
    expect(next().getAttribute('aria-keyshortcuts')).toBe('Control+Shift+J');

    await click(next());
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull(); // by mouse
    expect(next().textContent).toContain('Next: Has finished');
    expect(screen.getByTestId('next-place').textContent).toBe('2 of 2');
  });

  it('pressed with the keyboard on it is a keyboard jump', async () => {
    await mount();
    await click(rowButton('past'));
    await fireEvent.click(next()); // as Enter does
    await waitFor(() => expect(screen.getByTestId('guard')).toBeTruthy());
  });

  it('says where it went, and where Return did, to screen readers', async () => {
    await mount();
    await click(rowButton('past'));
    expect(went()).toBe('');
    await chord('J', 'KeyJ');
    await waitFor(() => expect(went()).toBe('Needs an answer. Needs your answer. 1 of 2 waiting on you.'));
    await chord('J', 'KeyJ');
    await waitFor(() => expect(went()).toBe('Has finished. Your turn. 2 of 2 waiting on you.'));
    await chord('H', 'KeyH');
    await waitFor(() => expect(went()).toBe('Returned to Long ago.'));
    await click(rowButton('turn'));
    expect(went()).toBe('');
  });

  // The bar names Next and the counts only while something waits.
  it('says that nothing else is waiting, and nothing at all when nothing is', async () => {
    const w = world();
    await mount({ ...w, sessions: w.sessions.slice(1), ptys: w.ptys.slice(1), live: w.live.slice(1) });
    await click(rowButton('turn'));
    expect(screen.getByTestId('next-none').textContent).toContain('Nothing else is waiting on you');
    workbench.store!.setAside('turn', true);
    await settle();
    expect(screen.queryByTestId('next-none')).toBeNull();
    expect(screen.queryByTestId('next')).toBeNull();
    workbench.store!.setAside('turn', false);
    // Behind Settings, it is not where the operator is.
    workbench.show('settings');
    workbench.store!.setActive(false);
    await settle();
    expect(next().textContent).toContain('Next: Has finished');
    await click(next());
    await waitFor(() => expect(workbench.view).toBe('sessions'));
    expect(workbench.store!.inFront).toBe('s:turn');
  });
});

describe('Return', () => {
  it('is there once Next was used, names the place, and goes back to it however many were visited', async () => {
    await mount();
    await click(rowButton('past'));
    expect(screen.queryByTestId('return')).toBeNull();
    await click(next());
    await click(next());
    const back = screen.getByTestId('return');
    expect(back.textContent).toContain('Return to Long ago');
    expect(back.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+H');
    await click(back);
    await waitFor(() => expect(workbench.store!.inFront).toBe('s:past'));
    expect(screen.queryByTestId('return')).toBeNull();
  });
});

describe('the one solid fill', () => {
  it('is Next while it names the session that goes cold next, and no other place shows it', async () => {
    await mount(world(2 * MIN));
    await click(rowButton('past'));
    expect(next().classList.contains('ui-solid')).toBe(false); // its row in the explorer shows it
    workbench.store!.setExplorerOpen(false);
    await settle();
    expect(next().classList.contains('ui-solid')).toBe(true);
    expect(screen.queryByTestId('last-stretch')).toBeNull();
    expect(document.querySelectorAll('.statusbar .ui-solid')).toHaveLength(1);
  });

  it('is an item of its own when Next goes somewhere else, and opens that session', async () => {
    await mount(world(2 * MIN));
    await click(rowButton('past'));
    await click(next()); // it has been seen
    workbench.store!.setExplorerOpen(false);
    workbench.store!.openHistory();
    await settle();
    expect(next().textContent).toContain('Has finished');
    const last = screen.getByTestId('last-stretch');
    expect(last.textContent).toContain('Needs an answer');
    expect(document.querySelectorAll('.statusbar .ui-solid')).toHaveLength(1);
    await click(last);
    await waitFor(() => expect(workbench.store!.inFront).toBe('s:ask'));
    expect(screen.queryByTestId('last-stretch')).toBeNull(); // the strip over it shows it now
  });
});

describe('the counts and the folder', () => {
  const item = (id: string) => screen.queryAllByTestId('status-item').find((i) => i.dataset.key === `sessions:${id}`);

  it('a click on a count is no keyboard jump, and pressing it with a key is one', async () => {
    await mount();
    await click(rowButton('past'));
    await click(item('waiting')!);
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await click(rowButton('past'));
    await fireEvent.click(item('waiting')!);
    await waitFor(() => expect(screen.getByTestId('guard')).toBeTruthy());
  });

  it('are there only while something waits', async () => {
    const w = world();
    await mount({
      ...w,
      ptys: [...w.ptys, ptyInfo({ ptyId: 'p-past', sessionId: 'past', startedAtMs: START })],
      live: [...w.live, liveSession({ sessionId: 'past', ptyId: 'p-past', status: 'busy' })],
    });
    await settle();
    expect(item('waiting')!.textContent).toContain('2 waiting on you');
    expect(item('working')!.textContent).toContain('1 working');
    for (const id of ['ask', 'turn']) workbench.store!.setAside(id, true);
    await settle();
    expect([item('waiting'), item('working')]).toEqual([undefined, undefined]);
  });

  it('the folder of what is in front is on the right, with nothing hidden in it', async () => {
    await mount();
    await settle();
    expect(item('folder')).toBeUndefined();
    await click(rowButton('past'));
    await settle();
    const folder = within(screen.getByTestId('status-right')).getAllByTestId('status-item')[0];
    expect(folder.textContent?.trim()).toBe('C:/work/\\u{202e}gamma');
    expect(folder.title).not.toContain('\u202e');
    expect(statusBar.items.find((i) => i.id === 'folder')?.side).toBe('right');
  });
});
