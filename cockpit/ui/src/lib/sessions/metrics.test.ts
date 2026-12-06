import { describe, expect, it } from 'vitest';
import { costOf, formatRatio, formatUsd, hitRatio, priceOf, PRICES, totalsOf } from './metrics';
import type { ModelUsage } from './types';

function usage(over: Partial<ModelUsage>): ModelUsage {
  return {
    model: 'claude-opus-4-8',
    fast: false,
    requests: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    ...over,
  };
}

// What `session_metrics` returns for the synthetic transcript in `metrics.rs`
// (`adds_up_each_request_once_per_model`).
const OPUS = usage({
  requests: 2,
  inputTokens: 30,
  outputTokens: 1_000,
  cacheReadTokens: 2_000,
  cacheWriteTokens: 3_000,
  cacheWrite5mTokens: 2_000,
  cacheWrite1hTokens: 1_000,
});
const HAIKU = usage({ model: 'claude-haiku-4-5-20251001', inputTokens: 300, outputTokens: 50 });

describe('the cost of a session, worked out by hand', () => {
  it('prices each kind of token at its own rate', () => {
    // Opus 4.8: $5 in, $25 out, $0.50 cache read, writes at 1.25x ($6.25) and 2x ($10) of input.
    // 30*5 + 1000*25 + 2000*0.5 + 2000*6.25 + 1000*10 = 150 + 25000 + 1000 + 12500 + 10000 = 48650
    expect(costOf(OPUS)).toBeCloseTo(0.04865, 10);
    // Haiku 4.5, named with its date: 300*1 + 50*5 = 550
    expect(costOf(HAIKU)).toBeCloseTo(0.00055, 10);
  });

  it('adds the models up', () => {
    const totals = totalsOf([OPUS, HAIKU]);
    expect(totals).toMatchObject({
      requests: 3,
      inputTokens: 330,
      outputTokens: 1_050,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 3_000,
      unpriced: [],
    });
    expect(totals.costUsd).toBeCloseTo(0.0492, 10);
  });

  it('gives the share of input read from the cache', () => {
    expect(hitRatio(OPUS)).toBeCloseTo(2_000 / 5_030, 10);
    expect(hitRatio(totalsOf([OPUS, HAIKU]))).toBeCloseTo(2_000 / 5_330, 10);
    expect(formatRatio(hitRatio(totalsOf([OPUS, HAIKU])))).toBe('38%');
    expect(hitRatio(usage({ outputTokens: 5 }))).toBeNull();
    expect(formatRatio(null)).toBe('—');
  });

  it('prices a write whose lifetime is not given as a five-minute one', () => {
    // 70 * $6.25
    expect(costOf(usage({ cacheWriteTokens: 70 }))).toBeCloseTo(0.0004375, 10);
  });

  it('uses the deeper cache-read discount of the newer models', () => {
    // Opus 5.5: $4 in, $0.20 cache read, writes $5 and $8.
    const cost = costOf(usage({ model: 'claude-opus-5-5', cacheReadTokens: 1_000_000, cacheWriteTokens: 2_000_000, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 }));
    expect(cost).toBeCloseTo(0.2 + 5 + 8, 10);
  });
});

describe('a model with no price here', () => {
  it('shows its tokens and leaves it out of the cost, by name', () => {
    const local = usage({ model: 'local-coder', inputTokens: 1_000, outputTokens: 1_000 });
    const fast = usage({ model: 'claude-opus-5-5', fast: true, inputTokens: 1_000 });
    expect(costOf(local)).toBeNull();
    expect(costOf(fast)).toBeNull();
    const totals = totalsOf([OPUS, local, fast, usage({ model: '' })]);
    expect(totals.costUsd).toBeCloseTo(costOf(OPUS)!, 10);
    expect(totals.unpriced).toEqual(['local-coder', 'claude-opus-5-5 (fast)', 'Unnamed model']);
    expect(totals.inputTokens).toBe(2_030);
  });

  it('leaves the cost unknown, not nothing, when no model has a price', () => {
    expect(totalsOf([usage({ model: 'local-coder', inputTokens: 5 })]).costUsd).toBeNull();
    expect(totalsOf([]).costUsd).toBeNull();
  });

  it('is not found by a prefix of another name', () => {
    expect(priceOf('claude-opus-5')).toBe(PRICES['claude-opus-5']);
    expect(priceOf('claude-opus-5-9')).toBeNull();
    expect(priceOf('claude-haiku-5-5')).toBeNull();
    expect(priceOf('toString')).toBeNull();
    expect(priceOf('claude-opus-4-8-2026')).toBeNull();
  });
});

describe('formatUsd', () => {
  it('says an amount under a cent is one', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.00055)).toBe('< $0.01');
    expect(formatUsd(12.3456)).toBe('$12.35');
  });
});
