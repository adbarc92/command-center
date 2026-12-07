import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CopyButton from './CopyButton.svelte';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

function mockClipboard(written: string[]) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void written.push(text) },
  });
}

describe('CopyButton', () => {
  it('copies a single-line value and resets after 1500ms', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    mockClipboard(written);

    render(CopyButton, { props: { value: 'C:/work/alpha', what: 'folder path' } });
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Copy folder path' });
    expect(btn.disabled).toBe(false);

    await fireEvent.click(btn);
    expect(written).toEqual(['C:/work/alpha']);
    expect(btn.getAttribute('aria-label')).toBe('Copied');

    await vi.advanceTimersByTimeAsync(1500);
    expect(btn.getAttribute('aria-label')).toBe('Copy folder path');
  });

  it('refuses newlines and tabs by default', () => {
    render(CopyButton, { props: { value: 'line 1\nline 2', what: 'command' } });
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: /cannot be copied/ });
    expect(btn.disabled).toBe(true);
  });

  it('allows newlines, carriage returns, and tabs when multiline is true, while refusing dangerous C0/DEL controls', async () => {
    const written: string[] = [];
    mockClipboard(written);
    const prose = 'First line\r\n\tindented\nthird line';

    const { rerender } = render(CopyButton, { props: { value: prose, what: 'message', multiline: true } });
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Copy message' });
    expect(btn.disabled).toBe(false);

    await fireEvent.click(btn);
    expect(written).toEqual([prose]);

    for (const dangerous of ['ok\x00bad', 'esc\x1b[31m', 'del\x7fhere', 'bell\x07']) {
      await rerender({ value: dangerous, what: 'message', multiline: true });
      expect(btn.disabled).toBe(true);
      expect(btn.getAttribute('aria-label')).toMatch(/cannot be copied/);
    }
  });

  it('clears its confirmation timer cleanly on unmount', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    mockClipboard(written);

    const { unmount } = render(CopyButton, { props: { value: 'hello', what: 'message', multiline: true } });
    await fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
