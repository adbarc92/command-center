import { afterEach, describe, expect, it } from 'vitest';
import { agentsOf, GAP, groupTurns, groupTurnsWithTail, onGroupTurns, workLabel, type GroupTurnsMetrics, type ToolCall, type Turn, type TurnItem } from './turns';
import type { SessionAgent, ToolKind, TranscriptBlock, TranscriptEntry, UserLineKind } from './types';

type Work = Extract<TurnItem, { kind: 'work' }>;

let nextId = 0;
const entry = (
  role: TranscriptEntry['role'],
  blocks: TranscriptBlock[],
  more: Partial<TranscriptEntry> = {},
): TranscriptEntry => ({
  uuid: `u${++nextId}`,
  timestampMs: 1000 + nextId,
  role,
  model: null,
  blocks,
  ...more,
});
const text = (words: string): TranscriptBlock => ({ kind: 'text', text: words });
const thinking = (words: string): TranscriptBlock => ({ kind: 'thinking', text: words });
const call = (id: string | null, tool: ToolKind = 'command', more: object = {}): TranscriptBlock => ({
  kind: 'tool_use',
  name: 'Tool',
  inputPreview: '{}',
  id,
  tool,
  target: null,
  questions: [],
  ...more,
});
const result = (toolUseId: string | null, preview = 'ok', isError = false): TranscriptBlock => ({
  kind: 'tool_result',
  toolUseId,
  preview,
  isError,
});
/** One line of the agent's. Most do not end anything. */
const agent = (
  block: TranscriptBlock,
  stopReason: string | null = 'tool_use',
) => entry('assistant', [block], { stopReason });
const ends = (words: string) => agent(text(words), 'end_turn');
const line = (userKind: UserLineKind, words: string) => entry('user', [text(words)], { userKind });
const operator = (words: string) => line('operator', words);
const results = (...blocks: TranscriptBlock[]) => entry('user', blocks, { userKind: 'other' });

const only = (entries: TranscriptEntry[]): Turn => {
  const turns = groupTurns(entries);
  expect(turns).toHaveLength(1);
  return turns[0];
};
/** The items in short: the text, or the label of a fold. */
const shape = (turn: Turn) => turn.items.map(
  (item) => `${item.kind}: ${item.kind === 'work' ? item.label : item.text}`,
);
const folds = (turn: Turn) => turn.items.filter((item): item is Work => item.kind === 'work');
const made = (tool: ToolKind, count = 1): ToolCall[] =>
  Array.from(
    { length: count },
    () => ({ id: null, name: '', tool, target: null, input: '', result: null, isError: false, questions: [] }),
  );

describe('where a turn starts', () => {
  it('is at each message of the operator', () => {
    const first = operator('Fix the test');
    const turns = groupTurns([first, agent(text('Looking')), operator('And the docs'), agent(text('Writing'))]);
    expect(turns.map((turn) => turn.said?.text)).toEqual(['Fix the test', 'And the docs']);
    expect(turns.map(shape)).toEqual([['prose: Looking'], ['prose: Writing']]);
    expect(turns[0].said?.atMs).toBe(first.timestampMs);
    expect(turns.map((turn) => turn.startCut)).toEqual([false, false]);
  });

  it.each<UserLineKind>([
    'command',
    'shell',
    'compaction',
    'interruption',
    'notification',
    'other',
  ])('is not at a line of kind %s', (kind) => {
    expect(groupTurns([operator('Go'), agent(text('One')), line(kind, 'words'), agent(text('Two'))])).toHaveLength(1);
  });

  it('is not at a line of no kind, whose words are not shown as anyone’s', () => {
    const turn = only([
      operator('Go'),
      entry('user', [text('Who?')]),
      entry('system', [text('Nor this')], { userKind: null }),
      agent(text('One')),
    ]);
    expect(shape(turn)).toEqual(['prose: One']);
  });

  it('is cut when the operator’s line is not there, which only the first turn can be', () => {
    const turns = groupTurns([agent(text('Going on')), operator('Next'), agent(text('Right'))]);
    expect(turns.map((turn) => [turn.startCut, turn.said?.text ?? null])).toEqual([[true, null], [false, 'Next']]);
    expect(shape(turns[0])).toEqual(['prose: Going on']);
  });

  it('keeps every text of the message, and a message that has none', () => {
    const turns = groupTurns([
      entry('user', [text('One'), text('Two')], { userKind: 'operator' }),
      entry('user', [], { userKind: 'operator' }),
    ]);
    expect(turns.map((turn) => turn.said?.text)).toEqual(['One\n\nTwo', '']);
  });

  it('is not at results alone, whatever their line is called', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      entry('user', [result('a', 'done')], { userKind: 'operator' }),
    ]);
    expect(folds(turn)[0].calls[0].result).toBe('done');
  });
});

describe('what folds', () => {
  it('is calls and results in a row, across entries, until prose', () => {
    const turn = only([
      operator('Go'),
      agent(text('First')),
      agent(call('a')),
      results(result('a')),
      agent(call('b', 'read')),
      results(result('b')),
      agent(text('Then')),
      agent(call('c', 'edit')),
      results(result('c')),
    ]);
    expect(shape(turn)).toEqual([
      'prose: First',
      'work: Ran 1 command, read 1 file',
      'prose: Then',
      'work: Edited 1 file',
    ]);
    expect(folds(turn)[0].calls.map((c) => [c.id, c.result])).toEqual([['a', 'ok'], ['b', 'ok']]);
  });

  it('is the same when one entry holds it all', () => {
    const turn = only([operator('Go'), entry('assistant', [text('First'), call('a'), call('b'), text('Then')])]);
    expect(shape(turn)).toEqual(['prose: First', 'work: Ran 2 commands', 'prose: Then']);
  });

  it('is not parted by thinking or by blank text, which are left out', () => {
    const turn = only([operator('Go'), agent(call('a')), agent(thinking('Hm')), agent(text(' \n')), agent(call('b'))]);
    expect(shape(turn)).toEqual(['work: Ran 2 commands']);
  });

  it('is parted by what was said or noted in between, but its results still find their calls', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      line('command', '/cost'),
      agent(call('b')),
      results(result('b', 'two'), result('a', 'one')),
    ]);
    expect(shape(turn)).toEqual(['work: Ran 1 command', 'said: /cost', 'work: Ran 1 command']);
    expect(folds(turn).map((fold) => fold.calls[0].result)).toEqual(['one', 'two']);
  });

  it('says what a call was and how it went', () => {
    const questions = [{ text: 'Which?', choices: ['This', 'That'] }];
    const turn = only([
      operator('Go'),
      agent(call('a', 'question', { name: 'Ask', inputPreview: '{"q":1}', target: 'Which?', questions })),
      results(result('a', 'That', true)),
    ]);
    expect(folds(turn)[0].calls).toEqual([
      {
        id: 'a',
        name: 'Ask',
        tool: 'question',
        target: 'Which?',
        input: '{"q":1}',
        result: 'That',
        isError: true,
        questions,
      },
    ]);
  });

  it('counts the calls that failed', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      agent(call('b')),
      agent(call('c')),
      results(result('a', 'x', true), result('b'), result('c', 'y', true)),
    ]);
    expect(folds(turn)[0].failed).toBe(2);
  });
});

