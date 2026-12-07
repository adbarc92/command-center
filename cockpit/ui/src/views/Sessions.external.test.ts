import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/svelte';
import { externalSources } from '../lib/external/store.svelte';
import { feedItem, shown } from '../lib/external/testkit';
import { settle, T0 } from '../lib/sessions/testkit';
import { workbench } from '../lib/shell/workbench.svelte';
import { mountView, setupSessionsTests, world } from './testing/sessions-world';

// External sources in the explorer (O5): a section per source, its waiting items under Waiting on
// you, details, and the one setting that turns the whole feature off.
setupSessionsTests();
afterEach(() => externalSources.stop());

const sections = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="section"]')).map((s) => s.dataset.section);
const itemRows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="external-row"]'));

function fixture() {
  externalSources.feeds = [
    shown(
      [
        feedItem({ id: 'w', title: 'Gate: owner reads the spec', status: 'waiting', detail: 'At gate', updatedMs: T0 - 60_000, project: 'C:/work/alpha', link: 'https://example.com/pr/1' }),
        feedItem({ id: 'r', title: 'Build the sidebar', status: 'working', updatedMs: T0 - 120_000 }),
      ],
      { label: 'Orchestrator runs' },
    ),
  ];
}

describe('External sources in the explorer', () => {
  it('show a section titled with the label, under Ready to resume and above the folders', async () => {
    await mountView(world());
    fixture();
    await settle();
    expect(sections()).toContain('external');
    expect(sections().indexOf('external')).toBeGreaterThan(sections().indexOf('running'));
    const section = document.querySelector<HTMLElement>('[data-section="external"]')!;
    expect(within(section).getByRole('button', { name: /Orchestrator runs/ })).toBeTruthy();
    expect(within(section).getAllByTestId('external-row').map((r) => r.dataset.itemId)).toEqual(['w', 'r']);
  });

  it('put a waiting item under Waiting on you, marked with the label, and never on a session row', async () => {
    await mountView(world());
    fixture();
    await settle();
    const waiting = document.querySelector<HTMLElement>('[data-section="waiting"]')!;
    const row = within(waiting).getByTestId('external-row');
    expect(row.dataset.itemId).toBe('w');
    expect(row.textContent).toMatch('Orchestrator runs');
    for (const s of document.querySelectorAll('[data-testid="session-row"]')) expect(s.textContent).not.toMatch('Gate: owner');
  });

  it('show an item’s details with only the app’s own actions', async () => {
    await mountView({ ...world(), config: { workspaces: [{ path: 'C:/work/alpha', name: null, pinned: false, hidden: false }] } });
    fixture();
    await settle();
    await fireEvent.click(itemRows()[0].querySelector('button.main')!);
    const details = await screen.findByTestId('external-details');
    expect(details.textContent).toMatch('https://example.com/pr/1');
    expect(screen.getByTestId('external-open-link')).toBeTruthy();
    expect(screen.getByTestId('external-new-here')).toBeTruthy();
    expect(screen.queryByTestId('external-open-session')).toBeNull();
    await fireEvent.click(screen.getByTestId('external-new-here'));
    expect(workbench.newSession).toEqual({ folder: 'C:/work/alpha' });
  });

  it('show a link whose host only looks like another one in punycode, in the details and on the row', async () => {
    await mountView(world());
    // The "і" is Cyrillic: the host only looks like github.com.
    externalSources.feeds = [shown([feedItem({ id: 'h', title: 'Look-alike', link: 'https://gіthub.com/acme/pr/1' })])];
    await settle();
    const row = itemRows()[0];
    expect(row.querySelector('[title^="Open "]')?.getAttribute('title')).toBe('Open https://xn--gthub-n2e.com/acme/pr/1');
    await fireEvent.click(row.querySelector('button.main')!);
    const details = await screen.findByTestId('external-details');
    expect(details.textContent).toMatch('https://xn--gthub-n2e.com/acme/pr/1');
    expect(details.textContent).not.toMatch('gіthub');
  });

  it('offer no New session here for a folder only the feed names', async () => {
    await mountView(world());
    fixture();
    await settle();
    await fireEvent.click(itemRows()[0].querySelector('button.main')!);
    await screen.findByTestId('external-details');
    expect(screen.queryByTestId('external-new-here')).toBeNull();
  });

  it('go away everywhere at once when the setting is off', async () => {
    const { config } = await mountView(world());
    fixture();
    await settle();
    expect(itemRows().length).toBeGreaterThan(0);
    config.store.update((draft) => {
      draft.ui = { ...draft.ui, workbench: { ...(draft.ui.workbench as object), externalSources: false } };
    });
    await settle();
    expect(itemRows()).toHaveLength(0);
    expect(sections()).not.toContain('external');
  });
});
