import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCaptureOutbox, createMemoryBackingStore, screenClientSideSecret } from './captureOutbox';
import Checklist from './constellation/ChecklistRemoteView.svelte';
import Constellation from './constellation/ConstellationRemoteView.svelte';
import Mirror from './constellation/MirrorRemoteView.svelte';
import QuickCapture from './tasks/QuickCaptureSheet.svelte';
import type { ConstellationSnapshot, TaskItem } from './tasks/types';

afterEach(cleanup);

const task: TaskItem = {
  id: 'dentist', title: 'Call dentist', status: 'open', executor: 'human', domain: 'life',
  approvalKind: null, checkpoint: null, source: 'mobileIntake', privacyTier: 'L0Personal',
  contextBundle: { gates: [], redacted: false, summary: 'Private notes' },
};

const snapshot: ConstellationSnapshot = {
  online: true, starving_count: 1, active_ai_count: 1,
  efforts: [
    { id: 'a', title: 'Apps', status: 'Open', starving: false, active_ai: true },
    { id: 'b', title: '<img src=x>', status: 'Stalled', starving: true, active_ai: false },
  ],
};

describe('capture safeguards', () => {
  it('drops secret inputs and only stores the draft fields', async () => {
    const outbox = createCaptureOutbox(createMemoryBackingStore());
    for (const text of [
      'github_pat_123456789abcde', 'AKIA1234567890ABCDEF', 'xoxb-123456789-abcdef',
      'password=hidden', 'token: hidden', 'SECRET = hidden', 'EIN 12-3456789',
      '#l0 note', 'bank account', 'tax return', '-----BEGIN OPENSSH PRIVATE KEY-----',
    ]) {
      await expect(outbox.enqueue({ text, createdAtMs: 10 })).rejects.toThrow(/secret/i);
    }
    expect(await outbox.list()).toEqual([]);
    const draft = { text: 'Call dentist', createdAtMs: 11, authToken: 'must never persist' };
    await outbox.enqueue(draft);
    expect(await outbox.list()).toEqual([{ id: 1, text: draft.text, createdAtMs: 11 }]);
    expect(screenClientSideSecret('#l0personal medical appointment').blocked).toBe(false);
  });

  it('serializes overlapping retries and holds later drafts behind a failure', async () => {
    const outbox = createCaptureOutbox(createMemoryBackingStore());
    for (const text of ['first', 'second']) await outbox.enqueue({ text, createdAtMs: 20 });
    const blocked = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await outbox.flush(blocked)).toEqual({ flushed: 0, failed: 1 });
    expect(blocked).toHaveBeenCalledTimes(1);
    const sent: string[] = [];
    const retry = () => outbox.flush(async ({ text }) => { sent.push(text); });
    await Promise.all([retry(), retry()]);
    expect(sent).toEqual(['first', 'second']);
    expect(await outbox.list()).toEqual([]);
  });

  it('refuses sensitive text before invoking submission and uses no selectors', async () => {
    const onSubmit = vi.fn();
    const { container } = render(QuickCapture, { onSubmit, onClose: vi.fn() });
    expect(container.querySelector('select')).toBeNull();
    await fireEvent.input(screen.getByTestId('capture-text'), { target: { value: 'token=hidden' } });
    await fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Nothing was saved');
  });
});

describe('mobile task views', () => {
  it('checks off personal tasks without prep and excludes gated, AI, done and approval tasks', async () => {
    const onCheckoff = vi.fn().mockResolvedValue(undefined);
    const items: TaskItem[] = [
      task,
      { ...task, id: 'done', status: 'done' },
      { ...task, id: 'gate', contextBundle: { gates: ['owner'], redacted: false } },
      { ...task, id: 'approve', approvalKind: 'checkoff' },
      { ...task, id: 'ai', executor: 'ai-ready' },
      { ...task, id: 'work', title: 'Ship', privacyTier: 'L2', mention_count: 3, ai_prep: '<b>Brief</b>' },
    ];
    const { container } = render(Checklist, { items, onCheckoff });
    expect(screen.getAllByTestId('checkoff')).toHaveLength(2);
    expect(container.textContent).not.toContain('Private notes');
    expect(container.textContent).toContain('🔥 3');
    expect(container.textContent).toContain('<b>Brief</b>');
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelectorAll('details')).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: /Call dentist/ }));
    expect(onCheckoff).toHaveBeenCalledWith('dentist');
  });

  it('selects an effort from its orbit without interpreting markup', async () => {
    const { container } = render(Constellation, { snapshot, loading: false });
    const node = container.querySelectorAll<HTMLButtonElement>('button.node')[1];
    await fireEvent.click(node);
    expect(node.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('Stalled');
    expect(container.querySelector('img')).toBeNull();
  });

  it('shows workload totals without disclosing titles', () => {
    const { container } = render(Mirror, { snapshot, items: [task], loading: false });
    expect(container.textContent).toContain('Open tasks · 1');
    expect(container.textContent).not.toContain(task.title);
    expect(container.textContent).toContain('Starving');
  });
});