describe('a result', () => {
  it('goes to its call by id, in whatever order they come', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      agent(call('b')),
      results(result('b', 'of b')),
      results(result('a', 'of a')),
    ]);
    expect(folds(turn)[0].calls.map((c) => c.result)).toEqual(['of a', 'of b']);
  });

  it('goes by order without one', () => {
    const turn = only([
      operator('Go'),
      agent(call(null)),
      agent(call(null)),
      results(result(null, 'one'), result(null, 'two')),
    ]);
    expect(folds(turn)[0].calls.map((c) => c.result)).toEqual(['one', 'two']);
  });

  it('that has no id goes to a call that has none, before one that will be matched by its own', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      agent(call(null)),
      results(result(null, 'of the second')),
      results(result('a', 'of a')),
    ]);
    expect(folds(turn)[0].calls.map((c) => c.result)).toEqual(['of a', 'of the second']);
  });

  it('that has no id goes to the oldest open call when all have ids', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      agent(call('b')),
      results(result('a', 'of a')),
      results(result(null, 'next')),
    ]);
    expect(folds(turn)[0].calls.map((c) => c.result)).toEqual(['of a', 'next']);
  });

  it('of a call that is not there is left out, and a second one changes nothing', () => {
    const turn = only([
      operator('Go'),
      agent(call('a')),
      results(result('gone', 'lost', true)),
      results(result('a', 'first')),
      results(result('a', 'again', true)),
    ]);
    expect(folds(turn)[0].calls[0].result).toBe('first');
    expect(folds(turn)[0].failed).toBe(0);
  });

  it('changes nothing for a call that already got one by order', () => {
    const turn = only([operator('Go'), agent(call('a')), results(result(null, 'first'), result('a', 'again', true))]);
    expect(folds(turn)[0].calls[0].result).toBe('first');
    expect(folds(turn)[0].failed).toBe(0);
  });

  it('finds its call by id also in an earlier turn, but never by order', () => {
    const turns = groupTurns([
      operator('Go'),
      agent(call('a')),
      agent(call(null)),
      operator('Wait'),
      agent(call(null)),
      results(result('a', 'of a', true)),
      results(result(null, 'of mine')),
    ]);
    expect(turns.map((turn) => folds(turn)[0].calls.map((c) => c.result))).toEqual([['of a', null], ['of mine']]);
    expect(folds(turns[0])[0].failed).toBe(1);
  });
});

describe('workLabel', () => {
  it('names each kind in its order, once, with a capital only at the start', () => {
    const kinds: ToolKind[] = ['other', 'question', 'agent', 'web', 'search', 'edit', 'read', 'command'];
    expect(workLabel(kinds.flatMap((kind) => made(kind)))).toBe(
      'Ran 1 command, read 1 file, edited 1 file, ran 1 search, opened 1 web page, started 1 agent, asked 1 question, used 1 other tool',
    );
    expect(workLabel(kinds.flatMap((kind) => made(kind, 2)))).toBe(
      'Ran 2 commands, read 2 files, edited 2 files, ran 2 searches, opened 2 web pages, started 2 agents, asked 2 questions, used 2 other tools',
    );
  });

  it('leaves out the kinds there are none of', () => {
    expect(
      workLabel([...made('agent'), ...made('command', 2), ...made('read', 3)]),
    ).toBe('Ran 2 commands, read 3 files, started 1 agent');
    expect(workLabel(made('other', 3))).toBe('Used 3 other tools');
    expect(workLabel([])).toBe('');
  });
});

/** How a turn stands: its ending, its summary and everything else that is shown. */
const standing = (turn: Turn) => ({ ending: turn.ending, summary: turn.summary?.text ?? null, items: shape(turn) });

