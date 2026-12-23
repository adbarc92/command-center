import { describe, expect, it } from 'vitest';
import {
  createMemoryBackingStore,
  createCaptureOutbox,
  screenClientSideSecret,
} from './captureOutbox';

describe('Review Focus #3: captureOutbox L0Secret guard and flush semantics', () => {
  it('blocks API keys, PEM keys, and SSNs client-side before any storage write', async () => {
    const backing = createMemoryBackingStore();
    const outbox = createCaptureOutbox(backing);

    for (const secretText of [
      'My key is sk-proj-abc1234567890abcdef1234567890',
      'token=ghp_1234567890abcdef1234567890abcdef1234',
      'SSN 123-45-6789 for form',
      '-----BEGIN PRIVATE KEY-----\nMIIE...',
    ]) {
      expect(screenClientSideSecret(secretText).blocked).toBe(true);
      await expect(outbox.enqueue({ text: secretText, createdAtMs: 1_000 })).rejects.toThrow(
        /secret|L0Secret/i,
      );
    }
    expect(await outbox.list()).toHaveLength(0);
  });

  it('buffers non-secret personal and work drafts and clears each entry immediately on flush', async () => {
    const backing = createMemoryBackingStore();
    const outbox = createCaptureOutbox(backing);

    await outbox.enqueue({ text: 'Call dentist Tuesday', createdAtMs: 1_000 });
    await outbox.enqueue({ text: 'Fix CertSprint CSP header', createdAtMs: 2_000 });
    expect(await outbox.list()).toHaveLength(2);

    const sent: string[] = [];
    const result = await outbox.flush(async (draft) => {
      sent.push(draft.text);
    });
    expect(result.flushed).toBe(2);
    expect(result.failed).toBe(0);
    expect(sent).toEqual(['Call dentist Tuesday', 'Fix CertSprint CSP header']);
    expect(await outbox.list()).toHaveLength(0);
  });

  it('retains failed drafts for retry without losing order', async () => {
    const backing = createMemoryBackingStore();
    const outbox = createCaptureOutbox(backing);
    await outbox.enqueue({ text: 'First offline note', createdAtMs: 1_000 });
    await outbox.enqueue({ text: 'Second offline note', createdAtMs: 2_000 });

    let calls = 0;
    const result = await outbox.flush(async () => {
      calls += 1;
      if (calls === 2) throw new Error('offline');
    });
    expect(result.flushed).toBe(1);
    expect(result.failed).toBe(1);
    const remaining = await outbox.list();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].text).toBe('Second offline note');
  });
});
