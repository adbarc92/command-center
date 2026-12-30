import { describe, expect, it } from 'vitest';
import {
  agentDisplayName,
  ANTIGRAVITY_MODELS,
  antigravityProfileTemplate,
  lmStudioProfileTemplate,
  mergeModelOptions,
  modelFromProfile,
  ollamaProfileTemplate,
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

  it('reads the model variable in any case on Windows, and only as spelled elsewhere', () => {
    const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
    const linux = 'Mozilla/5.0 (X11; Linux x86_64)';
    const model = (env: Record<string, string>, userAgent: string, newArgs: string[] = []) =>
      modelFromProfile({ newArgs, env, source: 'claude-code' }, userAgent);

    expect(model({ Anthropic_Model: ' sonnet ' }, windows)).toBe('sonnet');
    expect(model({ Anthropic_Model: 'sonnet' }, linux)).toBeNull();
    // The argument still goes first.
    expect(model({ Anthropic_Model: 'sonnet' }, windows, ['--model', 'opus'])).toBe('opus');

    // Two copies on Windows are one variable: known only when they agree.
    expect(model({ ANTHROPIC_MODEL: 'sonnet', Anthropic_Model: 'sonnet' }, windows)).toBe('sonnet');
    for (const other of ['opus', '']) {
      const both = { ANTHROPIC_MODEL: 'sonnet', Anthropic_Model: other };
      expect(model(both, windows)).toBeNull();
      expect(model(both, linux)).toBe('sonnet');
    }
  });

  it('resolves provider-appropriate agent display names', () => {
    expect(agentDisplayName(null, 'claude-code')).toBe('Claude');
    expect(agentDisplayName(null, 'antigravity')).toBe('Neon');
    expect(agentDisplayName({ label: 'My Agent', source: 'custom' })).toBe('My Agent');
    expect(agentDisplayName(lmStudioProfileTemplate())).toBe('LM Studio (Local)');
    expect(agentDisplayName(ollamaProfileTemplate())).toBe('Ollama (Local)');
    expect(agentDisplayName({ label: '', source: 'claude-code', provider: 'lmstudio' })).toBe('Local');
    expect(
      agentDisplayName({ label: 'LAN Box', source: 'claude-code', env: { ANTHROPIC_BASE_URL: 'http://192.168.1.5:1234' } }),
    ).toBe('LAN Box');
  });

  it('includes local isolation env vars in local profile templates', () => {
    for (const tpl of [ollamaProfileTemplate('qwen3'), lmStudioProfileTemplate('qwen3')]) {
      expect(tpl.env).toMatchObject({
        ANTHROPIC_API_KEY: '',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
        ANTHROPIC_MODEL: 'qwen3',
      });
    }
  });

  it('starts LM Studio profiles, and only those, in the native local loop', () => {
    expect(lmStudioProfileTemplate().env).toMatchObject({ VANTAGE_LOCAL_ADAPTER: 'local-native' });
    expect(ollamaProfileTemplate().env).not.toHaveProperty('VANTAGE_LOCAL_ADAPTER');
    // Still a Claude Code profile: its terminals, sessions and key work as before.
    expect(lmStudioProfileTemplate()).toMatchObject({ program: 'claude', source: 'claude-code', provider: 'lmstudio' });
  });
});
