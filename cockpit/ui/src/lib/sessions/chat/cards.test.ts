import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingRequest, PermissionResult } from '../chat-types';
import { GUARD_PAUSE_MS } from '../guard';
import { allowAlways, allowOnce, allowSession, approvePlan, deny } from './answers';
import PermissionCard from './PermissionCard.svelte';
import PlanCard from './PlanCard.svelte';
import QuestionCard from './QuestionCard.svelte';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const permission: PendingRequest = {
  requestId: 'r1',
  kind: 'permission',
  toolUseId: 't1',
  toolName: 'Bash',
  input: { command: 'ping -n 16 127.0.0.1' },
  reason: 'Not in the allow list',
  suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ping' }], behavior: 'allow', destination: 'localSettings' }],
};

const question: PendingRequest = {
  requestId: 'q1',
  kind: 'question',
  toolUseId: 't2',
  questions: [
    { question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }], multiSelect: false },
    { question: 'Which days?', header: 'Days', options: [{ label: 'Mon' }, { label: 'Tue' }], multiSelect: true },
    { question: 'Name?', header: 'Name', options: [{ label: 'A' }], multiSelect: false },
  ],
};

const plan: PendingRequest = {
  requestId: 'p1',
  kind: 'permission',
  toolUseId: 't3',
  toolName: 'ExitPlanMode',
  input: { plan: '# Plan: add one line', planFilePath: 'C:/p.md' },
};

function handlers() {
  const order: string[] = [];
  return {
    order,
    onanswer: vi.fn((_: PermissionResult) => void order.push('answer')),
    oninterrupt: vi.fn(() => void order.push('interrupt')),
  };
}

const card = () => screen.getByTestId('chat-card');
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
/** Focus the card the way a click does, so that no keys are held. */
async function pointTo() {
  await fireEvent.pointerDown(card());
  card().focus();
}

describe('permission card', () => {
  it('shows what the tool wants and why, and each button answers', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: permission, ...h } });
    expect(card().textContent).toContain('ping -n 16 127.0.0.1');
    expect(card().textContent).toContain('Not in the allow list');
    await fireEvent.click(button(/Allow once/));
    await fireEvent.click(button(/Allow for this session/));
    await fireEvent.click(button(/Always allow/));
    await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'no thanks' } });
    await fireEvent.click(button(/Deny/));
    expect(h.onanswer.mock.calls.map((c) => c[0])).toEqual([
      allowOnce(permission),
      allowSession(permission),
      allowAlways(permission),
      deny(permission, 'no thanks'),
    ]);
  });

  it('neither rule-keeping button is there when suppressAlwaysAllowRule', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: { ...permission, suppressAlwaysAllowRule: true }, ...h } });
    expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Allow for this session/ })).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    await pointTo();
    await fireEvent.keyDown(card(), { key: '2' });
    await fireEvent.keyDown(card(), { key: '3' });
    expect(h.onanswer).not.toHaveBeenCalled();
  });

  it('lists the rules the allow buttons keep', () => {
    render(PermissionCard, { props: { request: permission, ...handlers() } });
    expect(screen.getByRole('list', { name: 'Rules the allow buttons keep' }).textContent).toContain('Bash(ping)');
    expect(card().textContent).toContain('Allow for this session keeps these rules');
  });

  it('defaultToNo: no key approves, and Deny is the primary button', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: { ...permission, defaultToNo: true }, ...h } });
    expect(button(/Deny/).classList.contains('primary')).toBe(true);
    expect(button(/Allow once/).classList.contains('primary')).toBe(false);
    await pointTo();
    for (const key of ['1', '2', '3']) await fireEvent.keyDown(card(), { key });
    expect(h.onanswer).not.toHaveBeenCalled();
    await fireEvent.keyDown(card(), { key: '4' });
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith(deny(permission));
  });

  it('keys 1-4 answer only when the card has focus', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: permission, ...h } });
    const composer = document.body.appendChild(document.createElement('textarea'));
    composer.focus();
    await fireEvent.keyDown(composer, { key: '1' });
    // In the note, a digit is text.
    await fireEvent.keyDown(screen.getByRole('textbox', { name: 'Note for denying' }), { key: '1' });
    expect(h.onanswer).not.toHaveBeenCalled();
    await pointTo();
    for (const key of ['1', '2', '3', '4']) await fireEvent.keyDown(card(), { key });
    expect(h.onanswer.mock.calls.map((c) => c[0])).toEqual([allowOnce(permission), allowSession(permission), allowAlways(permission), deny(permission)]);
  });

  it('keyboard arrival holds keys', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: permission, ...h } });
    card().focus();
    await fireEvent.keyDown(card(), { key: '1' });
    expect(h.onanswer).not.toHaveBeenCalled();
    // Enter or Space on a button would click it: held too. Tab still leaves.
    expect(await fireEvent.keyDown(button(/Allow once/), { key: ' ' })).toBe(false);
    expect(await fireEvent.keyDown(card(), { key: 'Tab' })).toBe(true);
    await fireEvent.keyDown(card(), { key: 'Escape' });
    expect(h.onanswer).not.toHaveBeenCalled();
    vi.advanceTimersByTime(GUARD_PAUSE_MS);
    expect(await fireEvent.keyDown(card(), { key: 'Enter' })).toBe(false);
    await fireEvent.keyDown(card(), { key: '1' });
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith(allowOnce(permission));
  });

  it('Esc on a card denies and interrupts', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: permission, ...h } });
    await pointTo();
    await fireEvent.keyDown(card(), { key: 'Escape' });
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith(deny(permission));
    expect(h.order).toEqual(['answer', 'interrupt']);
  });

  it('a stale card shows "Already answered" and disables its buttons', async () => {
    const h = handlers();
    render(PermissionCard, { props: { request: { ...permission, answeredElsewhere: true }, ...h } });
    expect(card().textContent).toContain('Already answered');
    expect(screen.getAllByRole('button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await pointTo();
    await fireEvent.keyDown(card(), { key: '1' });
    await fireEvent.keyDown(card(), { key: 'Escape' });
    expect(h.order).toEqual([]);
  });
});

