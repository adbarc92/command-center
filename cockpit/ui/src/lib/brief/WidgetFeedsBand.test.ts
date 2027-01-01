import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import WidgetFeedsBand from './WidgetFeedsBand.svelte';
import type { WidgetFeedCard } from './types';

afterEach(cleanup);

const bearingsCard: WidgetFeedCard = {
  schema: 'vantage.widget.v1',
  id: 'bearings',
  source: 'bearings',
  title: 'Bearings Focus',
  generatedAtMs: 1_798_819_200_000,
  staleAfterSec: 86400,
  stale: false,
  status: 'ok',
  summary: '1 focus · 2 waiting · 1 #fleet-probe',
  primary: {
    label: 'Next action',
    title: 'Ask Sam for figures',
    detail: 'Due Friday',
  },
  metrics: [
    { label: 'Active', value: '4' },
    { label: 'Waiting', value: '2' },
    { label: 'Fleet probes', value: '1' },
  ],
  items: [
    { title: '#fleet-probe Shopify\u202eland-COGS', tag: 'fleet-probe', detail: 'Business' },
  ],
  sourceFile: 'E:/MajorProjects/state/vantage-feeds/bearings.json',
};

const staleCard: WidgetFeedCard = {
  ...bearingsCard,
  id: 'hermes-morning',
  source: 'hermes',
  title: 'Morning Baker',
  stale: true,
  primary: null,
  metrics: [],
  items: [],
};

const textOf = (el: HTMLElement) => el.textContent?.replace(/\s+/g, ' ').trim();

describe('WidgetFeedsBand', () => {
  it('renders nothing when there are no widget feeds', () => {
    const { queryByTestId } = render(WidgetFeedsBand, { props: { feeds: [] } });
    expect(queryByTestId('brief-widget-feeds')).toBeNull();
  });

  it('renders read-only widget cards with primary action, metrics, items, and stale badge', () => {
    const { getByTestId, getAllByTestId, container } = render(WidgetFeedsBand, {
      props: { feeds: [bearingsCard, staleCard] },
    });
    expect(getByTestId('brief-widget-feeds')).toBeTruthy();
    const cards = getAllByTestId('widget-feed-card');
    expect(cards.length).toBe(2);
    expect(cards[0].getAttribute('data-widget-id')).toBe('bearings');
    expect(cards[0].getAttribute('data-stale')).toBe('false');
    expect(textOf(cards[0])).toContain('Bearings Focus');
    expect(textOf(cards[0])).toContain('Ask Sam for figures');
    expect(textOf(cards[0])).toContain('#fleet-probe Shopify\\u{202e}land-COGS');

    expect(cards[1].getAttribute('data-widget-id')).toBe('hermes-morning');
    expect(cards[1].getAttribute('data-stale')).toBe('true');
    expect(textOf(cards[1])?.toLowerCase()).toContain('stale');

    expect(
      container.querySelector('button, input, a, select, textarea, summary, [contenteditable], [tabindex], [role="button"], [role="link"]'),
    ).toBeNull();
  });
});
