// The conversations of the mock backend: one of every kind of turn, with the agents it started.
// Used by mock.ts only, and deleted with it.

import type { SessionAgent, SessionSummary, ToolKind, ToolQuestion, TranscriptBlock, TranscriptEntry, UserLineKind } from './types';

export type MockEnding = 'finished' | 'working' | 'approval' | 'question' | 'interrupted' | 'cut' | 'refused' | 'failed' | 'stopped';

const SEC = 1000;
const MIN = 60 * SEC;

interface Call {
  name: string;
  tool: ToolKind;
  target: string;
  input: unknown;
  result?: string;
  isError?: boolean;
  questions?: ToolQuestion[];
}

/** Every entry of a session, oldest first. */
export function mockTranscript(s: SessionSummary, ending: MockEnding): TranscriptEntry[] {
  const start = s.startedAtMs ?? s.lastActivityMs - 20 * MIN;
  const list: TranscriptEntry[] = [];
  let atMs = start;
  const add = (role: TranscriptEntry['role'], blocks: TranscriptBlock[], more: Partial<TranscriptEntry> = {}) => {
    list.push({ uuid: `${s.id}-${list.length}`, timestampMs: atMs, role, model: role === 'assistant' ? s.model : null, blocks, ...more });
    atMs += 20 * SEC;
  };
  const user = (userKind: UserLineKind, text: string) => add('user', [{ kind: 'text', text }], { userKind });
  const says = (text: string, stopReason: string | null = 'tool_use', apiError = false) =>
    add('assistant', [{ kind: 'text', text }], { stopReason, apiError });
  let made = 0;
  const run = (...calls: Call[]) => {
    const ids = calls.map(() => `${s.id}-call-${made++}`);
    add(
      'assistant',
      calls.map(({ name, tool, target, input, questions = [] }, i) => ({
        kind: 'tool_use', id: ids[i], name, tool, target, questions, inputPreview: JSON.stringify(input, null, 2),
      })),
      { stopReason: 'tool_use' },
    );
    const results = calls.flatMap(({ result, isError = false }, i): TranscriptBlock[] =>
      result === undefined ? [] : [{ kind: 'tool_result', toolUseId: ids[i], preview: result, isError }]);
    if (results.length) add('user', results, { userKind: 'other' });
  };

  const read = (path: string, result: string): Call => ({ name: 'Read', tool: 'read', target: path.split('/').at(-1)!, input: { file_path: path }, result });
  const bash = (command: string, result?: string, isError = false): Call => ({ name: 'Bash', tool: 'command', target: command, input: { command }, result, isError });
  const edit = (path: string, from: string, to: string): Call => ({
    name: 'Edit', tool: 'edit', target: path.split('/').at(-1)!, input: { file_path: path, old_string: from, new_string: to },
    result: `The file ${path} has been updated.`,
  });
  const search = (pattern: string, result: string): Call => ({ name: 'Grep', tool: 'search', target: pattern, input: { pattern }, result });
  const agent = (id: string, description: string): Call => ({
    name: 'Agent', tool: 'agent', target: description, input: { description, prompt: 'Look at the change and report what you find.' }, result: `Started in the background. (${id})`,
  });
  const ended = (n: number, text: string) =>
    user('notification', `<task-notification>\n<tool-use-id>${s.id}-call-${n}</tool-use-id>\n<summary>${text}</summary>\n</task-notification>`);

  // ── earlier turns ──────────────────────────────────────────────────────────
  user('operator', 'How does the limiter decide that a window has passed? I could not work it out from the code.');
  run(read('src/server/limits.ts', 'export function allow(key: string): boolean {'), search('windowStart', 'src/server/limits.ts:14\nsrc/server/limits.ts:22'));
  says(
    'It never does, as far as I can see.\n\n`windowStart` is set when a bucket is made and nothing changes it after that, so a bucket that has run empty stays empty until the process restarts.',
    'end_turn',
  );
  user('operator', 'Then write down every place that calls it.');
  run(search('allow\\(', 'src/server/public.ts:8\nsrc/server/upload.ts:31\nsrc/server/hooks.ts:12'));
  says('There are three, and two more that go through `withLimit`. I will list them by');
  user('interruption', '[Request interrupted by user]');
  user('operator', 'Never mind the list. Have somebody check the tests instead.');
  const oldAgent = made;
  run(agent('agent-tests', 'Check the limiter tests'));
  says('An agent is on it.', 'end_turn');
  ended(oldAgent, 'Agent "Check the limiter tests" completed');
  says('The tests sleep for real, which is why they are slow. One of them never reaches its assertion.\n\nShall I fix both?', 'end_turn');
  user('command', '<command-name>/compact</command-name>');
  user('compaction', 'The conversation so far, in short.');

  // ── the last one ───────────────────────────────────────────────────────────
  const title = s.title ?? s.lastPrompt ?? 'Take a look at the failing test';
  user('operator', `${title}. Start with \`src/server/limits.ts\` and keep the change small.`);
  add('assistant', [{ kind: 'thinking', text: 'The request is narrow. Read the file first, then check who calls it before changing the signature.' }], { stopReason: 'tool_use' });
  says("I'll read the current implementation and its callers first, then reproduce the failure.");
  run(
    bash('npm test -- limits --repeat 20', 'FAIL src/server/limits.test.ts\n  ✕ refills after the window (31 ms)\n\nExpected: true\nReceived: false', true),
    bash('git log --oneline -5 -- src/server/limits.ts', '4c1e0a9 limits: per key buckets\n9b22d10 limits: first version'),
    read('src/server/limits.ts', "export function allow(key: string): boolean {\n  const bucket = buckets.get(key) ?? newBucket();\n  return bucket.take(1);\n}\n// <script>alert('this is file content, shown as text')</script>"),
    read('src/server/public.ts', 'app.use(limit);'),
    read('src/server/limits.test.ts', "it('refills after the window', async () => {"),
  );
  if (ending === 'question') {
    says('There are two ways to do this, and they differ in what a client sees when it runs out. I would rather ask than guess.');
    run({
      name: 'AskUserQuestion',
      tool: 'question',
      target: 'When the limit is reached, what should a client get?',
      input: { questions: 1 },
      questions: [{
        text: 'When the limit is reached, what should a client get?',
        choices: ['429 at once, with Retry-After', 'A short wait, then the answer', 'The last answer that was cached'],
      }],
    });
    return list;
  }
  says(
    'Found it. The bucket never refills, because the start of its window is only set once. Two changes are needed:\n\n' +
      '1. Reset `windowStart` when the window has passed.\n' +
      '2. Take the clock as a parameter, so the test does not sleep.\n\n' +
      '```ts\nif (now - bucket.windowStart >= WINDOW_MS) {\n  bucket.tokens = LIMIT;\n  bucket.windowStart = now;\n}\n```\n\n' +
      'Raw HTML in a reply stays text: <img src=x onerror="alert(1)">. Background on the algorithm: [token bucket](https://en.wikipedia.org/wiki/Token_bucket).',
  );
  const reviewer = made + 2;
  run(
    edit('src/server/limits.ts', 'return bucket.take(1);', 'refill(bucket, now);\n  return bucket.take(1);'),
    edit('src/server/limits.test.ts', 'await sleep(WINDOW_MS);', 'clock.advance(WINDOW_MS);'),
    agent('agent-review', 'Review the change'),
    agent('agent-others', 'Look for other fixed waits'),
  );
  user('queued', 'Please mention it in the changelog too.');
  says('Will do. The tests first, while two agents look at the change and at the rest of the suite.');
  if (ending === 'working') {
    run(edit('CHANGELOG.md', '## Unreleased', '## Unreleased\n\n- The limiter refills.'), bash('npm test -- --run'));
    return list;
  }
  if (ending === 'approval') {
    run(bash('npm test -- ws-reconnect --repeat 100 --bail'));
    return list;
  }
  run(edit('CHANGELOG.md', '## Unreleased', '## Unreleased\n\n- The limiter refills.'), bash('npm test -- limits --repeat 100', 'Tests  100 passed (100)'));
  ended(reviewer, 'Agent "Review the change" completed');
  switch (ending) {
    case 'interrupted':
      says('Next I will go through the upload endpoint, which has the same');
      user('interruption', '[Request interrupted by user]');
      break;
    case 'cut':
      says('Here is the whole of the new module, with every call it replaces:', 'max_tokens');
      break;
    case 'refused':
      says('I cannot help with that part.', 'refusal');
      break;
    case 'failed':
      says('API Error: 529 the service is overloaded. Try again in a moment.', null, true);
      break;
    case 'stopped':
      says('Let me look at the upload endpoint as well.');
      break;
    default:
      says(
        'The limiter refills now, and its test passed 100 runs in a row.\n\n' +
          'The start of a window was set once and never moved, so a bucket that had run empty stayed empty. It is now reset when the window has passed, and the test moves a clock instead of sleeping.\n\n' +
          '- Two files changed: `limits.ts` and `limits.test.ts`\n' +
          '- The changelog has a line about it\n' +
          '- The reviewer found one more test that waits for a fixed time\n\n' +
          '| File | Change |\n| --- | --- |\n| `limits.ts` | refill per window |\n| `limits.test.ts` | inject the clock |\n\n' +
          'Fix that second test too, or push this one now?',
        'end_turn',
      );
  }
  return list;
}

