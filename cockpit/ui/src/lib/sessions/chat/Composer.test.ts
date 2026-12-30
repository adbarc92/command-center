import { invoke } from '@tauri-apps/api/core';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel } from '../chat.svelte';
import type { ChatEvent, ChatSnapshot } from '../chat-types';
import { deferred, fakeApi, settle } from '../testkit';
import Composer from './Composer.svelte';

const CH = 'ch-1';
const CWD = 'C:/work/a';
const COMMANDS = [
  { name: 'handoff', description: 'Write a handoff', argumentHint: '' },
  { name: 'clear', description: 'Start a new session', argumentHint: '', builtin: true },
  { name: 'model', description: 'Set the model', argumentHint: '', builtin: true },
  { name: 'config', description: 'Set a setting', argumentHint: '', builtin: true },
];
const MODELS = [
  { value: 'opus', displayName: 'Opus', description: 'Most capable' },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Everyday' },
];

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

async function world(snapshot: Partial<ChatSnapshot> = {}) {
  const api = fakeApi();
  api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [], ...snapshot });
  api.queryImpl = async () => {
    const method = api.callsTo('chatQuery').at(-1)![1];
    return method === 'supportedModels' ? MODELS : COMMANDS;
  };
  const chat = new ChatChannel(api, 'sess-1', CH);
  await chat.attach();
  api.calls.length = 0;
  let seq = 0;
  const play = async (event: ChatEvent) => {
    api.emitChat(CH, ++seq, event);
    await flush();
  };
  return { api, chat, play };
}

async function flush() {
  await settle();
  await tick();
}

interface Given {
  channel: ChatChannel | null;
  startMode: 'plan';
  steering: boolean;
  localBaseUrl: string;
  onspinoff: (goal: string) => void;
  onwrap: (focus: string) => void;
}

