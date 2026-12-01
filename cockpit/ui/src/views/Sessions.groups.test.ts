import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import Transcript from '../lib/sessions/Transcript.svelte';
import { SessionsStore } from '../lib/sessions/store.svelte';
import { FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from '../lib/sessions/testkit';
import type { TranscriptEntry } from '../lib/sessions/types';
import { chord, mountView, openKept, pane, row, rowButton, setupSessionsTests, strip, tabs, typingTerminals, world } from './testing/sessions-world';

// The groups, in the view: tabs, terminals, transcripts, the strip and its details, ending.
setupSessionsTests();

describe('Sessions view: tabs and the main area', () => {
  it('explains itself and offers the next action when nothing is open', async () => {
    await mountView();
    const empty = screen.getByTestId('sessions-empty');
    expect(within(empty).getByRole('button', { name: 'New session' })).toBeTruthy();
    expect(within(empty).getByRole('button', { name: 'Add folder' })).toBeTruthy();
    expect(tabs()).toEqual([]);
  });

  it('opens a tab when a session is selected, and selects rather than duplicates on a second click', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    expect(tabs()).toHaveLength(1);
    const tab = within(tabs()[0]).getByRole('tab');
    expect(tab.textContent).toContain('Add rate limiting');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(rowButton('live').getAttribute('aria-current')).toBe('true');
    expect(screen.queryByTestId('sessions-empty')).toBeNull();

    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    expect(tabs()).toHaveLength(2);
    expect(within(tabs()[0]).getByRole('tab').getAttribute('aria-selected')).toBe('true');
    expect(within(tabs()[1]).getByRole('tab').getAttribute('aria-selected')).toBe('false');
  });

  it('shows the terminal of a session hosted here, re-attached with its snapshot before live output', async () => {
    const { api, terminals } = await mountView({ ...world(), snapshots: { 'p-live': 'earlier output\r\n' } });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(terminals.made[0]?.container).not.toBeNull());
    await settle();
    api.emitData('p-live', 'fresh output');

    const term = terminals.made[0];
    expect(term.text).toBe('earlier output\r\nfresh output');
    expect(pane('p-live')!.dataset.visible).toBe('true');
    expect(term.focuses).toBeGreaterThan(0);
    // Fitted once visible, and the backend told the size.
    expect(api.callsTo('ptyResize')).toEqual([['p-live', 90, 28]]);

    term.type('ls\r');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'ls\r']]);
  });

  it('does not type answers to the queries in a replayed snapshot into the running process', async () => {
    const { api, terminals } = await mountView({ ...world(), snapshots: { 'p-live': 'what are you? \x1b[c' } });
    await waitFor(() => expect(terminals.made[0]?.text).toContain('what are you?'));
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([]);

    terminals.made[0].type('ls\r'); // typed once the replay is over
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'ls\r']]);
    api.emitData('p-live', '\x1b[c'); // the process asking now
    await settle();
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'ls\r'], ['p-live', '\x1b[?1;2c']]);
  });
  it('keeps a hidden terminal alive but never opens, fits or focuses it', async () => {
    const { api, terminals } = await mountView();
    await waitFor(() => expect(terminals.made).toHaveLength(1));
    const term = terminals.made[0];
    await settle();
    // No tab is open: the terminal exists and collects output, but has no size to measure.
    expect(pane('p-live')!.dataset.visible).toBe('false');
    expect(term.container).toBeNull();
    expect(term.fits).toBe(0);
    expect(term.focuses).toBe(0);

    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(term.container).not.toBeNull());
    await fireEvent.click(rowButton('past'));
    expect(pane('p-live')!.dataset.visible).toBe('false');
    const fitsWhileShown = term.fits;
    api.emitData('p-live', 'while hidden');
    await settle();
    expect(term.fits).toBe(fitsWhileShown);
    expect(term.disposed).toBe(false);
    expect(term.text).toContain('while hidden');
  });

  it('refits when its container changes size, but only while it is visible', async () => {
    // jsdom has no ResizeObserver; this one fires when the test says so.
    const callbacks: (() => void)[] = [];
    const scope = globalThis as { ResizeObserver?: unknown };
    scope.ResizeObserver = class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const resizeAll = async () => {
      for (const callback of callbacks) callback();
      await new Promise((r) => setTimeout(r, 150)); // past the debounce
    };
    try {
      const { api, terminals } = await mountView();
      await fireEvent.click(rowButton('live'));
      await waitFor(() => expect(terminals.made[0]?.container).not.toBeNull());
      const term = terminals.made[0];

      term.size = { cols: 120, rows: 40 };
      await resizeAll();
      expect(api.callsTo('ptyResize').at(-1)).toEqual(['p-live', 120, 40]);

      await resizeAll(); // same size again: nothing to tell the backend
      expect(api.callsTo('ptyResize')).toHaveLength(2);

      await fireEvent.click(rowButton('past')); // hides the terminal
      const fits = term.fits;
      term.size = { cols: 10, rows: 5 };
      await resizeAll();
      expect(term.fits).toBe(fits);
      expect(api.callsTo('ptyResize')).toHaveLength(2);
    } finally {
      delete scope.ResizeObserver;
    }
  });

  it('does not show, fit or focus terminals while the whole view is in the background', async () => {
    const { terminals, view } = await mountView({
      ...world(),
      active: false,
      config: { ui: { sessions: { openTabs: ['s:live'], selectedTab: 's:live' } } },
    });
    await waitFor(() => expect(terminals.made).toHaveLength(1));
    await settle();
    expect(terminals.made[0].container).toBeNull();
    expect(terminals.made[0].focuses).toBe(0);

    await view.rerender({ active: true });
    await waitFor(() => expect(terminals.made[0].container).not.toBeNull());
    expect(terminals.made[0].fits).toBe(1);
    expect(terminals.made[0].focuses).toBe(1);
  });

  it('shows a past session as a read-only transcript, and Resume swaps the tab to a terminal', async () => {
    const { api, terminals } = await mountView();
    api.transcripts.past = [
      { uuid: 'u1', timestampMs: T0 - 6 * 3_600_000, role: 'user', model: null, blocks: [{ kind: 'text', text: 'Fix the login bug' }] },
      { uuid: 'u2', timestampMs: T0 - 5 * 3_600_000, role: 'assistant', model: 'claude-test', blocks: [{ kind: 'text', text: 'Found it: the **cookie** was not set.' }] },
    ];
    await fireEvent.click(rowButton('past'));

    const transcript = await screen.findByTestId('transcript');
    await waitFor(() => expect(within(transcript).getAllByTestId('entry')).toHaveLength(2));
    expect(api.callsTo('sessionTranscript')[0].slice(0, 2)).toEqual(['C--work-alpha', 'past']);
    expect(within(transcript).getByText('Read only')).toBeTruthy();
    expect(transcript.querySelector('strong')?.textContent).toBe('cookie');

    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({
      program: 'claude',
      args: ['--resume', 'past'],
      cwd: 'C:/work/alpha',
      sessionId: 'past',
      profileId: 'claude',
    });

    // What was chosen for it is its terminal; the conversation is kept out of sight.
    await waitFor(() => expect(transcript.closest<HTMLElement>('[data-conversation]')!.dataset.shown).toBe('false'));
    expect(tabs()).toHaveLength(1);
    expect(pane(req.ptyId as string)!.dataset.visible).toBe('true');
    await waitFor(() => expect(terminals.made.some((t) => t.container?.closest(`[data-pty-id="${req.ptyId}"]`))).toBe(true));
    expect(within(row('past')).getByTestId('live-mark')).toBeTruthy();
  });

  it('shows the error in place, with the folder, when the session folder is gone', async () => {
    const { api } = await mountView();
    await fireEvent.click(rowButton('past'));
    api.spawnImpl = async () => {
      throw 'The folder does not exist';
    };
    await screen.findByTestId('transcript');
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    const error = await screen.findByTestId('resume-error');
    expect(error.textContent).toContain('The folder does not exist');
    expect(error.textContent).toContain('C:/work/alpha');
    expect(screen.getByTestId('transcript')).toBeTruthy();
  });

  it('closing the tab of a running session does not end it', async () => {
    const { api, terminals } = await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.click(screen.getByRole('button', { name: 'Close Add rate limiting' }));
    await settle();

    expect(tabs()).toEqual([]);
    expect(api.callsTo('ptyKill')).toEqual([]);
    expect(api.callsTo('ptyForget')).toEqual([]);
    expect(within(row('live')).getByTestId('live-mark')).toBeTruthy();
    expect(row('live').dataset.status).toBe('waiting');
    expect(terminals.made[0].disposed).toBe(false);
    expect(pane('p-live')).not.toBeNull();
  });

  it('middle-click closes a tab', async () => {
    await mountView();
    await fireEvent.click(rowButton('past'));
    await fireEvent(tabs()[0], new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(tabs()).toEqual([]);
  });

  it('moves between tabs with the arrow keys', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.click(rowButton('past'));
    await fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' });
    expect(within(tabs()[0]).getByRole('tab').getAttribute('aria-selected')).toBe('true');
  });

  it('shows the exit code when the process ends, keeps the pane, and offers Resume and Close', async () => {
    const { api, terminals } = await mountView();
    await fireEvent.click(rowButton('live'));
    api.emitExit('p-live', 3);

    const ended = await screen.findByTestId('terminal-ended');
    expect(ended.textContent).toContain('exit code 3');
    expect(within(tabs()[0]).getByTestId('tab-exit').textContent?.trim()).toBe('exit 3');
    expect(row('live').dataset.status).toBe('idle');
    expect(terminals.made[0].disposed).toBe(false);
    expect(within(ended).getByRole('button', { name: 'Resume' })).toBeTruthy();

    await fireEvent.click(within(ended).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(api.callsTo('ptyForget')).toEqual([['p-live']]));
    expect(tabs()).toEqual([]);
    expect(pane('p-live')).toBeNull();
    expect(terminals.made[0].disposed).toBe(true);
  });

  it('restores open tabs and the selected one from the saved layout', async () => {
    await mountView({ ...world(), config: { ui: { sessions: { openTabs: ['s:past', 's:live'], selectedTab: 's:live' } } } });
    expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:past', 's:live']);
    expect(within(tabs()[1]).getByRole('tab').getAttribute('aria-selected')).toBe('true');
  });
});