describe('an ending', () => {
  it('is finished when the agent ended its turn, with its prose as the summary and nowhere else', () => {
    const turn = only([
      operator('Go'),
      agent(text('Looking')),
      agent(call('a')),
      results(result('a')),
      ends('All done'),
    ]);
    expect(standing(turn)).toEqual({
      ending: 'finished',
      summary: 'All done',
      items: ['prose: Looking', 'work: Ran 1 command'],
    });
  });

  it('has every text of its last entry as one summary', () => {
    const turn = only([
      operator('Go'),
      entry('assistant', [text('One'), thinking('Hm'), text('Two')], { stopReason: 'end_turn' }),
    ]);
    expect(standing(turn)).toEqual({ ending: 'finished', summary: 'One\n\nTwo', items: [] });
  });

  it.each([
    ['cut', agent(text('Half an ans'), 'max_tokens')],
    ['cut', agent(text('Half an ans'), 'model_context_window_exceeded')],
    ['refused', agent(text('Half an ans'), 'refusal')],
    ['failed', entry('assistant', [text('Half an ans')], { stopReason: 'stop_sequence', apiError: true })],
    ['failed', entry('assistant', [text('Half an ans')], { stopReason: 'end_turn', apiError: true })],
  ] as const)('is %s and has no summary', (ending, last) => {
    expect(standing(only([operator('Go'), last]))).toEqual({ ending, summary: null, items: ['prose: Half an ans'] });
  });

  it('is interrupted at the operator’s interruption, which shows nothing itself', () => {
    const turn = only([
      operator('Go'),
      agent(text('Looking')),
      agent(call('a')),
      line('interruption', '[Request interrupted by user]'),
    ]);
    expect(standing(turn)).toEqual({
      ending: 'interrupted',
      summary: null,
      items: ['prose: Looking', 'work: Ran 1 command'],
    });
  });

  it('is interrupted also in a turn of which nothing else is left', () => {
    const turns = groupTurns([line('interruption', '[Request interrupted by user]'), operator('Go')]);
    expect(turns.map(({ ending, startCut }) => [ending, startCut])).toEqual([['interrupted', true], [null, false]]);
  });

  it.each([
    'tool_use',
    'pause_turn',
    'stop_sequence',
    'something_new',
    '',
    null,
  ])('is not at a stop reason of %o', (reason) => {
    expect(
      standing(only([operator('Go'), agent(text('Hello'), reason)])),
    ).toEqual({ ending: null, summary: null, items: ['prose: Hello'] });
  });

  it('is not yet there when only the thinking of the last message is written', () => {
    const before = [operator('Go'), agent(text('Looking'))];
    expect(only([...before, agent(thinking('Hm'), 'end_turn')]).ending).toBeNull();
    expect(only([...before, agent(thinking('Hm'), 'end_turn'), ends('Done')]).summary?.text).toBe('Done');
    expect(only([...before, agent(thinking('Hm'), 'max_tokens')]).ending).toBe('cut');
  });

  it('is not there while a call has no result, also when the agent says it ended', () => {
    const entries = [operator('Go'), agent(call('a')), agent(call('b')), results(result('b')), ends('Done')];
    expect(standing(only(entries))).toEqual({
      ending: null,
      summary: null,
      items: ['work: Ran 2 commands', 'prose: Done'],
    });
    expect(standing(only([...entries, results(result('a'))]))).toMatchObject({ ending: 'finished', summary: 'Done' });
  });

  it('is not at an entry that also calls something', () => {
    const last = entry('assistant', [text('Done'), call('a')], { stopReason: 'end_turn' });
    expect(only([operator('Go'), last]).ending).toBeNull();
    expect(only([operator('Go'), last, results(result('a'))]).ending).toBeNull();
  });

  it('that failed or was interrupted is one although a call has no result', () => {
    const open = [operator('Go'), agent(call('a'))];
    expect(only([...open, entry('assistant', [text('API Error')], { apiError: true })]).ending).toBe('failed');
    expect(only([...open, line('interruption', 'x')]).ending).toBe('interrupted');
  });

  it('is found also when the result comes after the next message of the operator', () => {
    const turns = groupTurns([operator('Go'), agent(call('a')), ends('Done'), operator('And'), results(result('a'))]);
    expect(turns.map((turn) => turn.ending)).toEqual(['finished', null]);
  });

  it('is that of its own turn', () => {
    const turns = groupTurns([operator('Go'), ends('Done'), operator('More'), agent(text('Hm'))]);
    expect(
      turns.map((turn) => [turn.ending, turn.summary?.text ?? null]),
    ).toEqual([['finished', 'Done'], [null, null]]);
  });
});

describe('after an ending', () => {
  it('a newer one has the summary and the older is prose, in its place', () => {
    const turn = only([
      operator('Go'),
      ends('First'),
      line('notification', 'An agent ended'),
      agent(call('a')),
      results(result('a')),
      ends('Second'),
    ]);
    expect(standing(turn)).toEqual({
      ending: 'finished',
      summary: 'Second',
      items: ['prose: First', 'note: An agent ended', 'work: Ran 1 command'],
    });
  });

  it('a newer one that is not finished leaves no summary', () => {
    const turn = only([operator('Go'), ends('First'), agent(text('Then'), 'max_tokens')]);
    expect(standing(turn)).toEqual({ ending: 'cut', summary: null, items: ['prose: First', 'prose: Then'] });
    expect(
      only([operator('Go'), ends('First'), line('interruption', 'x')]),
    ).toMatchObject({ ending: 'interrupted', summary: null });
  });

  it.each([
    ['prose', text('Then'), ['prose: First', 'prose: Then']],
    ['a call', call('a'), ['prose: First', 'work: Ran 1 command']],
    ['thinking', thinking('Hm'), ['prose: First']],
  ] as const)('%s means going on', (_, block, items) => {
    expect(
      standing(only([operator('Go'), ends('First'), agent(block)])),
    ).toEqual({ ending: null, summary: null, items });
  });

  it.each<UserLineKind>([
    'notification',
    'command',
    'shell',
    'compaction',
    'other',
  ])('a line of kind %s alone changes nothing', (kind) => {
    expect(
      only([operator('Go'), ends('First'), line(kind, 'words')]),
    ).toMatchObject({ ending: 'finished', summary: { text: 'First' } });
  });

  it('a failed or interrupted turn can still finish', () => {
    const failed = entry('assistant', [text('API Error')], { apiError: true });
    expect(standing(only([operator('Go'), failed, ends('Done')]))).toEqual({
      ending: 'finished',
      summary: 'Done',
      items: ['prose: API Error'],
    });
    expect(
      only([operator('Go'), line('interruption', 'x'), ends('Done')]),
    ).toMatchObject({ ending: 'finished', summary: { text: 'Done' } });
  });
});

const helper = (id: string, more: Partial<SessionAgent> = {}): SessionAgent => ({
  id,
  parentId: null,
  toolUseId: null,
  type: null,
  description: null,
  startedMs: null,
  lastMs: null,
  finished: null,
  report: null,
  reportCut: false,
  ...more,
});

describe('a note', () => {
  const notes = (words: string, agents?: SessionAgent[]) =>
    groupTurns([operator('Go'), line('notification', words)], agents)[0].items.map(
      (item) => item.kind === 'note' && [item.text, item.agentId],
    );
  const notice = (inside: string) => `<task-notification>\n${inside}\n<status>completed</status>\n<summary>Agent "Look" completed</summary>\n</task-notification>`;

  it('says that the conversation was compacted, not what it was compacted to', () => {
    expect(
      shape(only([operator('Go'), line('compaction', 'A long summary')])),
    ).toEqual(['note: The conversation was compacted']);
    expect(
      shape(only([operator('Go'), entry('system', [], { userKind: 'compaction' })])),
    ).toEqual(['note: The conversation was compacted']);
  });

  it('is linked to its agent by the call that started it, or by its id', () => {
    const agents = [helper('a1', { toolUseId: 'toolu_1' }), helper('a2')];
    expect(
      notes(notice('<task-id>zz</task-id>\n<tool-use-id>toolu_1</tool-use-id>'), agents),
    ).toEqual([['Agent "Look" completed', 'a1']]);
    expect(notes(notice('<task-id>a2</task-id>'), agents)).toEqual([['Agent "Look" completed', 'a2']]);
  });

  it('is plain when there is no such agent, or only its report names one', () => {
    const agents = [helper('a1', { toolUseId: 'toolu_1' })];
    const report = '<result>About <task-id>a1</task-id> and <summary>more</summary></result>';
    expect(notes(notice('<task-id>b7</task-id>'), agents)).toEqual([['Agent "Look" completed', null]]);
    expect(notes(notice('<task-id>a1</task-id>'))).toEqual([['Agent "Look" completed', null]]);
    expect(
      notes(`<task-notification><task-id>b7</task-id>${report}</task-notification>`, agents),
    ).toEqual([['A background task reported', null]]);
  });

  it('is one short line whatever it was given', () => {
    expect(notes('Plain words\nand more')).toEqual([['Plain words', null]]);
    expect(notes('<odd>thing</odd>')).toEqual([['A background task reported', null]]);
    expect(notes('<task-notification><summary> Two\n lines </summary>')).toEqual([['Two lines', null]]);
    const [[long]] = notes('x'.repeat(3_000_000)) as [string][];
    expect(long).toMatch(/^x{299}…$/);
    expect(
      shape(only([operator('Go'), entry('user', [], { userKind: 'notification' })])),
    ).toEqual(['note: A background task reported']);
  });
});