function mount(props: Partial<Given> = {}) {
  const sent: string[] = [];
  const onsend = vi.fn(async (text: string, _delivery?: string): Promise<void> => void sent.push(text));
  const view = render(Composer, { props: { channel: null, cwd: CWD, onsend, ...props } });
  return { ...view, sent, onsend };
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const type = async (value: string) => {
  await fireEvent.input(field(), { target: { value } });
  await flush();
};
/** True if the composer left the key to the page. */
const press = async (key: string, over: KeyboardEventInit = {}) => {
  const left = await fireEvent.keyDown(field(), { key, ...over });
  await flush();
  return left;
};
const menu = () => screen.queryByRole('listbox');
const options = () => [...(menu()?.querySelectorAll('[role="option"] .name') ?? [])].map((el) => el.textContent);
const option = (where: object = {}) => within(menu()!).getByRole('option', where);
const mode = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Permission mode' });

describe('Composer', () => {
  it('typing / with no channel starts nothing', async () => {
    const api = fakeApi();
    const { onsend, unmount } = mount();
    await type('/');
    expect(options()).toEqual(['/clear', '/compact']);
    expect(screen.getByText('Send a message first to load your commands')).toBeTruthy();
    unmount();

    localStorage.setItem(`vantage.slash.${CWD}`, JSON.stringify(COMMANDS));
    mount();
    await type('/');
    expect(options()).toEqual(['/model', '/clear', '/handoff', '/config']);
    expect(screen.queryByText('Send a message first to load your commands')).toBeNull();
    expect(onsend).not.toHaveBeenCalled();
    expect(api.callsTo('chatOpen')).toEqual([]);
  });

  it('a panel asked for with no channel says to send a message first', async () => {
    localStorage.setItem(`vantage.slash.${CWD}`, JSON.stringify(COMMANDS));
    const { onsend } = mount();
    await type('/model');
    await press('Enter');
    expect(screen.getByText('Send a message first to use /model.')).toBeTruthy();
    expect(onsend).not.toHaveBeenCalled();
  });

  it('loads the commands from the channel and keeps them for the folder', async () => {
    const { api, chat } = await world();
    mount({ channel: chat });
    await type('/');
    expect(options()).toEqual(['/model', '/clear', '/handoff', '/config']);
    expect(api.callsTo('chatQuery')[0]).toEqual([CH, 'supportedCommands', []]);
    expect(JSON.parse(localStorage.getItem(`vantage.slash.${CWD}`)!)).toEqual(COMMANDS);
  });

  it('Enter sends, Shift+Enter adds a line', async () => {
    const { sent } = mount();
    await type('hello');
    expect(await press('Enter', { shiftKey: true })).toBe(true);
    expect(sent).toEqual([]);
    expect(await press('Enter')).toBe(false);
    expect(sent).toEqual(['hello']);
    expect(field().value).toBe('');
    await type('  ');
    await press('Enter');
    expect(sent).toEqual(['hello']);
  });

  it('keeps the text of a message that could not be sent', async () => {
    const held = deferred<void>();
    const { onsend } = mount();
    onsend.mockImplementationOnce(() => held.promise);
    await type('first');
    await press('Enter');
    await type('second');
    await press('Enter');
    await type('/clear');
    await press('Enter');
    expect(field().value).toBe('/clear');
    expect(onsend).toHaveBeenCalledTimes(1);
    await type('second');
    held.reject('claude was not found');
    await flush();
    expect(field().value).toBe('first\n\nsecond');
    expect(screen.getByText('Not sent: claude was not found')).toBeTruthy();
  });

  it('the menu runs, completes and refuses', async () => {
    const { chat } = await world();
    const { sent } = mount({ channel: chat });
    await type('/cle');
    await press('Enter');
    expect(sent).toEqual(['/clear']);

    await type('/hand');
    await press('Enter');
    expect(field().value).toBe('/handoff ');
    expect(options()).toEqual([]);
    await press('Enter');
    expect(sent).toEqual(['/clear', '/handoff']);

    await type('/conf');
    expect(option().textContent).toContain('not in chat yet');
    await press('Enter');
    await type('/config theme=dark');
    await press('Enter');
    expect(sent).toHaveLength(2);
    expect(field().value).toBe('/config theme=dark');
    expect(screen.getByText('/config is not in chat yet.')).toBeTruthy();
  });

  it('each app command, or its alias, goes to its own dialog with what follows it', async () => {
    const [onspinoff, onwrap] = [vi.fn(), vi.fn()];
    const { sent } = mount({ onspinoff, onwrap });
    const run = async (value: string) => {
      await type(value);
      await press('Enter');
      expect(field().value).toBe('');
    };
    await run('/wrap Ship the login fix');
    await run('/roll  tidy up ');
    // From the menu, with nothing after it.
    await run('/wra');
    expect(onwrap.mock.calls).toEqual([['Ship the login fix'], ['tidy up'], ['']]);
    expect(onspinoff).not.toHaveBeenCalled();

    await run('/spinoff Fix the race');
    await run('/spawn another');
    await run('/spin');
    expect(onspinoff.mock.calls).toEqual([['Fix the race'], ['another'], ['']]);
    expect(onwrap).toHaveBeenCalledTimes(3);
    expect(sent).toEqual([]);
  });

  it('the menu has only the app commands that something handles', async () => {
    const { sent, unmount } = mount({ onspinoff: vi.fn() });
    await type('/');
    expect(options()).toEqual(['/spinoff', '/clear', '/compact']);
    await type('/wrap it');
    await press('Enter');
    expect(sent).toEqual(['/wrap it']);
    unmount();

    mount({ onwrap: vi.fn() });
    await type('/');
    expect(options()).toEqual(['/wrap', '/clear', '/compact']);
  });

  it('arrows move through the menu, and Escape closes it before it interrupts', async () => {
    const { api, chat } = await world({ status: 'running' });
    mount({ channel: chat });
    await type('/');
    await press('ArrowDown');
    expect(option({ selected: true }).textContent).toContain('/clear');
    await press('Escape');
    expect(options()).toEqual([]);
    expect(api.callsTo('chatInterrupt')).toEqual([]);
    await press('Escape');
    expect(api.callsTo('chatInterrupt')).toEqual([[CH]]);
  });

  it('Esc while running interrupts and keeps the text', async () => {
    const { api, chat, play } = await world({ status: 'running' });
    mount({ channel: chat });
    await type('half a thought');
    expect(await press('Escape')).toBe(false);
    expect(api.callsTo('chatInterrupt')).toEqual([[CH]]);
    expect(field().value).toBe('half a thought');
    await play({ type: 'status', status: 'idle', mode: 'auto' });
    expect(await press('Escape')).toBe(true);
    expect(api.callsTo('chatInterrupt')).toHaveLength(1);
  });

  it('requeued texts return to the composer', async () => {
    const { chat } = await world();
    mount({ channel: chat });
    await type('still writing');
    chat.requeued.push('one', 'two');
    await flush();
    expect(field().value).toBe('one\n\ntwo\n\nstill writing');
    expect(chat.requeued).toEqual([]);
  });

  it('the composer keeps its text when the channel closes for idle', async () => {
    const { chat, play } = await world();
    const { rerender } = mount({ channel: chat });
    await type('unsent');
    await play({ type: 'closed', reason: 'idle' });
    await rerender({ channel: null });
    await flush();
    expect(field().value).toBe('unsent');
  });

  it('while running it says when the message will be read', async () => {
    const { chat, play } = await world();
    mount({ channel: chat, steering: false });
    const line = 'Claude will read this after its current step';
    expect(screen.queryByText(line)).toBeNull();
    await play({ type: 'status', status: 'running', mode: 'auto' });
    expect(screen.getByText(line)).toBeTruthy();
    expect(field().disabled).toBe(false);
    await play({ type: 'status', status: 'idle', mode: 'auto' });
    expect(screen.queryByText(line)).toBeNull();
  });

  it('with steering off, Ctrl+Enter does nothing and there is no Queue', async () => {
    const { chat, play } = await world();
    const { onsend } = mount({ channel: chat, steering: false });
    await play({ type: 'status', status: 'running', mode: 'auto' });
    await type('later');
    await fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(onsend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('queue')).toBeNull();
  });

  it('while running, Enter steers and Ctrl+Enter or Queue queues; idle, Ctrl+Enter just sends', async () => {
    const { chat, play } = await world();
    const { onsend } = mount({ channel: chat });
    expect(screen.queryByTestId('queue')).toBeNull();
    await type('idle chord');
    await fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(onsend.mock.calls.at(-1)).toEqual(['idle chord']);

    await play({ type: 'status', status: 'running', mode: 'auto' });
    expect(screen.getByText(/Enter: Claude reads it after its current step · Ctrl\+Enter: after this turn · Esc: stop/)).toBeTruthy();
    await type('steer me');
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(onsend.mock.calls.at(-1)).toEqual(['steer me']);
    await type('queue me');
    await fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(onsend.mock.calls.at(-1)).toEqual(['queue me', 'queue']);
    await type('queue by button');
    await fireEvent.click(screen.getByTestId('queue'));
    await flush();
    expect(onsend.mock.calls.at(-1)).toEqual(['queue by button', 'queue']);
  });

  it('/model panel lists supportedModels and calls setModel', async () => {
    const { api, chat } = await world();
    const { sent } = mount({ channel: chat });
    await type('/model');
    await press('Enter');
    expect(field().value).toBe('');
    expect(api.callsTo('chatQuery').at(-1)).toEqual([CH, 'supportedModels', []]);
    await fireEvent.click(screen.getByRole('button', { name: /Sonnet/ }));
    await flush();
    expect(api.callsTo('chatSetModel')).toEqual([[CH, 'sonnet']]);
    expect(screen.queryByRole('button', { name: /Sonnet/ })).toBeNull();
    expect(sent).toEqual([]);
  });

  it('/model on a local profile lists what its server serves, not supportedModels', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockResolvedValue([{ value: 'qwen/qwen3-coder', displayName: 'qwen/qwen3-coder' }]);
    const { api, chat } = await world();
    mount({ channel: chat, localBaseUrl: 'http://localhost:1234' });
    await type('/model');
    await press('Enter');
    expect(invoke).toHaveBeenCalledWith('local_endpoint_models', { baseUrl: 'http://localhost:1234' });
    expect(api.callsTo('chatQuery').map(([, method]) => method)).not.toContain('supportedModels');
    expect(screen.queryByRole('button', { name: /Sonnet/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /qwen3-coder/ }));
    await flush();
    expect(api.callsTo('chatSetModel')).toEqual([[CH, 'qwen/qwen3-coder']]);

    vi.mocked(invoke).mockRejectedValue('The local server could not be reached.');
    await type('/model');
    await press('Enter');
    expect(screen.getByRole('alert').textContent).toBe('The local server could not be reached.');
  });

  it('while an ACP agent runs, it says the message waits for the end of the turn', async () => {
    const { chat } = await world({ status: 'running', adapter: 'acp' });
    mount({ channel: chat });
    expect(screen.getByText('Claude will read this after this turn · Esc: stop')).toBeTruthy();
    expect(screen.queryByText(/after its current step/)).toBeNull();
  });

  it('the context, MCP and agents panels show what the channel answers', async () => {
    const { api, chat } = await world();
    const answers: Record<string, unknown> = {
      supportedCommands: [],
      getContextUsage: {
        totalTokens: 36054,
        maxTokens: 400000,
        categories: [
          { name: 'Messages', tokens: 1200, kind: 'used' },
          { name: 'Deferred tools', tokens: 9, kind: 'deferred' },
        ],
      },
      mcpServerStatus: [
        { name: 'figma', status: 'connected' },
        { name: 'broken', status: 'disabled' },
      ],
      supportedAgents: [{ name: 'Explore', description: 'Searches' }],
    };
    api.queryImpl = async () => answers[api.callsTo('chatQuery').at(-1)![1] as string] ?? null;
    mount({ channel: chat });
    const open = async (name: string) => {
      await type(name);
      await press('Enter');
    };

    // With none of its own listed, a panel is still reached by name.
    await open('/context');
    const panel = () => screen.getByTestId('slash-panel').textContent!;
    expect(panel()).toContain('36,054 of 400,000');
    expect(panel()).toContain('Messages');
    expect(panel()).not.toContain('Deferred tools');

    await open('/mcp');
    expect(panel()).toContain('figma');
    await fireEvent.click(screen.getByRole('button', { name: 'Reconnect figma' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Turn off figma' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Turn on broken' }));
    await flush();
    const asked = api.callsTo('chatQuery').map(([, method, args]) => [method, args]);
    expect(asked).toContainEqual(['reconnectMcpServer', ['figma']]);
    expect(asked).toContainEqual(['toggleMcpServer', ['figma', false]]);
    expect(asked).toContainEqual(['toggleMcpServer', ['broken', true]]);

    await open('/agents');
    expect(panel()).toContain('Explore');
    expect(await press('Escape')).toBe(false);
    expect(screen.queryByTestId('slash-panel')).toBeNull();
  });

  it('mode chip shows the mode the channel reports and calls setMode', async () => {
    const { api, chat, play } = await world({ mode: 'acceptEdits' });
    const { rerender } = mount({ channel: chat, startMode: 'plan' });
    expect(mode().value).toBe('acceptEdits');
    await fireEvent.change(mode(), { target: { value: 'default' } });
    expect(api.callsTo('chatSetMode')).toEqual([[CH, 'default']]);
    await play({ type: 'status', status: 'idle', mode: 'default' });
    expect(mode().value).toBe('default');

    await rerender({ channel: null });
    expect(mode().value).toBe('plan');
    expect(mode().disabled).toBe(true);
  });

  it('with no channel and no setting the mode chip shows auto', () => {
    mount();
    expect(mode().value).toBe('auto');
  });

  it('shows a visible Stop button while busy that interrupts and keeps unsent text', async () => {
    const { rerender } = mount();
    expect(screen.queryByTestId('stop')).toBeNull();

    const { api, chat, play } = await world({ status: 'idle' });
    await rerender({ channel: chat });
    await flush();
    expect(screen.queryByTestId('stop')).toBeNull();

    await play({ type: 'status', status: 'running', mode: 'auto' });
    const stop = screen.getByTestId('stop');
    expect(stop.getAttribute('aria-label')).toBe('Stop');
    await type('still drafting');
    await fireEvent.click(stop);
    await flush();
    expect(api.callsTo('chatInterrupt')).toEqual([[CH]]);
    expect(field().value).toBe('still drafting');

    await play({ type: 'status', status: 'idle', mode: 'auto' });
    expect(screen.queryByTestId('stop')).toBeNull();
  });
});