describe('Sessions view: consent and ending', () => {
  it('asks before resuming in a folder on another machine, naming it, and asks once per host', async () => {
    const { api } = await mountView({
      sessions: [
        summary({ id: 'remote', title: 'Remote one', projectDir: '//files/team\u202e/<b>app</b>' }),
        summary({ id: 'remote-2', title: 'Remote two', projectDir: '//files/other' }),
      ],
    });
    await fireEvent.click(rowButton('remote'));
    const resume = () => strip().getByRole('button', { name: 'Resume' });
    expect(resume().title).toContain('Resume in //files/team\\u{202e}/<b>app</b> (');
    await fireEvent.click(resume());
    let dialog = await screen.findByRole('dialog', { name: 'Connect to another computer?' });
    expect(dialog.textContent).toContain('files');
    // The folder is untrusted text: shown as text, with nothing hidden in it.
    expect(dialog.textContent).toContain('//files/team\\u{202e}/<b>app</b>');
    expect(dialog.querySelector('b')).toBeNull();
    expect((document.activeElement as HTMLElement).textContent).toContain('Cancel');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toEqual([]);

    await fireEvent.click(resume());
    dialog = await screen.findByRole('dialog');
    await fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toEqual([]);

    await fireEvent.click(resume());
    await fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
    // Once its process is up, the resumed session's tab comes to the front; not over the next click.
    await waitFor(() => expect(within(row('remote')).getByTestId('live-mark')).toBeTruthy());
    await settle();
    await fireEvent.click(rowButton('remote-2'));
    await fireEvent.click(resume());
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(2));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ends a session only after a confirmation that names it', async () => {
    const { api } = await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.click(strip().getByRole('button', { name: 'End session' }));

    const dialog = screen.getByRole('dialog', { name: 'End this session?' });
    expect(dialog.textContent).toContain('Add rate limiting');
    expect(api.callsTo('ptyKill')).toEqual([]);

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.callsTo('ptyKill')).toEqual([]);

    await fireEvent.click(strip().getByRole('button', { name: 'End session' }));
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'End session' }));
    await waitFor(() => expect(api.callsTo('ptyKill')).toEqual([['p-live']]));
  });

  it('offers End session from the tab context menu too', async () => {
    const { api } = await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.contextMenu(tabs()[0]);
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'End session…' }));
    expect(screen.getByRole('dialog', { name: 'End this session?' })).toBeTruthy();
    expect(api.callsTo('ptyKill')).toEqual([]);
  });
});

