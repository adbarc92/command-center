import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { liveSession, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { chord, focusedPane, mountView, pane, rowButton, setupSessionsTests, typingTerminals } from './testing/sessions-world';

// Held keys, as they come from a keyboard, an input method or the system: none of it may be sent.
setupSessionsTests();

const MIN = 60_000;
const START = T0 - 60 * MIN;
const world = () => ({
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
const mount = () => mountView({ ...world(), terminals: typingTerminals() });
const click = (el: Element) => fireEvent.click(el, { detail: 1 });

/** Next into the session that waits: its keys are held. `reached` is what its terminal's own field gets. */
async function jump() {
  const w = await mount();
  await click(rowButton('past'));
  await chord('J', 'KeyJ');
  await screen.findByTestId('guard');
  await waitFor(() => expect(focusedPane()).toBe('p-ask'));
  const field = document.activeElement as HTMLTextAreaElement;
  const reached: string[] = [];
  for (const type of ['keydown', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input']) {
    field.addEventListener(type, (e) => reached.push(type === 'keydown' ? `${type} ${(e as KeyboardEvent).key}` : type));
  }
  return { ...w, field, reached };
}
const down = (el: Element, key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(el, { key, code: key, ...init });
const up = (el: Element, key: string) => fireEvent.keyUp(el, { key, code: key });
const composition = (el: Element, type: string, data: string) =>
  fireEvent(el, new CompositionEvent(type, { data, bubbles: true, cancelable: true }));
const input = (el: Element, type: string, inputType: string, data: string) =>
  fireEvent(el, new InputEvent(type, { inputType, data, bubbles: true, cancelable: true, composed: true }));

describe('the key that lets held keys through', () => {
  it('is not sent, however long it is held down', async () => {
    const { clock, field, reached } = await jump();
    clock.advance(700);
    await down(field, 'Enter');
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
    for (let i = 0; i < 3; i++) expect(await down(field, 'Enter', { repeat: true })).toBe(false);
    expect(await down(field, 'Enter')).toBe(false); // an engine that does not mark what repeats
    expect(reached).toEqual([]);
    await up(field, 'Enter');
    await down(field, 'Enter');
    expect(reached).toEqual(['keydown Enter']);
  });

  it('nor is any other that was held down before', async () => {
    const { field, reached } = await jump();
    await down(field, '1');
    await click(screen.getByTestId('guard'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await down(field, '1', { repeat: true });
    expect(reached).toEqual([]);
    await up(field, '1');
    await down(field, '1');
    expect(reached).toEqual(['keydown 1']);
  });

  it('nor one that went down somewhere else, when the keyboard then comes to a terminal', async () => {
    await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    const field = document.activeElement!;
    const got: string[] = [];
    field.addEventListener('keydown', (e) => got.push((e as KeyboardEvent).key));
    await down(field, 'Enter', { repeat: true });
    expect(got).toEqual([]);
    await up(field, 'Enter');
    await down(field, 'Enter');
    await down(field, 'Enter', { repeat: true });
    expect(got).toEqual(['Enter', 'Enter']);
  });

  it('is forgotten when the window loses the keyboard, which may never hear it let go', async () => {
    const { clock, field, reached } = await jump();
    clock.advance(700);
    await down(field, 'Enter');
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
    await fireEvent.blur(window);
    await down(field, 'Enter', { repeat: true }); // held all the while
    expect(reached).toEqual([]);
    await fireEvent.blur(window);
    await down(field, 'Enter');
    expect(reached).toEqual(['keydown Enter']);
  });

  it('is not one that ends a composition', async () => {
    const { clock, field, reached } = await jump();
    await composition(field, 'compositionstart', '');
    await composition(field, 'compositionupdate', '1');
    clock.advance(900);
    await down(field, 'Enter', { isComposing: true });
    expect(screen.getByTestId('guard')).toBeTruthy();
    await up(field, 'Enter');
    clock.advance(900);
    await down(field, 'Enter', { keyCode: 229 });
    expect(screen.getByTestId('guard')).toBeTruthy();
    expect(reached).toEqual([]);
  });
});

describe('text that comes without keys while they are held', () => {
  it('that is composed never gets to the terminal, also when it is committed after they were let go of', async () => {
    const { field, reached } = await jump();
    await composition(field, 'compositionstart', '');
    await composition(field, 'compositionupdate', '1');
    field.value = '1';
    await input(field, 'input', 'insertCompositionText', '1');
    await click(screen.getByTestId('guard'));
    expect(screen.queryByTestId('guard')).toBeNull();
    await down(field, 'Process', { keyCode: 229, isComposing: true });
    await composition(field, 'compositionend', '1');
    await settle();
    expect(reached).toEqual([]);
    expect(field.value).toBe('');
    // The next one is the operator's own.
    await composition(field, 'compositionstart', '');
    await composition(field, 'compositionend', 'x');
    expect(reached).toEqual(['compositionstart', 'compositionend']);
  });

  it('counts as one thing dropped', async () => {
    const { field } = await jump();
    await composition(field, 'compositionstart', '');
    await down(field, 'Process', { keyCode: 229, isComposing: true });
    await composition(field, 'compositionend', 'ab');
    await settle();
    expect(screen.getByTestId('guard-dropped').textContent).toBe('1 key dropped.');
    expect(await input(field, 'beforeinput', 'insertText', 'Q')).toBe(false);
    expect(screen.getByTestId('guard-dropped').textContent).toBe('2 keys dropped.');
  });

  it('leaves nothing behind that could be sent later', async () => {
    const { field, clock, reached } = await jump();
    field.value = 'Q';
    await input(field, 'input', 'insertText', 'Q');
    expect([field.value, reached]).toEqual(['', []]);
    field.value = 'Z';
    clock.advance(700);
    await down(field, 'Enter');
    await waitFor(() => expect(screen.queryByTestId('guard')).toBeNull());
    await settle();
    expect(field.value).toBe('');
  });

  it('is passed on as ever when no keys are held', async () => {
    await mount();
    await click(rowButton('turn'));
    await waitFor(() => expect(focusedPane()).toBe('p-turn'));
    const field = document.activeElement as HTMLTextAreaElement;
    let seen = 0;
    for (const type of ['compositionstart', 'beforeinput', 'input', 'compositionend']) field.addEventListener(type, () => seen++);
    await composition(field, 'compositionstart', '');
    expect(await input(field, 'beforeinput', 'insertText', 'x')).toBe(true);
    await input(field, 'input', 'insertText', 'x');
    await composition(field, 'compositionend', 'x');
    expect(seen).toBe(4);
  });
});

describe('ways into a session that waits', () => {
  it('the split key is none while History covers the groups', async () => {
    await mount();
    await click(rowButton('ask'));
    await waitFor(() => expect(focusedPane()).toBe('p-ask'));
    await chord('Y', 'KeyY');
    await screen.findByTestId('history');
    await chord('|', 'Backslash');
    await settle();
    expect(screen.getByTestId('history')).toBeTruthy();
    expect(screen.getAllByTestId('group')).toHaveLength(1);
  });

  it('a mouse click on Close of one that has ended is no keyboard jump into the next', async () => {
    for (const detail of [1, 0]) {
      const { api, view } = await mount();
      await click(rowButton('ask'));
      await click(rowButton('turn'));
      api.emitExit('p-turn', 0);
      await settle();
      await fireEvent.click(pane('p-turn')!.querySelector('[data-testid="terminal-ended"] button:last-child')!, { detail });
      await waitFor(() => expect(workbench.store!.selectedTab).toBe('s:ask'));
      expect(workbench.store!.guardOf('p-ask') === null).toBe(detail === 1);
      view.unmount();
      sessionStorage.clear();
    }
  });
});

describe('the mark of the key that lets them through', () => {
  it('is lit once there has been a pause, also where motion is reduced', async () => {
    const { field } = await jump();
    await down(field, 'x');
    const mark = () => screen.getByTestId('guard').querySelector('kbd')!;
    expect(mark().dataset.lit).toBe('false');
    await waitFor(() => expect(mark().dataset.lit).toBe('true'), { timeout: 2000 });
    await up(field, 'x');
    await down(field, 'y');
    await waitFor(() => expect(mark().dataset.lit).toBe('true'), { timeout: 2000 });
  });
});
