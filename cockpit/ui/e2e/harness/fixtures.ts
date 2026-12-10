// Deterministic E2E fixtures mirroring the real Rust backend wire shapes (src/lib/sessions/types.ts).

export const PROJECT_ALPHA = '/work/alpha-repo';
export const PROJECT_BETA = '/work/beta-tools';
export const PROJECT_SCRATCH = '/work/scratch-plain';

export interface SeedSession {
  id: string;
  source: string;
  storeKey: string;
  projectDir: string;
  title: string | null;
  lastPrompt: string | null;
  gitBranch: string | null;
  model: string | null;
  permissionMode: string | null;
  startedAtMs: number | null;
  lastActivityMs: number;
  fileMtimeMs: number;
  fileSizeBytes: number;
  lastEntry: 'user' | 'assistant_text' | 'tool_use' | 'tool_result' | 'other' | null;
  lastStopReason: string | null;
  cache: { lastTouchMs: number; ttlSeconds: number; cachedTokens: number } | null;
  contextTokens: number | null;
  totalCostUsd: number | null;
}

export interface SeedLive {
  sessionId: string;
  status: 'busy' | 'idle' | 'waiting' | 'unknown';
  statusSinceMs: number | null;
  cwd: string;
  entrypoint: string | null;
  ptyId: string | null;
  hostKind?: 'pty' | 'chat' | null;
  channelId?: string | null;
  source?: string | null;
}

export interface SeedTranscriptEntry {
  uuid: string;
  timestampMs: number | null;
  role: 'user' | 'assistant' | 'system';
  model: string | null;
  blocks: Array<Record<string, unknown>>;
  stopReason?: string | null;
  userKind?: string | null;
  apiError?: boolean;
  key?: string;
}

export function defaultSeedConfig() {
  return {
    version: 1,
    workspaces: [
      { path: PROJECT_ALPHA, name: 'alpha-repo', pinned: true, hidden: false },
      { path: PROJECT_BETA, name: 'beta-tools', pinned: false, hidden: false },
    ],
    profiles: [
      {
        id: 'claude',
        label: 'Claude Code',
        program: 'claude',
        newArgs: ['--session-id', '{sessionId}'],
        resumeArgs: ['--resume', '{sessionId}'],
        source: 'claude-code',
      },
      {
        id: 'antigravity',
        label: 'Antigravity (Neon)',
        program: 'agy',
        newArgs: [],
        resumeArgs: [],
        source: 'antigravity',
        badge: { text: 'AG', shape: 'square' },
      },
      {
        id: 'shell',
        label: 'Terminal',
        program: '',
        newArgs: [],
        resumeArgs: null,
        source: null,
      },
    ],
    defaultProfileId: 'claude',
    ui: {
      theme: 'dark',
      palette: 'ink',
      density: 'comfortable',
      notifications: true,
      notifyOnlyInBackground: true,
    },
  };
}

