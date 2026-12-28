import { describe, expect, it } from 'vitest';
import { localProbeOptions } from '../src/probe/cases/p15-local-lmstudio.js';

describe('p15 local SDK options', () => {
  const baseUrl = 'http://localhost:1234';
  const model = 'test-local-model';

  it('measures the same six-tool, project-only context as a local chat', () => {
    const options = localProbeOptions(baseUrl, model, {});
    expect(options).toMatchObject({
      model,
      settingSources: ['project'],
      strictMcpConfig: true,
      systemPrompt: { type: 'preset', preset: 'claude_code', excludeDynamicSections: true },
    });
    expect(options.tools).toEqual(['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep']);
    expect(options.mcpServers ?? {}).toEqual({});
  });

  it('strips inherited endpoints and cloud selectors even with Windows casing, and pins every model', () => {
    const removed = [
      'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
      'ANTHROPIC_BEDROCK_MANTLE_BASE_URL', 'ANTHROPIC_AWS_BASE_URL', 'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
      'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY', 'Claude_Code_Use_Future', 'ANTHROPIC_SMALL_FAST_MODEL',
    ];
    const expected = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
    };
    const inherited = Object.fromEntries(
      [...removed, ...Object.keys(expected), 'Anthropic_Api_Key', 'anthropic_default_fable_model']
        .map((key) => [key, 'inherited']),
    );
    const { env } = localProbeOptions(baseUrl, model, { ...inherited, PATH: 'test-bin' });
    expect(env).toMatchObject({ ...expected, PATH: 'test-bin' });
    expect(Object.values(env!)).not.toContain('inherited');
    for (const key of removed) expect(env).not.toHaveProperty(key);
  });

  it('uses the explicit local token when provided', () => {
    const { env } = localProbeOptions(baseUrl, model, { LMSTUDIO_AUTH_TOKEN: 'test-token' });
    expect(env?.ANTHROPIC_AUTH_TOKEN).toBe('test-token');
    expect(env?.ANTHROPIC_API_KEY).toBe('');
  });
});
