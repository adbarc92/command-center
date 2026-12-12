// Regenerates the README screenshot (docs/assets/vantage-workbench.png). Opt-in, from cockpit/ui:
//
//   npm run build
//   npx playwright test -c e2e/capture/playwright.config.ts
//
// It is not part of `npm run test:e2e`, whose config (../../playwright.config.ts) only reads
// e2e/specs. It serves this checkout's own production bundle on its own port and never reuses a
// server that is already running, so the picture cannot come from another checkout's build.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.VANTAGE_SCREENSHOT_PORT ?? 4183);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.capture\.ts/,
  outputDir: path.join(UI_DIR, 'test-results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: BASE_URL,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    launchOptions: {
      args: ['--disable-extensions'],
    },
  },
  webServer: {
    command: `npm run preview -- --host 127.0.0.1 --port ${PORT} --strictPort`,
    cwd: UI_DIR,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
