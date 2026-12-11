// Renders the README screenshot: the real production bundle, driven through the E2E Tauri bridge
// with the synthetic scenario below, at 1440x900. It writes docs/assets/vantage-workbench.png (or
// the file VANTAGE_SCREENSHOT_OUT names). How to run it is in ./playwright.config.ts.
//
// Everything on screen is made up here. Nothing is read from a real session store, and no name,
// path or figure of a real project may be added to it: the repository is public.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../harness/tauri-bridge';
import type { SeedLive, SeedSession, SeedTranscriptEntry } from '../harness/fixtures';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The moment the picture shows. The page's clock is held at it, so every countdown is the same on each run. */
const NOW = Date.UTC(2026, 0, 15, 15, 30, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

const API = '/work/acme-api';
const DOCS = '/work/docs-site';
const APP = '/work/mobile-app';

const OPUS = 'claude-opus-4-6';
const SONNET = 'claude-sonnet-4-6';

function session(over: Partial<SeedSession> & Pick<SeedSession, 'id' | 'projectDir' | 'title' | 'lastActivityMs'>): SeedSession {
  return {
    source: 'claude-code',
    storeKey: over.projectDir.split('/').pop() ?? '',
    lastPrompt: null,
    gitBranch: 'main',
    model: SONNET,
    permissionMode: 'default',
    startedAtMs: over.lastActivityMs - 20 * MIN,
    fileMtimeMs: over.lastActivityMs,
    fileSizeBytes: 6400,
    lastEntry: 'assistant_text',
    lastStopReason: 'end_turn',
    cache: null,
    contextTokens: 40_000,
    totalCostUsd: 0.2,
    ...over,
  };
}

const sessions: SeedSession[] = [
  // Waiting on you: an approval, with 45 seconds of a five-minute cache left.
  session({
    id: 'demo-token-race',
    projectDir: API,
    title: 'Fix token refresh race',
    lastPrompt: 'Make concurrent refreshes share one request',
    gitBranch: 'fix/token-race',
    model: OPUS,
    startedAtMs: NOW - 18 * MIN,
    lastActivityMs: NOW - 255_000,
    lastEntry: 'tool_use',
    lastStopReason: 'tool_use',
    cache: { lastTouchMs: NOW - 255_000, ttlSeconds: 300, cachedTokens: 64_000 },
    contextTokens: 72_000,
    totalCostUsd: 0.42,
  }),
  // Waiting on you: its turn ended; an hour-long cache, still warm.
  session({
    id: 'demo-migration-guide',
    projectDir: DOCS,
    title: 'Draft the v2 migration guide',
    lastPrompt: 'Outline the breaking changes first',
    gitBranch: 'docs/v2-migration',
    permissionMode: 'plan',
    startedAtMs: NOW - 40 * MIN,
    lastActivityMs: NOW - 8 * MIN,
    cache: { lastTouchMs: NOW - 8 * MIN, ttlSeconds: 3600, cachedTokens: 48_000 },
    contextTokens: 52_000,
  }),
  // Running.
  session({
    id: 'demo-eviction-tests',
    projectDir: API,
    title: 'Add cache eviction tests',
    lastPrompt: 'Cover the LRU and TTL paths',
    gitBranch: 'test/cache-eviction',
    permissionMode: 'auto',
    startedAtMs: NOW - 12 * MIN,
    lastActivityMs: NOW - 4_000,
    lastEntry: 'user',
    lastStopReason: null,
    cache: { lastTouchMs: NOW - 9_000, ttlSeconds: 300, cachedTokens: 32_000 },
    contextTokens: 35_000,
  }),
  session({
    id: 'demo-navigation-upgrade',
    projectDir: APP,
    title: 'Upgrade the navigation library',
    lastPrompt: 'Move the tab screens to the new API',
    gitBranch: 'chore/navigation-upgrade',
    model: OPUS,
    permissionMode: 'auto',
    startedAtMs: NOW - 31 * MIN,
    lastActivityMs: NOW - 2_000,
    lastEntry: 'tool_result',
    lastStopReason: null,
    cache: { lastTouchMs: NOW - 6_000, ttlSeconds: 3600, cachedTokens: 88_000 },
    contextTokens: 96_000,
  }),
  // Idle: open in another window, and quiet since the evening before.
  session({
    id: 'demo-sidebar-links',
    projectDir: DOCS,
    title: 'Tidy the sidebar links',
    lastPrompt: 'Sort the guides by topic',
    gitBranch: 'docs/sidebar',
    startedAtMs: NOW - 15 * HOUR,
    lastActivityMs: NOW - 14 * HOUR,
  }),
  // Past sessions, under their folders.
  session({
    id: 'demo-rate-limiter',
    projectDir: API,
    title: 'Refactor the rate limiter',
    lastPrompt: 'Keep the public interface as it is',
    gitBranch: 'refactor/rate-limiter',
    model: OPUS,
    lastActivityMs: NOW - 3 * HOUR,
  }),
  session({
    id: 'demo-orders-pagination',
    projectDir: API,
    title: 'Paginate the orders endpoint',
    gitBranch: 'feat/orders-pagination',
    lastActivityMs: NOW - 26 * HOUR,
  }),
  session({
    id: 'demo-quickstart',
    projectDir: DOCS,
    title: 'Rewrite the quickstart page',
    gitBranch: 'docs/quickstart',
    lastActivityMs: NOW - 5 * HOUR,
  }),
  session({
    id: 'demo-dark-mode',
    projectDir: APP,
    title: 'Dark mode for settings',
    gitBranch: 'feat/settings-dark-mode',
    lastActivityMs: NOW - 28 * HOUR,
  }),
  session({
    id: 'demo-login-test',
    projectDir: APP,
    title: 'Fix the flaky login test',
    gitBranch: 'fix/login-test',
    lastActivityMs: NOW - 3 * 24 * HOUR,
  }),
];

const live: SeedLive[] = [
  { sessionId: 'demo-token-race', status: 'waiting', statusSinceMs: NOW - 40_000, cwd: API, entrypoint: 'cli', ptyId: null, hostKind: null },
  { sessionId: 'demo-migration-guide', status: 'idle', statusSinceMs: NOW - 8 * MIN, cwd: DOCS, entrypoint: 'cli', ptyId: null, hostKind: null },
  { sessionId: 'demo-eviction-tests', status: 'busy', statusSinceMs: NOW - 4 * MIN, cwd: API, entrypoint: 'cli', ptyId: null, hostKind: null },
  { sessionId: 'demo-navigation-upgrade', status: 'busy', statusSinceMs: NOW - 11 * MIN, cwd: APP, entrypoint: 'cli', ptyId: null, hostKind: null },
  { sessionId: 'demo-sidebar-links', status: 'idle', statusSinceMs: NOW - 14 * HOUR, cwd: DOCS, entrypoint: 'cli', ptyId: null, hostKind: null },
];

const operator = (uuid: string, at: number, text: string): SeedTranscriptEntry => ({
  uuid,
  timestampMs: at,
  role: 'user',
  userKind: 'operator',
  model: null,
  blocks: [{ kind: 'text', text }],
});

const transcripts: Record<string, SeedTranscriptEntry[]> = {
  'demo-rate-limiter': [
    operator('rl-u1', NOW - 3 * HOUR - 9 * MIN, 'Refactor the rate limiter so its window logic can be tested without a server.'),
    {
      uuid: 'rl-a1',
      timestampMs: NOW - 3 * HOUR - 8 * MIN,
      role: 'assistant',
      model: OPUS,
      stopReason: 'tool_use',
      blocks: [
        { kind: 'tool_use', id: 'rl-t1', name: 'Read', tool: 'read', target: 'src/middleware/rate-limit.ts', inputPreview: 'src/middleware/rate-limit.ts' },
        { kind: 'tool_use', id: 'rl-t2', name: 'Grep', tool: 'search', target: 'rateLimit(', inputPreview: 'rateLimit(' },
      ],
    },
    {
      uuid: 'rl-r1',
      timestampMs: NOW - 3 * HOUR - 8 * MIN + 4_000,
      role: 'user',
      model: null,
      blocks: [
        { kind: 'tool_result', toolUseId: 'rl-t1', preview: '142 lines', isError: false },
        { kind: 'tool_result', toolUseId: 'rl-t2', preview: '6 matches in 4 files', isError: false },
      ],
    },
    {
      uuid: 'rl-a2',
      timestampMs: NOW - 3 * HOUR - 5 * MIN,
      role: 'assistant',
      model: OPUS,
      stopReason: 'tool_use',
      blocks: [
        { kind: 'tool_use', id: 'rl-t3', name: 'Edit', tool: 'edit', target: 'src/middleware/rate-limit.ts', inputPreview: 'src/middleware/rate-limit.ts' },
        { kind: 'tool_use', id: 'rl-t4', name: 'Write', tool: 'edit', target: 'src/middleware/window.ts', inputPreview: 'src/middleware/window.ts' },
        { kind: 'tool_use', id: 'rl-t5', name: 'Write', tool: 'edit', target: 'test/window.test.ts', inputPreview: 'test/window.test.ts' },
        { kind: 'tool_use', id: 'rl-t6', name: 'Bash', tool: 'command', target: 'npm test', inputPreview: 'npm test' },
      ],
    },
    {
      uuid: 'rl-r2',
      timestampMs: NOW - 3 * HOUR - 2 * MIN,
      role: 'user',
      model: null,
      blocks: [
        { kind: 'tool_result', toolUseId: 'rl-t3', preview: 'Edited rate-limit.ts', isError: false },
        { kind: 'tool_result', toolUseId: 'rl-t4', preview: 'Created window.ts', isError: false },
        { kind: 'tool_result', toolUseId: 'rl-t5', preview: 'Created window.test.ts', isError: false },
        { kind: 'tool_result', toolUseId: 'rl-t6', preview: '48 passed', isError: false },
      ],
    },
    {
      uuid: 'rl-a3',
      timestampMs: NOW - 3 * HOUR,
      role: 'assistant',
      model: OPUS,
      stopReason: 'end_turn',
      blocks: [
        {
          kind: 'text',
          text:
            'The window logic now lives in `src/middleware/window.ts` as a pure function, and the middleware only reads the clock and calls it.\n\n' +
            '- `rateLimit()` keeps its signature, so no caller changes.\n' +
            '- `slidingWindow(hits, now, max)` has 9 new unit tests, with no server needed.\n' +
            '- All 48 tests pass.\n\n' +
            '```ts\nexport function slidingWindow(hits: number[], now: number, max = 100) {\n' +
            '  const recent = hits.filter((at) => now - at < WINDOW_MS);\n' +
            '  return { allowed: recent.length < max, recent };\n}\n```\n\n' +
            'Should I open a pull request?',
        },
      ],
    },
  ],
  'demo-token-race': [
    operator('tr-u1', NOW - 18 * MIN, 'Make concurrent refreshes share one request'),
    {
      uuid: 'tr-a1',
      timestampMs: NOW - 255_000,
      role: 'assistant',
      model: OPUS,
      stopReason: 'tool_use',
      blocks: [{ kind: 'tool_use', id: 'tr-t1', name: 'Bash', tool: 'command', target: 'npm test -- auth', inputPreview: 'npm test -- auth' }],
    },
  ],
};

const workGraph = {
  path: `${API}/docs/work-graph.json`,
  text: JSON.stringify({
    repo: 'acme-api',
    updated: '2026-01-15',
    nodes: [
      { id: 'A1', title: 'Rate limiter refactor', kind: 'task', status: 'done', deps: [], done_when: 'Window logic is unit tested', session: 'demo-rate-limiter' },
      { id: 'A2', title: 'Token refresh race', kind: 'task', status: 'doing', deps: [], done_when: 'Concurrent refreshes share one request', session: 'demo-token-race' },
      {
        id: 'A3',
        title: 'Cache eviction tests',
        kind: 'task',
        status: 'doing',
        deps: [{ on: 'A1', hard: true, why: 'uses the extracted window' }],
        done_when: 'LRU and TTL paths are covered',
        session: 'demo-eviction-tests',
      },
      {
        id: 'A4',
        title: 'Orders pagination',
        kind: 'task',
        status: 'todo',
        deps: [{ on: 'A1', hard: true, why: 'shares the middleware' }],
        done_when: 'Cursor pagination on the orders endpoint',
        session: 'demo-orders-pagination',
      },
      {
        id: 'A5',
        title: 'Load test sign-off',
        kind: 'gate',
        status: 'todo',
        deps: [
          { on: 'A2', hard: true, why: 'needs the fix' },
          { on: 'A3', hard: true, why: 'needs the tests' },
        ],
        done_when: 'The owner accepts the load test report',
      },
      {
        id: 'A6',
        title: 'Release 2.4',
        kind: 'task',
        status: 'todo',
        deps: [
          { on: 'A4', hard: true, why: 'ships with it' },
          { on: 'A5', hard: true, why: 'gated on sign-off' },
        ],
        done_when: 'Tagged and published',
      },
    ],
  }),
};

test('renders the README screenshot from synthetic sessions', async ({ page, vantage }) => {
  const state = vantage.state;
  state.config.workspaces = [
    { path: API, name: 'acme-api', pinned: true, hidden: false },
    { path: DOCS, name: 'docs-site', pinned: false, hidden: false },
    { path: APP, name: 'mobile-app', pinned: false, hidden: false },
  ];
  state.sessions = sessions;
  state.live = live;
  state.transcripts = transcripts;
  state.metrics = {};
  state.workGraphs = { [API]: workGraph, [DOCS]: null, [APP]: null };
  state.gitChanges = {};
  state.gitDiffs = {};
  state.handoffs = [];
  state.handoffBodies = {};
  state.discoveredFolders = [];

  await page.clock.setFixedTime(NOW);
  await vantage.boot();

  // Two tabs that stay, the second in front.
  await page.locator('[data-testid="section"][data-section="waiting"]').getByText('Fix token refresh race').dblclick();
  await expect(page.locator('[data-tab-key="s:demo-token-race"] [role="tab"]')).toBeVisible();
  await page.getByTestId('folders').getByText('Refactor the rate limiter').dblclick();
  await expect(page.locator('[data-tab-key="s:demo-rate-limiter"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('conversation').filter({ hasText: 'The window logic now lives in' })).toBeVisible();
  await expect(page.locator('[data-testid="section"][data-section="waiting"]')).toContainText('Fix token refresh race');
  await expect(page.locator('[data-testid="section"][data-section="running"]')).toContainText('Add cache eviction tests');
  await expect(page.locator('[data-testid="section"][data-section="idle"]')).toContainText('Tidy the sidebar links');
  await expect(page.getByTestId('graph-pane').locator('[data-testid="graph-node"]')).toHaveCount(6);

  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  // Off the row that was clicked, so that it is not drawn as hovered.
  await page.mouse.move(720, 450);

  const out = process.env.VANTAGE_SCREENSHOT_OUT ?? path.resolve(HERE, '../../../../docs/assets/vantage-workbench.png');
  await page.screenshot({ path: out, animations: 'disabled', caret: 'hide' });
});