describe('what was said in between', () => {
  const said = (kind: UserLineKind, words: string) => shape(only([operator('Go'), line(kind, words)]));

  it('is what the operator sent while the agent worked; after an ending that starts a turn', () => {
    expect(said('queued', 'And the docs')).toEqual(['said: And the docs']);
    const turns = groupTurns([operator('Go'), agent(text('Looking')), line('queued', 'Use tabs'), ends('Done'), line('queued', 'Now push'), agent(text('Pushing'))]);
    expect(turns.map((turn) => [turn.said?.text, turn.ending, shape(turn)])).toEqual([
      ['Go', 'finished', ['prose: Looking', 'said: Use tabs']],
      ['Now push', null, ['prose: Pushing']],
    ]);
    expect(groupTurns([line('queued', 'First')]).map((turn) => [turn.said?.text, turn.startCut])).toEqual([['First', false]]);
  });

  it('is a command as it was typed', () => {
    expect(said('command', '/compact now')).toEqual(['said: /compact now']);
    expect(
      said(
        'command',
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>fast</command-args>',
      ),
    ).toEqual([
      'said: /model fast',
    ]);
    expect(said('command', '<command-name>/cost</command-name><command-args></command-args>')).toEqual(['said: /cost']);
    expect(said('shell', '<bash-input>ls -l</bash-input>')).toEqual(['said: ! ls -l']);
  });

  it('is not what such a command printed', () => {
    for (const tag of ['local-command-stdout', 'local-command-caveat', 'bash-stdout', 'bash-stderr']) {
      expect(said('command', `<${tag}>Output</${tag}>`)).toEqual([]);
      expect(said('shell', `<${tag}>Output</${tag}>`)).toEqual([]);
    }
    expect(said('command', ' ')).toEqual([]);
  });
});

describe('keys', () => {
  const keysOf = (turns: Turn[]) =>
    turns.flatMap(
      ({ key, said, items, summary }) => [
        key,
        ...(said ? [said.key] : []),
        ...items.map((item) => item.key),
        ...(summary ? [summary.key] : []),
      ],
    );
  const talk = () => [
    agent(text('Before')),
    operator('Go'),
    entry('assistant', [text('One'), call('a'), text('Two'), call('b')]),
    results(result('a'), result('b')),
    ends('First'),
    line('notification', 'An agent ended'),
    line('command', '/cost'),
    entry('assistant', [text('Second'), text('part')], { stopReason: 'end_turn' }),
    operator('More'),
    agent(call('c')),
    line('compaction', 'x'),
    agent(call('d')),
    ends('Third'),
  ];
  const uuids: [string, (i: number) => unknown][] = [
    ['are their own', (i) => `id-${i}`],
    ['repeat', (i) => `id-${i % 2}`],
    ['are missing', () => undefined],
    ['are empty', () => ''],
    ['look like keys', (i) => ['0:a', 'a', '0:0:a', '1:a'][i % 4]],
    ['are huge', () => 'x'.repeat(100_000)],
    ['are of other types', (i) => [null, 7, {}, ['id']][i % 4]],
  ];

  it.each(uuids)('are unique and stay when entries are added, if uuids %s', (_, uuid) => {
    const entries = talk().map((one, i) => ({ ...one, uuid: uuid(i) as string }));
    const all = keysOf(groupTurns(entries));
    expect(all).toHaveLength(18);
    expect(new Set(all).size).toBe(all.length);
    for (const key of all) expect(key.length).toBeLessThan(300);
    // A text that is the summary for now keeps its key as prose; other texts of that entry get theirs then.
    for (let i = 1; i < entries.length; i++) {
      for (const key of keysOf(groupTurns(entries.slice(0, i)))) expect(all).toContain(key);
    }
  });

  it('are made from the uuid, so that entries before do not change them', () => {
    const entries = talk();
    const fromOperator = keysOf(groupTurns(entries.slice(1)));
    expect(keysOf(groupTurns(entries))).toEqual(expect.arrayContaining(fromOperator));
  });
});

