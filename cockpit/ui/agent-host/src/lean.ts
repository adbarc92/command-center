import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

/**
 * What a chat on a local model is opened with, so its context holds the work and not the operator's
 * setup: six tools, no MCP servers, only the project's settings, and a system prompt that stays the
 * same from one start to the next. Typed as the SDK's, so a renamed option fails the build.
 */
export const LEAN_OPTIONS: Pick<Options, 'tools' | 'strictMcpConfig' | 'settingSources' | 'systemPrompt'> = {
  tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'],
  strictMcpConfig: true,
  settingSources: ['project'],
  systemPrompt: { type: 'preset', preset: 'claude_code', excludeDynamicSections: true },
};

/**
 * The deny rules in the settings files that `settingSources: ['project']` leaves out: the operator's
 * own and the folder's local ones. What they forbid stays forbidden in a lean chat. A file that is
 * not there has none; one that cannot be read is told to `onProblem`, since its rules are not applied.
 */
export function skippedDenyRules(
  cwd: string,
  env: NodeJS.ProcessEnv,
  onProblem: (message: string) => void,
): string[] {
  // A relative directory is the chat's, whose `claude` runs in `cwd`, and not this process's.
  const configDir = env.CLAUDE_CONFIG_DIR?.trim()
    ? path.resolve(cwd, env.CLAUDE_CONFIG_DIR)
    : path.join(homedir(), '.claude');
  const files = [
    path.join(configDir, 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  const rules = new Set<string>();
  for (const file of files) {
    try {
      const deny = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.permissions?.deny;
      if (deny === undefined) continue;
      if (!Array.isArray(deny)) throw new Error('permissions.deny is not a list');
      for (const rule of deny) if (typeof rule === 'string') rules.add(rule);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      onProblem(`The deny rules in ${file} are not applied: ${err instanceof Error ? err.message : err}`);
    }
  }
  return [...rules];
}
