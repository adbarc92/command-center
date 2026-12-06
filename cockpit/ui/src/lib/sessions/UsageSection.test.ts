import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import Inspector from './Inspector.svelte';
import { PRICES_AS_OF } from './metrics';
import { SessionsStore, type TabView } from './store.svelte';
import { deferred, FakeClock, fakeApi, memoryConfig, settle, summary } from './testkit';
import type { SessionMetrics } from './types';
import { forgetUsage } from './UsageSection.svelte';

afterEach(() => {
  cleanup();
  forgetUsage();
});

// The synthetic fixture of `metrics.rs` and `metrics.test.ts`, with one model that has no price.
const FIXTURE: SessionMetrics = {
  agentFiles: 1,
  models: [
    {
      model: 'claude-opus-4-8',
      fast: false,
      requests: 2,
      inputTokens: 30,
      outputTokens: 1_000,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 3_000,
      cacheWrite5mTokens: 2_000,
      cacheWrite1hTokens: 1_000,
    },
    {
      model: 'local-coder',
      fast: false,
      requests: 1,
      inputTokens: 300,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
    },
  ],
};

function mount(id = 'past', reading?: () => Promise<SessionMetrics>) {
  const s = summary({ id });
  const api = fakeApi({ sessions: [s] });
  api.metrics[id] = FIXTURE;
  if (reading) api.metricsImpl = reading;
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  const tab: TabView = { kind: 'session', key: `s:${id}`, sessionId: id, title: 'T', summary: s, pty: null };
  const props = { store, tab, onhide: () => {}, onend: () => {}, onresume: () => {} };
  return { api, store, props, ...render(Inspector, { props }) };
}

describe('Usage in Details', () => {
  it('shows the session and each model as worked out by hand, and says the prices are estimates', async () => {
    const { api } = mount();
    await settle();
    expect(api.callsTo('sessionMetrics')).toEqual([['C--work-alpha', 'past']]);
    // $0.04865 for Opus 4.8; local-coder has no price.
    const cost = screen.getByTestId('usage-cost').textContent!;
    expect(cost).toContain('$0.05');
    expect(cost).toContain('not counting local-coder: no price here');
    // 2,000 read of 30 + 300 + 2,000 + 3,000 sent.
    expect(screen.getByTestId('usage-hit').textContent).toContain('38%');
    const usage = screen.getByTestId('usage');
    expect(usage.textContent).toContain('with 1 agent transcript');
    expect(usage.textContent).toContain(`List prices as of ${PRICES_AS_OF}`);
    const rows = screen.getAllByTestId('usage-model').map((row) => row.textContent!.replace(/\s+/g, ' ').trim());
    expect(rows).toEqual([
      'claude-opus-4-8 $0.05 in 30 · out 1k · read 2k · write 3k · hits 40%',
      'local-coder no price in 300 · out 50 · read 0 · write 0 · hits 0%',
    ]);
  });

  it('reads once per session, and again only on Refresh', async () => {
    const first = mount();
    await settle();
    first.unmount();
    const again = mount();
    await settle();
    expect(again.api.callsTo('sessionMetrics')).toEqual([]);
    expect(screen.getByTestId('usage-cost').textContent).toContain('$0.05');
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
    expect(again.api.callsTo('sessionMetrics')).toHaveLength(1);
  });

  it('says it is reading while it reads, and what went wrong when it could not', async () => {
    const reply = deferred<SessionMetrics>();
    const { api } = mount('slow', () => reply.promise);
    await settle();
    expect(screen.getByTestId('usage').textContent).toContain('Reading the saved transcripts');
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(true);
    reply.reject('No transcript was found for this session.');
    await settle();
    expect(screen.getByTestId('usage-error').textContent).toBe('No transcript was found for this session.');
    expect(screen.getByTestId('usage').textContent).not.toContain('Reading the saved transcripts');
    api.metricsImpl = async () => ({ models: [], agentFiles: 0 });
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByTestId('usage').textContent).toContain('The transcripts record no usage yet.');
  });

  it('keeps the figures it has when a Refresh fails, and says why', async () => {
    const { api } = mount();
    await settle();
    api.metricsImpl = () => Promise.reject('cannot read the transcript: denied');
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
    expect(screen.getByTestId('usage-cost').textContent).toContain('$0.05');
    expect(screen.getByTestId('usage-error').textContent).toBe('cannot read the transcript: denied');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('shows no cost, not $0.00, when no model has a price', async () => {
    const { api } = mount('local');
    api.metricsImpl = async () => ({ models: [{ ...FIXTURE.models[1] }], agentFiles: 0 });
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
    const cost = screen.getByTestId('usage-cost').textContent!;
    expect(cost).toContain('—');
    expect(cost).not.toContain('$');
  });

  it('uses only the answer to the last read, whatever order they come back in', async () => {
    const replies: ReturnType<typeof deferred<SessionMetrics>>[] = [];
    const { props, rerender } = mount('one', () => {
      const reply = deferred<SessionMetrics>();
      replies.push(reply);
      return reply.promise;
    });
    const two = summary({ id: 'two' });
    await rerender({ ...props, tab: { ...props.tab, key: 's:two', sessionId: 'two', summary: two } });
    await rerender(props);
    expect(replies).toHaveLength(3);
    // The second read of 'one' comes back first, then the first, which is stale.
    replies[2].resolve({ models: [], agentFiles: 0 });
    await settle();
    replies[0].resolve(FIXTURE);
    replies[1].resolve(FIXTURE);
    await settle();
    expect(screen.queryByTestId('usage-cost')).toBeNull();
    expect(screen.getByTestId('usage').textContent).toContain('no usage yet');
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('never shows one session’s figures for another', async () => {
    const { api, props, rerender } = mount('one');
    await settle();
    const other = summary({ id: 'two' });
    const reply = deferred<SessionMetrics>();
    api.metricsImpl = () => reply.promise;
    await rerender({ ...props, tab: { ...props.tab, key: 's:two', sessionId: 'two', summary: other } });
    expect(screen.queryByTestId('usage-cost')).toBeNull();
    expect(screen.getByTestId('usage').textContent).toContain('Reading the saved transcripts');
    reply.resolve({ models: [], agentFiles: 0 });
    await settle();
    expect(screen.getByTestId('usage').textContent).toContain('no usage yet');
  });
});
