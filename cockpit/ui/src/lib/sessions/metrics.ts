// What a session's tokens cost, estimated from list prices kept here. Nothing is fetched: a model
// that is not in the table shows its tokens and no cost.

import type { ModelUsage } from './types';

/** The day the prices below were last checked against published first-party API list prices. */
export const PRICES_AS_OF = '2026-12-06';

/** US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

/** Writing to the cache costs a multiple of the model's input price: five minutes, or an hour. */
export const WRITE_5M = 1.25;
export const WRITE_1H = 2;

// First-party API list prices, standard tier (<=200k prompt where tiered), as of PRICES_AS_OF.
// Not here: Claude Haiku 5.5, whose price depends on each prompt's length; fast mode; Bedrock and
// Vertex, which set their own.
const opus4 = { input: 5, output: 25, cacheRead: 0.5 };
const fable51 = { input: 10, output: 50, cacheRead: 0.25 };
const fable52 = { input: 8, output: 40, cacheRead: 0.2 };
const fable5 = { input: 10, output: 50, cacheRead: 1 };
export const PRICES: Readonly<Record<string, Price>> = {
  // Anthropic (Claude Code)
  'claude-fable-5-2': fable52,
  'claude-mythos-5-2': fable52,
  'claude-fable-5-1': fable51,
  'claude-mythos-5-1': fable51,
  'claude-fable-5': fable5,
  'claude-mythos-5': fable5,
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': opus4,
  'claude-opus-4-8': opus4,
  'claude-opus-4-7': opus4,
  'claude-opus-4-6': opus4,
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
  // Google Gemini (standard tier; Antigravity effort tiers resolve via EFFORT_SUFFIX)
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2 },
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03 },
  // OpenAI / Codex (standard tier)
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  o3: { input: 2, output: 8, cacheRead: 0.5 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
};

const EFFORT_SUFFIX = /-(?:xhigh|high|medium|low)$/;

/**
 * The price of a model as a transcript names it, with or without a trailing date snapshot or
 * reasoning-effort tier (`-xhigh`, `-high`, `-medium`, `-low`); null when unknown.
 */
export function priceOf(model: string): Price | null {
  const name = model.replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2})$/, '');
  if (Object.hasOwn(PRICES, name)) return PRICES[name];
  const base = name.replace(EFFORT_SUFFIX, '');
  return base !== name && Object.hasOwn(PRICES, base) ? PRICES[base] : null;
}

/**
 * What one model's tokens cost at list price, in US dollars, or null when it has no price here.
 * A write whose lifetime the transcript does not give is priced as a five-minute one.
 */
export function costOf(usage: ModelUsage): number | null {
  const price = usage.fast ? null : priceOf(usage.model);
  if (!price) return null;
  const unsaid = Math.max(0, usage.cacheWriteTokens - usage.cacheWrite5mTokens - usage.cacheWrite1hTokens);
  const perMillion =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    usage.cacheReadTokens * price.cacheRead +
    (usage.cacheWrite5mTokens + unsaid) * price.input * WRITE_5M +
    usage.cacheWrite1hTokens * price.input * WRITE_1H;
  return perMillion / 1_000_000;
}

/** Of all the input sent, the share read from the cache; null when none was sent. */
export function hitRatio(usage: Pick<ModelUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number | null {
  const sent = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return sent > 0 ? usage.cacheReadTokens / sent : null;
}

export interface SessionTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Of the models that have a price; null when none has. */
  costUsd: number | null;
  /** The models whose tokens are not in `costUsd`, as the transcripts name them. */
  unpriced: string[];
}

export function totalsOf(models: ModelUsage[]): SessionTotals {
  const totals: SessionTotals = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    unpriced: [],
  };
  for (const m of models) {
    totals.requests += m.requests;
    totals.inputTokens += m.inputTokens;
    totals.outputTokens += m.outputTokens;
    totals.cacheReadTokens += m.cacheReadTokens;
    totals.cacheWriteTokens += m.cacheWriteTokens;
    const cost = costOf(m);
    if (cost === null) totals.unpriced.push(modelLabel(m));
    else totals.costUsd = (totals.costUsd ?? 0) + cost;
  }
  return totals;
}

/** How a model is named on screen. */
export function modelLabel(usage: Pick<ModelUsage, 'model' | 'fast'>): string {
  return `${usage.model || 'Unnamed model'}${usage.fast ? ' (fast)' : ''}`;
}

/** Dollars to the cent, and an amount under a cent said as such rather than as nothing. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return '< $0.01';
  return `$${usd.toFixed(2)}`;
}

export function formatRatio(ratio: number | null): string {
  return ratio === null ? '—' : `${Math.round(ratio * 100)}%`;
}