describe('question card', () => {
  it('question card returns a label, several joined with commas, and Other text', async () => {
    const h = handlers();
    render(QuestionCard, { props: { request: question, ...h } });
    expect(card().textContent).toContain('warm');
    expect(button('Answer').disabled).toBe(true);
    await fireEvent.click(screen.getByRole('radio', { name: /Blue/ }));
    await fireEvent.click(screen.getByRole('checkbox', { name: /Mon/ }));
    await fireEvent.click(screen.getByRole('checkbox', { name: /Tue/ }));
    await fireEvent.input(screen.getByRole('textbox', { name: 'Other answer: Name?' }), { target: { value: 'Zed' } });
    await fireEvent.click(button('Answer'));
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith({
      behavior: 'allow',
      updatedInput: { questions: question.questions, answers: { 'Which colour?': 'Blue', 'Which days?': 'Mon, Tue', 'Name?': 'Zed' } },
    });
  });

  it('a stale card shows "Already answered" and disables its buttons', () => {
    render(QuestionCard, { props: { request: { ...question, answeredElsewhere: true }, ...handlers() } });
    expect(card().textContent).toContain('Already answered');
    expect(button('Answer').disabled).toBe(true);
  });
});

describe('plan card', () => {
  it.each([
    ['Yes, and use auto mode', 'auto'],
    ['Yes, and approve edits myself', 'default'],
  ] as const)('%s approves, then sets the mode', async (name, mode) => {
    const h = handlers();
    const onmode = vi.fn(() => void h.order.push('mode'));
    render(PlanCard, { props: { request: plan, ...h, onmode } });
    expect(card().textContent).toContain('Plan: add one line');
    await fireEvent.click(button(name));
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith(approvePlan(plan, mode));
    expect(onmode).toHaveBeenCalledExactlyOnceWith(mode);
    expect(h.order).toEqual(['answer', 'mode']);
  });

  it('Keep planning denies with the note', async () => {
    const h = handlers();
    const onmode = vi.fn();
    render(PlanCard, { props: { request: plan, ...h, onmode } });
    await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'add tests' } });
    await fireEvent.click(button('Keep planning'));
    expect(h.onanswer).toHaveBeenCalledExactlyOnceWith(deny(plan, 'add tests'));
    expect(onmode).not.toHaveBeenCalled();
  });

  it('a stale card shows "Already answered" and disables its buttons', () => {
    render(PlanCard, { props: { request: { ...plan, answeredElsewhere: true }, ...handlers(), onmode: vi.fn() } });
    expect(card().textContent).toContain('Already answered');
    expect(screen.getAllByRole('button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe('inline permission diffs', () => {
  it('keeps file boundaries visible and marks truncated patches', () => {
    const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b b/b\n@@ -0,0 +1,600 @@\n' + '+z\n'.repeat(600);
    const request = { ...permission, toolName: 'Patch', input: { patch } };
    render(PermissionCard, { props: { request, ...handlers() } });
    const preview = screen.getByLabelText('Proposed changes');
    expect(preview.textContent).toContain('diff --git a/b b/b');
    expect(preview.textContent).toContain('Preview truncated');
    expect(preview.querySelectorAll('[role=row]')).toHaveLength(501);
  });

  it('leaves non-edit approvals alone', () => {
    render(PermissionCard, { props: { request: permission, ...handlers() } });
    expect(screen.queryByLabelText('Proposed changes')).toBeNull();
  });

  it.each([
    ['Edit', { old_string: 'before', new_string: '<b>after</b>' }, ['before', '<b>after</b>']],
    ['Write', { content: 'first\nsecond\n' }, ['first', 'second', '2']],
    ['MultiEdit', { edits: [{ old_string: 'gone', new_string: '' }, { old_string: '', new_string: 'next' }] }, ['gone', 'next']],
    ['Patch', { patch: '@@ -42 +53 @@\n-old\n+new' }, ['42', '53', 'old', 'new']],
  ] as const)('shows numbered %s changes as text', (toolName, input, expected) => {
    const request = { ...permission, toolName, input: { file_path: 'test.ts', ...input } };
    render(PermissionCard, { props: { request, ...handlers() } });
    const preview = screen.getByLabelText('Proposed changes');
    for (const part of expected) expect(preview.textContent).toContain(part);
    expect(preview.querySelector('b')).toBeNull();
    expect(card().textContent).toContain('test.ts');
  });
});
