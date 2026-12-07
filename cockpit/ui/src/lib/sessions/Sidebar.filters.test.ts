import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { ExternalSources } from '../external/store.svelte';
import Sidebar from './Sidebar.svelte';
import { SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, handoff, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import type { LiveSession, PtyInfo, SessionSummary } from './types';

afterEach(cleanup);

const MIN = 60_000;

async function mountSidebar(init: {
  sessions: SessionSummary[];
  ptys?: PtyInfo[];
  live?: LiveSession[];
  handoffs?: ReturnType<typeof handoff>[];
  archivedIds?: Record<string, number>;
}) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys ?? [], now: () => clock.now() });
  api.live = init.live ?? [];
  api.handoffs = init.handoffs ?? [];
  const config = memoryConfig(
    init.archivedIds ? { ui: { sessions: { archived: init.archivedIds } } } : {},
  );
  const store = new SessionsStore({ api, clock, config: config.store });
  await store.start();
  await settle();
  const external = new ExternalSources();
  const view = render(Sidebar, {
    props: {
      store,
      external,
      onnew: () => {},
      onaddfolder: () => {},
      onend: () => {},
      onresume: () => {},
      onhandoff: () => {},
      onpickup: () => {},
    },
  });
  await settle();
  return { ...view, api, clock, store };
}

const sessionIds = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')).map((el) => el.dataset.sessionId);

const statusGroup = () => screen.getByTestId('sidebar-status-filter');
const providerGroup = () => screen.queryByTestId('sidebar-provider-filter');

