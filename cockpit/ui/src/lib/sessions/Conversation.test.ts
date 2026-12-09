import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from './Conversation.svelte';
import { SessionsStore } from './store.svelte';
import { agent, agentSays, calls, interrupted, notice, operator, queued, results } from './talk-testkit';
import { deferred, FakeClock, fakeApi, liveSession, memoryConfig, ptyInfo, settle, summary, T0 } from './testkit';
import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
import type { LiveStatus, PtyInfo, SessionAgent, TranscriptEntry } from './types';

// What the conversation shows, and what it reads. What was the transcript's is in
// Conversation.text.test.ts and Conversation.place.test.ts.

let skipped = 0;
beforeEach(() => {
  skipped = 0;
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

interface Options {
  agents?: SessionAgent[];
  live?: LiveStatus;
  pty?: Partial<PtyInfo> | null;
  place?: TranscriptPlace;
  over?: Parameters<typeof summary>[0];
  onterminal?: (by: { pointer?: boolean }) => void;
}

async function mount(entries: TranscriptEntry[], options: Options = {}) {
  const pty = options.pty ? ptyInfo({ ptyId: 'p', sessionId: 'sess-1', startedAtMs: T0 - 7_200_000, ...options.pty }) : null;
  const api = fakeApi({ sessions: [summary(options.over)], ptys: pty ? [pty] : [] });
  api.transcripts['sess-1'] = entries;
  api.agents['sess-1'] = options.agents ?? [];
  if (options.live) api.live = [liveSession({ status: options.live, ptyId: pty ? 'p' : null })];
  const clock = new FakeClock();
  const store = new SessionsStore({ api, clock, config: memoryConfig().store });
  await store.start();
  await settle();
  const props = { store, summary: store.byId.get('sess-1')!, pty, error: null, place: options.place, onterminal: options.onterminal };
  const view = render(Conversation, { props });
  await settle();
  let mtime = T0;
  /** The file changes and is read again. */
  const reread = async (list: TranscriptEntry[]) => {
    api.transcripts['sess-1'] = list;
    skipped += 2000;
    await view.rerender({ summary: summary({ ...options.over, fileMtimeMs: ++mtime }) });
    await settle(6);
  };
  return { ...view, api, store, clock, reread };
}

const done = (text: string, over: Partial<TranscriptEntry> = {}) => agentSays(text, { stopReason: 'end_turn', ...over });
const summaryCard = () => screen.queryByTestId('summary');
const lines = () => screen.queryAllByTestId('turn-line');

describe('the turns', () => {
  const three = () => [
    operator('First question'), agentSays('Looking.'), done('First answer.'),
    operator('Second question'), agentSays('Half way'), interrupted(),
    operator('Third question'), agentSays('Looking again.'), done('Third answer.'),
  ];

  it('are one line each, but for the last, which is open', async () => {
    await mount(three());
    expect(lines()).toHaveLength(2);
    expect(lines()[0].textContent).toContain('First question');
    expect(screen.queryByText('First answer.')).toBeNull();
    expect(screen.queryByText('Looking.')).toBeNull();
    expect(screen.getByText('Third question')).toBeTruthy();
    expect(screen.getByText('Looking again.')).toBeTruthy();
    expect(within(summaryCard()!).getByText('Third answer.')).toBeTruthy();
  });

  it('say on their line how they ended, unless they finished', async () => {
    await mount(three());
    expect(lines()[0].textContent).not.toMatch(/Interrupted|Finished/);
    expect(lines()[1].textContent).toContain('Interrupted');
  });

  it('open and close with a button that says which one it is', async () => {
    await mount(three());
    const button = screen.getByRole('button', { name: /First question/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.focus();
    await fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(button);
    expect(screen.getByText('First answer.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /First question/ })).toBe(button);
    await fireEvent.click(button);
    expect(screen.queryByText('First answer.')).toBeNull();
  });

  it('without an ending are not said to be going on when they are earlier ones', async () => {
    await mount([operator('one'), agentSays('half'), operator('two'), done('two is done')], { live: 'busy', pty: {} });
    await fireEvent.click(lines()[0]);
    expect(lines()[0].textContent).not.toMatch(/working/i);
  });

  it('say that the beginning of one is not here', async () => {
    await mount([agentSays('In the middle.'), done('All done.')], { place: { ...newTranscriptPlace(), asked: 2000 } });
    expect(screen.getByText(/start of this turn is not shown/i)).toBeTruthy();
  });

  it('shows a quiet per-turn model badge on folded earlier turns and the open last turn when present', async () => {
    await mount([
      operator('First question'),
      done('First answer.', { model: 'claude-opus-4-6' }),
      operator('Second question'),
      done('Second answer.', { model: 'gemini-4-neon-high' }),
    ]);
    const badges = screen.getAllByTestId('turn-model');
    expect(badges.map((el) => el.textContent)).toEqual(['Claude Opus 4.6', 'Gemini 4 Neon (High)']);
    expect(lines()[0].contains(badges[0])).toBe(true);
  });
});

describe('the summary', () => {
  it('is in a card of its own, with its first line as the title and its question apart', async () => {
    await mount([operator('Fix it'), done('It is fixed.\n\nThe wait was too short.\n\nPush it now?')], { live: 'idle', pty: {} });
    const card = screen.getByRole('region', { name: 'Summary' });
    expect(card.querySelector('.lead')!.textContent).toBe('It is fixed.');
    expect(card.querySelector('.ask')!.textContent?.trim()).toBe('Push it now?');
    expect(card.querySelector('.rest')!.textContent).toBe('The wait was too short.');
    expect((card.querySelector('.ask') as HTMLElement).dataset.yours).toBe('true');
  });

  it('marks the question as the operator’s only while it is their turn', async () => {
    await mount([operator('Fix it'), done('It is fixed.\n\nPush it now?')]);
    expect((summaryCard()!.querySelector('.ask') as HTMLElement).dataset.yours).toBe('false');
  });

  it('is not there while the turn goes on, with a call without its result', async () => {
    await mount([operator('Fix it'), agentSays('Reading.'), calls({ id: 'x' })], { live: 'busy', pty: {} });
    expect(summaryCard()).toBeNull();
    expect(screen.getByTestId('state-line').textContent).toContain('Working');
  });

  it('is the newer one when the agent went on after the first, which is text again', async () => {
    const first = [operator('Fix it'), done('First ending.')];
    const { reread } = await mount(first);
    expect(summaryCard()!.textContent).toContain('First ending.');
    await reread([...first, notice('a1', 'Agent "Look" completed'), agentSays('More came in.'), done('Second ending.')]);
    expect(screen.getAllByTestId('summary')).toHaveLength(1);
    expect(summaryCard()!.textContent).toContain('Second ending.');
    expect(screen.getAllByTestId('prose').map((el) => el.textContent)).toContain('First ending.');
  });

  it('says how many agents still work, whichever turn started them', async () => {
    const own = ['one', 'two', 'three'].map((id) => agent({ id, toolUseId: `call-${id}`, finished: id === 'three' }));
    const old = agent({ id: 'old', toolUseId: 'call-old', finished: false });
    await mount(
      [operator('Before'), calls({ id: 'call-old', tool: 'agent' }), results('call-old'), done('Fine.'), operator('Go'),
        calls(...own.map((a) => ({ id: a.toolUseId!, tool: 'agent' as const }))), results(...own.map((a) => a.toolUseId!)), done('All started.')],
      { agents: [...own, old], live: 'idle', pty: {} },
    );
    expect(summaryCard()!.textContent).toContain('3 agents still working');
  });

  it('says nothing of agents whose session does not run any more', async () => {
    await mount([operator('Go'), calls({ id: 'c', tool: 'agent' }), results('c'), done('Started.')], {
      agents: [agent({ toolUseId: 'c', finished: false })],
    });
    expect(summaryCard()!.textContent).not.toContain('working');
  });
});

describe('a turn that did not finish', () => {
  it.each([
    ['an interruption', [agentSays('Half way'), interrupted()], /Interrupted/],
    ['a length limit', [agentSays('Half way', { stopReason: 'max_tokens' })], /length limit/],
    ['a refusal', [agentSays('Half way', { stopReason: 'refusal' })], /refused/],
    ['an error', [agentSays('API Error: overloaded', { apiError: true })], /error/i],
  ])('says so in one line for %s, and has no summary', async (_, entries, words) => {
    await mount([operator('Go'), ...entries], { live: 'idle', pty: {} });
    expect(summaryCard()).toBeNull();
    expect(screen.getByTestId('ending').textContent).toMatch(words);
    expect(screen.queryByTestId('state-line')).toBeNull();
  });

  it('is working while the live record says busy', async () => {
    await mount([operator('Go'), agentSays('On it.')], { live: 'busy', pty: {} });
    expect(screen.getByTestId('state-line').textContent).toMatch(/Working/);
  });

  it('names the call that it works on', async () => {
    await mount([operator('Go'), calls({ id: 'x', target: 'npm test' })], { live: 'busy', pty: {} });
    expect(screen.getByTestId('state-line').textContent).toContain('npm test');
  });

  it('stopped without saying so when the live record says idle', async () => {
    await mount([operator('Go'), agentSays('On it.')], { live: 'idle', pty: {} });
    expect(summaryCard()).toBeNull();
    expect(screen.getByTestId('state-line').textContent).toMatch(/stopped without saying/i);
  });

  it('is not working when nothing runs it', async () => {
    await mount([operator('Go'), agentSays('On it.')]);
    expect(screen.getByTestId('state-line').textContent).not.toMatch(/Working/);
    expect(screen.getByTestId('state-line').textContent).toMatch(/not finish/i);
  });

  it('is working without a record when the transcript says so', async () => {
    await mount([operator('Go'), calls({ id: 'x' })], { pty: {}, over: { lastActivityMs: T0 - 1000, fileMtimeMs: T0 - 1000, lastEntry: 'tool_use' } });
    expect(screen.getByTestId('state-line').textContent).toMatch(/Working/);
  });

  it('has a plain line and no card when it is only a guess that it waits', async () => {
    await mount([operator('Go'), calls({ id: 'x' })], {
      pty: {}, over: { lastActivityMs: T0 - 60_000, fileMtimeMs: T0 - 60_000, lastEntry: 'tool_use' },
    });
    expect(screen.queryByTestId('waiting-card')).toBeNull();
    expect(screen.getByTestId('state-line').textContent).toMatch(/may be waiting/i);
  });

  it('is said to be working also after an ending, when the record says busy', async () => {
    await mount([operator('Go'), done('All done.')], { live: 'busy', pty: {} });
    expect(summaryCard()).not.toBeNull();
    expect(screen.getByTestId('state-line').textContent).toMatch(/Working/);
  });
});

describe('the card that says the agent waits', () => {
  const question = calls({ id: 'q', tool: 'question', name: 'AskUserQuestion', questions: [{ text: 'Which <b>one</b>?', choices: ['The first', 'The second'] }] });

  it('is there when the live record says so, with the question and its choices', async () => {
    const came: unknown[] = [];
    await mount([operator('Go'), agentSays('Need to know.'), question], { live: 'waiting', pty: {}, onterminal: (by) => came.push(by) });
    const card = screen.getByTestId('waiting-card');
    expect(card.textContent).toContain('Which <b>one</b>?');
    expect(card.querySelector('b')).toBeNull();
    expect(within(card).getAllByRole('listitem').map((el) => el.textContent)).toEqual(['The first', 'The second']);
    expect(screen.queryByTestId('state-line')).toBeNull();
    // Once, in the reply box's place, which is always in sight.
    await fireEvent.click(screen.getByRole('button', { name: 'Answer in terminal' }), { detail: 1 });
    await fireEvent.click(screen.getByRole('button', { name: 'Answer in terminal' }), { detail: 0 });
    expect(came).toEqual([{ pointer: true }, { pointer: false }]);
  });

  it('is there without a question too, and names the one call that has no result', async () => {
    await mount([operator('Go'), calls({ id: 'x', target: 'npm publish' })], { live: 'waiting', pty: {} });
    expect(screen.getByTestId('waiting-card').textContent).toContain('npm publish');
  });

  it('names none when it could be any of several', async () => {
    await mount([operator('Go'), calls({ id: 'x', target: 'npm publish' }, { id: 'y', target: 'npm test' })], { live: 'waiting', pty: {} });
    expect(screen.getByTestId('waiting-card').textContent).not.toMatch(/npm/);
  });

  it('has no button where there is no terminal to go to', async () => {
    await mount([operator('Go'), question], { live: 'waiting' });
    expect(within(screen.getByTestId('waiting-card')).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('waiting-card').textContent).toMatch(/another window/);
  });

  it.each<LiveStatus | undefined>(['idle', 'busy', 'unknown', undefined])('is not there when the record says %s', async (live) => {
    await mount([operator('Go'), question], { live, pty: {} });
    expect(screen.queryByTestId('waiting-card')).toBeNull();
  });

  it('is not left behind by a process that has ended', async () => {
    await mount([operator('Go'), question], { live: 'waiting', pty: { alive: false, exitCode: 0 } });
    expect(screen.queryByTestId('waiting-card')).toBeNull();
  });
});

describe('commands', () => {
  const turn = [
    operator('Go'),
    agentSays('First.'),
    calls({ id: 'a', target: 'npm test', name: 'Bash' }, { id: 'b', tool: 'read', name: 'Read', target: 'limits.ts' }),
    results({ id: 'a', preview: 'FAIL one\nsecond line', isError: true }, { id: 'b', preview: 'export' }),
    agentSays('Then.'),
    done('Done.'),
  ];

  it('are folded into one line that says what they were and that one failed', async () => {
    await mount(turn);
    const fold = screen.getByTestId('fold');
    const button = within(fold).getByRole('button');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toContain('Ran 1 command, read 1 file');
    expect(button.textContent).toContain('1 failed');
    expect(screen.queryByTestId('call')).toBeNull();
    expect(screen.getByText('First.')).toBeTruthy();
    expect(screen.getByText('Then.')).toBeTruthy();
  });

  it('open with the mouse and the keyboard, and stay open when the file is read again', async () => {
    const { reread } = await mount(turn);
    const button = within(screen.getByTestId('fold')).getByRole('button');
    expect(button.tagName).toBe('BUTTON'); // Enter and Space are the browser's
    await fireEvent.click(button);
    expect(screen.getAllByTestId('call')).toHaveLength(2);
    expect(screen.getAllByTestId('call')[0].textContent).toContain('npm test');
    expect(screen.getAllByTestId('call')[0].textContent).toContain('FAIL one');
    expect(screen.getAllByTestId('call')[0].textContent).toContain('Failed');
    await reread([...turn, notice('a1', 'Something')]);
    expect(screen.getAllByTestId('call')).toHaveLength(2);
  });

  it('show their input and output whole, one by one', async () => {
    await mount(turn);
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    const [call] = screen.getAllByTestId('call');
    expect(call.querySelector('pre')).toBeNull();
    await fireEvent.click(within(call).getByRole('button', { name: /npm test/ }));
    expect(Array.from(call.querySelectorAll('pre')).map((pre) => pre.textContent)).toEqual(['{ "in": 1 }', 'FAIL one\nsecond line']);
  });

  it('do not repeat a command that is on its line whole', async () => {
    const call = calls({ id: 'a', target: 'npm test' }, { id: 'b', target: 'npm' }, { id: 'c', target: 'npm test' });
    const inputs = ['{"command":"npm test"}', '{"command":"npm test"}', '{"command":"npm test","timeout":5}'];
    call.blocks.forEach((b, i) => b.kind === 'tool_use' && (b.inputPreview = inputs[i]));
    await mount([operator('Go'), call, results('a', 'b', 'c'), done('Done.')]);
    await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
    for (const el of screen.getAllByTestId('call')) await fireEvent.click(el.querySelector('button[aria-expanded]')!);
    expect(screen.getAllByTestId('call').map((el) => el.querySelectorAll('pre').length)).toEqual([1, 2, 2]);
  });

  it('can be copied, but not when that could run something', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    try {
      await mount([operator('Go'), calls({ id: 'a', target: 'npm test' }, { id: 'b', target: 'rm\n' }), results('a', 'b'), done('Done.')]);
      await fireEvent.click(within(screen.getByTestId('fold')).getByRole('button'));
      const copies = within(screen.getByTestId('fold')).getAllByRole('button', { name: /[Cc]op/ }) as HTMLButtonElement[];
      expect(copies.map((b) => b.disabled)).toEqual([false, true]);
      await fireEvent.click(copies[0]);
      expect(written).toEqual(['npm test']);
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('show an answered question and its answer without opening anything', async () => {
    await mount([
      operator('Go'),
      calls({ id: 'q', tool: 'question', name: 'AskUserQuestion', questions: [{ text: 'Which one?', choices: ['A', 'B'] }] }),
      results({ id: 'q', preview: 'The answer was A' }),
      done('Done.'),
    ]);
    expect(screen.getByTestId('asked').textContent).toContain('Which one?');
    expect(screen.getByTestId('asked').textContent).toContain('The answer was A');
  });
});

describe('what else is said', () => {
  it('shows messages sent while it worked, commands, and quiet lines in their places', async () => {
    await mount([
      operator('Go'),
      agentSays('One.'),
      queued('And the docs too'),
      { ...operator('<command-name>/compact</command-name>'), userKind: 'command' },
      { ...operator('x'), userKind: 'compaction' },
      calls({ id: 'x' }),
    ]);
    expect(screen.getAllByTestId('said').map((el) => el.textContent?.trim())).toEqual([
      expect.stringContaining('Go'), expect.stringContaining('And the docs too'), '/compact',
    ]);
    expect(screen.getByTestId('note').textContent).toContain('compacted');
  });

  it('hides what the program attached to a message, in its line as well', async () => {
    const attached = '<ide_opened_file>src/a.ts</ide_opened_file>';
    await mount([operator(`${attached}\n\nFirst`), done('Done.'), operator(attached), agentSays('One.'), queued(`${attached}\n\nSecond`), calls({ id: 'x' })]);
    expect(lines()[0].textContent).toContain('First');
    expect(lines()[0].textContent).not.toContain('a.ts');
    const said = screen.getAllByTestId('said').map((el) => el.textContent);
    expect(said[0]).toContain('(attached context)');
    expect(said[1]).toContain('Second');
    expect(said.join()).not.toContain('a.ts');
  });

  it('shows a very long message in part, until asked', async () => {
    await mount([operator(`start ${'long '.repeat(2000)}`), done('Done.')]);
    const all = screen.getByRole('button', { name: 'Show all of it' });
    expect(all.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(all);
    expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('the agents', () => {
  const started = (...ids: string[]) => [
    operator('Go'), calls(...ids.map((id) => ({ id: `c-${id}`, tool: 'agent' as const }))), results(...ids.map((id) => `c-${id}`)), done('Done.'),
  ];
  const panel = () => screen.queryByRole('complementary', { name: 'Agents' });

  it('have no panel when there are none', async () => {
    await mount(started('a'));
    expect(panel()).toBeNull();
  });

  it('are listed newest first, each with its state and the first lines of its report', async () => {
    await mount(started('a', 'b', 'c'), {
      pty: {}, live: 'idle',
      agents: [
        agent({ id: 'a', toolUseId: 'c-a', description: 'Oldest', startedMs: T0 - 9000, finished: true, report: '## Report\n\nAll **fine**.' }),
        agent({ id: 'b', toolUseId: 'c-b', description: 'Newest', startedMs: T0 - 1000, finished: false }),
        agent({ id: 'c', toolUseId: 'c-c', description: 'Untold', startedMs: T0 - 5000, finished: null }),
      ],
    });
    const list = screen.getAllByTestId('agent');
    expect(list.map((el) => el.querySelector('.name')!.textContent)).toEqual(['Newest', 'Untold', 'Oldest']);
    expect(list.map((el) => el.querySelector('.state')?.textContent ?? null)).toEqual(['Working', null, 'Done']);
    expect(list[2].textContent).toContain('All fine.');
  });

  it('open their whole report, and say when it is longer than what is here', async () => {
    await mount(started('a'), { agents: [agent({ id: 'a', toolUseId: 'c-a', description: 'Look', finished: true, report: 'First.\n\nSecond.', reportCut: true })] });
    const button = within(screen.getByTestId('agent')).getByRole('button', { name: /Look/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('report').textContent).toContain('Second.');
    expect(screen.getByTestId('agent').textContent).toMatch(/longer than what is shown/);
  });

  it('of earlier turns are folded below, and nested ones are under their parents', async () => {
    await mount([...started('a'), ...started('b')], {
      agents: [
        agent({ id: 'a', toolUseId: 'c-a', description: 'Earlier' }),
        agent({ id: 'b', toolUseId: 'c-b', description: 'Now' }),
        agent({ id: 'n', parentId: 'b', description: 'Nested', startedMs: T0 }),
      ],
    });
    const names = () => screen.getAllByTestId('agent').map((el) => [el.querySelector('.name')!.textContent, el.dataset.nested]);
    expect(names()).toEqual([['Now', 'false'], ['Nested', 'true']]);
    const button = within(panel()!).getByRole('button', { name: /Earlier turns/ });
    expect(button.textContent).toContain('1');
    await fireEvent.click(button);
    expect(names()).toEqual([['Now', 'false'], ['Nested', 'true'], ['Earlier', 'false']]);
  });

  it('are led to by the line that says one ended', async () => {
    const list = [...started('a').slice(0, 3), notice('c-a', 'Agent "Look" completed'), done('Done.')];
    await mount(list, { agents: [agent({ id: 'a', toolUseId: 'c-a', description: 'Look', finished: true, report: 'Found it.' })] });
    await fireEvent.click(screen.getByRole('button', { name: /Agent "Look" completed/ }));
    await settle();
    expect(screen.getByTestId('report').textContent).toContain('Found it.');
    expect(document.activeElement).toBe(within(screen.getByTestId('agent')).getByRole('button', { name: /Look/ }));
  });

  it('may be odd in every way', async () => {
    const odd = [null, 5, {}, { id: 'x' }, agent({ id: 'x', description: 5 as never, type: {} as never, report: 7 as never, startedMs: 'x' as never }), agent({ id: 'x', parentId: 'x' })];
    await mount(started('a'), { agents: odd as never });
    expect(screen.getByText('Done.')).toBeTruthy();
    expect(screen.queryByTestId('entry-error')).toBeNull();
  });

  it.each([[null], [{}], ['x']])('leave the rest alone when the answer is %j', async (value) => {
    await mount(started('a'), { agents: value as never });
    expect(screen.getByText('Done.')).toBeTruthy();
    expect(panel()).toBeNull();
  });

  it('leave the rest alone when they cannot be read, and stay as they were', async () => {
    const { api, reread } = await mount(started('a'), { agents: [agent({ toolUseId: 'c-a', description: 'Look' })] });
    api.sessionAgents = () => Promise.reject('no');
    await reread(started('a'));
    expect(screen.getByText('Done.')).toBeTruthy();
    expect(screen.getByText('Look')).toBeTruthy();
  });

  it('are behind a button where they are under the conversation', async () => {
    await mount(started('a'), { agents: [agent({ toolUseId: 'c-a', finished: true })] });
    const button = within(panel()!).getByRole('button', { name: /^Agents/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panel()!.dataset.open).toBe('false');
    await fireEvent.click(button);
    expect(panel()!.dataset.open).toBe('true');
  });
});

describe('earlier turns', () => {
  const list = (n: number) => [operator('Last'), ...Array.from({ length: n - 2 }, () => agentSays('x')), done('Done.')];
  const earlier = () => screen.queryByRole('button', { name: /earlier messages/ });

  it('are asked for with more and more entries, up to the most there can be', async () => {
    const last = list(10);
    const { api } = await mount(last);
    expect(api.callsTo('sessionTranscript')).toEqual([['C--work-alpha', 'sess-1', undefined]]);
    const middle = [...list(390), ...last];
    const all = [...list(1200), ...list(500), ...middle];
    api.sessionTranscript = async (...args) => (api.calls.push({ name: 'sessionTranscript', args }), all.slice(-args[2]!));
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(api.callsTo('sessionTranscript').at(-1)).toEqual(['C--work-alpha', 'sess-1', 410]);
    expect(lines()).toHaveLength(2);
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(api.callsTo('sessionTranscript').at(-1)![2]).toBe(810);
    for (const count of [1210, 1610]) {
      await fireEvent.click(earlier()!);
      await settle(6);
      expect(api.callsTo('sessionTranscript').at(-1)![2]).toBe(count);
    }
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(api.callsTo('sessionTranscript').at(-1)![2]).toBe(2000);
    expect(earlier()).toBeNull();
    expect(screen.getByText('Earlier messages are not shown.')).toBeTruthy();
  }, 30_000);

  it('are not offered when there are none', async () => {
    const first = T0 - 3_600_000;
    await mount([operator('Only', { timestampMs: first }), done('Done.')], { over: { startedAtMs: first - 500 } });
    expect(earlier()).toBeNull();
    cleanup();
    const { api } = await mount(list(10));
    await fireEvent.click(earlier()!);
    await settle(6);
    expect(api.callsTo('sessionTranscript')).toHaveLength(2);
    expect(earlier()).toBeNull();
  });

  it('are asked for again when the conversation is opened again', async () => {
    const place = newTranscriptPlace();
    const { unmount } = await mount(list(10), { place });
    await fireEvent.click(earlier()!);
    await settle(6);
    unmount();
    const { api } = await mount(list(10), { place });
    expect(api.callsTo('sessionTranscript')[0][2]).toBe(410);
  });
});

describe('what it reads', () => {
  const turn = [operator('Go'), done('Done.')];
  const reads = (api: { callsTo(name: string): unknown[][] }) => [api.callsTo('sessionTranscript').length, api.callsTo('sessionAgents').length];

  it('is the transcript and the agents, again when the file changes and not otherwise', async () => {
    const { api, reread, rerender } = await mount(turn);
    expect(reads(api)).toEqual([1, 1]);
    await rerender({ summary: summary({ lastPrompt: 'another' }) });
    await settle();
    expect(reads(api)).toEqual([1, 1]);
    await reread(turn);
    expect(reads(api)).toEqual([2, 2]);
  });

  it('is the agents once more when the session has stopped', async () => {
    const going = [operator('Go'), agentSays('On it.')];
    const { api, store, reread } = await mount(going, { live: 'busy', pty: {} });
    await reread(going);
    expect(reads(api)).toEqual([2, 1]);
    api.live = [liveSession({ status: 'idle', ptyId: 'p' })];
    await store.poll();
    await settle(6);
    expect(reads(api)).toEqual([2, 2]);
  });

  it('is asked for once in two seconds at most, however often the file changes', async () => {
    const { api, rerender } = await mount(turn);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 1; i <= 5; i++) {
      await rerender({ summary: summary({ fileMtimeMs: T0 + i }) });
      await vi.advanceTimersByTimeAsync(100);
      skipped += 100;
    }
    expect(reads(api)[0]).toBe(1);
    skipped += 2000;
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads(api)[0]).toBe(2);
    skipped += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads(api)[0]).toBe(2);
  });

  it('is the transcript while a read of the agents takes its time', async () => {
    const { api, reread } = await mount(turn);
    const agents = deferred<SessionAgent[]>();
    api.sessionAgents = () => agents.promise;
    await reread([operator('Go'), done('First.')]);
    await reread([operator('Go'), done('Second.')]);
    expect(screen.getByTestId('summary').textContent).toContain('Second.');
    agents.resolve([]);
    await settle();
    expect(screen.getByTestId('summary').textContent).toContain('Second.');
  });

  it('is never more than one of each at a time', async () => {
    const { api, rerender, reread } = await mount(turn);
    let most = 0;
    const answers: (() => void)[] = [];
    const slow = <T>(value: T) => {
      let out = 0;
      return async () => {
        most = Math.max(most, ++out);
        await new Promise<void>((r) => answers.push(r));
        out--;
        return value;
      };
    };
    api.sessionTranscript = slow(turn);
    api.sessionAgents = slow([]);
    for (let i = 1; i <= 4; i++) {
      skipped += 2000;
      await rerender({ summary: summary({ fileMtimeMs: T0 + 10 + i }) });
      await settle();
    }
    for (let i = 0; i < 8; i++) {
      skipped += 2000;
      answers.shift()?.();
      await settle();
    }
    expect(most).toBe(1);
    void reread;
  });

  it('is the agents every ten seconds while the session works and can be seen', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { api } = await mount([operator('Go'), agentSays('On it.')], { live: 'busy', pty: {} });
    expect(reads(api)).toEqual([1, 1]);
    skipped += 10_100;
    vi.advanceTimersByTime(10_000);
    await settle();
    expect(reads(api)).toEqual([1, 2]);
    skipped += 20_100;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(reads(api)).toEqual([1, 2]);
    hidden.mockRestore();
    cleanup();
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(reads(api)).toEqual([1, 2]);
  });

  it('is the agents less often when that takes long, and meanwhile those there were', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const going = [operator('Go'), calls({ id: 'c', tool: 'agent' }), results('c'), agentSays('On it.')];
    const opened = mount(going, { live: 'busy', pty: {}, agents: [agent({ toolUseId: 'c', description: 'Look' })] });
    await vi.advanceTimersByTimeAsync(50);
    const { api, rerender } = await opened;
    let asked = 0;
    let out = 0;
    let most = 0;
    api.sessionAgents = async () => {
      asked++;
      most = Math.max(most, ++out);
      await new Promise((r) => setTimeout(r, 4000));
      out--;
      return [agent({ toolUseId: 'c', description: 'Look' }), agent({ id: 'b', toolUseId: 'c', description: 'Another' })];
    };
    /** Time passes, and the file changes all the while. */
    let mtimeNow = T0;
    const pass = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        await rerender({ summary: summary({ fileMtimeMs: ++mtimeNow }) });
        await vi.advanceTimersByTimeAsync(1000);
        skipped += 1000;
      }
    };
    await pass(12);
    expect(asked).toBe(1);
    expect(screen.getByText('Look')).toBeTruthy();
    await pass(30);
    expect(asked).toBe(1); // it took four seconds
    expect(screen.getByText('Another')).toBeTruthy();
    await pass(20);
    expect(asked).toBe(2);
    expect(most).toBe(1);
  });

  it('is nothing every ten seconds while it does not work, or is out of sight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const idle = await mount(turn, { live: 'idle', pty: {} });
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(reads(idle.api)).toEqual([1, 1]);
    cleanup();
    const busy = await mount(turn, { live: 'busy', pty: {} });
    (busy.container.querySelector('[data-testid="conversation"]') as unknown as { checkVisibility: () => boolean }).checkVisibility = () => false;
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(reads(busy.api)).toEqual([1, 1]);
  });

  it('goes on after something in the view has failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { api, reread } = await mount(turn);
    const own = Element.prototype.querySelectorAll;
    const spy = vi.spyOn(Element.prototype, 'querySelectorAll').mockImplementation(function (this: Element, selector: string) {
      if (selector === '[data-anchor]') throw new Error('odd');
      return own.call(this, selector);
    });
    await reread(turn);
    spy.mockRestore();
    const before = reads(api)[0];
    await reread([...turn, operator('More'), done('More is done.')]);
    expect(reads(api)[0]).toBe(before + 1);
    expect(screen.getByText('More is done.')).toBeTruthy();
  });

  it('is nothing more once it is gone', async () => {
    const { api, unmount } = await mount(turn);
    const answer = deferred<TranscriptEntry[]>();
    let agents = 0;
    api.sessionTranscript = () => answer.promise;
    api.sessionAgents = async () => (agents++, []);
    skipped += 2000;
    unmount();
    answer.resolve(turn);
    await settle();
    expect(agents).toBe(0);
  });
});

describe('a past session', () => {
  it('says that it is read only, and what resuming costs', async () => {
    await mount([operator('Go'), done('Done.')]);
    const foot = screen.getByTestId('past-foot');
    expect(foot.textContent).toContain('Read only');
    expect(foot.textContent).toMatch(/Last active/);
    expect(foot.textContent).toMatch(/Resume/);
  });

  it('says that it is active elsewhere', async () => {
    await mount([operator('Go'), done('Done.')], { live: 'busy' });
    expect(screen.getByTestId('past-foot').textContent).toMatch(/another window/);
  });

  it('has none of that in a session hosted here', async () => {
    await mount([operator('Go'), done('Done.')], { live: 'idle', pty: {} });
    expect(screen.queryByTestId('past-foot')).toBeNull();
  });

  it('says so when there is nothing in it', async () => {
    await mount([]);
    expect(screen.getByText('Nothing in this transcript yet')).toBeTruthy();
    cleanup();
    await mount([{ ...operator('x'), userKind: 'other' }]);
    expect(screen.getByText('Nothing here to show')).toBeTruthy();
  });
});

describe('its frame', () => {
  it('takes its size from the host, and has the keyboard scroll it', async () => {
    const { container } = await mount([operator('Go'), done('Done.')]);
    const region = screen.getByRole('region', { name: 'Conversation' });
    expect(region.tabIndex).toBe(0);
    expect(region.matches('[data-conversation-scroll]')).toBe(true);
    expect(container.querySelectorAll('[data-testid="conversation"]')).toHaveLength(1);
    await waitFor(() => expect(region.contains(summaryCard())).toBe(true));
  });
});