describe('Sessions view: details', () => {
  it('shows status with its reason, the cache block and the session details', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.click(strip().getByRole('button', { name: 'Details' }));
    const inspector = within(screen.getByTestId('inspector'));

    expect(inspector.getByTestId('inspector-status').textContent).toMatch(/Waiting on you\s*Your turn/);
    expect(inspector.getByTestId('inspector-cache').textContent).toContain('42m left');
    expect(inspector.getByText('estimate')).toBeTruthy();
    // How warm it is, and the fuse, are in the strip and the seam; there is no second fuse.
    expect(strip().getByTestId('strip-cache').dataset.phase).toBe('warm');
    expect(screen.getByTestId('seam').dataset.kind).toBe('burn');
    expect(screen.getByTestId('seam').style.getPropertyValue('--fuse')).toBe('0.7000');
    expect(screen.getByTestId('inspector').querySelector('[data-testid="seam"], [data-testid="row-fuse"]')).toBeNull();

    const text = screen.getByTestId('inspector').textContent ?? '';
    for (const expected of ['1 hour', '18 min ago', '80k', '50k', 'claude-test', '$1.25', 'main', 'C:/work/alpha', 'default', 'live']) {
      expect(text, expected).toContain(expected);
    }
    expect(text).toContain("cd -- 'C:/work/alpha' && 'claude' '--resume' 'live'");
  });

  it('offers Resume for a past session and pins its folder', async () => {
    const { api, config } = await mountView();
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(strip().getByRole('button', { name: 'Details' }));
    const inspector = within(screen.getByTestId('inspector'));
    expect(inspector.getByText('Cold')).toBeTruthy();

    await fireEvent.click(inspector.getByRole('button', { name: 'Pin folder' }));
    await settle();
    expect(config.saved().workspaces).toEqual([{ path: 'C:/work/alpha', name: null, pinned: true, hidden: false }]);
    expect(inspector.getByRole('button', { name: 'Unpin folder' })).toBeTruthy();

    await fireEvent.click(inspector.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
  });

  it('open and close over the terminal, which keeps its size, and are closed at the next start', async () => {
    const { config, terminals } = await mountView();
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(terminals.made[0]?.container).not.toBeNull());
    const details = strip().getByRole('button', { name: 'Details' });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('inspector')).toBeNull();
    const { fits } = terminals.made[0];
    await fireEvent.click(details);
    expect(details.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('inspector')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByTestId('inspector')).toBeNull();
    expect(terminals.made[0].fits).toBe(fits);
    await settle();
    expect(JSON.stringify(config.saved().ui)).not.toContain('etails');
  });

  it('the explorer can be hidden, and stays so', async () => {
    const { config } = await mountView();
    expect(screen.getByTestId('explorer')).toBeTruthy();
    await chord('B', 'KeyB');
    expect(screen.queryByTestId('explorer')).toBeNull();
    await settle();
    expect((config.saved().ui.sessions as { explorerOpen: boolean }).explorerOpen).toBe(false);
    await chord('B', 'KeyB');
    expect(screen.getByTestId('explorer')).toBeTruthy();
  });
});

