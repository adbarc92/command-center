import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import Sessions from './Sessions.svelte';
import Transcript from '../lib/sessions/Transcript.svelte';
import { renderMarkdown } from '../lib/sessions/markdown';
import { setMarkdownRenderer } from '../lib/sessions/markdown-renderer';
import { SessionsStore } from '../lib/sessions/store.svelte';
import { statusBar } from '../lib/shell/statusbar.svelte';
import {
  deferred,
  FakeClock,
  fakeApi,
  fakeTerminals,
  FakeTerminal,
  liveSession,
  memoryConfig,
  ptyInfo,
  settle,
  summary,
  T0,
} from '../lib/sessions/testkit';
import type { AppConfig, LiveSession, PtyInfo, SessionSummary, TranscriptEntry } from '../lib/sessions/types';

// There are no workers here, so Markdown is rendered in place, at once.
beforeEach(() => sessionStorage.clear());
beforeEach(() => setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) }));

afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  statusBar.clear('sessions');
});

const MIN = 60_000;
const hourCache = (touchedAgoMs: number) => ({ lastTouchMs: T0 - touchedAgoMs, ttlSeconds: 3600, cachedTokens: 80_000 });

/** A small world: one session running here, one past session, one busy in another window. */
function world() {
  return {
    sessions: [
      summary({ id: 'live', title: 'Add rate limiting', projectDir: 'C:/work/alpha', lastEntry: 'assistant_text', lastActivityMs: T0 - 18 * MIN, cache: hourCache(18 * MIN) }),
      summary({ id: 'past', title: 'Fix the login bug', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 5 * 3_600_000, cache: hourCache(5 * 3_600_000) }),
      summary({ id: 'other', title: 'Port the importer', projectDir: 'C:/work/beta', lastEntry: 'tool_use', lastActivityMs: T0 - 4000, fileMtimeMs: T0 - 4000, cache: { lastTouchMs: T0 - 60_000, ttlSeconds: 300, cachedTokens: 20_000 } }),
    ],
    ptys: [ptyInfo({ ptyId: 'p-live', sessionId: 'live', cwd: 'C:/work/alpha', title: 'Add rate limiting' })],
  };
}

