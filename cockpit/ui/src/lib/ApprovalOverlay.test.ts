import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/svelte';
import ApprovalOverlay, { type ApprovalRequest } from './ApprovalOverlay.svelte';
import { newUnit } from './fleet';
import type { CreateReq } from './api';

afterEach(cleanup);

function oracleReq(): Extract<ApprovalRequest, { kind: 'oracle' }> {
  const unit = newUnit('u1', 'add sum(a,b) to src/index.js', 'T1');
  unit.phase = 'awaiting_oracle_approval';
  unit.oracleFiles = ['test/sum.test.js', 'test/edge.test.js'];
  return { kind: 'oracle', unit };
}

function launchReq(): Extract<ApprovalRequest, { kind: 'launch' }> {
  const req: CreateReq = { task: 'ship the thing', tier: 't2', mode: 'real', min_review_rounds: 3 };
  return { kind: 'launch', req };
}

describe('ApprovalOverlay.svelte', () => {
  it('renders nothing when there is no request', () => {
    const { queryByTestId } = render(ApprovalOverlay, {
      props: { request: null, onapprove: () => {}, onreject: () => {} },
    });
    expect(queryByTestId('approval-modal')).toBeNull();
    expect(queryByTestId('approval-overlay')).toBeNull();
  });

  // The copy is sentence case now; the same things are pinned: the dialog's role, that it
  // names the decision, lists the frozen tests, and labels both actions with what they do.
  it('shows the oracle modal with the frozen test set and approve/reject actions', () => {
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove: () => {}, onreject: () => {} },
    });
    const modal = getByTestId('approval-modal');
    expect(modal.getAttribute('role')).toBe('alertdialog');
    expect(modal.getAttribute('aria-modal')).toBe('true');
    expect(modal.textContent).toContain('Approve the tests for this unit?');
    // The dialog is named by its title and described by its note.
    expect(document.getElementById(modal.getAttribute('aria-labelledby')!)?.textContent).toContain('Approve the tests');
    expect(document.getElementById(modal.getAttribute('aria-describedby')!)?.textContent).toContain('Only you can approve');

    const files = getByTestId('approval-files');
    expect(files.textContent).toContain('test/sum.test.js');
    expect(files.textContent).toContain('test/edge.test.js');

    expect(getByTestId('approval-approve').textContent?.trim()).toBe('Approve tests');
    expect(getByTestId('approval-reject').textContent?.trim()).toBe('Reject tests');
  });

  it('fires onapprove / onreject when the oracle buttons are clicked', async () => {
    const onapprove = vi.fn();
    const onreject = vi.fn();
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove, onreject },
    });
    await fireEvent.click(getByTestId('approval-approve'));
    expect(onapprove).toHaveBeenCalledOnce();
    await fireEvent.click(getByTestId('approval-reject'));
    expect(onreject).toHaveBeenCalledOnce();
  });

  it('shows the real-launch confirm modal with its parameters and start/cancel actions', () => {
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: launchReq(), onapprove: () => {}, onreject: () => {} },
    });
    const modal = getByTestId('approval-modal');
    expect(modal.textContent).toContain('Start a real unit?');
    expect(modal.textContent).toContain('ship the thing');
    const params = [...modal.querySelectorAll('dl dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(params).toEqual([
      ['Mode', 'Real'],
      ['Autonomy tier', 'T2'],
      ['Review rounds', '3'],
    ]);
    expect(modal.textContent).toContain('spends real money');
    expect(getByTestId('approval-approve').textContent?.trim()).toBe('Start real unit');
    expect(getByTestId('approval-reject').textContent?.trim()).toBe('Cancel');
  });

  it('steals focus to the dialog when a request opens', async () => {
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove: () => {}, onreject: () => {} },
    });
    // The $effect + tick run a microtask after mount; give it a turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(getByTestId('approval-modal'));
  });

  it('approves on Enter and rejects on Escape (host keeps keyboard control)', async () => {
    const onapprove = vi.fn();
    const onreject = vi.fn();
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove, onreject },
    });
    const overlay = getByTestId('approval-overlay');
    await fireEvent.keyDown(overlay, { key: 'Enter' });
    expect(onapprove).toHaveBeenCalledOnce();
    await fireEvent.keyDown(overlay, { key: 'Escape' });
    expect(onreject).toHaveBeenCalledOnce();
  });

  it('leaves Enter on a focused button to that button, so "Reject tests" cannot approve', async () => {
    const onapprove = vi.fn();
    const onreject = vi.fn();
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove, onreject },
    });
    const reject = getByTestId('approval-reject');
    reject.focus();
    // The overlay's shortcut must stand aside (not approve, not swallow the key): the
    // browser then activates the focused button, which is the click below.
    const notCancelled = await fireEvent.keyDown(reject, { key: 'Enter' });
    expect(onapprove).not.toHaveBeenCalled();
    expect(notCancelled).toBe(true);
    await fireEvent.click(reject);
    expect(onreject).toHaveBeenCalledOnce();
    expect(onapprove).not.toHaveBeenCalled();
  });

  it('still rejects on Escape from a focused button', async () => {
    const onreject = vi.fn();
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove: () => {}, onreject },
    });
    await fireEvent.keyDown(getByTestId('approval-approve'), { key: 'Escape' });
    expect(onreject).toHaveBeenCalledOnce();
  });

  it('uses plain labelled buttons, one primary, and no glyph icons', () => {
    const { getByTestId } = render(ApprovalOverlay, {
      props: { request: oracleReq(), onapprove: () => {}, onreject: () => {} },
    });
    expect(getByTestId('approval-modal').textContent).not.toMatch(/[\u25C6\u2715\u2713\u25B8\u26A0]/);
    expect(getByTestId('approval-approve').className).toContain('primary');
    expect(getByTestId('approval-reject').className).not.toContain('primary');
  });
});