describe('Sessions view: links in a terminal', () => {
  it('shows where a link really leads while the pointer is on it', async () => {
    const { terminals } = await mountView();
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(terminals.made[0]?.container).not.toBeNull());
    const { hooks } = terminals.made[0];
    hooks!.hoverLink!('https://github.com@evil.ex\u0430mple/login\u202e');
    const shown = await within(pane('p-live')!).findByTestId('link-target');
    expect(shown.textContent).toContain('xn--');
    expect(shown.textContent).not.toMatch(/[^\x20-\x7e]/);
    expect(within(shown).getByTestId('link-host').textContent).toMatch(/^evil\.xn--[a-z0-9-]+$/);
    hooks!.hoverLink!('mailto:someone@example.com');
    await waitFor(() => expect(screen.getByTestId('link-target').textContent).toContain('mailto:someone@example.com'));
    hooks!.hoverLink!(null);
    await waitFor(() => expect(screen.queryByTestId('link-target')).toBeNull());
  });
});

describe('Sessions view: after the window is reloaded', () => {
  it('the keyboard stays with the terminal in front when another had been started for its session', async () => {
    const sessions = [summary({ id: 'A', title: 'a' }), summary({ id: 'B', title: 'b' })];
    const x = ptyInfo({ ptyId: 'X', sessionId: 'A' });
    const y = ptyInfo({ ptyId: 'Y', sessionId: 'A', startedAtMs: T0 });
    const live = [liveSession({ sessionId: 'B', ptyId: 'X' })];
    const first = await mountView({ sessions, ptys: [x], live, terminals: typingTerminals() });
    first.api.spawnImpl = async () => y;
    await fireEvent.click(rowButton('A'));
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(pane('Y')).toBeTruthy());
    await settle();
    cleanup();

    const { terminals, api, clock } = await mountView({
      sessions,
      ptys: [x, y],
      config: first.config.saved(),
      live: [...live, liveSession({ sessionId: 'A', ptyId: 'Y' })],
      terminals: typingTerminals(),
    });
    for (let i = 0; i < 3; i++) {
      clock.advance(3000);
      await settle();
    }
    expect(api.callsTo('sessionsLive').length).toBeGreaterThan(1);
    expect(tabs().find((t) => t.dataset.tabKey === 's:A')).toBeTruthy();
    expect(document.activeElement?.closest<HTMLElement>('[data-testid="terminal-pane"]')?.dataset.ptyId).toBe('Y');
    expect(terminals.made.map((t) => t.focuses > 0)).toEqual([false, true]); // X, Y
  });
});

