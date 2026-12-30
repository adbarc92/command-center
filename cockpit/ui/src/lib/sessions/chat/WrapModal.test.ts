import { invoke } from '@tauri-apps/api/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel } from '../chat.svelte';
import type { ChatEvent } from '../chat-types';
import { SessionsStore } from '../store.svelte';
import { agentSays, calls, operator, results } from '../talk-testkit';
import { deferred, FakeClock, fakeApi, memoryConfig, settle, summary } from '../testkit';
import ChatView from './ChatView.svelte';
import { sessionFriction, type SessionFriction, type WrapResult } from './wrap';
import WrapModal from './WrapModal.svelte';

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  invoke: vi.fn(),
}));

const CWD = 'C:/work/alpha';
const FRICTION: SessionFriction = {
  model: 'model-a',
  provider: 'provider-a',
  turns: 2,
  tool_calls: 5,
  tool_errors: 1,
  retries: 0,
  context_pct: 12.5,
};
const PLAN: WrapResult = {
  dryRun: true,
  graph: { marked: ['A1'], newlyUnblocked: ['B2'] },
  summary: '- **Focus:** Ship the login fix',
  archive: { file: 'docs/Status-2026-01-02.md', entries: 1, notes: false },
  handoff: null,
  writes: [
    { file: 'docs/STATUS.md', action: 'update', bytes: 512 },
    { file: 'docs/Status-2026-01-02.md', action: 'create', bytes: 90 },
  ],
  warnings: ['3 uncommitted changes are not part of the proof commit abc1234'],
};

beforeEach(() => {
  localStorage.clear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
    const dryRun = Boolean((args as { request?: { dry_run?: boolean } } | undefined)?.request?.dry_run);
    return { ...PLAN, dryRun };
  });
});
afterEach(cleanup);

async function flush() {
  await settle(6);
  await tick();
}

const at = (id: string) => screen.getByTestId<HTMLInputElement>(id);
const fill = (id: string, value: string) => fireEvent.input(at(id), { target: { value } });
const click = async (id: string) => {
  await fireEvent.click(at(id));
  await flush();
};
const requests = () =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === 'wrap_and_roll').map(([, args]) => (args as { request: unknown }).request);

function mount(props: Partial<{ cwd: string; focus: string; friction: SessionFriction | null }> = {}) {
  const onclose = vi.fn();
  render(WrapModal, { props: { cwd: CWD, friction: FRICTION, onclose, ...props } });
  return { onclose };
}

describe('the Wrap & Roll dialog', () => {
  it('previews with what is filled in, shows the plan, and drops it once something is edited', async () => {
    mount({ focus: 'Ship the login fix' });
    expect(at('wrap-focus').value).toBe('Ship the login fix');
    await fill('wrap-done-ids', ' A1, ,B2 ');
    await fill('wrap-pr', '#12');
    await click('wrap-preview');
    expect(requests()).toEqual([
      {
        cwd: CWD,
        focus: 'Ship the login fix',
        done: ['A1', 'B2'],
        pr: 12,
        pause_title: null,
        priority: null,
        next: null,
        dry_run: true,
        friction: FRICTION,
      },
    ]);
    const shown = at('wrap-result').textContent;
    expect(shown).toContain('nothing has been written');
    expect(shown).toContain('docs/STATUS.md');
    expect(shown).toContain('Marked done: A1');
    expect(shown).toContain('Newly unblocked: B2');
    expect(shown).toContain('1 log entry');
    expect(at('wrap-warning').textContent).toContain('3 uncommitted changes');
    expect(at('wrap-summary').textContent).toContain('Ship the login fix');

    await fill('wrap-focus', 'Something else');
    expect(screen.queryByTestId('wrap-result')).toBeNull();
  });

  it('wraps once, then only shows what was written', async () => {
    const held = deferred<WrapResult>();
    vi.mocked(invoke).mockReturnValue(held.promise);
    const { onclose } = mount();
    await click('wrap-submit');
    // While it runs it can neither be closed nor started again.
    await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onclose).not.toHaveBeenCalled();
    expect(at('wrap-submit').disabled).toBe(true);
    held.resolve({ ...PLAN, dryRun: false });
    await flush();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ focus: null, done: [], pr: null, dry_run: false, friction: FRICTION });
    expect(at('wrap-result').textContent).toContain('Session wrapped up');
    expect(screen.queryByTestId('wrap-submit')).toBeNull();
    await click('wrap-close');
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it('a pause needs a title, and sends it with its priority and next step', async () => {
    mount();
    await click('wrap-pause');
    expect(at('wrap-submit').disabled).toBe(true);
    await fill('wrap-pause-title', 'Finish the importer');
    await fireEvent.change(at('wrap-priority'), { target: { value: 'P1' } });
    await fill('wrap-next', 'Run the tests');
    await click('wrap-submit');
    expect(requests()[0]).toMatchObject({ pause_title: 'Finish the importer', priority: 'P1', next: 'Run the tests' });
  });

  it('refuses a pull request that is no number, and a session with no folder', async () => {
    mount();
    await fill('wrap-pr', 'twelve');
    expect(at('wrap-error').textContent).toContain('must be a number');
    expect(at('wrap-preview').disabled).toBe(true);
    cleanup();

    mount({ cwd: '' });
    expect(at('wrap-error').textContent).toContain('no folder');
    expect(at('wrap-submit').disabled).toBe(true);
    expect(requests()).toEqual([]);
  });

  it('says why it could not wrap, and can be tried again', async () => {
    vi.mocked(invoke)
      .mockRejectedValueOnce('repo is not a git repository')
      .mockResolvedValueOnce({ ...PLAN, dryRun: false });
    mount();
    await click('wrap-submit');
    expect(at('wrap-error').textContent).toBe('Could not wrap up: repo is not a git repository');
    await click('wrap-submit');
    expect(at('wrap-result').textContent).toContain('Session wrapped up');
  });

  it('rejects a contradictory dryRun mode from the script', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ...PLAN, dryRun: true });
    mount();
    await click('wrap-submit');
    expect(at('wrap-error').textContent).toContain('different mode');
    expect(screen.queryByTestId('wrap-result')).toBeNull();
  });

  it('shows an answer that has only some of the parts', async () => {
    vi.mocked(invoke).mockResolvedValue({ dryRun: true });
    mount();
    await click('wrap-preview');
    expect(at('wrap-result').textContent).toContain('Nothing to change.');
  });
});