async function mountView(
  init: {
    sessions?: SessionSummary[];
    ptys?: PtyInfo[];
    config?: Partial<AppConfig>;
    active?: boolean;
    /** What `pty_snapshot` holds for terminals that are already running. */
    snapshots?: Record<string, string>;
    live?: LiveSession[];
    terminals?: ReturnType<typeof fakeTerminals>;
  } = world(),
) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  Object.assign(api.snapshots, init.snapshots);
  api.live = init.live ?? [];
  const config = memoryConfig(init.config);
  const terminals = init.terminals ?? fakeTerminals();
  let n = 0;
  const view = render(Sessions, {
    props: { active: init.active ?? true, api, config: config.store, clock, terminalFactory: terminals.factory, newId: () => `new-${++n}` },
  });
  await screen.findByTestId('sessions-view');
  await waitFor(() => expect(api.callsTo('sessionsScan').length).toBeGreaterThan(0));
  await settle();
  return { api, clock, config, terminals, view };
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="session-row"][data-session-id="${id}"]`)!;
const rowButton = (id: string) => row(id).querySelector('button')!;
const tabs = () => screen.queryAllByTestId('tab');
const pane = (ptyId: string) => document.querySelector<HTMLElement>(`[data-testid="terminal-pane"][data-pty-id="${ptyId}"]`);

describe('Sessions view: the sidebar', () => {
  it('lists sessions under their project with a status dot and the cache readout', async () => {
    await mountView();
    const projects = screen.getAllByTestId('project');
    expect(projects.map((p) => within(p).getAllByRole('button')[0].textContent?.trim())).toEqual(['beta', 'alpha']);

    // Running here, agent finished its turn: waiting on you, 42 of 60 minutes left.
    expect(row('live').dataset.status).toBe('waiting');
    expect(row('live').querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('waiting');
    expect(within(row('live')).getByTestId('cache-readout').textContent).toBe('42m');
    expect(within(row('live')).getByTestId('cache-readout').getAttribute('data-heat-text')).toBe('hot');
    expect(within(row('live')).getByTestId('live-mark')).toBeTruthy();
    const fuse = row('live').querySelector<HTMLElement>('.ui-fuse')!;
    expect(fuse.dataset.heat).toBe('hot');
    expect(Number(fuse.style.getPropertyValue('--fuse'))).toBeCloseTo(0.7);

    // Written a few seconds ago by something else: working, with a 5 minute cache.
    expect(row('other').dataset.status).toBe('working');
    expect(within(row('other')).getByTestId('cache-readout').textContent).toBe('4:00');
    expect(within(row('other')).queryByTestId('live-mark')).toBeNull();

    // Long cold: plain idle, no readout, an empty fuse track.
    expect(row('past').dataset.status).toBe('idle');
    expect(within(row('past')).queryByTestId('cache-readout')).toBeNull();
    expect(row('past').querySelector<HTMLElement>('.ui-fuse')!.style.getPropertyValue('--fuse')).toBe('0');
    expect(rowButton('past').title).toContain('Idle');
    expect(rowButton('past').title).toContain('Folder: C:/work/alpha');
    expect(rowButton('past').title).toContain('Branch: main');
  });

  it('counts the readout down as the clock ticks', async () => {
    const { clock } = await mountView();
    clock.advance(30_000);
    await waitFor(() => expect(within(row('other')).getByTestId('cache-readout').textContent).toBe('3:30'));
  });

  it('filters by session title and by folder name', async () => {
    await mountView();
    const filter = screen.getByLabelText('Filter sessions and folders');
    await fireEvent.input(filter, { target: { value: 'login' } });
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['past']);
    await fireEvent.input(filter, { target: { value: 'beta' } });
    expect(screen.getAllByTestId('session-row').map((r) => r.dataset.sessionId)).toEqual(['other']);
    await fireEvent.input(filter, { target: { value: 'no such thing' } });
    expect(screen.queryAllByTestId('session-row')).toEqual([]);
    expect(screen.getByText(/Nothing matches/)).toBeTruthy();
  });

  it('shows 5 sessions per project with a row that reveals more, and tucks old projects away', async () => {
    const sessions = [
      ...Array.from({ length: 8 }, (_, i) => summary({ id: `a${i}`, title: `Task ${i}`, lastActivityMs: T0 - i * MIN })),
      summary({ id: 'ancient', projectDir: 'C:/work/attic', lastActivityMs: T0 - 90 * 86_400_000 }),
    ];
    await mountView({ sessions });
    expect(screen.getAllByTestId('session-row')).toHaveLength(5);
    expect(screen.getAllByTestId('project')).toHaveLength(1);

    await fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }));
    expect(screen.getAllByTestId('session-row')).toHaveLength(8);

    await fireEvent.click(screen.getByRole('button', { name: /Older projects/ }));
    expect(screen.getAllByTestId('project')).toHaveLength(2);
  });

  it('collapses a project from the keyboard-reachable toggle and remembers it', async () => {
    const { config } = await mountView();
    const toggle = screen.getByRole('button', { name: /^alpha/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(row('live')).toBeNull();
    await settle();
    expect((config.saved().ui.sessions as { collapsed: string[] }).collapsed).toEqual(['c:/work/alpha']);
  });

  it('shows a quiet error in the header when a scan fails, and keeps the rows', async () => {
    const { api, clock } = await mountView();
    api.scanImpl = async () => {
      throw 'disk unplugged';
    };
    clock.advance(3000);
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain("Can't read sessions");
    expect(status.title).toContain('disk unplugged');
    expect(screen.getAllByTestId('session-row')).toHaveLength(3);
  });

  it('labels every icon-only button', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    for (const button of Array.from(document.querySelectorAll('button.ui-icon-btn'))) {
      expect(button.getAttribute('aria-label'), button.outerHTML).toBeTruthy();
      expect(button.getAttribute('title'), button.outerHTML).toBeTruthy();
    }
  });
});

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

    await fireEvent.click(within(transcript).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({
      program: 'claude',
      args: ['--resume', 'past'],
      cwd: 'C:/work/alpha',
      sessionId: 'past',
      profileId: 'claude',
    });

    await waitFor(() => expect(screen.queryByTestId('transcript')).toBeNull());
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
    await fireEvent.click(within(await screen.findByTestId('transcript')).getByRole('button', { name: 'Resume' }));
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

describe('Sessions view: starting and ending', () => {
  it('starts a new session in a chosen folder with the default profile and shows a provisional row', async () => {
    const { api } = await mountView();
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'New session' });
    const folder = within(dialog).getByLabelText('Folder') as HTMLSelectElement;
    expect(Array.from(folder.options).map((o) => o.value)).toEqual(['C:/work/beta', 'C:/work/alpha']);
    expect((within(dialog).getByLabelText('Start with') as HTMLSelectElement).value).toBe('claude');

    await fireEvent.change(folder, { target: { value: 'C:/work/alpha' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));

    const [req] = api.callsTo('ptySpawn')[0] as [Record<string, unknown>];
    expect(req).toMatchObject({ cwd: 'C:/work/alpha', program: 'claude', args: ['--session-id', 'new-1'], sessionId: 'new-1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Not in any scan yet: the row comes from the terminal.
    expect(row('new-1')).not.toBeNull();
    expect(row('new-1').dataset.status).toBe('waiting');
    expect(rowButton('new-1').title).toContain('Started');
    expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:new-1']);
  });

  it('can browse for a folder, and starts a plain terminal without a session id', async () => {
    const { api } = await mountView();
    api.pickImpl = async () => 'D:\\scratch\\new thing';
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Browse…' }));
    await waitFor(() => expect((within(dialog).getByLabelText('Folder') as HTMLSelectElement).value).toBe('D:/scratch/new thing'));
    await fireEvent.change(within(dialog).getByLabelText('Start with'), { target: { value: 'shell' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));

    expect(api.callsTo('ptySpawn')[0][0]).toMatchObject({ cwd: 'D:/scratch/new thing', program: '', sessionId: null });
    const terminalRow = await screen.findByTestId('terminal-row');
    expect(terminalRow.textContent).toContain('Terminal');
    expect(terminalRow.querySelector('.ui-dot, .ui-fuse')).toBeNull();
  });

  it('asks before resuming in a folder on another machine, naming it, and asks once per host', async () => {
    const { api } = await mountView({
      sessions: [
        summary({ id: 'remote', title: 'Remote one', projectDir: '//files/team\u202e/<b>app</b>' }),
        summary({ id: 'remote-2', title: 'Remote two', projectDir: '//files/other' }),
      ],
    });
    await fireEvent.click(rowButton('remote'));
    const resume = () => within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' });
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

  it('starts one session however often the New session form is submitted', async () => {
    const { api } = await mountView();
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const form = screen.getByTestId('new-session-form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    // Closed while it is starting, and opened and submitted again.
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.submit(screen.getByTestId('new-session-form'));
    gate.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toHaveLength(1);
  });
  it('keeps the dialog open with the reason when the session cannot start', async () => {
    const { api } = await mountView();
    api.spawnImpl = async () => {
      throw 'claude was not found on PATH';
    };
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start' }));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toContain('claude was not found on PATH');
  });

  it('adds a folder as a pinned project', async () => {
    const { api } = await mountView();
    api.pickImpl = async () => 'C:/work/gamma';
    await fireEvent.click(screen.getAllByRole('button', { name: 'Add folder' })[0]);
    await waitFor(() => expect(screen.getAllByTestId('project')[0].dataset.projectKey).toBe('c:/work/gamma'));
    expect(within(screen.getAllByTestId('project')[0]).getByText('No sessions here yet.')).toBeTruthy();
  });

  it('ends a session only after a confirmation that names it', async () => {
    const { api } = await mountView();
    await fireEvent.click(rowButton('live'));
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'End session' }));

    const dialog = screen.getByRole('dialog', { name: 'End this session?' });
    expect(dialog.textContent).toContain('Add rate limiting');
    expect(api.callsTo('ptyKill')).toEqual([]);

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.callsTo('ptyKill')).toEqual([]);

    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'End session' }));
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

describe('Sessions view: the inspector', () => {
  it('shows status with its reason, the cache block and the session details', async () => {
    await mountView();
    await fireEvent.click(rowButton('live'));
    const inspector = within(screen.getByTestId('inspector'));

    expect(inspector.getByTestId('inspector-status').textContent).toMatch(/Waiting on you\s*Your turn/);
    const cache = inspector.getByTestId('inspector-cache');
    expect(cache.textContent).toContain('42m');
    expect(cache.querySelector('[data-heat-text]')?.getAttribute('data-heat-text')).toBe('hot');
    expect(cache.querySelector('.ui-fuse')?.getAttribute('data-heat')).toBe('hot');
    expect(inspector.getByText('estimate')).toBeTruthy();

    const text = screen.getByTestId('inspector').textContent ?? '';
    for (const expected of ['1 hour', '18 min ago', '80k', '50k', 'claude-test', '$1.25', 'main', 'C:/work/alpha', 'default', 'live']) {
      expect(text, expected).toContain(expected);
    }
    expect(text).toContain("cd -- 'C:/work/alpha' && 'claude' '--resume' 'live'");
  });

  it('offers Resume for a past session and pins its folder', async () => {
    const { api, config } = await mountView();
    await fireEvent.click(rowButton('past'));
    const inspector = within(screen.getByTestId('inspector'));
    expect(inspector.getByText('Cold')).toBeTruthy();

    await fireEvent.click(inspector.getByRole('button', { name: 'Pin folder' }));
    await settle();
    expect(config.saved().workspaces).toEqual([{ path: 'C:/work/alpha', name: null, pinned: true, hidden: false }]);
    expect(inspector.getByRole('button', { name: 'Unpin folder' })).toBeTruthy();

    await fireEvent.click(inspector.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.callsTo('ptySpawn')).toHaveLength(1));
  });

  it('collapses, and remembers that', async () => {
    const { config } = await mountView();
    await fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByTestId('inspector')).toBeNull();
    await settle();
    expect((config.saved().ui.sessions as { inspectorOpen: boolean }).inspectorOpen).toBe(false);
    await fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByTestId('inspector')).toBeTruthy();
  });
});

describe('Sessions view: the status bar', () => {
  it('reports working, waiting and the soonest cache among sessions hosted here', async () => {
    await mountView();
    const items = () => statusBar.items.filter((i) => i.key.startsWith('sessions:'));
    await waitFor(() => expect(items()).toHaveLength(3));
    expect(items().map((i) => [i.id, i.text, i.tone])).toEqual([
      ['working', '1 working', 'working'],
      ['waiting', '1 waiting on you', 'waiting'],
      ['cache', 'Cache: Add rate limiting 42m', undefined],
    ]);

    // Clicking "waiting on you" opens the first such session.
    items()[1].onclick?.();
    await waitFor(() => expect(tabs().map((t) => t.dataset.tabKey)).toEqual(['s:live']));
  });

  it('leaves out what would be zero', async () => {
    await mountView({ sessions: [summary({ id: 'idle' })], ptys: [] });
    await settle();
    expect(statusBar.items.filter((i) => i.key.startsWith('sessions:'))).toEqual([]);
  });
});

/** Terminals that take the keyboard like the real one: through a textarea of their own. */
function typingTerminals(): ReturnType<typeof fakeTerminals> {
  const made: FakeTerminal[] = [];
  class Typing extends FakeTerminal {
    textarea = document.createElement('textarea');
    open(container: HTMLElement) {
      super.open(container);
      container.append(this.textarea);
    }
    focus() {
      super.focus();
      this.textarea.focus();
    }
  }
  return {
    made,
    factory: async (_theme, hooks, size) => {
      const term = new Typing();
      term.hooks = hooks;
      term.initialSize = size;
      made.push(term);
      return term;
    },
  };
}

describe('Sessions view: where the keyboard goes', () => {
  const slow = (api: ReturnType<typeof fakeApi>) => {
    const gate = deferred<void>();
    const spawn = api.spawnImpl;
    api.spawnImpl = async (req) => {
      await gate.promise;
      return spawn(req);
    };
    return gate;
  };
  const focusedPane = () => document.activeElement?.closest<HTMLElement>('[data-testid="terminal-pane"]')?.dataset.ptyId ?? null;

  it('stays in a dialog when a resume finishes, and goes to the terminal once the dialog is closed', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    gate.resolve();
    await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
    await settle();
    expect(dialog.contains(document.activeElement)).toBe(true);

    await fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(focusedPane()).toBe('new-1'));
  });

  it('stays with the session being typed into', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    gate.resolve();
    await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
    await waitFor(() => expect(terminals.made).toHaveLength(2));
    await settle();
    expect(focusedPane()).toBe('p-live');
  });

  /** Types into the terminal that has the keyboard, as the browser would. */
  const typeKey = async (terminals: ReturnType<typeof fakeTerminals>, key: string) => {
    const el = document.activeElement!;
    await fireEvent.keyDown(el, { key });
    terminals.made.find((t) => (t as unknown as { textarea: Element }).textarea === el)?.type(key);
  };
  const resumeFromMenu = async (id: string) => {
    await fireEvent.contextMenu(tabs().find((t) => t.dataset.tabKey === `s:${id}`)!);
    await fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Resume' }));
  };

  it('stays with the session in front when that is typed into, or just gone into, before a resume finishes', async () => {
    for (const type of [true, false]) {
      const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
      await fireEvent.click(rowButton('past'));
      await fireEvent.click(rowButton('live'));
      await waitFor(() => expect(focusedPane()).toBe('p-live'));
      const gate = slow(api);
      within(tabs()[0]).getByRole('tab').focus(); // as the right click does
      await resumeFromMenu('past');
      await settle();
      (terminals.made[0] as unknown as { textarea: HTMLElement }).textarea.focus();
      if (type) await typeKey(terminals, 'a');
      gate.resolve();
      await waitFor(() => expect(within(row('past')).getByTestId('live-mark')).toBeTruthy());
      await waitFor(() => expect(terminals.made).toHaveLength(2));
      await settle();
      expect(focusedPane()).toBe('p-live');
      await typeKey(terminals, 'Enter');
      expect(api.callsTo('ptyWrite')).toEqual([...(type ? [['p-live', 'a']] : []), ['p-live', 'Enter']]);
      cleanup();
    }
  });

  it('and when typing goes on there after leaving the New session dialog early', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const gate = slow(api);
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await fireEvent.submit(screen.getByTestId('new-session-form'));
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await typeKey(terminals, 'a');
    gate.resolve();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    await settle();
    await typeKey(terminals, 'Enter');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'a'], ['p-live', 'Enter']]);
  });

  it('and when the keyboard never left it, once a key is pressed there', async () => {
    const { api, terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const gate = slow(api);
    await resumeFromMenu('past');
    await settle();
    await typeKey(terminals, 'a');
    gate.resolve();
    await waitFor(() => expect(terminals.made).toHaveLength(2));
    await settle();
    await typeKey(terminals, 'Enter');
    expect(api.callsTo('ptyWrite')).toEqual([['p-live', 'a'], ['p-live', 'Enter']]);
  });

  it('goes to what was started when only a menu or a question gave the keyboard back to a terminal', async () => {
    const sessions = [...world().sessions, summary({ id: 'remote', title: 'Remote one', projectDir: '//files/team' })];
    const { api } = await mountView({ ...world(), sessions, terminals: typingTerminals() });
    await fireEvent.click(rowButton('remote'));
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    let gate = slow(api);
    await resumeFromMenu('past');
    await settle();
    expect(focusedPane()).toBe('p-live');
    gate.resolve();
    await waitFor(() => expect(focusedPane()).toBe('new-1'));

    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    gate = slow(api);
    await resumeFromMenu('remote');
    await fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Connect' }));
    await settle();
    gate.resolve();
    await waitFor(() => expect(focusedPane()).toBe('new-2'));
  });

  it('stays in the filter, and goes to the terminal when a session is chosen', async () => {
    const { api } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    const gate = slow(api);
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
    const filter = screen.getByLabelText('Filter sessions and folders');
    filter.focus();
    gate.resolve();
    await waitFor(() => expect(pane('new-1')?.dataset.visible).toBe('true'));
    await settle();
    expect(document.activeElement).toBe(filter);
    rowButton('live').focus();
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
  });

  const chord = (key: string, code = key) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key, code, ctrlKey: true, shiftKey: true });

  it('leaves a terminal with Ctrl+Shift+L, to the tabs, and Enter goes back in', async () => {
    const { terminals } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('live'));
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    const seen: string[] = [];
    (terminals.made[0] as unknown as { textarea: HTMLElement }).textarea.addEventListener('keydown', (e) => seen.push(e.key));
    await chord('L', 'KeyL');
    const tab = within(tabs()[0]).getByRole('tab');
    expect(document.activeElement).toBe(tab);
    expect(seen).toEqual([]); // it never reached the terminal
    await fireEvent.click(tab);
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    // Other keys are the terminal's.
    await fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await fireEvent.keyDown(document.activeElement!, { key: 'l', code: 'KeyL', ctrlKey: true });
    expect(seen).toEqual(['Tab', 'l']);
  });

  it('switches sessions with Ctrl+Shift+PageDown and Ctrl+Shift+PageUp, round and round', async () => {
    await mountView({ ...world(), terminals: typingTerminals() });
    for (const id of ['past', 'other', 'live']) await fireEvent.click(rowButton(id));
    const selected = () => tabs().findIndex((t) => within(t).getByRole('tab').getAttribute('aria-selected') === 'true');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('PageDown');
    await waitFor(() => expect(selected()).toBe(0));
    // Nothing to type into there: the keyboard is on its tab, not lost with the hidden terminal.
    await waitFor(() => expect(document.activeElement).toBe(within(tabs()[0]).getByRole('tab')));
    await chord('PageUp');
    await waitFor(() => expect(focusedPane()).toBe('p-live'));
    await chord('PageUp');
    await waitFor(() => expect(selected()).toBe(1));
  });

  it('leaves those keys alone while another view is in front or a dialog is open, and names them', async () => {
    const { view } = await mountView({ ...world(), terminals: typingTerminals() });
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('live'));
    const tab = within(tabs()[1]).getByRole('tab');
    for (const name of ['Ctrl+Shift+L', 'Ctrl+Shift+PageDown', 'Ctrl+Shift+PageUp']) expect(tab.title).toContain(name);
    await fireEvent.click(screen.getAllByRole('button', { name: 'New session' })[0]);
    await chord('PageDown');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await view.rerender({ active: false });
    await chord('PageDown');
    expect(tab.getAttribute('aria-selected')).toBe('true');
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
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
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
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
    let dialog = await screen.findByRole('dialog', { name: 'Already running in another window' });
    expect(dialog.textContent).toContain('Fix the login bug');
    expect((document.activeElement as HTMLElement).textContent).toContain('Cancel');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.callsTo('ptySpawn')).toEqual([]);

    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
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
    await fireEvent.click(within(screen.getByTestId('inspector')).getByRole('button', { name: 'Resume' }));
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
    await fireEvent.click(rowButton('past'));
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
    await fireEvent.click(rowButton('past'));
    await fireEvent.click(rowButton('other'));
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
    const view = render(Transcript, { props: { store, summary: summary({ id: 'past' }), onresume: () => {} } });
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
