import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import TopBar, { type NavEntry } from './TopBar.svelte';
import { workbench } from './workbench.svelte';

afterEach(() => {
  cleanup();
  workbench.reset();
});

// Replaces ActivityBar.test.ts: the icon rail became the destinations in the top bar. The same
// behaviours are pinned: one labelled control per destination with the one in front marked, a badge
// only for a positive count, `onselect` with the chosen id, the keys, and the Tab order.
const ENTRIES: NavEntry[] = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'archive', label: 'Archive', badge: 3, badgeLabel: 'need you' },
  { id: 'settings', label: 'Settings', chord: 'Ctrl+,' },
];

function mount(active = 'sessions', onselect: (id: string) => void = () => {}) {
  return render(TopBar, { props: { entries: ENTRIES, active, onselect } });
}

describe('TopBar.svelte', () => {
  it('is a labelled nav with one button per destination, Settings last', () => {
    const { getByTestId } = mount();
    const nav = getByTestId('nav');
    expect(nav.tagName).toBe('NAV');
    expect(nav.getAttribute('aria-label')).toBe('Views');
    const ids = [...nav.querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual(['nav-sessions', 'nav-archive', 'nav-settings']);
  });

  it('marks only the destination in front as current', () => {
    const { getByTestId } = mount('archive');
    expect(getByTestId('nav-archive').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('nav-sessions').hasAttribute('aria-current')).toBe(false);
    expect(getByTestId('nav-settings').hasAttribute('aria-current')).toBe(false);
  });

  it('names every destination, in aria-label and in the tooltip, with its key', () => {
    const { getByTestId } = mount();
    for (const id of ['nav-sessions', 'nav-archive', 'nav-settings']) {
      const button = getByTestId(id);
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toContain(button.getAttribute('aria-label'));
    }
    expect(getByTestId('nav-sessions').getAttribute('aria-label')).toBe('Sessions');
    expect(getByTestId('nav-settings').getAttribute('title')).toBe('Settings (Ctrl+,)');
  });

  it('renders a badge only when a positive count is supplied, and says what it counts', () => {
    const { getByTestId, queryByTestId } = mount();
    expect(getByTestId('nav-badge-archive').textContent).toBe('3');
    expect(getByTestId('nav-archive').getAttribute('aria-label')).toBe('Archive · 3 need you');
    expect(queryByTestId('nav-badge-sessions')).toBeNull();
  });

  it('shows no badge for a count of zero', () => {
    const { queryByTestId } = render(TopBar, {
      props: { entries: [{ ...ENTRIES[1], badge: 0 }], active: 'archive', onselect: () => {} },
    });
    expect(queryByTestId('nav-badge-archive')).toBeNull();
  });

  it('fires onselect with the clicked destination id', async () => {
    const onselect = vi.fn();
    const { getByTestId } = mount('sessions', onselect);
    await fireEvent.click(getByTestId('nav-archive'));
    expect(onselect).toHaveBeenCalledWith('archive');
    await fireEvent.click(getByTestId('nav-settings'));
    expect(onselect).toHaveBeenLastCalledWith('settings');
  });

  it('moves focus along the bar with the arrow keys, Home and End, wrapping at the ends', async () => {
    const { getByTestId } = mount();
    const sessions = getByTestId('nav-sessions');
    const archive = getByTestId('nav-archive');
    const settings = getByTestId('nav-settings');

    sessions.focus();
    await fireEvent.keyDown(sessions, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(archive);
    await fireEvent.keyDown(archive, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(sessions);
    await fireEvent.keyDown(sessions, { key: 'ArrowLeft' }); // wraps to the last entry
    expect(document.activeElement).toBe(settings);
    await fireEvent.keyDown(settings, { key: 'ArrowRight' }); // and back round to the first
    expect(document.activeElement).toBe(sessions);
    await fireEvent.keyDown(sessions, { key: 'End' });
    expect(document.activeElement).toBe(settings);
    await fireEvent.keyDown(settings, { key: 'Home' });
    expect(document.activeElement).toBe(sessions);
  });

  it('leaves every entry in the Tab order', () => {
    const { getByTestId } = mount();
    for (const b of getByTestId('nav').querySelectorAll('button')) {
      expect(b.tabIndex).toBe(0);
      expect(b.disabled).toBe(false);
    }
  });
});