describe('agentsOf', () => {
  const turn = () => only([
    operator('Go'),
    agent(call('t1', 'agent')),
    agent(call('t2', 'agent')),
    agent(call(null, 'agent')),
    results(result('t1')),
  ]);
  const ids = (agents: SessionAgent[]) => agentsOf(turn(), agents).map(({ id }) => id);

  it('is those that calls of the turn started, newest first, and unknown times last', () => {
    expect(
      ids([
        helper('none', { toolUseId: 't2' }),
        helper('old', { toolUseId: 't1', startedMs: 10 }),
        helper('new', { toolUseId: 't2', startedMs: 20 }),
        helper('other', { toolUseId: 't9', startedMs: 30 }),
        helper('unplaced', { startedMs: 40 }),
      ]),
    ).toEqual(['new', 'old', 'none']);
  });

  it('has nested ones after their parent, at any depth, however new they are', () => {
    expect(
      ids([
        helper('deep', { parentId: 'child', startedMs: 99 }),
        helper('late', { parentId: 'old', startedMs: 98 }),
        helper('child', { parentId: 'old', toolUseId: 'inner', startedMs: 97 }),
        helper('old', { toolUseId: 't1', startedMs: 10 }),
        helper('new', { toolUseId: 't2', startedMs: 20 }),
        helper('stray', { parentId: 'gone', startedMs: 30 }),
      ]),
    ).toEqual(['new', 'old', 'late', 'child', 'deep']);
  });

  it('has one whose parent is not known by its own call, and each one once', () => {
    expect(
      ids([helper('a', { toolUseId: 't1', parentId: 'gone' }), helper('b', { toolUseId: 't2', parentId: 'a' })]),
    ).toEqual(['a', 'b']);
  });

  it('has one after its parent also when it is newer and the turn’s own call started it', () => {
    const child = helper('b', { toolUseId: 't2', parentId: 'a', startedMs: 9 });
    expect(ids([child, helper('a', { toolUseId: 't1', startedMs: 1 })])).toEqual(['a', 'b']);
  });

  it('takes a time that is none for an unknown one', () => {
    for (const startedMs of [NaN, Infinity, '99' as unknown as number]) {
      const odd = helper('odd', { toolUseId: 't1', startedMs });
      const old = helper('old', { toolUseId: 't1', startedMs: 1 });
      expect(ids([odd, old, helper('new', { toolUseId: 't2', startedMs: 2 })])).toEqual(['new', 'old', 'odd']);
    }
  });

  it('takes no time with many of one id', () => {
    const many = Array.from({ length: 10_000 }, () => helper('a', { toolUseId: 't1' }));
    const below = Array.from({ length: 10_000 }, (_, i) => helper(`n${i}`, { parentId: 'a' }));
    const start = performance.now();
    expect(ids([...many, ...below])).toHaveLength(20_000);
    expect(performance.now() - start).toBeLessThan(300);
  });

  it('ends with agents that name each other, or themselves, as their parent', () => {
    expect(ids([helper('a', { toolUseId: 't1', parentId: 'b' }), helper('b', { parentId: 'a' })])).toEqual(['a', 'b']);
    expect(ids([helper('a', { toolUseId: 't1', parentId: 'a' })])).toEqual(['a']);
    expect(
      ids([
        helper('a', { toolUseId: 't1' }),
        helper('a', { toolUseId: 't2', startedMs: 5 }),
        helper('c', { parentId: 'a' }),
      ]),
    ).toEqual(['a', 'c', 'a']);
  });

  it('can be a very deep nest', () => {
    const chain = Array.from(
      { length: 20_000 },
      (_, i) => helper(`n${i}`, i === 0 ? { toolUseId: 't1' } : { parentId: `n${i - 1}` }),
    );
    expect(ids(chain.reverse()).at(-1)).toBe('n19999');
  });

  it('is not put off by odd agents', () => {
    const odd = [
      null,
      7,
      'x',
      [],
      {},
      { id: 3, toolUseId: {}, parentId: [], startedMs: 'now' },
    ] as unknown as SessionAgent[];
    expect(ids([...odd, helper('a', { toolUseId: 't1', startedMs: NaN })])).toEqual(['a']);
    for (const none of [null, undefined, 'x', {}]) expect(ids(none as unknown as SessionAgent[])).toEqual([]);
  });
});

describe('a transcript nobody promised anything about', () => {
  const junk: unknown[] = [
    undefined,
    null,
    0,
    -1,
    NaN,
    Infinity,
    1e308,
    '',
    'constructor',
    true,
    [],
    {},
    [null],
    [[]],
    [{}],
    { length: 3 },
    'x'.repeat(100_000),
  ];
  const good = (): TranscriptEntry[] => [
    operator('Go'),
    entry(
      'assistant',
      [thinking('Hm'), text('Looking'), call('a', 'question', { questions: [{ text: 'Q', choices: ['A'] }] })],
    ),
    results(result('a')),
    line('notification', '<task-notification><task-id>a1</task-id>'),
    line('command', '<command-name>/x'),
    line('interruption', 'x'),
    line('compaction', 'x'),
    entry('assistant', [text('Nearly')], { stopReason: 'end_turn', apiError: false }),
  ];

  it('cannot stop the rest from being shown, whatever one field of it is', () => {
    let tried = 0;
    const check = (entries: unknown[]) => {
      tried++;
      const turns = groupTurns([...entries, operator('Last'), ends('Shown')] as TranscriptEntry[], [helper('a1')]);
      expect(turns.at(-1)).toMatchObject({ said: { text: 'Last' }, ending: 'finished', summary: { text: 'Shown' } });
      for (const turn of turns) {
        agentsOf(turn, [helper('a1')]);
        for (const item of turn.items) {
          if (item.kind !== 'work') expect(typeof item.text).toBe('string');
          else {
            expect(item.label).not.toBe('');
            expect(item.calls.every((c) => typeof c.input === 'string' && Array.isArray(c.questions))).toBe(true);
          }
        }
      }
    };
    const swapIn = (entries: unknown[], target: Record<string, unknown>) => {
      for (const field of Object.keys(target)) {
        const was = target[field];
        for (const value of junk) {
          target[field] = value;
          check(entries);
        }
        target[field] = was;
      }
    };
    for (let i = 0; i < good().length; i++) {
      for (const value of junk) check(good().map((one, j) => (i === j ? value : one)));
      const entries = good();
      swapIn(entries, entries[i] as unknown as Record<string, unknown>);
      for (const block of entries[i].blocks) {
        swapIn(entries, block as unknown as Record<string, unknown>);
        const asked = block.kind === 'tool_use' ? block.questions?.[0] : undefined;
        if (asked) swapIn(entries, asked as unknown as Record<string, unknown>);
      }
    }
    expect(tried).toBeGreaterThan(500);
  });

  it('may not be a list at all', () => {
    for (const none of [null, undefined, 'x', 7, {}]) {
      expect(groupTurns(none as unknown as TranscriptEntry[])).toEqual([]);
    }
    expect(groupTurns([operator('Go')], null as unknown as SessionAgent[])).toHaveLength(1);
    expect(
      groupTurns([operator('Go'), line('notification', '<task-id>a')], [null, {}, 7] as unknown as SessionAgent[]),
    ).toHaveLength(1);
  });

  it('gives a call without the newer fields nothing that could be wrong', () => {
    const turn = only([operator('Go'), agent({ kind: 'tool_use', name: 'Bash', inputPreview: '{}' })]);
    expect(folds(turn)[0].calls).toEqual([
      { id: null, name: 'Bash', tool: 'other', target: null, input: '{}', result: null, isError: false, questions: [] },
    ]);
    expect(folds(turn)[0].label).toBe('Used 1 other tool');
  });

  it.each([
    '__proto__',
    'constructor',
    'Command',
    3,
    null,
  ])('takes a call of kind %o for one of another kind', (tool) => {
    expect(folds(only([operator('Go'), agent(call('a', tool as ToolKind))]))[0].label).toBe('Used 1 other tool');
  });

  it('has a question whole or not at all', () => {
    const asked = (questions: unknown) => folds(
      only([operator('Go'), agent(call('a', 'question', { questions }))]),
    )[0].calls[0].questions;
    const whole = { text: 'Q', choices: ['A', 'B'] };
    expect(asked([whole, whole])).toEqual([whole, whole]);
    expect(asked([{ text: 'Q', choices: [] }])).toEqual([{ text: 'Q', choices: [] }]);
    for (const part of [{ text: 'Q' }, { choices: [] }, { text: 'Q', choices: ['A', 3] }, null]) {
      expect(asked([whole, part])).toEqual([]);
    }
    expect(asked(Array(11).fill(whole))).toEqual([]);
    expect(asked([{ text: 'Q', choices: Array(11).fill('A') }])).toEqual([]);
  });

  it('has an error or an end only where it says so exactly', () => {
    const odd = { ...result('a'), isError: 'false' } as unknown as TranscriptBlock;
    expect(folds(only([operator('Go'), agent(call('a')), results(odd)]))[0].failed).toBe(0);
    expect(
      only([operator('Go'), entry('assistant', [text('x')], { apiError: 'no' as unknown as boolean })]).ending,
    ).toBeNull();
    const none = { kind: 'tool_result', toolUseId: 'a' } as unknown as TranscriptBlock;
    expect(folds(only([operator('Go'), agent(call('a')), results(none)]))[0].calls[0].result).toBe('');
  });

  it('has a time only where a date can hold it', () => {
    for (const ms of [null, undefined, '5', NaN, Infinity, 1e308]) {
      expect(only([{ ...operator('Go'), timestampMs: ms as number }]).said?.atMs).toBeNull();
    }
  });

  it('is never changed, and grouped the same each time', () => {
    const freeze = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    };
    const entries = good();
    freeze(entries);
    expect(groupTurns(entries)).toEqual(groupTurns(entries));
  });
});