export function defaultSeedSessions(now = Date.now()): {
  sessions: SeedSession[];
  live: SeedLive[];
  transcripts: Record<string, SeedTranscriptEntry[]>;
} {
  const sessions: SeedSession[] = [
    {
      id: 'sess-wait-urgent',
      source: 'claude-code',
      storeKey: 'alpha-repo',
      projectDir: PROJECT_ALPHA,
      title: 'Fix auth token refresh race',
      lastPrompt: 'Update refresh logic and run tests',
      gitBranch: 'fix/token-race',
      model: 'claude-opus-4-6',
      permissionMode: 'default',
      startedAtMs: now - 15 * 60_000,
      lastActivityMs: now - 255_000,
      fileMtimeMs: now - 255_000,
      fileSizeBytes: 8400,
      lastEntry: 'tool_use',
      lastStopReason: 'tool_use',
      // 45s left on 5m cache -> urgent!
      cache: { lastTouchMs: now - 255_000, ttlSeconds: 300, cachedTokens: 64_000 },
      contextTokens: 72_000,
      totalCostUsd: 0.42,
    },
    {
      id: 'sess-wait-later',
      source: 'claude-code',
      storeKey: 'beta-tools',
      projectDir: PROJECT_BETA,
      title: 'Draft schema migration plan',
      lastPrompt: 'Review migration constraints',
      gitBranch: 'feat/schema-v2',
      model: 'claude-sonnet-4-6',
      permissionMode: 'plan',
      startedAtMs: now - 25 * 60_000,
      lastActivityMs: now - 600_000,
      fileMtimeMs: now - 600_000,
      fileSizeBytes: 5100,
      lastEntry: 'assistant_text',
      lastStopReason: 'end_turn',
      // 50m left on 1h cache -> warm, not urgent
      cache: { lastTouchMs: now - 600_000, ttlSeconds: 3600, cachedTokens: 48_000 },
      contextTokens: 52_000,
      totalCostUsd: 0.19,
    },
    {
      id: 'sess-running-claude',
      source: 'claude-code',
      storeKey: 'alpha-repo',
      projectDir: PROJECT_ALPHA,
      title: 'Implement cache eviction tests',
      lastPrompt: 'Add deterministic eviction coverage',
      gitBranch: 'feat/cache-tests',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
      startedAtMs: now - 10 * 60_000,
      lastActivityMs: now - 4_000,
      fileMtimeMs: now - 4_000,
      fileSizeBytes: 6200,
      lastEntry: 'user',
      lastStopReason: null,
      cache: { lastTouchMs: now - 10_000, ttlSeconds: 300, cachedTokens: 32_000 },
      contextTokens: 35_000,
      totalCostUsd: 0.12,
    },
    {
      id: 'sess-neon-past',
      source: 'antigravity',
      storeKey: 'ag-alpha',
      projectDir: PROJECT_ALPHA,
      title: 'Neon architecture review of IPC layer',
      lastPrompt: 'Review command registration safety',
      gitBranch: 'main',
      model: 'gemini-4-neon-high',
      permissionMode: 'auto',
      startedAtMs: now - 3 * 3600_000,
      lastActivityMs: now - 2 * 3600_000,
      fileMtimeMs: now - 2 * 3600_000,
      fileSizeBytes: 4200,
      lastEntry: 'assistant_text',
      lastStopReason: 'end_turn',
      cache: null,
      contextTokens: 28_000,
      totalCostUsd: 0.08,
    },
    {
      id: 'sess-past-alpha',
      source: 'claude-code',
      storeKey: 'alpha-repo',
      projectDir: PROJECT_ALPHA,
      title: 'Refactor sidebar filter pills',
      lastPrompt: 'Add quick filter pills without amber',
      gitBranch: 'feat/sidebar-pills',
      model: 'claude-opus-4-6',
      permissionMode: 'auto',
      startedAtMs: now - 5 * 3600_000,
      lastActivityMs: now - 4 * 3600_000,
      fileMtimeMs: now - 4 * 3600_000,
      fileSizeBytes: 9800,
      lastEntry: 'assistant_text',
      lastStopReason: 'end_turn',
      cache: { lastTouchMs: now - 4 * 3600_000, ttlSeconds: 300, cachedTokens: 40_000 },
      contextTokens: 45_000,
      totalCostUsd: 0.31,
    },
    {
      id: 'sess-past-beta',
      source: 'claude-code',
      storeKey: 'beta-tools',
      projectDir: PROJECT_BETA,
      title: 'Audit Windows path normalization',
      lastPrompt: 'Check UNC and drive-letter edge cases',
      gitBranch: 'fix/win-paths',
      model: 'claude-haiku-4-5',
      permissionMode: 'default',
      startedAtMs: now - 26 * 3600_000,
      lastActivityMs: now - 25 * 3600_000,
      fileMtimeMs: now - 25 * 3600_000,
      fileSizeBytes: 3100,
      lastEntry: 'assistant_text',
      lastStopReason: 'end_turn',
      cache: null,
      contextTokens: 12_000,
      totalCostUsd: 0.03,
    },
  ];

  const live: SeedLive[] = [
    {
      sessionId: 'sess-wait-urgent',
      status: 'waiting',
      statusSinceMs: now - 45_000,
      cwd: PROJECT_ALPHA,
      entrypoint: 'cli',
      ptyId: null,
      hostKind: null,
    },
    {
      sessionId: 'sess-wait-later',
      status: 'idle',
      statusSinceMs: now - 600_000,
      cwd: PROJECT_BETA,
      entrypoint: 'cli',
      ptyId: null,
      hostKind: null,
    },
    {
      sessionId: 'sess-running-claude',
      status: 'busy',
      statusSinceMs: now - 12_000,
      cwd: PROJECT_ALPHA,
      entrypoint: 'cli',
      ptyId: null,
      hostKind: null,
    },
  ];

  const transcripts: Record<string, SeedTranscriptEntry[]> = {
    'sess-past-alpha': [
      {
        uuid: 'pa-u1',
        timestampMs: now - 5 * 3600_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Inspect the sidebar component first.' }],
      },
      {
        uuid: 'pa-a1',
        timestampMs: now - 5 * 3600_000 + 5000,
        role: 'assistant',
        model: 'claude-opus-4-6',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'Sidebar reads sections in priority order.' }],
      },
      {
        uuid: 'pa-u2',
        timestampMs: now - 4 * 3600_000 - 20_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Add quick filter pills without amber' }],
      },
      {
        uuid: 'pa-a2-tools',
        timestampMs: now - 4 * 3600_000 - 15_000,
        role: 'assistant',
        model: 'claude-opus-4-6',
        stopReason: 'tool_use',
        blocks: [
          {
            kind: 'tool_use',
            id: 'tu-edit-1',
            name: 'Edit',
            tool: 'edit',
            target: 'src/lib/sessions/Sidebar.svelte',
            inputPreview: '@@ -10,3 +10,5 @@\n-old line\n+new line SECRET_INLINE_DIFF_MARKER',
          },
          {
            kind: 'tool_use',
            id: 'tu-cmd-1',
            name: 'Bash',
            tool: 'command',
            target: 'npm test',
            inputPreview: 'npm test',
          },
        ],
      },
      {
        uuid: 'pa-u2-res',
        timestampMs: now - 4 * 3600_000 - 10_000,
        role: 'user',
        model: null,
        blocks: [
          { kind: 'tool_result', toolUseId: 'tu-edit-1', preview: 'Edited Sidebar.svelte', isError: false },
          { kind: 'tool_result', toolUseId: 'tu-cmd-1', preview: 'All tests passed', isError: false },
        ],
      },
      {
        uuid: 'pa-a2-end',
        timestampMs: now - 4 * 3600_000,
        role: 'assistant',
        model: 'claude-opus-4-6',
        stopReason: 'end_turn',
        blocks: [
          {
            kind: 'text',
            text:
              'Added monochrome quick filter pills to `src/lib/sessions/Sidebar.svelte`.\n\n' +
              '```ts\nexport const filterMode = "waiting";\n```\n\n' +
              'Sanitization probe: <script>window.__xss=1</script><iframe src="https://evil.example"></iframe>',
          },
        ],
      },
    ],
    'sess-neon-past': [
      {
        uuid: 'np-u1',
        timestampMs: now - 3 * 3600_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Review command registration safety' }],
      },
      {
        uuid: 'np-a1',
        timestampMs: now - 2 * 3600_000,
        role: 'assistant',
        model: 'gemini-4-neon-high',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'Every Tauri command should be statically checked against generate_handler!' }],
      },
    ],
    'sess-wait-urgent': [
      {
        uuid: 'wu-u1',
        timestampMs: now - 15 * 60_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Update refresh logic and run tests' }],
      },
      {
        uuid: 'wu-a1',
        timestampMs: now - 255_000,
        role: 'assistant',
        model: 'claude-opus-4-6',
        stopReason: 'tool_use',
        blocks: [
          {
            kind: 'tool_use',
            id: 'tu-wu-1',
            name: 'Bash',
            tool: 'command',
            target: 'cargo test auth::refresh',
            inputPreview: 'cargo test auth::refresh',
          },
        ],
      },
    ],
    'sess-wait-later': [
      {
        uuid: 'wl-u1',
        timestampMs: now - 25 * 60_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Review migration constraints' }],
      },
      {
        uuid: 'wl-a1',
        timestampMs: now - 600_000,
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'Migration plan ready for your review.' }],
      },
    ],
    'sess-running-claude': [
      {
        uuid: 'rc-u1',
        timestampMs: now - 10 * 60_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Add deterministic eviction coverage' }],
      },
    ],
    'sess-past-beta': [
      {
        uuid: 'pb-u1',
        timestampMs: now - 26 * 3600_000,
        role: 'user',
        userKind: 'operator',
        model: null,
        blocks: [{ kind: 'text', text: 'Check UNC and drive-letter edge cases' }],
      },
      {
        uuid: 'pb-a1',
        timestampMs: now - 25 * 3600_000,
        role: 'assistant',
        model: 'claude-haiku-4-5',
        stopReason: 'end_turn',
        blocks: [{ kind: 'text', text: 'UNC paths are rejected by reach::walk.' }],
      },
    ],
  };

  return { sessions, live, transcripts };
}

