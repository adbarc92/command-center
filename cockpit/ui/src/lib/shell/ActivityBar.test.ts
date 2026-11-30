import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import Archive from '@lucide/svelte/icons/archive';
import SettingsIcon from '@lucide/svelte/icons/settings';
import SquareTerminal from '@lucide/svelte/icons/square-terminal';
import ActivityBar, { type ActivityEntry } from './ActivityBar.svelte';

afterEach(cleanup);

// Replaces Switcher.test.ts: the segmented top-bar switcher became this icon rail. The same
// three behaviours are pinned (one control per destination with the active one marked, a
// badge only for a positive count, `onselect` with the chosen id), plus what is new here:
// accessible names for icon-only buttons, the pinned group and the keys.
const ENTRIES: ActivityEntry[] = [
  { id: 'sessions', label: 'Sessions', icon: SquareTerminal },
  { id: 'archive', label: 'Archive', icon: Archive, badge: 3, badgeLabel: 'need you' },
];
const PINNED: ActivityEntry[] = [{ id: 'settings', label: 'Settings', icon: SettingsIcon }];

function mount(active = 'sessions', onselect: (id: string) => void = () => {}) {
  return render(ActivityBar, { props: { entries: ENTRIES, pinned: PINNED, active, onselect } });
}

describe('ActivityBar.svelte', () => {
  it('is a labelled nav with one button per destination, pinned ones last', () => {
    const { getByTestId } = mount();
    const nav = getByTestId('activity-bar');
    expect(nav.tagName).toBe('NAV');
    expect(nav.getAttribute('aria-label')).toBe('Views');
    const ids = [...nav.querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual(['activity-sessions', 'activity-archive', 'activity-settings']);
  });

  it('marks only the destination in front as current', () => {
    const { getByTestId } = mount('archive');
    expect(getByTestId('activity-archive').getAttribute('aria-current')).toBe('page');
    expect(getByTestId('activity-sessions').hasAttribute('aria-current')).toBe(false);
    expect(getByTestId('activity-settings').hasAttribute('aria-current')).toBe(false);
  });

  it('names every icon-only button, in aria-label and in the tooltip', () => {
    const { getByTestId } = mount();
    for (const id of ['activity-sessions', 'activity-archive', 'activity-settings']) {
      const button = getByTestId(id);
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toBe(button.getAttribute('aria-label'));
    }
    expect(getByTestId('activity-sessions').getAttribute('aria-label')).toBe('Sessions');
  });

  it('renders a badge only when a positive count is supplied, and says what it counts', () => {
    const { getByTestId, queryByTestId } = mount();
    expect(getByTestId('activity-badge-archive').textContent).toBe('3');
    expect(getByTestId('activity-archive').getAttribute('aria-label')).toBe('Archive · 3 need you');
    expect(queryByTestId('activity-badge-sessions')).toBeNull();
  });

  it('shows no badge for a count of zero', () => {
    const { queryByTestId } = render(ActivityBar, {
      props: { entries: [{ ...ENTRIES[1], badge: 0 }], active: 'archive', onselect: () => {} },
    });
    expect(queryByTestId('activity-badge-archive')).toBeNull();
  });

  it('fires onselect with the clicked destination id', async () => {
    const onselect = vi.fn();
    const { getByTestId } = mount('sessions', onselect);
    await fireEvent.click(getByTestId('activity-archive'));
    expect(onselect).toHaveBeenCalledWith('archive');
    await fireEvent.click(getByTestId('activity-settings'));
    expect(onselect).toHaveBeenLastCalledWith('settings');
  });

  it('moves focus along the bar with the arrow keys, Home and End, wrapping at the ends', async () => {
    const { getByTestId } = mount();
    const sessions = getByTestId('activity-sessions');
    const archive = getByTestId('activity-archive');
    const settings = getByTestId('activity-settings');

    sessions.focus();
    await fireEvent.keyDown(sessions, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(archive);
    await fireEvent.keyDown(archive, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(sessions);
    await fireEvent.keyDown(sessions, { key: 'ArrowUp' }); // wraps to the last (pinned) entry
    expect(document.activeElement).toBe(settings);
    await fireEvent.keyDown(settings, { key: 'ArrowDown' }); // and back round to the first
    expect(document.activeElement).toBe(sessions);
    await fireEvent.keyDown(sessions, { key: 'End' });
    expect(document.activeElement).toBe(settings);
    await fireEvent.keyDown(settings, { key: 'Home' });
    expect(document.activeElement).toBe(sessions);
  });

  it('leaves every entry in the Tab order', () => {
    const { getByTestId } = mount();
    for (const b of getByTestId('activity-bar').querySelectorAll('button')) {
      expect(b.tabIndex).toBe(0);
      expect(b.disabled).toBe(false);
    }
  });
});