describe('Sessions view: terminals not shown yet', () => {
  it('are made at the size their process has', async () => {
    sessionStorage.setItem('command-center.pty-sizes', JSON.stringify({ 'p-live': [120, 40] }));
    const { terminals } = await mountView();
    await waitFor(() => expect(terminals.made).toHaveLength(1));
    expect(terminals.made[0].initialSize).toEqual({ cols: 120, rows: 40 });
  });
});

describe('Sessions view: sessions running elsewhere', () => {
  it('asks before starting a second process on one, in words, and Cancel starts nothing', async () => {
    const { api } = await mountView({ ...world(), live: [liveSession({ sessionId: 'past', status: 'idle' })] });
    expect(row('past').dataset.status).toBe('waiting');
    expect(rowButton('past').title).toContain('Your turn, in another window');
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    let dialog = await screen.findByRole('dialog', { name: 'Already running in another window' });
    expect(dialog.textContent).toContain('Fix the login bug');
    expect((document.activeElement as HTMLElement).textContent).toContain('Cancel');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toEqual([]);

    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Resume anyway' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
  });

  it('warns next to Resume when a session that ended here goes on elsewhere', async () => {
    const { api, clock } = await mountView();
    await fireEvent.click(rowButton('live'));
    api.emitExit('p-live', 0);
    await screen.findByTestId('terminal-ended');
    expect(screen.queryByTestId('ended-elsewhere')).toBeNull();
    clock.advance(60_000);
    await settle();
    api.sessions = api.sessions.map((s) => (s.id === 'live' ? { ...s, lastEntry: 'tool_use', fileMtimeMs: clock.now(), lastActivityMs: clock.now() } : s));
    clock.advance(3000);
    await waitFor(() => expect(screen.getByTestId('ended-elsewhere').textContent).toContain('another window'));
    expect(row('live').dataset.status).toBe('working');
  });

  it('keeps one terminal on screen when its session changes under it', async () => {
    const { api, clock, terminals } = await mountView();
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(terminals.made[0]?.container).not.toBeNull());
    api.live = [liveSession({ sessionId: 'fresh', ptyId: 'p-live' })];
    clock.advance(3000);
    await waitFor(() => expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:fresh']));
    expect(pane('p-live')!.dataset.visible).toBe('true');
    expect(terminals.made).toHaveLength(1);
    expect(terminals.made[0].disposed).toBe(false);
    expect(within(row('fresh')).getByTestId('live-mark')).toBeTruthy();
    expect(within(row('live')).queryByTestId('live-mark')).toBeNull();
    terminals.made[0].type('x');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'x']]);
  });
});

