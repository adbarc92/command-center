import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatChannel } from '../chat.svelte';
import type { ChatEvent, ChatSnapshot, KeyedEntry, PendingRequest } from '../chat-types';
import { SessionsStore } from '../store.svelte';
import { DIFF_MAX_LINES } from '../talk';
import { agentSays, calls, operator } from '../talk-testkit';
import { FakeClock, fakeApi, memoryConfig, settle, summary } from '../testkit';
import p10 from '../testing/chat-events/p10-failure-usage.json';
import type { TranscriptEntry } from '../types';
import ChatView from './ChatView.svelte';

const CH = 'ch-1';

beforeEach(() => localStorage.clear());
afterEach(cleanup);

async function flush() {
  await settle(6);
  await tick();
}

async function mount(entries: TranscriptEntry[], snapshot: Partial<ChatSnapshot> = {}) {
  const api = fakeApi({ sessions: [summary()] });
  api.transcripts['sess-1'] = entries;
  api.agents['sess-1'] = [];
  api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [], ...snapshot });
  api.queryImpl = async () => [];
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  await store.start();
  await settle();
  const channel = new ChatChannel(api, 'sess-1', CH);
  await channel.attach();
  const view = render(ChatView, { props: { store, summary: store.byId.get('sess-1')!, channel } });
  await flush();
  let seq = snapshot.seq ?? 0;
  const play = async (...events: ChatEvent[]) => {
    for (const event of events) api.emitChat(CH, ++seq, event);
    await flush();
  };
  return { ...view, api, store, channel, play };
}

const keyed = (entry: TranscriptEntry): KeyedEntry => ({ ...entry, key: entry.uuid });
const message = (entry: TranscriptEntry, parentToolUseId: string | null = null): ChatEvent => ({
  type: 'message',
  entries: [keyed(entry)],
  parentToolUseId,
  messageId: null,
});

const request: PendingRequest = {
  requestId: 'r1',
  kind: 'permission',
  toolUseId: 't1',
  toolName: 'Bash',
  input: { command: 'ping -n 16 127.0.0.1' },
};

const edit = () => {
  const entry = calls({ id: 'e1', name: 'Edit', tool: 'edit', target: 'C:/work/a/x.ts' });
  const block = entry.blocks[0] as { inputPreview: string };
  block.inputPreview = JSON.stringify({ file_path: 'C:/work/a/x.ts', old_string: 'same\nconst a = 1;', new_string: 'same\nconst a = 2;' });
  return entry;
};

