import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import Divider from './Divider.svelte';

afterEach(cleanup);

/** jsdom's pointer events have no place on screen; a mouse event has. */
const point = (el: EventTarget, type: string, init: { clientX?: number; clientY?: number; button?: number; pointerId?: number; pointerType?: string }) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperties(event, { pointerId: { value: init.pointerId ?? 1 }, pointerType: { value: init.pointerType ?? 'mouse' } });
  return fireEvent(el as Element, event);
};

function mount(over: Record<string, unknown> = {}) {
  const set: number[] = [];
  let resets = 0;
  const props = {
    label: 'Resize',
    upright: true,
    value: 50,
    min: 20,
    max: 80,
    step: 3,
    text: 'Group 1 has 50 percent',
    // The panes are 1000 px, from 100 on.
    valueAt: (px: number) => (px - 100) / 10,
    placeOf: (value: number) => 100 + value * 10,
    onset: (value: number) => void set.push(value),
    onreset: () => void resets++,
    ...over,
  };
  render(Divider, { props });
  return { set, bar: screen.getByRole('separator'), resets: () => resets };
}
const ghost = () => screen.queryByTestId('divider-ghost');
const pointer = (x: number) => ({ clientX: x, clientY: 0, button: 0, pointerId: 1 });

describe('Divider', () => {
  it('says what it divides, and where it is', () => {
    const { bar } = mount();
    expect(bar.getAttribute('aria-label')).toBe('Resize');
    expect(['orientation', 'valuenow', 'valuemin', 'valuemax', 'valuetext'].map((n) => bar.getAttribute(`aria-${n}`))).toEqual([
      'vertical', '50', '20', '80', 'Group 1 has 50 percent',
    ]);
    expect(bar.tabIndex).toBe(0);
  });

  it('moves only a ghost while it is dragged, and sets the value once, when let go', async () => {
    const { bar, set } = mount();
    await point(bar, 'pointerdown', pointer(602)); // 2 px beside the line
    for (const x of [620, 700, 702]) await point(bar, 'pointermove', pointer(x));
    expect(ghost()!.style.left).toBe('700px');
    expect(set).toEqual([]);
    await point(bar, 'pointerup', pointer(702));
    expect(set).toEqual([60]);
    expect(ghost()).toBeNull();
    await point(bar, 'pointermove', pointer(800));
    expect(set).toEqual([60]);
  });

  it('goes no further than it may', async () => {
    const { bar, set } = mount();
    await point(bar, 'pointerdown', pointer(600));
    await point(bar, 'pointermove', pointer(2000));
    expect(ghost()!.style.left).toBe('900px');
    await point(bar, 'pointerup', pointer(2000));
    expect(set).toEqual([80]);
  });

  it('stays where it was on Escape, when the pointer is lost, and for other buttons', async () => {
    const { bar, set } = mount();
    let passed = 0;
    const count = () => passed++;
    document.body.addEventListener('keydown', count);
    for (const cancel of [
      () => fireEvent.keyDown(document.body, { key: 'Escape' }),
      () => point(bar, 'pointercancel', pointer(700)),
    ]) {
      await point(bar, 'pointerdown', pointer(600));
      await point(bar, 'pointermove', pointer(700));
      await cancel();
      expect(ghost()).toBeNull();
      await point(bar, 'pointerup', pointer(700));
    }
    document.body.removeEventListener('keydown', count);
    expect(passed).toBe(0); // nothing else acts on that Escape
    await point(bar, 'pointerdown', { ...pointer(600), button: 2 });
    expect(ghost()).toBeNull();
    expect(set).toEqual([]);
  });

  it('is moved with the arrow keys, Home and End, and by a double click', async () => {
    const { bar, set, resets } = mount();
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'ArrowUp', 'x']) await fireEvent.keyDown(bar, { key });
    await fireEvent.keyDown(bar, { key: 'ArrowRight', shiftKey: true });
    await fireEvent.keyDown(bar, { key: 'ArrowRight', ctrlKey: true }); // not ours
    expect(set).toEqual([47, 53, 20, 80, 62]);
    await fireEvent.dblClick(bar);
    expect(resets()).toBe(1);
  });

  it('reversed, for the size of the pane after it, the arrow keys still move the line', async () => {
    const { bar, set } = mount({ reversed: true });
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) await fireEvent.keyDown(bar, { key });
    expect(set).toEqual([53, 47, 20, 80]);
  });

  it('between panes one above the other it takes the other two', async () => {
    const { bar, set } = mount({ upright: false });
    expect(bar.getAttribute('aria-orientation')).toBe('horizontal');
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft']) await fireEvent.keyDown(bar, { key });
    expect(set).toEqual([47, 53]);
  });
});