describe('what reviews look for', () => {
  it('1: a transcript mid-write is going on', () => {
    expect(
      only([operator('Go'), agent(text('Looking'), null), agent(call('a'), null)]),
    ).toMatchObject({ ending: null, summary: null });
    expect(only([operator('Go'), agent(text('Half a wo'), null)])).toMatchObject({ ending: null, summary: null });
    expect(only([operator('Go')])).toMatchObject({ ending: null, summary: null, items: [] });
  });

  it('2: a turn that went on because a background agent finished has one summary, the newer', () => {
    const turn = only([
      operator('Go'),
      agent(call('a', 'agent')),
      results(result('a', 'Started')),
      ends('Waiting for the agent'),
      line('notification', '<task-notification><tool-use-id>a</tool-use-id><summary>It ended</summary>'),
      agent(thinking('Hm'), 'end_turn'),
      ends('All of it is done'),
    ]);
    expect(standing(turn)).toEqual({
      ending: 'finished',
      summary: 'All of it is done',
      items: ['work: Started 1 agent', 'prose: Waiting for the agent', 'note: It ended'],
    });
  });

  // The quickest of a few, so that a busy machine does not decide.
  const quickest = (run: () => unknown) =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const start = performance.now();
        run();
        return performance.now() - start;
      }),
    );

  it('4: ten thousand entries, in one turn or in many, take no time', () => {
    const round = (i: number) => [
      agent(text(`Step ${i}`)),
      agent(call(`c${i}`)),
      results(result(`c${i}`)),
      ends(`Part ${i}`),
    ];
    const rounds = Array.from({ length: 2500 }, (_, i) => round(i));
    const one = [operator('Go'), ...rounds.flat()];
    const many = rounds.flatMap((entries, i) => [operator(`Go ${i}`), ...entries]);
    expect(groupTurns(one)[0].items).toHaveLength(2500 * 3 - 1);
    expect(groupTurns(many)).toHaveLength(2500);
    expect(quickest(() => groupTurns(one))).toBeLessThan(200);
    expect(quickest(() => groupTurns(many))).toBeLessThan(200);
  });

  it('4: calls in great number, with results in the worst order or with one id for all, take no time', () => {
    const count = 40_000;
    const list = (make: (i: number) => TranscriptBlock) => Array.from({ length: count }, (_, i) => make(i));
    const byOrder = [
      operator('Go'),
      entry('assistant', list((i) => call(`c${i}`))),
      results(...list(() => result(null))),
    ];
    const noIds = [operator('Go'), entry('assistant', list(() => call(null))), results(...list(() => result(null)))];
    const sameId = [operator('Go'), entry('assistant', list(() => call('c'))), results(...list(() => result('c')))];
    for (const entries of [byOrder, noIds, sameId]) {
      expect(folds(only(entries))[0].calls.every((c) => c.result === 'ok')).toBe(true);
      expect(quickest(() => groupTurns(entries))).toBeLessThan(200);
    }
  });

  it('4: a 2 MB result is handed on as it is', () => {
    const huge = 'x'.repeat(2_000_000);
    const entries = [operator('Go'), agent(call('a')), results(result('a', huge)), ends('Done')];
    expect(folds(only(entries))[0].calls[0].result).toBe(huge);
    expect(only(entries).ending).toBe('finished');
    expect(quickest(() => groupTurns(entries))).toBeLessThan(50);
  });
});

describe('a read that begins inside a turn', () => {
  it('gives the turn the same key wherever it begins', () => {
    const list = Array.from({ length: 30 }, (_, i) => agent(text(`t${i}`)));
    const keys = [0, 1, 7, 20].map((from) => groupTurns(list.slice(from))[0].key);
    expect(new Set(keys).size).toBe(1);
    expect(groupTurns([...list, operator('Next'), ends('Done')]).map((turn) => turn.key)[0]).toBe(keys[0]);
  });

  it('is not one when it begins with a command that began the turn', () => {
    const skill = line('command', '<command-name>/review</command-name>\n<command-args>the diff</command-args>');
    const [turn] = groupTurns([skill, agent(text('Reviewing.')), ends('Done.')]);
    expect(turn.said?.text).toBe('/review the diff');
    expect(turn.startCut).toBe(false);
    expect(turn.ending).toBe('finished');
    expect(shape(turn)).toEqual(['prose: Reviewing.']);
    expect(groupTurns([line('shell', '<bash-input>ls</bash-input>')])[0].said?.text).toBe('! ls');
  });

  it('shows later commands where they were, and what a command printed not at all', () => {
    const [turn, ...more] = groupTurns([
      line('command', '<local-command-stdout>x</local-command-stdout>'),
      line('command', '<command-name>/clear</command-name>'),
      line('command', '<command-name>/review</command-name>'),
      ends('Done.'),
    ]);
    expect(more).toEqual([]);
    expect(turn.said?.text).toBe('/clear');
    expect(shape(turn)).toEqual(['said: /review']);
  });
});