describe('sessionFriction', () => {
  const about = { model: 'model-a', provider: 'provider-a', usage: null };

  it('counts turns, calls, errors and retries', () => {
    const entries = [
      operator('Build it'),
      calls({ id: 't1' }, { id: 't2', name: 'Read', tool: 'read' }),
      results({ id: 't1', isError: true }, 't2'),
      // Read did not fail, and Bash is tried again once.
      calls({ id: 't3', name: 'Read', tool: 'read' }, { id: 't4' }, { id: 't5' }),
      results('t3', 't4', { id: 't5', isError: true }),
      agentSays('It failed.'),
      // Another turn: its first call is no retry. The same message again is.
      operator('Go on'),
      calls({ id: 't6' }),
      operator('Go on'),
    ];
    expect(sessionFriction(entries, about)).toEqual({
      model: 'model-a',
      provider: 'provider-a',
      turns: 3,
      tool_calls: 6,
      tool_errors: 2,
      retries: 2,
      context_pct: null,
    });
  });

  it('clears a failed tool when a parallel call to the same tool succeeds', () => {
    const entries = [
      operator('Check two files'),
      calls({ id: 't1', name: 'Read', tool: 'read' }, { id: 't2', name: 'Read', tool: 'read' }),
      results({ id: 't1', isError: true }, 't2'),
      // t2 succeeded after t1 failed, so a later Read is not a retry.
      calls({ id: 't3', name: 'Read', tool: 'read' }),
      results('t3'),
    ];
    expect(sessionFriction(entries, about)).toMatchObject({
      tool_calls: 3,
      tool_errors: 1,
      retries: 0,
    });
  });

  it('gives how full the context is only when its size is known', () => {
    const pct = (contextUsed: number | null, contextMax: number | null) =>
      sessionFriction([], { ...about, usage: { model: null, contextUsed, contextMax } }).context_pct;
    expect(pct(42_932, 400_000)).toBe(10.7);
    expect(pct(42_932, null)).toBeNull();
    expect(pct(null, 400_000)).toBeNull();
  });
});

describe('wrapping from a chat', () => {
  async function chat() {
    const api = fakeApi({ sessions: [summary()] });
    api.transcripts['sess-1'] = [
      operator('Secret words'),
      calls({ id: 't1' }),
      results({ id: 't1', isError: true }),
      calls({ id: 't2' }),
      results('t2'),
    ];
    api.agents['sess-1'] = [];
    api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [] });
    api.queryImpl = async () => (api.callsTo('chatQuery').at(-1)![1] === 'getContextUsage' ? { maxTokens: 400_000 } : []);
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    await settle();
    const channel = new ChatChannel(api, 'sess-1', 'ch-1');
    await channel.attach();
    const view = render(ChatView, { props: { store, summary: store.byId.get('sess-1')!, channel } });
    await flush();
    let seq = 0;
    const play = async (event: ChatEvent) => {
      api.emitChat('ch-1', ++seq, event);
      await flush();
    };
    return { ...view, play };
  }

  it('the Wrap button opens the dialog with counts from the transcript and what is live', async () => {
    const { play } = await chat();
    const live = calls({ id: 't3' });
    await play({ type: 'message', entries: [{ ...live, key: live.uuid }], parentToolUseId: null, messageId: null });
    await play({ type: 'usage', model: 'model-b', contextUsed: 100_000, contextMax: 1_000_000 });
    await click('wrap-open');
    expect(at('wrap-focus').value).toBe('');
    // Opening it starts nothing.
    expect(requests()).toEqual([]);
    await click('wrap-preview');
    expect(requests()).toEqual([
      expect.objectContaining({
        cwd: CWD,
        dry_run: true,
        friction: {
          model: 'model-b',
          provider: 'claude-code',
          turns: 1,
          tool_calls: 3,
          tool_errors: 1,
          retries: 1,
          context_pct: 25,
        },
      }),
    ]);
    expect(JSON.stringify(requests())).not.toContain('Secret words');
  });

  it('/wrap opens it with the focus filled in, and a chat with no channel has its counts too', async () => {
    const { rerender } = await chat();
    await rerender({ channel: null });
    await flush();
    const field = screen.getByRole('textbox', { name: 'Message the agent' });
    await fireEvent.input(field, { target: { value: '/wrap Ship the login fix' } });
    await fireEvent.keyDown(field, { key: 'Enter' });
    await flush();
    expect(at('wrap-focus').value).toBe('Ship the login fix');
    await click('wrap-submit');
    expect(requests()[0]).toMatchObject({ focus: 'Ship the login fix', friction: { turns: 1, tool_calls: 2, context_pct: null } });
    await click('wrap-close');
    expect(screen.queryByTestId('wrap-done')).toBeNull();
  });
});
