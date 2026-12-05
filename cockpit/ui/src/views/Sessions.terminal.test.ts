import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { settle } from '../lib/sessions/testkit';
import { chord, focusedPane, mountView, pane, rowButton, setupSessionsTests, typingTerminals, world } from './testing/sessions-world';

// What a terminal offers beyond the program in it: paths to open, finding text, and its font size.
setupSessionsTests();

async function liveTerminal() {
  const mounted = await mountView({ ...world(), terminals: typingTerminals() });
  await fireEvent.click(rowButton('live'));
  await waitFor(() => expect(focusedPane()).toBe('p-live'));
  await settle();
  return { ...mounted, term: mounted.terminals.made[0] };
}

describe('Sessions view: files named in a terminal', () => {
  it('opens a Ctrl+clicked path in the editor, found in the session folder', async () => {
    const { api, term } = await liveTerminal();
    term.hooks!.openFile!({ path: 'src/a.ts', line: 12, col: 5 });
    await settle();
    expect(api.callsTo('openInEditor')).toEqual([['src/a.ts', 12, 5, 'C:/work/alpha']]);
    expect(screen.queryByTestId('file-note')).toBeNull();
  });

  it('says so when the file went to its folder instead, or could not be found', async () => {
    const { api, term } = await liveTerminal();
    api.openImpl = async () => ({ with: 'folder', note: "Cursor wasn't found on this computer, so the file is shown in its folder instead." });
    term.hooks!.openFile!({ path: 'src/a.ts' });
    await waitFor(() => expect(screen.getByTestId('file-note').textContent).toContain("Cursor wasn't found"));
    api.openImpl = async () => {
      throw 'Could not find src/gone.ts.';
    };
    term.hooks!.openFile!({ path: 'src/gone.ts' });
    await waitFor(() => expect(screen.getByTestId('file-note').textContent).toBe('Could not find src/gone.ts.'));
  });

  it('says how to open the path under the pointer', async () => {
    const { term } = await liveTerminal();
    term.hooks!.hoverFile!({ path: 'src/a.ts', line: 3 });
    await settle();
    expect(screen.getByTestId('link-target').textContent).toMatch(/Ctrl\+click to open\s+src\/a\.ts:3/);
    term.hooks!.hoverFile!(null);
    await settle();
    expect(screen.queryByTestId('link-target')).toBeNull();
  });
});

describe('Sessions view: finding text in a terminal', () => {
  it('opens a find bar with Ctrl+Shift+F in a terminal, which finds as you type and closes with Escape', async () => {
    const { term } = await liveTerminal();
    term.focus();
    await chord('F', 'KeyF');
    const input = await screen.findByRole('textbox', { name: 'Find in the terminal' });
    expect(document.activeElement).toBe(input);
    // Not the explorer's filter.
    expect(document.querySelector('[data-testid="explorer"] input[type="search"]')).not.toBe(document.activeElement);

    await fireEvent.input(input, { target: { value: 'apple' } });
    expect(term.finds.at(-1)).toEqual({ query: 'apple', direction: 'next', incremental: true });
    term.found({ index: 1, count: 4 });
    await settle();
    expect(screen.getByTestId('find-count').textContent).toBe('2 of 4');
    await fireEvent.keyDown(input, { key: 'Enter' });
    await fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(term.finds.slice(-2).map((f) => f.direction)).toEqual(['next', 'previous']);
    term.found({ index: -1, count: 0 });
    await settle();
    expect(screen.getByTestId('find-count').textContent).toBe('No matches');

    const focuses = term.focuses;
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('terminal-find')).toBeNull();
    expect(term.findsEnded).toBe(1);
    expect(term.focuses).toBe(focuses + 1); // the keyboard is back in the terminal
  });

  it('still filters the explorer from outside a terminal', async () => {
    await liveTerminal();
    (document.activeElement as HTMLElement | null)?.blur();
    await chord('F', 'KeyF');
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-testid="explorer"] input[type="search"]')));
    expect(screen.queryByTestId('terminal-find')).toBeNull();
  });

  it('has buttons for the next and previous match, and to close', async () => {
    const { term } = await liveTerminal();
    pane('p-live')!.dispatchEvent(new CustomEvent('terminal-find'));
    const input = await screen.findByRole('textbox', { name: 'Find in the terminal' });
    expect((screen.getByRole('button', { name: 'Next match' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(input, { target: { value: 'x' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Previous match' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    expect(term.finds.slice(-2).map((f) => [f.direction, f.incremental])).toEqual([
      ['previous', false],
      ['next', false],
    ]);
    await fireEvent.click(screen.getByRole('button', { name: 'Close find' }));
    expect(screen.queryByTestId('terminal-find')).toBeNull();
  });
});

describe('Sessions view: the terminal font size', () => {
  it('zooms every terminal, keeps the size, and refits', async () => {
    const { config, term } = await liveTerminal();
    const fits = term.fits;
    term.hooks!.zoom!(1);
    await settle();
    await config.store.flush();
    const saved = config.saved().ui.workbench as { terminalFontSize?: number };
    expect(saved.terminalFontSize).toBeGreaterThan(9);
    expect(term.themes.at(-1)?.fontSize).toBe(saved.terminalFontSize);
    expect(term.fits).toBeGreaterThan(fits);
    term.hooks!.zoom!(0);
    await settle();
    await config.store.flush();
    expect((config.saved().ui.workbench as { terminalFontSize?: number }).terminalFontSize).toBeUndefined();
  });
});
