import { describe, expect, it } from 'vitest';
import {
  agentDisplayName,
  ANTIGRAVITY_MODELS,
  antigravityProfileTemplate,
  mergeModelOptions,
  modelFromProfile,
  prettyModelName,
} from './model-catalog';

describe('model-catalog', () => {
  it('humanizes Gemini 4 Neon and Claude model ids', () => {
    expect(prettyModelName('gemini-4-neon-xhigh')).toBe('Gemini 4 Neon (XHigh)');
    expect(prettyModelName('gemini-4-neon-high')).toBe('Gemini 4 Neon (High)');
    expect(prettyModelName('claude-opus-4-6')).toBe('Claude Opus 4.6');
    expect(prettyModelName('claude-sonnet-5-5-medium')).toBe('Claude Sonnet 5.5 (Medium)');
    expect(prettyModelName('custom-model')).toBe('custom-model');
  });

  it('prefers live list display names and backfills curated descriptions', () => {
    const merged = mergeModelOptions(
      [{ value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: '' }],
      ANTIGRAVITY_MODELS,
      'gemini-4-neon-low',
    );
    expect(merged[0]).toMatchObject({
      value: 'gemini-4-neon-high',
      displayName: 'Gemini 4 Neon (High)',
      description: 'Default Neon reasoning',
    });
    expect(merged[1]).toMatchObject({
      value: 'gemini-4-neon-low',
      displayName: 'Gemini 4 Neon (Low)',
      description: 'Current model',
    });
  });

  it('extracts pinned model from profile args or env', () => {
    expect(modelFromProfile(antigravityProfileTemplate('gemini-4-neon-xhigh'))).toBe('gemini-4-neon-xhigh');
    expect(modelFromProfile({ newArgs: ['--model=gemini-4-neon-low'], source: 'antigravity' })).toBe('gemini-4-neon-low');
    expect(modelFromProfile({ newArgs: [], env: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' }, source: 'claude-code' })).toBe(
      'claude-sonnet-4-6',
    );
    expect(modelFromProfile({ newArgs: [], source: 'claude-code' })).toBeNull();
  });

  it('resolves provider-appropriate agent display names', () => {
    expect(agentDisplayName(null, 'claude-code')).toBe('Claude');
    expect(agentDisplayName(null, 'antigravity')).toBe('Neon');
    expect(agentDisplayName({ label: 'My Agent', source: 'custom' })).toBe('My Agent');
  });
});