export function defaultWorkGraph() {
  return {
    path: `${PROJECT_ALPHA}/docs/work-graph.json`,
    text: JSON.stringify({
      repo: 'alpha-repo',
      updated: '2026-12-08',
      nodes: [
        {
          id: 'N-DONE',
          title: 'Foundation landed',
          kind: 'task',
          status: 'done',
          deps: [],
          done_when: 'CI green on main',
          session: 'sess-past-alpha',
        },
        {
          id: 'N-READY',
          title: 'Wire Neon model picker',
          kind: 'task',
          status: 'todo',
          deps: [{ on: 'N-DONE', hard: true, why: 'builds on foundation' }],
          done_when: 'Picker switches models live',
          session: 'sess-neon-past',
        },
        {
          id: 'N-DOING',
          title: 'Cache eviction suite',
          kind: 'task',
          status: 'doing',
          deps: [{ on: 'N-DONE', hard: true, why: 'uses cache layer' }],
          done_when: 'Eviction tests pass',
          session: 'sess-running-claude',
        },
        {
          id: 'N-GATE',
          title: 'Owner release gate',
          kind: 'gate',
          status: 'todo',
          deps: [{ on: 'N-READY', hard: true, why: 'needs picker' }],
          done_when: 'Owner approves release',
        },
        {
          id: 'N-BLOCKED',
          title: 'Publish signed release',
          kind: 'task',
          status: 'todo',
          deps: [
            { on: 'N-GATE', hard: true, why: 'requires gate' },
            { on: 'N-DOING', hard: true, why: 'requires eviction tests' },
          ],
          done_when: 'Signed artifacts uploaded',
        },
      ],
    }),
  };
}

