import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TalkView } from './talk';
import type { TurnItem } from './turns';
import WorkFold from './WorkFold.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const input = JSON.stringify({ file_path: 'C:/work/a/x.ts', old_string: 'same\nconst a = 1;', new_string: 'same\nconst a = 2;' });

/** The fold as a turn makes it: made anew each time the turn is, as it is on every streamed token. */
const work = (): Extract<TurnItem, { kind: 'work' }> => ({
  kind: 'work',
  key: 'w1',
  label: 'Edited x.ts',
  failed: 0,
  calls: [{ id: 'e1', name: 'Edit', tool: 'edit', target: 'C:/work/a/x.ts', input, result: 'ok', isError: false, questions: [] }],
});

const view = {
  // The fold is open; its one call is open by itself.
  open: (key: string) => key.startsWith('f:'),
  toggle: () => {},
  shown: (_key: string, size: number) => size,
  more: () => {},
  agent: () => null,
  asking: false,
  working: true,
  nowMs: 0,
  failed: () => {},
  whenNear: () => () => {},
  keepPlace: (_el: Element, change: () => void) => change(),
} satisfies TalkView;

describe('a fold of work', () => {
  it('does not work its open diff out again when it is drawn again with the same input', async () => {
    const { rerender } = render(WorkFold, { props: { item: work(), view, open: true, going: true } });
    const drawn = screen.getByTestId('diff').querySelector('[data-sign="+"]');
    expect(drawn?.textContent).toBe('+ const a = 2;');
    const parse = vi.spyOn(JSON, 'parse');
    for (let n = 0; n < 3; n++) await rerender({ item: work(), view, open: true, going: true });
    expect(parse.mock.calls.filter(([text]) => text === input)).toEqual([]);
    expect(screen.getByTestId('diff').querySelector('[data-sign="+"]')).toBe(drawn);
  });
});
