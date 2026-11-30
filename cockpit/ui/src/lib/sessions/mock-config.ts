// Settings that go with the mock backend's cast: a profile for each tool in it. Used only in a plain
// browser, with `?mock` in the address (see mock-flags.ts).

import { defaultConfig } from '../config.svelte';
import type { AppConfig } from './types';

export function mockConfig(): AppConfig {
  const config = defaultConfig();
  const [claude, shell] = config.profiles;
  return {
    ...config,
    profiles: [
      claude,
      {
        id: 'codex',
        label: 'Codex CLI',
        program: 'codex',
        newArgs: [],
        resumeArgs: ['resume', '{sessionId}'],
        source: 'codex',
        badge: { text: 'CX', shape: 'filled' },
      },
      {
        id: 'local',
        label: 'Local model',
        program: 'local-agent',
        newArgs: ['--model', 'local-coder'],
        resumeArgs: ['--session', '{sessionId}'],
        source: 'local-agent',
        badge: { text: 'LM', shape: 'notched' },
      },
      { ...shell, badge: { text: '>_', shape: 'outline' } },
    ],
  };
}