/** The agents it started: some done, some working, one of them another one's. */
export function mockAgents(s: SessionSummary, ending: MockEnding, nowMs: number): SessionAgent[] {
  if (ending === 'question') return [];
  const entries = mockTranscript(s, ending);
  const callOf = (description: string) => {
    for (const { blocks } of entries) for (const b of blocks) if (b.kind === 'tool_use' && b.target === description) return b.id ?? null;
    return null;
  };
  const going = ending === 'working' || ending === 'finished' || ending === 'approval';
  const agent = (over: Partial<SessionAgent> & { id: string }): SessionAgent => ({
    parentId: null, toolUseId: over.description ? callOf(over.description) : null, type: 'general-purpose', description: null,
    startedMs: nowMs - 6 * MIN, lastMs: nowMs - 20 * SEC, finished: true, report: null, reportCut: false, ...over,
  });
  return [
    agent({
      id: 'agent-review', type: 'code-reviewer', description: 'Review the change', startedMs: nowMs - 7 * MIN,
      report: 'The fix is right. No other problem in this file.\n\nReverted the edit and ran the test 40 times: it failed 7 times. With the edit it passed every run.\n\n**Worth knowing**\n\n- `refill` is called before `take`, so a full bucket is never topped up twice.\n- The clock parameter has a default, so no caller had to change.',
    }),
    agent({
      id: 'agent-others', description: 'Look for other fixed waits', startedMs: nowMs - 6 * MIN,
      finished: ending === 'working' ? false : true,
      report: ending === 'working' ? null : 'One more test has the same problem.\n\n`ws-resume.test.ts` line 41 waits 300 ms for a reconnect that can take 350 ms. It has failed twice on CI this month.',
    }),
    agent({
      id: 'agent-suite', parentId: 'agent-others', toolUseId: 'call-of-agent-others', type: 'Explore', description: 'Run the full suite', startedMs: nowMs - 3 * MIN,
      finished: going ? false : null, report: '812 of 1,208 tests passed so far.',
    }),
    agent({
      id: 'agent-tests', description: 'Check the limiter tests', startedMs: nowMs - 90 * MIN, lastMs: nowMs - (ending === 'working' ? 21 : 80) * MIN,
      finished: ending !== 'working',
      report: ending === 'working' ? null : `## Findings\n\nThe tests sleep for real, 4.1 seconds in all.\n\n${'Each wait was measured and compared with the delay it stands for. '.repeat(12)}`, reportCut: true,
    }),
  ];
}
