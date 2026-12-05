// What the Sessions view's tests share: a small world, the view mounted over fakes, and ways to find
// what is on screen. Test support only; nothing in the app imports this file.

import { afterEach, beforeEach, expect } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import Sessions from '../Sessions.svelte';
import { renderMarkdown } from '../../lib/sessions/markdown';
import { setMarkdownRenderer } from '../../lib/sessions/markdown-renderer';
import { FakeClock, fakeApi, fakeTerminals, FakeTerminal, memoryConfig, ptyInfo, settle, summary, T0 } from '../../lib/sessions/testkit';
import type { SessionView } from '../../lib/sessions/store.svelte';
import type { AppConfig, Handoff, LiveSession, PtyInfo, SessionSummary } from '../../lib/sessions/types';
import { workbench } from '../../lib/shell/workbench.svelte';

/** Call once per test file. */
export function setupSessionsTests(): void {
  beforeEach(() => {
    sessionStorage.clear();
    workbench.reset();
    // There are no workers here, so Markdown is rendered in place, at once.
    setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) });
  });
  afterEach(() => {
    cleanup();
    setMarkdownRenderer(null);
  });
}

export const MIN = 60_000;
export const hourCache = (touchedAgoMs: number) => ({ lastTouchMs: T0 - touchedAgoMs, ttlSeconds: 3600, cachedTokens: 80_000 });

/** A small world: one session running here, one past session, one busy in another window. */
export function world() {
  return {
    sessions: [
      summary({ id: 'live', title: 'Add rate limiting', projectDir: 'C:/work/alpha', lastEntry: 'assistant_text', lastActivityMs: T0 - 18 * MIN, cache: hourCache(18 * MIN) }),
      summary({ id: 'past', title: 'Fix the login bug', projectDir: 'C:/work/alpha', lastActivityMs: T0 - 5 * 3_600_000, cache: hourCache(5 * 3_600_000) }),
      summary({ id: 'other', title: 'Port the importer', projectDir: 'C:/work/beta', lastEntry: 'tool_use', lastActivityMs: T0 - 4000, fileMtimeMs: T0 - 4000, cache: { lastTouchMs: T0 - 60_000, ttlSeconds: 300, cachedTokens: 20_000 } }),
    ],
    ptys: [ptyInfo({ ptyId: 'p-live', sessionId: 'live', cwd: 'C:/work/alpha', title: 'Add rate limiting', startedAtMs: T0 - 30 * MIN })],
  };
}

/** As an operator has it who prefers the most recent to the next in order. */
export const CYCLING: Partial<AppConfig> = {
  ui: {
    workbench: {
      keys: { recent: { chord: 'Ctrl+Tab' }, recentBack: { chord: 'Ctrl+Shift+Tab' }, nextTab: { chord: '' }, previousTab: { chord: '' } },
    },
  },
};

export async function mountView(
  init: {
    sessions?: SessionSummary[];
    ptys?: PtyInfo[];
    config?: Partial<AppConfig>;
    active?: boolean;
    /** What `pty_snapshot` holds for terminals that are already running. */
    snapshots?: Record<string, string>;
    live?: LiveSession[];
    terminals?: ReturnType<typeof fakeTerminals>;
    /** What was chosen to be shown of each session. Without it, all show their terminals while they run here. */
    views?: Record<string, SessionView>;
    /** Handoff briefs ready to resume, and their text by file. */
    handoffs?: Handoff[];
    briefs?: Record<string, string>;
  } = world(),
) {
  const clock = new FakeClock();
  const api = fakeApi({ sessions: init.sessions, ptys: init.ptys, now: () => clock.now() });
  Object.assign(api.snapshots, init.snapshots);
  api.live = init.live ?? [];
  api.handoffs = init.handoffs ?? [];
  Object.assign(api.briefs, init.briefs);
  const running = (init.ptys ?? []).map((p) => p.sessionId);
  // Only so many are kept, and those that run here are the ones it matters for.
  const ids = [...(init.sessions ?? []).map((s) => s.id).filter((id) => !running.includes(id)), ...running];
  const views = init.views ?? Object.fromEntries(ids.flatMap((id) => (id ? [[id, 'terminal']] : [])));
  const ui = init.config?.ui ?? {};
  const saved = (ui.sessions ?? {}) as { views?: object };
  const config = memoryConfig({ ...init.config, ui: { ...ui, sessions: { ...saved, views: { ...views, ...saved.views } } } });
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

export const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="session-row"][data-session-id="${id}"]`)!;
export const rowButton = (id: string) => row(id).querySelector('button')!;
export const tabs = () => screen.queryAllByTestId('tab');
export const pane = (ptyId: string) => document.querySelector<HTMLElement>(`[data-testid="terminal-pane"][data-pty-id="${ptyId}"]`);

/** Terminals that take the keyboard like the real one: through a textarea of their own. */
export function typingTerminals(): ReturnType<typeof fakeTerminals> {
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
    clearInput() {
      this.textarea.value = '';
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

/** The strip over the group in focus. */
export const strip = () =>
  within(document.querySelector<HTMLElement>('[data-testid="group"][data-focused="true"] [data-testid="context-strip"]')!);
export const focusedPane = () =>
  document.activeElement?.closest<HTMLElement>('[data-testid="terminal-pane"]')?.dataset.ptyId ?? null;

/** Opens a session from the explorer in a tab that stays, as a double click does. */
export async function openKept(id: string): Promise<void> {
  await fireEvent.click(rowButton(id));
  await fireEvent.dblClick(rowButton(id));
}

/** A key pressed wherever the focus is. */
export const chord = (key: string, code = key, mods: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = { ctrlKey: true, shiftKey: true }) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key, code, ...mods });