describe('Sidebar quick-filter pills', () => {
  it('filters live sections and hides folders/resume for Waiting and Running pills, keeping keyboard nav synced', async () => {
    const sessions = [
      summary({ id: 'w1', title: 'Waiting task', projectDir: 'C:/work/alpha', lastEntry: 'assistant_text', lastActivityMs: T0 - 5 * MIN }),
      summary({ id: 'r1', title: 'Running task', projectDir: 'C:/work/beta', lastEntry: 'tool_use', lastActivityMs: T0 - 2000, fileMtimeMs: T0 - 2000 }),
      summary({ id: 'p1', title: 'Past task', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 4 * 3_600_000 }),
    ];
    const ptys = [ptyInfo({ ptyId: 'p-w1', sessionId: 'w1', cwd: 'C:/work/alpha', startedAtMs: T0 - 20 * MIN })];
    const live = [
      liveSession({ sessionId: 'w1', ptyId: 'p-w1', status: 'waiting' }),
      liveSession({ sessionId: 'r1', ptyId: null, status: 'busy' }),
    ];

    await mountSidebar({ sessions, ptys, live, handoffs: [handoff()] });

    // Single provider -> provider filter pills stay hidden.
    expect(providerGroup()).toBeNull();

    const allBtn = within(statusGroup()).getByRole('button', { name: 'All' });
    const waitingBtn = within(statusGroup()).getByRole('button', { name: /Waiting/ });
    const runningBtn = within(statusGroup()).getByRole('button', { name: /Running/ });
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');
    expect(waitingBtn.textContent).toContain('1');
    expect(runningBtn.textContent).toContain('1');
    expect(sessionIds()).toEqual(['w1', 'r1', 'p1']);
    expect(screen.getByTestId('folders')).toBeTruthy();

    // Waiting pill: only waiting section, no running/folders/resume.
    await fireEvent.click(waitingBtn);
    expect(waitingBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sessionIds()).toEqual(['w1']);
    expect(screen.queryByTestId('folders')).toBeNull();
    expect(document.querySelector('[data-section="running"]')).toBeNull();
    expect(document.querySelector('[data-section="waiting"]')).not.toBeNull();

    // Arrow-key navigation only walks visible rows.
    const head = document.querySelector<HTMLElement>('[data-nav="sec:waiting"]')!;
    head.focus();
    await fireEvent.keyDown(head, { key: 'End' });
    await settle(1);
    expect((document.activeElement as HTMLElement).dataset.nav).toBe('s:w1');

    // Running pill: only running section, no waiting/folders.
    await fireEvent.click(runningBtn);
    expect(runningBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sessionIds()).toEqual(['r1']);
    expect(screen.queryByTestId('folders')).toBeNull();
    expect(document.querySelector('[data-section="waiting"]')).toBeNull();
    expect(document.querySelector('[data-section="running"]')).not.toBeNull();

    // Back to All restores everything.
    await fireEvent.click(allBtn);
    expect(sessionIds()).toEqual(['w1', 'r1', 'p1']);
    expect(screen.getByTestId('folders')).toBeTruthy();
  });

  it('shows provider pills when multiple providers exist, filters live/folders/archived, and resets if a provider disappears', async () => {
    const sessions = [
      summary({ id: 'c-wait', source: 'claude-code', title: 'Claude waiting', projectDir: 'C:/work/alpha', lastEntry: 'assistant_text', lastActivityMs: T0 - 5 * MIN }),
      summary({ id: 'c-past', source: 'claude-code', title: 'Claude past', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 4 * 3_600_000 }),
      summary({ id: 'c-arch', source: 'claude-code', title: 'Claude archived', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 5 * 3_600_000 }),
      summary({ id: 'ag-run', source: 'antigravity', title: 'Neon running', projectDir: 'C:/work/beta', lastEntry: 'tool_use', lastActivityMs: T0 - 2000, fileMtimeMs: T0 - 2000 }),
      summary({ id: 'ag-past', source: 'antigravity', title: 'Neon past', projectDir: 'C:/work/beta', lastActivityMs: T0 - 4 * 3_600_000 }),
      summary({ id: 'ag-arch', source: 'antigravity', title: 'Neon archived', projectDir: 'C:/work/beta', lastActivityMs: T0 - 5 * 3_600_000 }),
    ];
    const ptys = [ptyInfo({ ptyId: 'p-c', sessionId: 'c-wait', cwd: 'C:/work/alpha', startedAtMs: T0 - 20 * MIN })];
    const live = [
      liveSession({ sessionId: 'c-wait', ptyId: 'p-c', status: 'waiting' }),
      liveSession({ sessionId: 'ag-run', ptyId: null, status: 'busy' }),
    ];

    const { store } = await mountSidebar({
      sessions,
      ptys,
      live,
      archivedIds: { 'c-arch': T0, 'ag-arch': T0 },
    });

    const pGroup = providerGroup();
    expect(pGroup).not.toBeNull();
    const pAll = within(pGroup!).getByRole('button', { name: 'All' });
    const claudeBtn = within(pGroup!).getByRole('button', { name: 'Claude Code' });
    const agBtn = within(pGroup!).getByRole('button', { name: 'Antigravity (Neon)' });
    expect(pAll.getAttribute('aria-pressed')).toBe('true');

    // Filter to Antigravity (Neon): only Neon live, folder, and archived sessions remain.
    await fireEvent.click(agBtn);
    expect(agBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sessionIds()).toEqual(['ag-run', 'ag-past']);
    // Waiting count drops to 0 (no badge), Running stays 1.
    expect(within(statusGroup()).getByRole('button', { name: 'Waiting' }).textContent?.trim()).toBe('Waiting');
    expect(within(statusGroup()).getByRole('button', { name: /Running/ }).textContent).toContain('1');
    // Archived fold only shows Neon's archived session.
    await fireEvent.click(document.querySelector<HTMLElement>('[data-nav="archived"]')!);
    expect(
      Array.from(screen.getByTestId('archived').querySelectorAll<HTMLElement>('[data-session-id]')).map((el) => el.dataset.sessionId),
    ).toEqual(['ag-arch']);

    // Filter to Claude Code: only Claude sessions appear.
    await fireEvent.click(claudeBtn);
    expect(sessionIds()).toEqual(['c-wait', 'c-past', 'c-arch']);

    // Combine Claude Code + Waiting pill.
    await fireEvent.click(within(statusGroup()).getByRole('button', { name: /Waiting/ }));
    expect(sessionIds()).toEqual(['c-wait']);

    // Reset status filter, pick Antigravity, then drop Antigravity sessions -> resets to All.
    await fireEvent.click(within(statusGroup()).getByRole('button', { name: 'All' }));
    await fireEvent.click(agBtn);
    store.sessions = store.sessions.filter((s) => s.source === 'claude-code');
    await waitFor(() => expect(providerGroup()).toBeNull());
    expect(sessionIds()).toContain('c-wait');
    expect(sessionIds()).toContain('c-past');
  });
});