export function defaultGitChanges() {
  return {
    repo: true,
    root: PROJECT_ALPHA,
    branch: 'feat/e2e-demo',
    unborn: false,
    more: false,
    files: [
      { path: 'src/auth.ts', status: 'modified', staged: false, unstaged: true, added: 8, removed: 2, binary: false },
      { path: 'src/new-helper.ts', status: 'untracked', staged: false, unstaged: true, added: 14, removed: 0, binary: false },
      { path: 'assets/logo.png', status: 'modified', staged: true, unstaged: false, added: null, removed: null, binary: true },
    ],
  };
}

export function defaultGitDiffs(): Record<string, { path: string; text: string; binary: boolean; truncated: boolean }> {
  return {
    'src/auth.ts': {
      path: 'src/auth.ts',
      binary: false,
      truncated: false,
      text: [
        'diff --git a/src/auth.ts b/src/auth.ts',
        '--- a/src/auth.ts',
        '+++ b/src/auth.ts',
        '@@ -10,4 +10,6 @@ export async function refreshToken(id: string) {',
        '-  return fetchToken(id);',
        '+  const pending = inflight.get(id);',
        '+  if (pending) return pending;',
        '+  return trackInflight(id, fetchToken(id));',
        ' }',
      ].join('\n'),
    },
    'src/new-helper.ts': {
      path: 'src/new-helper.ts',
      binary: false,
      truncated: false,
      text: [
        'diff --git a/src/new-helper.ts b/src/new-helper.ts',
        'new file mode 100644',
        '+++ b/src/new-helper.ts',
        '@@ -0,0 +1,4 @@',
        '+export function safeJoin(a: string, b: string) {',
        '+  return `${a}/${b}`;',
        '+}',
      ].join('\n'),
    },
    'assets/logo.png': {
      path: 'assets/logo.png',
      binary: true,
      truncated: false,
      text: '',
    },
  };
}

export function defaultHandoffs(now = Date.now()) {
  return [
    {
      id: 'alpha-repo:e2e-handoff.md',
      folder: PROJECT_ALPHA,
      file: 'docs/handoffs/e2e-handoff.md',
      status: 'open',
      goal: 'Finish token refresh hardening',
      session: 'sess-past-alpha',
      claimedBy: null,
      repo: 'org/alpha-repo',
      branch: 'fix/token-race',
      updated: '2026-12-08',
      mtimeMs: now - 30 * 60_000,
    },
  ];
}