describe('a gap between two reads', () => {
  it('is said, and nothing after it belongs to what is before it', () => {
    const turns = groupTurns([operator('One'), agent(call('a')), GAP, results(result('a')), agent(text('In the middle.')), operator('Two')]);
    expect(turns.map((turn) => [turn.said?.text ?? null, turn.startCut, turn.ending])).toEqual([['One', false, null], [null, true, null], ['Two', false, null]]);
    expect(shape(turns[0]).at(-1)).toMatch(/note: .*not shown/);
    expect(folds(turns[0])[0].calls[0].result).toBeNull();
    expect(new Set(turns.map((turn) => turn.key)).size).toBe(3);
  });

  it('does not say of a turn before it that it was interrupted or went on', () => {
    const turns = groupTurns([operator('One'), ends('Done.'), GAP, line('interruption', 'x'), operator('Two')]);
    expect(turns[0].ending).toBe('finished');
    expect(turns[0].summary?.text).toBe('Done.');
  });

  it('is nothing before everything else, and cannot be written in a transcript', () => {
    expect(groupTurns([GAP, operator('One')]).map((turn) => turn.said?.text)).toEqual(['One']);
    expect(groupTurns([operator('One'), structuredClone(GAP), agent(text('On it.'))])).toHaveLength(1);
  });
});

describe('a turn that ended though a call in it has no result', () => {
  const ended = [operator('One'), agent(call('a')), ends('Done.')];

  it('is still going while it is the last, whatever else is known', () => {
    expect(groupTurns(ended)[0].ending).toBeNull();
    expect(groupTurns(ended, [], false)[0].ending).toBeNull();
  });

  it('has finished once the agent has answered something later', () => {
    const turns = groupTurns([...ended, operator('Two'), agent(text('On it.'))]);
    expect(turns[0].ending).toBe('finished');
    expect(turns[0].summary?.text).toBe('Done.');
    expect(shape(turns[0])).toEqual(['work: Ran 1 command']);
    expect(turns[1].ending).toBeNull();
  });

  it('has finished when another began after it and the session is not live', () => {
    const list = [...ended, operator('Two')];
    expect(groupTurns(list)[0].ending).toBeNull();
    expect(groupTurns(list, [], false)[0].ending).toBe('finished');
  });

  it('has not when it did not say that it had', () => {
    const turns = groupTurns([operator('One'), agent(text('Well.')), agent(call('a')), operator('Two'), ends('Done.')], [], false);
    expect(turns[0].ending).toBeNull();
    expect(turns[0].summary).toBeNull();
  });
});

describe('the label while calls have no result', () => {
  const calls = (...list: [ToolKind, boolean][]): ToolCall[] =>
    list.map(([tool, hasResult]) => ({ ...made(tool)[0], result: hasResult ? 'ok' : null }));

  it('says what is being done while the agent works', () => {
    expect(workLabel(calls(['command', false]), true)).toBe('Running 1 command');
    expect(workLabel(calls(['command', true], ['command', true], ['command', false]), true)).toBe('Ran 2 commands, running 1 command');
    expect(workLabel(calls(['read', true], ['edit', false], ['agent', false], ['question', false]), true)).toBe(
      'Read 1 file, editing 1 file, starting 1 agent, asking 1 question',
    );
  });

  it('does not say that it was done, nor that it is, when the agent does not work', () => {
    expect(workLabel(calls(['command', false]), false)).toBe('1 command without a result');
    expect(workLabel(calls(['command', true], ['read', false], ['read', false]), false)).toBe('Ran 1 command, 2 files without a result');
    expect(workLabel(calls(['question', false]), false)).toBe('Asking 1 question');
  });

  it('is as ever when every call has one, or when nothing is said of it', () => {
    expect(workLabel(calls(['command', true]), true)).toBe('Ran 1 command');
    expect(workLabel(calls(['command', false]))).toBe('Ran 1 command');
  });
});

