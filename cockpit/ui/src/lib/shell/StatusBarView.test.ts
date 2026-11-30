import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import StatusBarView from './StatusBarView.svelte';
import { statusBar } from './statusbar.svelte';

// The shell renders what views contribute through the `statusBar` store, then its own item,
// the app version.

afterEach(() => {
  cleanup();
  statusBar.clear('sessions');
  statusBar.clear('other');
});

describe('StatusBarView.svelte', () => {
  it('renders contributed items in their group: left by default, right when asked', () => {
    statusBar.set('sessions', [
      { id: 'waiting', text: '2 waiting' },
      { id: 'cache', text: 'Cache 4:10', side: 'right' },
    ]);
    statusBar.set('other', [{ id: 'x', text: 'From another view', side: 'left' }]);
    const { getByTestId } = render(StatusBarView);

    const left = [...getByTestId('status-left').querySelectorAll('[data-testid="status-item"]')];
    expect(left.map((el) => el.textContent?.trim())).toEqual(['2 waiting', 'From another view']);
    const right = [...getByTestId('status-right').querySelectorAll('[data-testid="status-item"]')];
    expect(right.map((el) => el.textContent?.trim())).toEqual(['Cache 4:10']);
  });

  it('gives an item with a state a leading mark of that state, and a plain item none', () => {
    statusBar.set('sessions', [
      { id: 'a', text: 'Working', glyph: 'working' },
      { id: 'b', text: 'Plain' },
    ]);
    const { getByTestId } = render(StatusBarView);
    const [toned, plain] = getByTestId('status-left').querySelectorAll('[data-testid="status-item"]');
    const mark = toned.querySelector('.ui-state');
    expect(mark?.getAttribute('data-state')).toBe('working');
    expect(toned.firstElementChild).toBe(mark); // the mark leads
    expect(plain.querySelector('.ui-state')).toBeNull();
  });

  it('tells the shell whose item was clicked before running the item’s own handler', async () => {
    const calls: string[] = [];
    statusBar.set('sessions', [{ id: 'waiting', text: '2 waiting', onclick: () => calls.push('item') }]);
    const { getByTestId } = render(StatusBarView, {
      props: { onactivate: (owner: string) => calls.push(`activate ${owner}`) },
    });

    await fireEvent.click(getByTestId('status-left').querySelector('button')!);
    // The shell brings the owner's view to the front first, so the item's handler (which
    // selects a session) acts on a visible view.
    expect(calls).toEqual(['activate sessions', 'item']);
  });

  it('makes an item with onclick a button that calls it; other items are not buttons', async () => {
    const onclick = vi.fn();
    statusBar.set('sessions', [
      { id: 'go', text: 'Open', title: 'Opens something', onclick },
      { id: 'text', text: 'Just text' },
    ]);
    const { getByTestId } = render(StatusBarView);
    const [button, text] = getByTestId('status-left').querySelectorAll('[data-testid="status-item"]');
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('title')).toBe('Opens something');
    expect(text.tagName).not.toBe('BUTTON');
    await fireEvent.click(button, { detail: 1 });
    expect(onclick.mock.calls).toEqual([[{ pointer: true }]]);
    await fireEvent.click(button); // as Enter does
    expect(onclick.mock.calls[1]).toEqual([{ pointer: false }]);
  });

  it('follows the store: a changed or cleared contribution updates the bar', () => {
    statusBar.set('sessions', [{ id: 'a', text: 'One' }]);
    const { getByTestId } = render(StatusBarView);
    expect(getByTestId('status-left').textContent).toContain('One');
    statusBar.set('sessions', [{ id: 'a', text: 'Two' }]);
    flushSync();
    expect(getByTestId('status-left').textContent).toContain('Two');
    statusBar.clear('sessions');
    flushSync();
    expect(getByTestId('status-left').querySelector('[data-testid="status-item"]')).toBeNull();
  });

  it('shows the app version on the right, after contributed items', () => {
    statusBar.set('sessions', [{ id: 'r', text: 'Right item', side: 'right' }]);
    const { getByTestId } = render(StatusBarView);
    const version = getByTestId('status-version');
    expect(version.textContent).toMatch(/^v\d+\.\d+\.\d+/);
    expect(getByTestId('status-right').lastElementChild).toBe(version);
  });
});
