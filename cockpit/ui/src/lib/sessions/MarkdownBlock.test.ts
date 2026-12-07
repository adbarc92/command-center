import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdown } from './markdown';
import { setMarkdownRenderer } from './markdown-renderer';
import MarkdownBlock from './MarkdownBlock.svelte';

beforeEach(() => {
  setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) });
});

afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

const whenNear = (_el: Element, cb: () => void) => (cb(), () => {});
const keepPlace = (_el: Element, change: () => void) => change();

function mockClipboard(impl: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: impl },
  });
}

describe('MarkdownBlock code copy buttons', () => {
  it('adds a safe DOM copy button to each fenced code block and copies only the code text', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    mockClipboard(async (text) => void written.push(text));

    const md = 'Intro\n\n```ts\nconst answer = 42;\nconsole.log(answer);\n```\n\nMore:\n\n```sh\necho hi\n```';
    const { container } = render(MarkdownBlock, { props: { text: md, whenNear, keepPlace } });

    const buttons = container.querySelectorAll<HTMLButtonElement>('button.md-code-copy');
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.getAttribute('aria-label')).toBe('Copy code');
      expect(btn.getAttribute('title')).toBe('Copy code');
      // Constructed via safe DOM APIs without inline event attributes.
      for (const attr of Array.from(btn.attributes)) {
        expect(attr.name.startsWith('on')).toBe(false);
      }
    }

    await fireEvent.click(buttons[0]);
    expect(written).toEqual(['const answer = 42;\nconsole.log(answer);\n']);
    expect(buttons[0].getAttribute('aria-label')).toBe('Copied');
    expect(buttons[0].dataset.copied).toBe('true');

    await vi.advanceTimersByTimeAsync(1500);
    expect(buttons[0].getAttribute('aria-label')).toBe('Copy code');
    expect(buttons[0].dataset.copied).toBeUndefined();

    await fireEvent.click(buttons[1]);
    expect(written).toEqual(['const answer = 42;\nconsole.log(answer);\n', 'echo hi\n']);
  });

  it('reports clipboard failure without throwing', async () => {
    mockClipboard(async () => {
      throw new Error('denied');
    });

    render(MarkdownBlock, { props: { text: '```\nhello\n```', whenNear, keepPlace } });
    const btn = screen.getByRole('button', { name: 'Copy code' });
    await fireEvent.click(btn);
    await waitFor(() => expect(btn.getAttribute('aria-label')).toMatch(/Could not copy/));
  });

  it('cleans up pending timers and buttons on rerender and unmount', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    mockClipboard(async (text) => void written.push(text));

    const { container, rerender, unmount } = render(MarkdownBlock, {
      props: { text: '```\nfirst\n```', whenNear, keepPlace },
    });
    const btn = container.querySelector<HTMLButtonElement>('button.md-code-copy')!;
    await fireEvent.click(btn);
    expect(vi.getTimerCount()).toBe(1);

    await rerender({ text: 'Just plain text, no code block.', whenNear, keepPlace });
    expect(container.querySelectorAll('button.md-code-copy')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await rerender({ text: '```\nsecond\n```', whenNear, keepPlace });
    const btn2 = container.querySelector<HTMLButtonElement>('button.md-code-copy')!;
    await fireEvent.click(btn2);
    expect(written).toEqual(['first\n', 'second\n']);
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
