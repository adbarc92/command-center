import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import type { FeedItem } from '../external/types';
import ApprovalQueueView from './ApprovalQueueView.svelte';
import { approvalQueue } from './feed';

afterEach(cleanup);

const approval = {
  kind: 'desk_batch_bundle', priority: 'P1', estimatedSpendUsd: 0, killSwitchLevel: 0,
  childIds: ['child'], promptInjectionFlags: [], dryRunSummary: 'Review this preview',
  screenshotPath: 'data:image/png;base64,AAAA',
};
const item: FeedItem = { id: 'batch', title: 'Release', kind: 'work', status: 'waiting', updatedAt: '', updatedMs: 0, approval };

it('stages a batch in memory, undoes it and restores focus after reviewing a screenshot', async () => {
  const queue = approvalQueue([item]);
  render(ApprovalQueueView, { props: { queue, first: item.id, source: 'Fixture' } });
  const preview = screen.getByRole('button', { name: 'Enlarge screenshot' });
  preview.focus();
  await fireEvent.click(preview);
  await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(document.activeElement).toBe(preview);
  await fireEvent.click(screen.getByRole('button', { name: 'Approve batch' }));
  expect(queue.stagedDecisions()).toMatchObject([{ id: 'batch', localOnly: true, childIds: ['child'] }]);
  await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(queue.pendingCount()).toBe(1);
});

it('excludes malformed or closed items and checks child flags and source pauses before approval', () => {
  const child = { ...item, id: 'child', approval: { ...approval, childIds: [], promptInjectionFlags: ['unsafe'] } };
  const queue = approvalQueue([item, child, { ...item, status: 'done' }, { ...item, approval: { ...approval, childIds: 'invalid' } }]);
  expect(queue.pendingCount()).toBe(2);
  expect(() => queue.stageDecision('batch', 'approve')).toThrow(/injection/);
  expect(queue.stageDecision('child', 'reject').status).toBe('staged_rejected');
  const paused = approvalQueue([{ ...item, approval: { ...approval, killSwitchLevel: 2 } }]);
  expect(() => paused.stageDecision('batch', 'approve')).toThrow(/kill switch/);
});
