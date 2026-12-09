import { describe, expect, it } from 'vitest';
import { costOf, formatRatio, formatUsd, hitRatio, priceOf, PRICES, PRICES_AS_OF, totalsOf } from './metrics';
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

describe('Gemini, Antigravity and OpenAI list prices', () => {
  it('records the date list prices were checked', () => {
    expect(PRICES_AS_OF).toBe('2026-12-06');
  });

  it('resolves Gemini 4 effort tiers and Gemini 2.5 models', () => {
    for (const effort of ['xhigh', 'high', 'medium', 'low']) {
      expect(priceOf(`gemini-4-neon-${effort}`)).toBe(PRICES['gemini-4-neon']);
      expect(priceOf(`gemini-4-carbon-${effort}`)).toBe(PRICES['gemini-4-carbon']);
      expect(priceOf(`gemini-4-hydrogen-${effort}`)).toBe(PRICES['gemini-4-hydrogen']);
    }
    expect(priceOf('gemini-2.5-pro')).toBe(PRICES['gemini-2.5-pro']);
    expect(priceOf('gemini-2.5-flash')).toBe(PRICES['gemini-2.5-flash']);

    // Gemini 4 Neon (high): $3 in, $15 out, $0.15 cache read.
    // 500k*3 + 100k*15 + 1M*0.15 = 1.50 + 1.50 + 0.15 = 3.15
    expect(
      costOf(usage({ model: 'gemini-4-neon-high', inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 1_000_000 })),
    ).toBeCloseTo(3.15, 10);

    // Gemini 2.5 Pro: $1.25 in, $10 out, $0.125 cache read.
    // 1M*1.25 + 200k*10 + 400k*0.125 = 1.25 + 2.00 + 0.05 = 3.30
    expect(
      costOf(usage({ model: 'gemini-2.5-pro', inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 400_000 })),
    ).toBeCloseTo(3.3, 10);

    // Gemini 2.5 Flash: $0.30 in, $2.50 out, $0.03 cache read.
    expect(
      costOf(usage({ model: 'gemini-2.5-flash', inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 })),
    ).toBeCloseTo(2.83, 10);
  });

  it('prices OpenAI and Codex models, with or without ISO date snapshots', () => {
    expect(priceOf('gpt-5')).toBe(PRICES['gpt-5']);
    expect(priceOf('gpt-5-2025-08-07')).toBe(PRICES['gpt-5']);
    expect(priceOf('gpt-5-mini')).toBe(PRICES['gpt-5-mini']);
    expect(priceOf('o3')).toBe(PRICES['o3']);
    expect(priceOf('o4-mini')).toBe(PRICES['o4-mini']);
    expect(priceOf('gpt-4.1')).toBe(PRICES['gpt-4.1']);
    expect(priceOf('gpt-4.1-mini')).toBe(PRICES['gpt-4.1-mini']);

    // GPT-5: $1.25 in, $10 out, $0.125 cache read.
    // 400k*1.25 + 50k*10 + 800k*0.125 = 0.50 + 0.50 + 0.10 = 1.10
    expect(
      costOf(usage({ model: 'gpt-5', inputTokens: 400_000, outputTokens: 50_000, cacheReadTokens: 800_000 })),
    ).toBeCloseTo(1.1, 10);

    // o3: $2 in, $8 out, $0.50 cache read.
    expect(
      costOf(usage({ model: 'o3', inputTokens: 500_000, outputTokens: 250_000, cacheReadTokens: 200_000 })),
    ).toBeCloseTo(3.1, 10);

    // o4-mini: $1.10 in, $4.40 out, $0.275 cache read.
    expect(
      costOf(usage({ model: 'o4-mini', inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 1_000_000 })),
    ).toBeCloseTo(3.575, 10);

    // gpt-4.1-mini: $0.40 in, $1.60 out, $0.10 cache read.
    expect(
      costOf(usage({ model: 'gpt-4.1-mini', inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 500_000 })),
    ).toBeCloseTo(1.25, 10);
  });

  it('resolves Antigravity-proxied Claude effort suffixes only when exact lookup misses', () => {
    expect(priceOf('claude-opus-5-5-high')).toBe(PRICES['claude-opus-5-5']);
    expect(priceOf('claude-sonnet-5-5-medium')).toBe(PRICES['claude-sonnet-5-5']);
    expect(priceOf('claude-opus-5-5-xhigh')).toBe(PRICES['claude-opus-5-5']);
    expect(priceOf('claude-haiku-4-5-low')).toBe(PRICES['claude-haiku-4-5']);
    // Unknown effort suffix or prototype property stays null.
    expect(priceOf('claude-opus-5-5-ultra')).toBeNull();
    expect(priceOf('toString-high')).toBeNull();

    // Claude Opus 5.5 via Antigravity: $4 in, $20 out, $0.20 cache read.
    expect(
      costOf(usage({ model: 'claude-opus-5-5-high', inputTokens: 250_000, outputTokens: 100_000, cacheReadTokens: 500_000 })),
    ).toBeCloseTo(3.1, 10);
  });
});
