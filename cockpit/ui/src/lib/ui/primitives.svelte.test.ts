import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { Button, InlineArtifactCard, SegmentedControl } from './index';

afterEach(cleanup);

it('forwards native button semantics and avoids accidental form submission', async () => {
  const onclick = vi.fn();
  render(Button, { props: { variant: 'primary', small: true, onclick, 'aria-label': 'Save' } });
  const button = screen.getByRole('button', { name: 'Save' });
  expect(button.getAttribute('type')).toBe('button');
  expect(button.className).toBe('ui-btn primary small');
  await fireEvent.click(button);
  expect(onclick).toHaveBeenCalledOnce();
});

it('exposes the current segment and reports selection', async () => {
  const onchoose = vi.fn();
  render(SegmentedControl, { props: { label: 'Filter', value: 'a', options: [{ id: 'a', label: 'All' }, { id: 'b', label: 'Running' }], onchoose } });
  expect(screen.getByRole('button', { pressed: true }).textContent).toContain('All');
  await fireEvent.click(screen.getByRole('button', { name: 'Running' }));
  expect(onchoose).toHaveBeenCalledWith('b');
});

it('renders signed diff lines as text and refuses external screenshots', () => {
  render(InlineArtifactCard, { props: { text: '```diff\n-old\n+<script>\n```' } });
  expect(screen.getByTestId('diff').querySelector('[data-sign="+"]')?.textContent).toBe('+<script>');
  for (const screenshot of ['https://example.invalid/preview', 'file:///tmp/preview', 'data:image/svg+xml;base64,AAAA']) {
    render(InlineArtifactCard, { props: { screenshot } });
  }
  expect(screen.queryByRole('img')).toBeNull();
});