describe('groupTurnsWithTail', () => {
  afterEach(() => onGroupTurns(null));

  const partial = (words: string, id = 'p1'): TranscriptEntry => ({
    uuid: `partial:${id}`,
    timestampMs: null,
    role: 'assistant',
    model: null,
    blocks: [{ kind: 'text', text: words }],
  });

  const checkEqual = (
    settled: readonly TranscriptEntry[],
    liveEntries: readonly TranscriptEntry[],
    partials: readonly TranscriptEntry[],
    agents: readonly SessionAgent[] = [],
  ) => {
    for (const isLive of [true, false]) {
      const expected = groupTurns([...settled, ...liveEntries, ...partials], agents, isLive);
      const actual = groupTurnsWithTail(settled, liveEntries, partials, agents, isLive);
      expect(actual).toEqual(expected);
    }
  };

  it('matches groupTurns on finished turn + partial, GAP + partial, empty + partial, pending operator + partial, and mid-turn tool calls + partial', () => {
    // 1. Finished turn + partial (reopens the finished turn)
    checkEqual([operator('One'), ends('Done 1'), operator('Two'), ends('Done 2')], [], [partial('Actually...')]);
    checkEqual([operator('Only'), ends('Done')], [], [partial('More')]);

    // 2. GAP + partial (trailing GAP, leading GAP, GAP in live)
    checkEqual([operator('One'), ends('Done'), GAP], [], [partial('After gap')]);
    checkEqual([GAP], [], [partial('Only after gap')]);
    checkEqual([operator('One'), ends('Done')], [GAP], [partial('After live gap')]);
    checkEqual([operator('One'), GAP, agent(text('Mid'))], [], [partial('Streaming')]);

    // 3. Empty transcript + partial
    checkEqual([], [], [partial('Hello')]);
    checkEqual([], [operator('Fresh')], [partial('Hi')]);

    // 4. Pending operator message + partial
    checkEqual([operator('One'), ends('Done 1')], [operator('Two')], [partial('Answering two')]);
    checkEqual([operator('One'), ends('Done 1'), operator('Two')], [], [partial('Answering two')]);

    // 5. Mid-turn tool calls + partial (with and without ids, answered and unanswered)
    checkEqual(
      [operator('One'), ends('Done 1'), operator('Two'), agent(call('t1')), results(result('t1')), agent(call('t2'))],
      [],
      [partial('Running t2...')],
    );
    checkEqual(
      [operator('One'), ends('Done 1')],
      [operator('Two'), agent(call(null)), results(result(null)), agent(call('t3'))],
      [partial('Still going')],
    );

    // 6. Cross-turn tool_result and pending-call finished turn flipping past=true
    checkEqual([operator('One'), agent(call('late')), ends('Done')], [operator('Two'), results(result('late'))], [partial('Ok')]);
    checkEqual([operator('One'), agent(call('open')), ends('Done')], [operator('Two')], [partial('On it')]);
    checkEqual([operator('One'), agent(call('open')), ends('Done'), operator('Two')], [], [partial('On it')]);
  });

  it('produces the exact same Turn[] as groupTurns across every possible (settled, live, partial) split', () => {
    const agents = [helper('a1', { toolUseId: 'toolu_1' }), helper('a2')];
    const sharedUuid = 'dup-id';
    const all: TranscriptEntry[] = [
      agent(text('Cut start'), null),
      operator('Turn 1', ),
      agent(call('c1')),
      results(result('c1', 'ok')),
      ends('Finished 1'),
      line('queued', 'Queued after end'),
      agent(call('c2')),
      line('notification', '<task-notification><tool-use-id>toolu_1</tool-use-id><summary>Agent finished</summary></task-notification>'),
      line('command', '<command-name>/cost</command-name>'),
      ends('Finished 2 with open call'),
      GAP,
      agent(text('After gap')),
      { ...operator('Turn 4 dup'), uuid: sharedUuid },
      { ...agent(call('c4')), uuid: sharedUuid },
      results(result('c4', 'err', true)),
      line('queued', 'Mid-turn steer'),
      line('interruption', '[Request interrupted by user]'),
      { ...operator('Turn 5'), uuid: sharedUuid },
      agent(call(null)),
      results(result(null, 'unordered')),
      agent(text('Streaming part')),
    ];

    for (let i = 0; i <= all.length; i++) {
      const settled = all.slice(0, i);
      for (let j = i; j <= all.length; j++) {
        const liveEntries = all.slice(i, j);
        const partials = all.slice(j);
        for (const isLive of [true, false]) {
          expect(
            groupTurnsWithTail(settled, liveEntries, partials, agents, isLive),
            `split (${i}, ${j}) live=${isLive}`,
          ).toEqual(groupTurns(all, agents, isLive));
        }
      }
    }
  });

  it('processes only the open turn when streaming partials on a 2,000-entry session', () => {
    const turns = Array.from({ length: 500 }, (_, i) => [
      operator(`Turn ${i}`),
      agent(call(`c${i}`)),
      results(result(`c${i}`)),
      ends(`Done ${i}`),
    ]).flat();
    // 2,000 settled entries (500 finished turns) + 1 active open turn
    const settled = [...turns, operator('Active turn'), agent(call('active-1')), results(result('active-1'))];
    expect(settled.length).toBe(2003);

    const seen: GroupTurnsMetrics[] = [];
    onGroupTurns((m) => seen.push(m));

    // Initial pass populates cache
    const initial = groupTurnsWithTail(settled, [], [], [], true);
    expect(initial).toHaveLength(501);
    expect(seen.at(-1)).toEqual({ entriesProcessed: 2003, totalEntries: 2003, usedCache: false });

    // Streaming 20 partial chunks processes only the 3 open-turn entries + 1 partial = 4 entries each
    let textSoFar = '';
    for (let i = 0; i < 20; i++) {
      textSoFar += `word${i} `;
      const p = [partial(textSoFar)];
      const resultTurns = groupTurnsWithTail(settled, [], p, [], true);
      expect(resultTurns).toHaveLength(501);
      expect(seen.at(-1)).toEqual({ entriesProcessed: 4, totalEntries: 2004, usedCache: true });
    }
    expect(groupTurnsWithTail(settled, [], [partial(textSoFar)], [], true)).toEqual(
      groupTurns([...settled, partial(textSoFar)], [], true),
    );
  });

  it('freezes all settled turns when liveEntries starts a brand-new turn', () => {
    const settled = [
      operator('Huge turn'),
      ...Array.from({ length: 1998 }, (_, i) => agent(text(`line ${i}`))),
      ends('Done.'),
    ];
    expect(settled).toHaveLength(2000);
    const liveEntries = [operator('New turn')];

    const seen: GroupTurnsMetrics[] = [];
    onGroupTurns((m) => seen.push(m));

    groupTurnsWithTail(settled, [], [], [], true);
    expect(seen.at(-1)?.entriesProcessed).toBe(2000);

    // First partial with new live turn: extends with 1 live entry + replays 2 entries
    groupTurnsWithTail(settled, liveEntries, [partial('Hi')], [], true);
    expect(seen.at(-1)!.entriesProcessed).toBeLessThanOrEqual(5);
    expect(seen.at(-1)!.usedCache).toBe(true);

    // Subsequent partial chunks reuse the live prefix: processes only 2 entries (operator + partial)
    const out = groupTurnsWithTail(settled, liveEntries, [partial('Hi there!')], [], true);
    expect(seen.at(-1)).toEqual({ entriesProcessed: 2, totalEntries: 2002, usedCache: true });
    expect(out).toEqual(groupTurns([...settled, ...liveEntries, partial('Hi there!')], [], true));
  });

  it('captures turn.model from the first non-empty assistant model identically in groupTurns and groupTurnsWithTail', () => {
    const settled = [
      operator('First'),
      entry('assistant', [text('Synthetic')], { model: '<synthetic>' }),
      entry('assistant', [text('Answer 1')], { model: 'claude-opus-4-6', stopReason: 'end_turn' }),
      operator('Second'),
      entry('assistant', [call('c1')], { model: 'gemini-4-neon-high' }),
      results(result('c1')),
    ];
    const liveEntries = [entry('assistant', [text('Following up')], { model: 'claude-sonnet-4-6' })];
    const partials = [partial('streaming...')];

    const full = groupTurns([...settled, ...liveEntries, ...partials], [], true);
    const tail = groupTurnsWithTail(settled, liveEntries, partials, [], true);
    expect(tail).toEqual(full);
    expect(full.map((t) => t.model)).toEqual(['claude-opus-4-6', 'gemini-4-neon-high']);

    // Starting a new turn with a different model preserves frozen earlier turn models too.
    const settledDone = [
      operator('First'),
      entry('assistant', [text('Done 1')], { model: 'claude-opus-4-6', stopReason: 'end_turn' }),
    ];
    const nextLive = [operator('Second'), entry('assistant', [text('Done 2')], { model: 'gemini-4-neon-xhigh' })];
    expect(groupTurnsWithTail(settledDone, nextLive, [], [], true)).toEqual(groupTurns([...settledDone, ...nextLive], [], true));
    expect(groupTurnsWithTail(settledDone, nextLive, [], [], true).map((t) => t.model)).toEqual([
      'claude-opus-4-6',
      'gemini-4-neon-xhigh',
    ]);
  });
});