describe('Sessions view: hostile names', () => {
  it('shows them with nothing hidden, in rows, tabs, tooltips and dialogs', async () => {
    const title = 'hi \u202eevil\u200b';
    const dir = 'C:/work/al\u202epha';
    await mountView({
      sessions: [summary({ id: 'h', title, projectDir: dir, gitBranch: 'ma\u202ein' })],
      ptys: [ptyInfo({ ptyId: 'p', sessionId: 'h', cwd: dir, title }), ptyInfo({ ptyId: 't', cwd: dir, title: 'sh\u202eell' })],
    });
    await fireEvent.click(rowButton('h'));
    await fireEvent.contextMenu(tabs()[0]);
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'End session\u2026' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('hi \\u{202e}evil\\u{200b}');
    expect(dialog.querySelector('bdi')?.textContent).toContain('hi ');

    const own = [screen.getByRole('complementary', { name: 'Sessions' }), screen.getByRole('tablist'), dialog];
    for (const part of own) {
      const seen = [part, ...Array.from(part.querySelectorAll('*'))].flatMap((el) => [el.getAttribute('title'), el.getAttribute('aria-label')]);
      expect([part.textContent, ...seen].join('|')).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/);
    }
    expect(rowButton('h').title).toContain('al\\u{202e}pha');
  });

  it('names a host in ASCII when asking for consent', async () => {
    await mountView({ sessions: [summary({ id: 'r', projectDir: '//bac\u212aup/share' })] });
    await fireEvent.click(rowButton('r'));
    await fireEvent.click(strip().getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect to another computer?' });
    expect(dialog.querySelector('strong')!.textContent).toMatch(/^xn--/);
  });
});

describe('Sessions view: coming back to a transcript', () => {
  const transcripts = () => screen.queryAllByTestId('transcript');
  const shown = () => transcripts().find((t) => !t.closest('[data-shown="false"]'));

  it('finds its scroll position and open folds as they were, without reading it again', async () => {
    const { api } = await mountView();
    api.transcripts.past = [
      { uuid: 'u1', timestampMs: T0, role: 'assistant', model: null, blocks: [{ kind: 'thinking', text: 'hm' }, { kind: 'text', text: 'done' }] },
    ];
    await openKept('past');
    await waitFor(() => expect(within(shown()!).getAllByTestId('entry')).toHaveLength(1));
    const first = shown()!;
    const scroller = first.querySelector<HTMLElement>('.entries')!;
    scroller.scrollTop = 321;
    first.querySelector('details')!.open = true;

    await fireEvent.click(rowButton('other'));
    await waitFor(() => expect(shown()).not.toBe(first));
    expect(first.isConnected).toBe(true);
    await fireEvent.click(rowButton('past'));
    await waitFor(() => expect(shown()).toBe(first));
    expect(scroller.scrollTop).toBe(321);
    expect(first.querySelector('details')!.open).toBe(true);
    expect(api.callsTo('sessionTranscript').filter(([, id]) => id === 'past')).toHaveLength(1);
  });

  it('is gone when its tab is closed, and reads nothing while it is out of sight', async () => {
    const { api, clock } = await mountView();
    await openKept('past');
    await openKept('other');
    await settle();
    const reads = () => api.callsTo('sessionTranscript').filter(([, id]) => id === 'past').length;
    expect(reads()).toBe(1);
    api.sessions = api.sessions.map((s) => (s.id === 'past' ? { ...s, fileMtimeMs: T0 + 100 } : s));
    clock.advance(3000);
    await settle();
    expect(reads()).toBe(1);
    await fireEvent.click(rowButton('past'));
    await waitFor(() => expect(reads()).toBe(2)); // it changed meanwhile
    await fireEvent.click(screen.getByRole('button', { name: 'Close Port the importer' }));
    expect(transcripts()).toHaveLength(1);
  });

  it('keeps only so many', async () => {
    const sessions = Array.from({ length: 20 }, (_, i) => summary({ id: `s${i}`, title: `S ${i}` }));
    await mountView({ sessions, config: { ui: { sessions: { openTabs: sessions.map((s) => `s:${s.id}`), selectedTab: 's:s0' } } } });
    for (const tab of tabs()) await fireEvent.click(within(tab).getByRole('tab'));
    expect(transcripts().length).toBeLessThanOrEqual(8);
    expect(transcripts().length).toBeGreaterThan(1);
  });
});

