import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import ExternalSourceSettings from './ExternalSourceSettings.svelte';
import { ExternalSources } from '../../lib/external/store.svelte';
import { entry, fakeExternalApi, feed, feedItem } from '../../lib/external/testkit';
import { Preferences } from '../../lib/preferences.svelte';
import { memoryConfig, settle } from '../../lib/sessions/testkit';

async function mount(entries = [entry()]) {
  const config = memoryConfig();
  await config.store.load();
  const fake = fakeExternalApi(entries, { k1: feed([feedItem()], { skipped: 2 }) });
  const external = new ExternalSources(fake.api, { readMs: 60_000 });
  external.running = true;
  render(ExternalSourceSettings, { props: { prefs: new Preferences(config.store), external } });
  await settle();
  await external.refresh();
  await settle();
  return { config, fake, external };
}

describe('Settings → External sources', () => {
  it('lists each source with its label, path, switches and what was last read', async () => {
    await mount();
    const row = screen.getByTestId('external-source');
    expect((within(row).getByLabelText('Label') as HTMLInputElement).value).toBe('Runs');
    expect(row.textContent).toMatch('C:/feeds/runs.json');
    expect(within(row).getByTestId('external-state').textContent).toMatch(/1 item, updated .*2 left out/);
    expect((screen.getByTestId('external-on') as HTMLInputElement).checked).toBe(true);
  });

  it('turns a source off, and its attention, through the commands', async () => {
    const { fake, external } = await mount();
    await fireEvent.click(screen.getByTestId('external-attention'));
    await settle();
    await fireEvent.click(screen.getByTestId('external-enabled'));
    await settle();
    expect(fake.calls.filter((c) => c.name === 'set').map((c) => c.args)).toEqual([
      ['k1', { attention: false }],
      ['k1', { enabled: false }],
    ]);
    expect(external.feeds).toEqual([]);
    expect(screen.getByTestId('external-state').textContent).toBe('Off.');
  });

  it('adds a source only through the picker, and turns the whole feature off with one setting', async () => {
    const { fake, config } = await mount([]);
    fake.state.next = entry({ key: 'k1' });
    await fireEvent.click(screen.getByTestId('external-add'));
    await settle();
    expect(fake.calls.some((c) => c.name === 'add')).toBe(true);
    expect(screen.getAllByTestId('external-source')).toHaveLength(1);
    await fireEvent.click(screen.getByTestId('external-on'));
    await settle();
    expect(new Preferences(config.store).externalSources).toBe(false);
    expect((screen.getByTestId('external-add') as HTMLButtonElement).disabled).toBe(true);
  });
});