describe('the chat view', () => {
  it('edits are folded and their diff opens on demand', async () => {
    const { api } = await mount([operator('Change it'), edit()]);
    expect(screen.queryByTestId('diff')).toBeNull();
    expect(document.body.textContent).not.toContain('const a = 2;');
    await fireEvent.click(within(screen.getByTestId('fold')).getAllByRole('button')[0]);
    const diff = screen.getByTestId('diff');
    expect([...diff.querySelectorAll('[data-sign]')].map((el) => [el.getAttribute('data-sign'), el.textContent])).toEqual([
      [' ', '  same'],
      ['-', '- const a = 1;'],
      ['+', '+ const a = 2;'],
    ]);
    await fireEvent.click(screen.getByRole('link', { name: 'Open' }));
    await flush();
    expect(api.callsTo('openInEditor')[0][0]).toBe('C:/work/a/x.ts');
  });

  it('a diff whose input was cut short shows what there is and says so', async () => {
    const entry = edit();
    (entry.blocks[0] as { inputPreview: string }).inputPreview = '{"file_path":"x","new_string":"one\\ntwo\\…';
    await mount([operator('Change it'), entry]);
    await fireEvent.click(within(screen.getByTestId('fold')).getAllByRole('button')[0]);
    expect(screen.getByTestId('diff').textContent).toContain('+ two');
    expect(screen.getByTestId('diff-cut').textContent!.trim()).toBe('Only the beginning of this change is shown. Open shows the file as it is now.');
  });

  it('a long edit is drawn whole up to its bound of lines, and says when it goes past it', async () => {
    const entry = edit();
    const block = entry.blocks[0] as { inputPreview: string };
    // Far past the 2000 characters it used to be cut at, and within the lines drawn.
    const lines = (n: number, text: string) => Array.from({ length: n }, (_, i) => `${text} ${i};`).join('\n');
    block.inputPreview = JSON.stringify({ file_path: 'C:/work/a/x.ts', old_string: lines(300, 'const a ='), new_string: lines(300, 'const b =') });
    await mount([operator('Change it'), entry]);
    await fireEvent.click(within(screen.getByTestId('fold')).getAllByRole('button')[0]);
    const signs = () => [...screen.getByTestId('diff').querySelectorAll('[data-sign]')];
    expect(signs()).toHaveLength(600);
    expect(signs().at(-1)!.textContent).toBe('+ const b = 299;');
    expect(screen.queryByTestId('diff-cut')).toBeNull();
    cleanup();

    block.inputPreview = JSON.stringify({ file_path: 'C:/work/a/x.ts', old_string: '', new_string: lines(DIFF_MAX_LINES + 500, 'line') });
    await mount([operator('Change it'), entry]);
    await fireEvent.click(within(screen.getByTestId('fold')).getAllByRole('button')[0]);
    expect(signs()).toHaveLength(DIFF_MAX_LINES);
    expect(screen.getByTestId('diff-cut')).toBeTruthy();
  });

  it('live entries and arriving text are drawn after the transcript, and no reply box or read-only foot', async () => {
    const { play } = await mount([operator('Old question'), agentSays('Old answer.', { stopReason: 'end_turn' })]);
    await play(
      { type: 'status', status: 'running', mode: 'auto' },
      message(operator('New question')),
      { type: 'partial', messageId: 'm1', blockIndex: 0, text: 'Half an ' },
      { type: 'partial', messageId: 'm1', blockIndex: 0, text: 'answer' },
    );
    expect(screen.getByText('New question')).toBeTruthy();
    expect(screen.getByText('Half an answer')).toBeTruthy();
    expect(screen.getByTestId('state-line').textContent).toContain('Working');
    expect(screen.queryByTestId('past-foot')).toBeNull();
    expect(screen.getByTestId('composer')).toBeTruthy();
  });

  it('an open edit stays open, its diff as it was, when the reply starts arriving in the same turn', async () => {
    const { play } = await mount([operator('Change it'), edit()], { status: 'running' });
    await fireEvent.click(within(screen.getByTestId('fold')).getAllByRole('button')[0]);
    const diff = screen.getByTestId('diff');
    await play({ type: 'partial', messageId: 'm2', blockIndex: 0, text: 'Changed it.' });
    expect(screen.getByText('Changed it.')).toBeTruthy();
    expect(screen.getByTestId('diff')).toBe(diff);
  });

  it('subagent messages go to the agents panel, not the main turn', async () => {
    const { play } = await mount([operator('Look around'), calls({ id: 'toolu_a', name: 'Agent', tool: 'agent' })]);
    await play(
      { type: 'status', status: 'running', mode: 'auto' },
      { type: 'task', task: { subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_a', description: 'Search the tree', task_type: 'local_agent' } },
      // A command that is merely slow is a task too, and no agent.
      { type: 'task', task: { subtype: 'task_started', task_id: 'b1', description: 'Ping', task_type: 'local_bash', is_backgrounded: false } },
      message(agentSays('Inside the subagent.'), 'toolu_a'),
    );
    const panel = screen.getByTestId('agents');
    expect(within(panel).getAllByTestId('agent')).toHaveLength(1);
    expect(panel.textContent).toContain('Search the tree');
    expect(panel.textContent).toContain('Inside the subagent.');
    for (const turn of screen.getAllByTestId('turn')) expect(turn.textContent).not.toContain('Inside the subagent.');
    await play({ type: 'task', task: { subtype: 'task_notification', task_id: 'a1', status: 'completed', summary: 'Found it' } });
    expect(screen.getByTestId('agents').textContent).toContain('Done');
  });

  it('pending card shows above the composer', async () => {
    const { api, play } = await mount([operator('Ping')]);
    await play({ type: 'permission', request });
    const card = screen.getByTestId('chat-card');
    expect(card.compareDocumentPosition(screen.getByTestId('composer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await fireEvent.click(within(card).getByRole('button', { name: /allow once/i }));
    await flush();
    expect(api.callsTo('chatAnswer')[0].slice(0, 2)).toEqual([CH, 'r1']);
    expect(screen.queryByTestId('chat-card')).toBeNull();
  });

  it('approving a plan answers and then sets the mode', async () => {
    const { api } = await mount([operator('Plan')], {
      status: 'waiting',
      mode: 'plan',
      pending: [{ ...request, toolName: 'ExitPlanMode', input: { plan: 'One step' } }],
    });
    await fireEvent.click(screen.getByRole('button', { name: /use auto mode/i }));
    await flush();
    expect(api.calls.map((c) => c.name).filter((n) => n === 'chatAnswer' || n === 'chatSetMode')).toEqual(['chatAnswer', 'chatSetMode']);
  });

  it('unread messages wait below the conversation with their tag, and move into it once read', async () => {
    const { channel, play } = await mount([operator('Hi')], { status: 'running' });
    await play(message(calls({ id: 'tu-1' })));
    await channel.send('steer this');
    await channel.send('queue this', 'queue');
    await flush();
    const lines = screen.getAllByTestId('unread');
    expect(lines.map((li) => li.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'steer this Steer · waiting for Bash to finish',
      'queue this Queued · runs after this turn',
    ]);
    const steer = channel.unread[0].uuid;
    await play({ type: 'delivery', uuid: steer, state: 'started' });
    expect(screen.getAllByTestId('unread')).toHaveLength(1);
    expect(screen.getByText('steer this')).toBeTruthy();
  });

  it('an ACP agent reads no message mid-turn, so a steer is tagged as queued', async () => {
    const { channel, play } = await mount([operator('Hi')], { status: 'running', adapter: 'acp' });
    await play(message(calls({ id: 'tu-1' })));
    await channel.send('steer this');
    await flush();
    const line = screen.getByTestId('unread').textContent?.replace(/\s+/g, ' ').trim();
    expect(line).toBe('steer this Queued · runs after this turn');
  });

  it('a message queued from the composer goes to the running channel with its delivery, even with onsend', async () => {
    const { api, rerender } = await mount([operator('Hi')], { status: 'running' });
    const sent: string[] = [];
    await rerender({ onsend: async (text: string) => void sent.push(text) });
    await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'after this turn' } });
    await fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(sent).toEqual([]);
    expect(api.callsTo('chatSend').at(-1)?.slice(2)).toEqual(['after this turn', 'queue']);
  });

  it('failure band shows text and Retry calls channel.retry', async () => {
    const { api, channel, play } = await mount([operator('Hi')]);
    expect(screen.queryByTestId('failure')).toBeNull();
    await channel.send('Try this');
    await play(...(p10 as ChatEvent[]));
    const band = screen.getByTestId('failure');
    expect(band.textContent).toContain("There's an issue with the selected model");
    await fireEvent.click(within(band).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(api.callsTo('chatSend').map((c) => c[2])).toEqual(['Try this', 'Try this']);
    expect(screen.queryByTestId('failure')).toBeNull();
  });

  it('a retry that cannot be sent says so', async () => {
    const { api, channel, play } = await mount([operator('Hi')]);
    await channel.send('Try this');
    await play({ type: 'turnFailed', text: 'Broke', subtype: 'x' });
    api.chatSendImpl = async () => {
      throw new Error('The chat helper has stopped.');
    };
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getByTestId('failure').textContent).toContain('The chat helper has stopped.');
  });

  it('status line shows model and context from a usage event, and the model opens its panel', async () => {
    const { api, play } = await mount([operator('Hi')]);
    let window: ((value: unknown) => void) | null = null;
    api.queryImpl = () => (api.callsTo('chatQuery').at(-1)![1] === 'getContextUsage' ? new Promise((resolve) => (window = resolve)) : Promise.resolve([]));
    await play({ type: 'usage', model: 'claude-opus-5-5', contextUsed: 42932, contextMax: 1000000 });
    const line = screen.getByTestId('status-line');
    // Not the model's own window, which the session never works in; the session's, once it says.
    expect(line.textContent).toMatch(/42\.9k context used/);
    expect(line.textContent).not.toMatch(/ of /);
    window!({ maxTokens: 400000, rawMaxTokens: 400000 });
    await flush();
    expect(line.textContent).toMatch(/42\.9k of 400k context used/);
    await fireEvent.click(within(line).getByRole('button', { name: 'claude-opus-5-5' }));
    await flush();
    expect(api.callsTo('chatQuery').some((c) => c[1] === 'supportedModels')).toBe(true);
  });

  it('the status line follows the turn, and while a card waits keeps only the time to its first token', async () => {
    const { channel, play } = await mount([operator('Hi')]);
    expect(screen.queryByTestId('turn-phase')).toBeNull();
    await channel.send('Ping');
    await flush();
    expect(screen.getByTestId('turn-phase').textContent).toContain('Starting');
    await play({ type: 'status', status: 'running', mode: 'auto', sdk: 'requesting' }, { type: 'responding', ttftMs: 640 }, message(calls({ id: 't1', name: 'Bash', tool: 'command' })));
    expect(screen.getByTestId('turn-phase').textContent).toContain('Running Bash');
    expect(screen.getByTestId('ttft').textContent).toContain('640 ms');
    await play({ type: 'permission', request }, { type: 'status', status: 'waiting', mode: 'auto' });
    expect(screen.getByTestId('chat-card')).toBeTruthy();
    expect(screen.queryByTestId('turn-phase')).toBeNull();
    expect(screen.getByTestId('ttft').textContent).toContain('640 ms');
    await play({ type: 'withdrawn', requestId: 'r1', why: 'aborted' }, { type: 'status', status: 'running', mode: 'auto' });
    expect(screen.getByTestId('turn-phase').textContent).toContain('Running Bash');
    expect(screen.getByTestId('ttft').textContent).toContain('640 ms');
  });

  it('an ACP agent that asks before it says anything has its first token shown under the card', async () => {
    const { channel, play } = await mount([operator('Hi')], { adapter: 'acp' });
    await channel.send('Ping');
    await play({ type: 'status', status: 'running', mode: 'auto' }, { type: 'permission', request }, { type: 'status', status: 'waiting', mode: 'auto' });
    expect(screen.getByTestId('chat-card')).toBeTruthy();
    expect(screen.getByTestId('ttft').textContent).toMatch(/First token \d+ ms/);
  });

  it('a new session with no transcript yet shows the live chat, and reads once the scan finds the file', async () => {
    const api = fakeApi({ sessions: [] });
    api.attachImpl = async () => ({ seq: 0, sessionId: 'sess-1', status: 'idle', mode: 'auto', pending: [] });
    const hello = operator('Hello');
    api.transcripts['sess-1'] = [keyed(hello), agentSays('Hi there.', { stopReason: 'end_turn' })];
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    await store.start();
    await settle();
    const channel = new ChatChannel(api, 'sess-1', CH);
    await channel.attach();
    const view = render(ChatView, { props: { store, summary: summary({ storeKey: '', fileSizeBytes: 0 }), channel } });
    await flush();
    expect(document.body.textContent).not.toMatch(/could not be read|invalid store key/i);
    expect(screen.getByText('Nothing said yet')).toBeTruthy();
    api.emitChat(CH, 1, message(hello));
    await flush();
    expect(screen.getByText('Hello')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/could not be read|invalid store key/i);
    expect(api.callsTo('sessionTranscript')).toEqual([]);
    expect(api.callsTo('sessionAgents')).toEqual([]);
    await view.rerender({ store, summary: summary(), channel });
    await flush();
    expect(api.callsTo('sessionTranscript').length).toBeGreaterThan(0);
    expect(screen.getByText('Hi there.')).toBeTruthy();
    expect(screen.getAllByText('Hello')).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/could not be read/i);
  });

  it('under a card nothing guesses at what the agent is doing', async () => {
    await mount([operator('Ping'), calls({ id: 't1', name: 'Bash', tool: 'command' })], { status: 'waiting', pending: [request] });
    expect(screen.getByTestId('chat-card')).toBeTruthy();
    expect(screen.queryByTestId('state-line')?.textContent ?? '').toBe('');
  });

  it('an idle chat whose last turn has no answer, as after /clear, guesses at nothing either', async () => {
    await mount([operator('/clear')]);
    expect(screen.queryByTestId('state-line')?.textContent ?? '').toBe('');
  });

  it('a reload re-renders pending cards from attach', async () => {
    await mount([operator('Ping')], { seq: 7, status: 'waiting', pending: [request] });
    expect(screen.getByTestId('chat-card').textContent).toContain('ping -n 16 127.0.0.1');
  });

  it('cancel button on unread items calls chatCancel and surfaces errors', async () => {
    const { api, channel } = await mount([operator('Hi')], { status: 'running' });
    await channel.send('steer one');
    await channel.send('queue two', 'queue');
    await flush();

    const buttons = screen.getAllByTestId('cancel-unread');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute('aria-label')).toBe('Cancel message');
    await fireEvent.click(buttons[1]);
    await flush();
    expect(api.callsTo('chatCancel')).toEqual([[CH, channel.unread[1].uuid]]);

    api.chatCancelImpl = async () => {
      throw new Error('Already read by the agent.');
    };
    await fireEvent.click(buttons[0]);
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('Already read by the agent.');
  });
});