describe('Transcript: untrusted content', () => {
  const hostile: TranscriptEntry[] = [
    {
      uuid: 'h1',
      timestampMs: T0,
      role: 'user',
      model: null,
      blocks: [{ kind: 'text', text: 'Hello <script>window.__pwned = 1</script> <img src=x onerror="window.__pwned = 1">' }],
    },
    {
      uuid: 'h2',
      timestampMs: T0,
      role: 'assistant',
      model: 'm',
      blocks: [
        { kind: 'thinking', text: 'secret <b>thoughts</b>' },
        { kind: 'text', text: '[a link](javascript:alert(1)) and [a real one](https://example.com) <iframe src="//x"></iframe>' },
        { kind: 'tool_use', name: '<img src=x onerror=alert(1)>', inputPreview: '{"cmd":"<script>alert(1)</script>"}' },
      ],
    },
    {
      uuid: 'h3',
      timestampMs: T0,
      role: 'user',
      model: null,
      blocks: [{ kind: 'tool_result', preview: '<img src=x onerror=alert(2)>\n<a href="javascript:alert(3)">x</a>', isError: false }],
    },
  ];

  async function mountTranscript() {
    const api = fakeApi({ sessions: [summary({ id: 'past' })] });
    api.transcripts.past = hostile;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    const view = render(Transcript, { props: { store, summary: summary({ id: 'past' }) } });
    await waitFor(() => expect(screen.getAllByTestId('entry')).toHaveLength(3));
    return view.container;
  }

  it('lets no script, image, frame, event handler or javascript: link through as live markup', async () => {
    const container = await mountTranscript();
    expect(container.querySelector('script, img, iframe, object, embed')).toBeNull();
    for (const el of Array.from(container.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.startsWith('on'), `${el.tagName} ${attr.name}`).toBe(false);
        expect(attr.value.toLowerCase().includes('javascript:') && attr.name === 'href').toBe(false);
      }
    }
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    // The hostile source is still there to read, as text.
    expect(container.textContent).toContain('<script>window.__pwned = 1</script>');
    expect(container.textContent).toContain('<img src=x onerror=alert(2)>');
    expect(container.textContent).toContain('{"cmd":"<script>alert(1)</script>"}');
  });

  it('keeps real links but makes them unable to reach or navigate the app window', async () => {
    const container = await mountTranscript();
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com']);
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');

    const opened: unknown[][] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => (opened.push(args), null)) as typeof window.open;
    try {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      links[0].dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      await settle();
      expect(opened).toEqual([['https://example.com', '_blank', 'noopener,noreferrer']]);
    } finally {
      window.open = realOpen;
    }
  });

  it('keeps thinking collapsed until asked for', async () => {
    const container = await mountTranscript();
    const thinking = Array.from(container.querySelectorAll('details')).find((d) => d.textContent?.includes('Thinking'))!;
    expect(thinking.open).toBe(false);
    expect(thinking.querySelector('b')).toBeNull();
    expect(thinking.textContent).toContain('secret <b>thoughts</b>');
  });
});
